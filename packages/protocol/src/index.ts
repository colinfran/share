export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_BATCH_BYTES = 100 * 1024 * 1024;
export const MAX_BATCH_FILES = 10;
export const CHUNK_BYTES = 32 * 1024;

export const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

export interface ImageManifest {
  index: number;
  size: number;
  type: ImageType;
  sha256: string;
}

export interface OfferedImage {
  size: number;
  type: ImageType;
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
