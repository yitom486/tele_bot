import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { LARGE_UPLOAD_LIMIT, UPLOAD_PART_BYTES, type UploadAction, type UploadReceipt } from "../shared/large-upload";
import { UPLOADS_DIR_NAME, guessMimeType, isRasterImageMime, sanitizeAttachmentFileName } from "./workspace-fs";

const pending = /^\.partial-[0-9a-f]{64}$/;
const locks = new Map<string, Promise<void>>();
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

async function exclusive<T>(key: string, run: () => Promise<T>) {
  const prev = locks.get(key);
  const next = Promise.withResolvers<void>();
  locks.set(key, next.promise);
  try {
    await prev;
    return await run();
  } finally {
    if (locks.get(key) === next.promise) locks.delete(key);
    next.resolve();
  }
}

async function info(path: string) {
  const file = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (file && !file.isFile()) throw new Error("上传路径不是普通文件");
  return file;
}

async function reserve(dir: string, path: string) {
  await exclusive(dir, async () => {
    let count = 0;
    for (const name of await readdir(dir)) {
      if (!pending.test(name)) continue;
      const candidate = join(dir, name);
      if (locks.has(candidate)) { count++; continue; }
      const file = await lstat(candidate).catch(() => null);
      if (!file) continue;
      if (file.isFile() && Date.now() - file.mtimeMs > 86_400_000 && !locks.has(candidate)) {
        await unlink(candidate);
      } else count++;
    }
    if (await info(path)) return;
    if (count >= 4) throw new Error("当前工作区有 4 个未完成的上传，请先续传或取消。");
    await (await open(path, "wx", 0o600)).close();
  });
}

async function verify(handle: FileHandle, size: number, digest: string) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(UPLOAD_PART_BYTES);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) throw new Error("文件不完整，请重新选择原文件。");
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex") === digest && (await handle.stat()).size === size;
}

function metadata(raw: string, key: string, size: number) {
  const name = sanitizeAttachmentFileName(raw, "");
  const id = "att_" + sha(JSON.stringify([key, name])).slice(0, 16);
  const mimeType = guessMimeType(name, "application/octet-stream").split(";")[0]!;
  if (isRasterImageMime(mimeType)) throw new Error("图片请使用图片上传入口。");
  if (Buffer.byteLength(name) > 230) throw new Error("文件名过长，请缩短后再上传。");
  const relPath = UPLOADS_DIR_NAME + "/" + id + "__" + name;
  return { id, name, size, relPath, kind: "file" as const, mimeType };
}

async function writePart(path: string, input: Extract<UploadAction, { op: "part" }>) {
  const { bytes, offset, hash, size } = input;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % UPLOAD_PART_BYTES ||
      !bytes.length || bytes.length !== Math.min(UPLOAD_PART_BYTES, size - offset) || sha(bytes) !== hash) {
    throw new Error("分片范围或校验值不正确，请重新选择原文件。");
  }
  const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1) throw new Error("分片文件异常");
    if (file.size === offset + bytes.length) {
      const prior = Buffer.alloc(bytes.length);
      const read = await handle.read(prior, 0, bytes.length, offset);
      if (read.bytesRead === bytes.length && sha(prior) === hash) return { offset: file.size };
    }
    if (file.size !== offset) throw new Error("上传位置已变化，请重新选择同一文件续传。");
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written);
      if (!bytesWritten) throw new Error("未能写入分片");
      written += bytesWritten;
    }
    return { offset: offset + written };
  } finally { await handle.close(); }
}

export async function transferUpload(root: string, session: string, input: UploadAction): Promise<UploadReceipt> {
  try {
    return await transferOnDisk(root, session, input);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    switch (error.code) {
      case "ENOSPC":
      case "EDQUOT":
        throw new Error("工作区可用空间不足，请释放空间后重选原文件续传。");
      case "EACCES":
      case "EROFS":
        throw new Error("工作区上传目录不可写，请检查权限。");
      case "ENOTDIR":
      case "EEXIST":
        throw new Error("上传目录或附件名称冲突，未覆盖已有文件。");
      default:
        throw new Error("工作区上传存储失败，请检查目录、磁盘与硬链接支持。");
    }
  }
}

async function transferOnDisk(root: string, session: string, input: UploadAction): Promise<UploadReceipt> {
  const { digest, size } = input;
  if (!/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(size) || size < 1 || size > LARGE_UPLOAD_LIMIT) {
    throw new Error("文件指纹或大小无效，单文件上限 2 GiB");
  }
  const rootDir = await realpath(root);
  const dir = join(rootDir, UPLOADS_DIR_NAME);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw new Error("上传目录不能使用符号链接。");
  const key = sha(JSON.stringify([rootDir, session, size, digest]));
  const path = join(dir, ".partial-" + key);
  return exclusive(path, async () => {
    const partial = await info(path);
    if (input.op === "cancel") {
      if (partial) await unlink(path);
      return { offset: 0 };
    }
    if (input.op === "part") {
      if (!partial) throw new Error("上传已取消或过期，请重新选择文件。");
      return writePart(path, input);
    }
    const attachment = metadata(input.name, key, size);
    const target = join(rootDir, attachment.relPath);
    const existing = await info(target);
    if (existing) {
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (existing.size !== size || !await verify(handle, size, digest)) {
          throw new Error("已保存的附件发生变化，请更换文件名后重试。");
        }
      } finally { await handle.close(); }
      if (partial && existing.ino === partial.ino) await unlink(path);
      return { offset: size, attachment };
    }
    if (input.op === "begin") {
      await reserve(dir, path);
      const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = await file.stat();
        if (!st.isFile() || st.nlink !== 1 || st.size > size) throw new Error("未完成文件异常");
        const offset = st.size === size ? size : st.size - st.size % UPLOAD_PART_BYTES;
        if (st.size !== offset) await file.truncate(offset);
        return { offset };
      } finally { await file.close(); }
    }
    if (!partial || partial.size !== size || partial.nlink !== 1) throw new Error("文件尚未上传完整。");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!await verify(handle, size, digest)) {
        await unlink(path);
        throw new Error("整文件 SHA-256 校验失败，已清除错误分片，请重新上传。");
      }
      const st = await handle.stat();
      if (st.ino !== partial.ino || (await info(path))?.ino !== st.ino) throw new Error("文件在上传时发生变化。");
      await handle.sync();
      await link(path, target);
      await unlink(path);
      return { offset: size, attachment };
    } finally { await handle.close(); }
  });
}
