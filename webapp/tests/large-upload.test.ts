import { expect, test } from "bun:test";
import { uploadLargeFile } from "../src/lib/large-upload";

const file = new File(["payload"], "sample.txt");
const attachment = {
  id: "att_0123456789abcdef", kind: "file" as const, size: file.size,
  name: file.name, relPath: "sample.txt", mimeType: "text/plain",
};

test("lost acknowledgement: check the committed offset before sending another byte", async () => {
  let stored = 0;
  const calls: string[] = [];
  await uploadLargeFile(async (url) => {
    const op = url.split("/").pop()!.split("?")[0];
    calls.push(op);
    if (op === "begin") return { offset: stored };
    if (op === "finish") return { offset: stored, attachment };
    if (stored) return { offset: stored };
    stored = file.size;
    throw Object.assign(new Error("tunnel dropped"), { status: 502 });
  }, "s", file);
  expect(calls).toEqual(["begin", "part", "begin", "finish"]);
});

test("lost finish response recovers the stored receipt without publishing twice", async () => {
  let committed = false;
  let finishes = 0;
  const result = await uploadLargeFile(async (path) => {
    if (path.endsWith("/finish")) {
      finishes++;
      if (!committed) {
        committed = true;
        throw new TypeError("offline");
      }
    }
    return committed ? { offset: file.size, attachment } : { offset: file.size };
  }, "s", file);
  expect(result.attachment.id).toBe(attachment.id);
  expect(finishes).toBe(1);
});

test("authorization errors are never replayed", async () => {
  let calls = 0;
  await expect(uploadLargeFile(async () => {
    calls++;
    throw Object.assign(new Error("denied"), { status: 403 });
  }, "s", file)).rejects.toThrow("denied");
  expect(calls).toBe(1);
});
