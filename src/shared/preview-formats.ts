// Only these passive formats may use the native byte-range endpoint.
// Images and documents with executable content keep their own preview policies.
const formats = [
  { extension: "mp4", kind: "video", mime: "video/mp4" },
  { extension: "webm", kind: "video", mime: "video/webm" },
  { extension: "mov", kind: "video", mime: "video/quicktime" },
  { extension: "mp3", kind: "audio", mime: "audio/mpeg" },
  { extension: "m4a", kind: "audio", mime: "audio/mp4" },
  { extension: "wav", kind: "audio", mime: "audio/wav" },
  { extension: "ogg", kind: "audio", mime: "audio/ogg" },
  { extension: "pdf", kind: "pdf", mime: "application/pdf" },
] as const;

export type StreamFormat = typeof formats[number];

export function streamFormat(path: string) {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  return formats.find(format => format.extension === ext);
}
