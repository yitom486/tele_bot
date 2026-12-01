export const COMPRESS_THRESHOLD_BYTES = 140 * 1024;
export const MAX_IMAGE_DIMENSION = 1600;
export const MAX_SAFE_CANVAS_DIMENSION = 4096;
export const MAX_COMPRESS_ASPECT_RATIO = 3.2;

export interface ImageCompressionPlan {
  shouldCompress: boolean;
  width: number;
  height: number;
  reason: "already_compact" | "skip_extreme_aspect_or_size" | "compress";
}

/**
 * Decides whether a raster image should be canvas-reencoded to JPEG on the client.
 * Tall rolling screenshots (aspect ratio > 3.2 or dimension > 4096) are skipped to avoid
 * crushing width to unreadable slivers or hitting mobile WebView GPU canvas texture limits
 * (which silently produce blank white JPEGs).
 */
export function planImageCompression(params: {
  width: number;
  height: number;
  sizeBytes: number;
}): ImageCompressionPlan {
  const { width, height, sizeBytes } = params;
  const maxDim = Math.max(width, height);
  const minDim = Math.max(1, Math.min(width, height));
  const aspectRatio = maxDim / minDim;

  if (aspectRatio > MAX_COMPRESS_ASPECT_RATIO || maxDim > MAX_SAFE_CANVAS_DIMENSION) {
    return {
      shouldCompress: false,
      width,
      height,
      reason: "skip_extreme_aspect_or_size",
    };
  }

  if (sizeBytes < COMPRESS_THRESHOLD_BYTES && maxDim <= MAX_IMAGE_DIMENSION) {
    return {
      shouldCompress: false,
      width,
      height,
      reason: "already_compact",
    };
  }

  const scale = maxDim > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / maxDim : 1;
  return {
    shouldCompress: true,
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    reason: "compress",
  };
}

export function isTransientUploadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /HTTP (502|503|504|408)|网络异常|上传超时|timeout|network/i.test(msg);
}
