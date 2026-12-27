// Explicit operator command only. Never run from the gateway or a package lifecycle hook.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const version = "v2.7.2";
const binaries = ["easytier-core", "easytier-cli"] as const;
// GitHub release asset SHA-256 plus hashes of the two extracted executables.
const packages = {
  x64: {
    arch: "x86_64",
    sha256: "5778924eea15fc83f5019cbc26f578bb7d20e9e597c9306244d3561304b1329f",
    "easytier-core": "f49cfa5474989eddae1bff258846437fc9cee2b5d0ea5dbe0343e63c36aa9366",
    "easytier-cli": "04c8b19a8c3058b09d6abbf2b4fdc08f8b17ad75e2b8b256a4e8d9df7bbee6b6",
  },
  arm64: {
    arch: "aarch64",
    sha256: "61e122eb92a778f8128629ebf4e606ba9f16adf1ca734e0b8a120cef0cd22234",
    "easytier-core": "bb1fb565257998ed23f8cff03dc81d8af4c7064d281cdc88f5b7cb5baeb55bae",
    "easytier-cli": "27153025f09a90b2bf0f82fcc7f77f1862c5d8892c9b759175fa9fa87e1cf681",
  },
};

export function easyTierRelease(platform: string, arch: string) {
  if (platform !== "linux" || (arch !== "arm64" && arch !== "x64")) {
    throw new Error("选装工具仅支持 Linux x64 和 arm64。已有 EasyTier 网络仍可直接配置 HTTPS 线路。");
  }
  const pkg = packages[arch];
  const folder = "easytier-linux-" + pkg.arch;
  const url = `https://github.com/EasyTier/EasyTier/releases/download/${version}/${folder}-${version}.zip`;
  return { ...pkg, folder, url };
}

type Release = ReturnType<typeof easyTierRelease>;

function matches(path: string, digest: string, executable = false) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  return file?.isFile() && file.size <= 40 * 1024 ** 2 && (!executable || !!(file.mode & 0o100)) &&
    createHash("sha256").update(readFileSync(path)).digest("hex") === digest;
}

function installed(release: Release, dir: string) {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
    binaries.every(name => matches(join(dir, name), release[name], true));
}

// Bun may load the gateway's .env. Only forward download settings to curl.
function downloadEnv() {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
    "CURL_CA_BUNDLE", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function installEasyTier(release: Release, dir: string, archive?: string) {
  if (installed(release, dir)) return "已安装，校验通过";
  if (existsSync(dir)) throw new Error("已有目录内容不匹配，请检查后另选 --dir。");
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(dirname(dir), ".easytier-"));
  try {
    const zip = join(staging, "release.zip");
    if (archive) {
      if (!matches(archive, release.sha256)) throw new Error("离线包校验失败，请确认版本及 CPU 架构。");
      await Bun.write(zip, Bun.file(archive));
    } else {
      const download = Bun.spawnSync(["curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
        "--max-time", "120", "--max-filesize", "41943040", "--output", zip, release.url],
        { env: downloadEnv(), stderr: "inherit" });
      if (download.exitCode !== 0) throw new Error("下载失败，可以通过 --archive 使用官方离线包。");
    }
    if (!matches(zip, release.sha256)) throw new Error("安装包 SHA-256 校验失败。");
    const bin = join(staging, "bin");
    mkdirSync(bin, { mode: 0o700 });
    for (const name of binaries) {
      const result = Bun.spawnSync(["unzip", "-p", zip, release.folder + "/" + name], {
        env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "inherit",
      });
      if (result.exitCode !== 0) throw new Error("解包失败，请检查 unzip。");
      writeFileSync(join(bin, name), result.stdout, { mode: 0o755, flag: "wx" });
    }
    if (!installed(release, bin)) throw new Error("EasyTier 程序校验失败。");
    renameSync(bin, dir);
    return "安装完成，未启动组网";
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    dir: { type: "string" }, archive: { type: "string" }, status: { type: "boolean" },
    "dry-run": { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("bun run easytier:install [--dry-run] [--archive <zip>] [--dir <目录>]\nbun run easytier:status [--dir <目录>]");
    return;
  }
  const release = easyTierRelease(process.platform, process.arch);
  const dir = resolve(values.dir ?? join(homedir(), ".local/share/tele_bot/easytier", version));
  console.log(`EasyTier ${version} (${release.arch})  ${dir}`);
  if (values.status) {
    if (!existsSync(dir)) return console.log("未安装");
    if (!installed(release, dir)) throw new Error("程序不完整或校验失败。");
    return console.log("已安装，校验通过。这里只检查选装文件，不代表网络已连接。");
  }
  if (values["dry-run"]) return console.log(values.archive ?? release.url, release.sha256);
  console.log(await installEasyTier(release, dir, values.archive));
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "EasyTier 安装失败");
    process.exitCode = 1;
  });
}
