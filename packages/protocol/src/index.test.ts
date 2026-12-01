import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_BATCH_BYTES,
  MAX_IMAGE_BYTES,
  MAX_BATCH_FILES,
  validateImageBatch,
} from "./index.ts";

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
