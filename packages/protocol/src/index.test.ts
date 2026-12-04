import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_BATCH_ITEMS,
  MAX_TEXT_BYTES,
  cleanFileName,
  cleanMimeType,
  isTextOnly,
  validateOffer,
} from "./index.ts";

test("accepts files of any size, including empty ones", () => {
  assert.equal(
    validateOffer([
      { kind: "file", size: 0 },
      { kind: "file", size: 50 * 1024 ** 3 },
    ]),
    undefined,
  );
});

test("accepts text up to its limit, on its own", () => {
  assert.equal(validateOffer([{ kind: "text", size: MAX_TEXT_BYTES }]), undefined);
  assert.match(validateOffer([{ kind: "text", size: MAX_TEXT_BYTES + 1 }])!, /1 MiB/);
  assert.match(validateOffer([{ kind: "text", size: 0 }])!, /empty/);
  assert.match(
    validateOffer([
      { kind: "text", size: 5 },
      { kind: "file", size: 5 },
    ])!,
    /on its own/,
  );
});

test("rejects batches that are empty or have too many files", () => {
  assert.match(validateOffer([])!, /between 1 and 100/);
  assert.match(
    validateOffer(Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({ kind: "file", size: 1 })))!,
    /between 1 and 100/,
  );
});

test("rejects malformed items", () => {
  assert.match(validateOffer([null])!, /invalid metadata/);
  assert.match(validateOffer([{ kind: "folder", size: 1 }])!, /neither a file nor text/);
  assert.match(validateOffer([{ kind: "file", size: -1 }])!, /invalid size/);
  assert.match(validateOffer([{ kind: "file", size: 1.5 }])!, /invalid size/);
  assert.match(
    validateOffer([
      { kind: "file", size: Number.MAX_SAFE_INTEGER },
      { kind: "file", size: Number.MAX_SAFE_INTEGER },
    ])!,
    /too large/,
  );
});

test("recognizes a text-only transfer", () => {
  assert.equal(isTextOnly([{ kind: "text", size: 3 }]), true);
  assert.equal(isTextOnly([{ kind: "file", size: 3 }]), false);
});

test("cleans file names", () => {
  assert.equal(cleanFileName("report.pdf"), "report.pdf");
  assert.equal(cleanFileName("../../etc/passwd"), "passwd");
  assert.equal(cleanFileName("C:\\Users\\me\\notes.txt"), "notes.txt");
  assert.equal(cleanFileName("bad\u0000na\nme.txt"), "badname.txt");
  assert.equal(cleanFileName("  "), "file");
  assert.equal(cleanFileName(".."), "file");
  assert.equal(cleanFileName(42), "file");
  assert.equal(cleanFileName("a".repeat(400)).length, 255);
});

test("keeps only well-formed MIME types", () => {
  assert.equal(cleanMimeType("video/MP4"), "video/mp4");
  assert.equal(cleanMimeType("application/vnd.ms-excel"), "application/vnd.ms-excel");
  assert.equal(cleanMimeType("text/html; charset=utf-8"), "");
  assert.equal(cleanMimeType(""), "");
  assert.equal(cleanMimeType(undefined), "");
});
