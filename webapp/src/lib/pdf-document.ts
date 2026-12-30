import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport, version } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

// Bun may send streamed responses without Content-Length. Use the authenticated
// open result so PDF.js can request ranges without first downloading a full GET.
class PreviewRanges extends PDFDataRangeTransport {
  private readonly controller = new AbortController();

  constructor(private readonly src: string, size: number, private readonly onError: (message: string) => void) {
    super(size, null);
  }

  override requestDataRange(begin: number, end: number) {
    const { signal } = this.controller;
    void fetch(this.src, {
      signal, credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Range: `bytes=${begin}-${end - 1}` },
    }).then(async response => {
      if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${begin}-${end - 1}/${this.length}`) {
        throw new Error("Invalid PDF range");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== end - begin) throw new Error("Incomplete PDF range");
      if (!signal.aborted) this.onDataRange(begin, bytes);
    }).catch(() => {
      if (signal.aborted) return;
      this.abort();
      this.onError("PDF 读取中断，文件可能已更改或预览已过期。请重新加载。");
    });
  }

  override abort() {
    this.controller.abort();
  }
}

export function loadPdf(src: string, size: number, onError: (message: string) => void) {
  const root = new URL(import.meta.env.DEV ? "/node_modules/pdfjs-dist/" : `/assets/pdfjs-${version}/`, location.origin);
  return getDocument({
    range: new PreviewRanges(src, size, onError),
    disableStream: true,
    disableAutoFetch: true,
    rangeChunkSize: 256 * 1024,
    cMapUrl: root.href + "cmaps/",
    standardFontDataUrl: root.href + "standard_fonts/",
    wasmUrl: root.href + "wasm/",
    iccUrl: root.href + "iccs/",
  });
}
