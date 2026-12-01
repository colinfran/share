import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_BATCH_BYTES,
  MAX_IMAGE_BYTES,
  MAX_BATCH_FILES,
  sniffImageType,
  validateImageBatch,
} from "./index.ts";

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? [...part].map((c) => c.charCodeAt(0)) : part,
    ),
  );

test("identifies supported images from their leading bytes", () => {
  assert.equal(sniffImageType(bytes([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageType(bytes("\x89PNG\r\n\x1a\n")), "image/png");
  assert.equal(sniffImageType(bytes("GIF89a")), "image/gif");
  assert.equal(sniffImageType(bytes("RIFF", [0, 0, 0, 0], "WEBP")), "image/webp");
  assert.equal(sniffImageType(bytes([0, 0, 0, 24], "ftypheic")), "image/heic");
  assert.equal(sniffImageType(bytes([0, 0, 0, 24], "ftypmif1")), "image/heif");
});

test("rejects bytes that are not a supported image", () => {
  assert.equal(sniffImageType(bytes("<svg xmlns=")), undefined);
  assert.equal(sniffImageType(bytes([0, 0, 0, 24], "ftypisom")), undefined);
  assert.equal(sniffImageType(new Uint8Array()), undefined);
});

test("accepts an image at the per-image limit", () => {
  assert.equal(
    validateImageBatch([{ size: MAX_IMAGE_BYTES, type: "image/jpeg" }]),
    undefined,
  );
});

test("rejects images and batches over their configured limits", () => {
  assert.match(
    validateImageBatch([{ size: MAX_IMAGE_BYTES + 1, type: "image/jpeg" }])!,
    /50 MiB/,
  );
  assert.match(
    validateImageBatch([
      { size: MAX_IMAGE_BYTES, type: "image/jpeg" },
      { size: MAX_IMAGE_BYTES, type: "image/png" },
      { size: 1, type: "image/gif" },
    ])!,
    /100 MiB/,
  );
  assert.match(
    validateImageBatch(
      Array.from({ length: MAX_BATCH_FILES + 1 }, () => ({
        size: 1,
        type: "image/jpeg",
      })),
    )!,
    /between 1 and 10/,
  );
});

test("rejects unsupported image types", () => {
  assert.match(
    validateImageBatch([{ size: 10, type: "image/svg+xml" as never }])!,
    /unsupported format/,
  );
  assert.match(validateImageBatch([null])!, /invalid metadata/);
});
