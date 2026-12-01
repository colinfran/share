export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_BATCH_BYTES = 100 * 1024 * 1024;
export const MAX_BATCH_FILES = 10;
export const CHUNK_BYTES = 32 * 1024;
/** The sender pauses when this much data is queued on the data channel. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;
export const SHA256_HEX = /^[a-f0-9]{64}$/;

export const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

/** Formats every current browser can display; HEIC/HEIF is offered as a download. */
export const PREVIEWABLE_TYPES: readonly ImageType[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

export interface OfferedImage {
  size: number;
  type: ImageType;
}

/** Messages on the WebRTC data channel. Image bytes travel as binary messages
 * between a file-start and its file-end. */
export type DataChannelMessage =
  | { type: "file-start"; index: number; size: number; mime: ImageType; sha256: string }
  | { type: "file-end" }
  | { type: "file-ack"; index: number }
  | { type: "batch-end" };

/** Identifies an image from its leading bytes (at least 12 are needed). The
 * declared type is never trusted: both sender and receiver use this. */
export function sniffImageType(bytes: Uint8Array): ImageType | undefined {
  const ascii = (start: number, length: number) =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (ascii(4, 4) === "ftyp") {
    const brand = ascii(8, 4);
    if (["heic", "heix", "hevc", "hevx"].includes(brand)) return "image/heic";
    if (["mif1", "msf1"].includes(brand)) return "image/heif";
  }
  return undefined;
}

export function validateImageBatch(files: readonly unknown[]): string | undefined {
  if (files.length === 0 || files.length > MAX_BATCH_FILES) {
    return `Choose between 1 and ${MAX_BATCH_FILES} images.`;
  }

  let total = 0;
  for (const [index, value] of files.entries()) {
    if (typeof value !== "object" || value === null) {
      return `Image ${index + 1} has invalid metadata.`;
    }
    const file = value as Partial<OfferedImage>;
    if (typeof file.type !== "string" || !IMAGE_TYPES.includes(file.type as ImageType)) {
      return `Image ${index + 1} has an unsupported format.`;
    }
    if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0) {
      return `Image ${index + 1} is empty or has an invalid size.`;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      return `Image ${index + 1} exceeds the 50 MiB per-image limit.`;
    }
    total += file.size;
  }

  if (total > MAX_BATCH_BYTES) {
    return "The selected images exceed the 100 MiB batch limit.";
  }
}
