/** A batch holds up to this many files, or a single piece of text. */
export const MAX_BATCH_ITEMS = 100;
/** Text is kept in page memory and shown in full, so it has a cap. Files have
 * none: the receiver writes them to disk as they arrive. */
export const MAX_TEXT_BYTES = 1024 * 1024;
/** Bytes per binary data channel message. */
export const CHUNK_BYTES = 64 * 1024;
/** The sender pauses when this much data is queued on the data channel. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** The sender stays at most this far ahead of what the receiver has stored,
 * so a slow disk on the receiving side never piles data up in its memory. */
export const MAX_UNSTORED_BYTES = 16 * 1024 * 1024;
/** The receiver reports what it has stored at least this often. */
export const STORED_REPORT_BYTES = 1024 * 1024;
export const MAX_NAME_LENGTH = 255;
export const SHA256_HEX = /^[a-f0-9]{64}$/;

export type ItemKind = "file" | "text";

/** What a transfer request announces through the signaling server: only kinds
 * and sizes. File names and types travel over the peer-to-peer channel. */
export interface OfferedItem {
  kind: ItemKind;
  size: number;
}

/** Messages on the WebRTC data channel. An item's bytes travel as binary
 * messages between its item-start and item-end. */
export type DataChannelMessage =
  | {
      type: "item-start";
      index: number;
      kind: ItemKind;
      size: number;
      /** Files only. */
      name?: string;
      mime?: string;
    }
  | { type: "item-end"; sha256: string }
  /** Receiver to sender: the item arrived whole and matched its checksum. */
  | { type: "item-ack"; index: number }
  /** Receiver to sender: bytes of the batch written so far. */
  | { type: "stored"; bytes: number }
  | { type: "batch-end" };

/** A transfer that is a single piece of text. The receiver accepts these without
 * asking: they are small, and every device belongs to the same account. */
export function isTextOnly(items: readonly OfferedItem[]) {
  return items.length === 1 && items[0]!.kind === "text";
}

export function validateOffer(items: readonly unknown[]): string | undefined {
  if (items.length === 0 || items.length > MAX_BATCH_ITEMS) {
    return `Choose between 1 and ${MAX_BATCH_ITEMS} files.`;
  }

  let total = 0;
  for (const [index, value] of items.entries()) {
    if (typeof value !== "object" || value === null) {
      return `Item ${index + 1} has invalid metadata.`;
    }
    const item = value as Partial<OfferedItem>;
    if (item.kind !== "file" && item.kind !== "text") {
      return `Item ${index + 1} is neither a file nor text.`;
    }
    if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0) {
      return `Item ${index + 1} has an invalid size.`;
    }
    if (item.kind === "text") {
      if (items.length !== 1) return "Text is sent on its own, without files.";
      if (item.size === 0) return "The text is empty.";
      if (item.size > MAX_TEXT_BYTES) return "The text is longer than 1 MiB.";
    }
    total += item.size;
  }

  if (!Number.isSafeInteger(total)) {
    return "The files are too large to send together.";
  }
}

/** A file name safe to show and to save under: no folders, no control characters. */
export function cleanFileName(name: unknown): string {
  if (typeof name !== "string") return "file";
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = Array.from(base.replace(/[\u0000-\u001f\u007f]/g, "").trim())
    .slice(0, MAX_NAME_LENGTH)
    .join("");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "file" : cleaned;
}

/** A MIME type such as "video/mp4", or "" when the value isn't one. */
export function cleanMimeType(type: unknown): string {
  if (typeof type !== "string" || type.length > 127) return "";
  const token = "[a-z0-9][a-z0-9!#$&^_.+-]*";
  return new RegExp(`^${token}/${token}$`, "i").test(type) ? type.toLowerCase() : "";
}
