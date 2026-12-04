import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Messages to and from receive-worker.ts. */
export type WorkerRequest =
  | { op: "init"; tabId: string }
  | { op: "open"; name: string }
  | { op: "write"; chunk: ArrayBuffer }
  | { op: "close" }
  | { op: "discard" }
  | { op: "clear" };
export type WorkerReply =
  | { op: "ready"; ok: boolean }
  | { op: "written"; bytes: number }
  | { op: "closed"; sha256: string }
  | { op: "error"; message: string };

/** Where one received item goes while it arrives. */
export type Sink = {
  /** Takes ownership of the chunk. */
  write(chunk: ArrayBuffer): void;
  /** Resolves once every byte is stored, with the bytes' SHA-256. */
  finish(): Promise<{ blob: Blob; sha256: string }>;
  /** Throws the item away after a failed or cancelled transfer. */
  discard(): void;
};

type Progress = (storedBytes: number) => void;

/** Without OPFS (a private window, say) received files are held in memory, so
 * one transfer is capped at this size. */
export const MEMORY_LIMIT_BYTES = 1024 ** 3;

/** Keeps the item in page memory; used for text, and for files when OPFS is missing. */
export function memorySink(onStored: Progress): Sink {
  const parts: ArrayBuffer[] = [];
  const hash = sha256.create();
  let stored = 0;
  return {
    write(chunk) {
      parts.push(chunk);
      hash.update(new Uint8Array(chunk));
      stored += chunk.byteLength;
      onStored(stored);
    },
    async finish() {
      return { blob: new Blob(parts), sha256: bytesToHex(hash.digest()) };
    },
    discard() {
      parts.length = 0;
    },
  };
}

export type FileStore = {
  /** Files are written to disk, so their size is limited only by free space. */
  onDisk: boolean;
  /** One item at a time. */
  open(onStored: Progress, onError: (error: Error) => void): Sink;
  /** Bytes this site may still store, when the browser says. */
  freeBytes(): Promise<number | undefined>;
  /** Deletes every received file except one still arriving. */
  clear(): void;
};

let storePromise: Promise<FileStore> | undefined;

/** Deletes received files, if this tab has received any. */
export function clearReceivedFiles() {
  void storePromise?.then((store) => store.clear());
}

/** This tab's store for received files, started on first use. */
export function getFileStore() {
  storePromise ??= startDiskStore().then((store) => store ?? memoryStore());
  return storePromise;
}

function memoryStore(): FileStore {
  return {
    onDisk: false,
    open: (onStored) => memorySink(onStored),
    freeBytes: async () => undefined,
    clear: () => undefined,
  };
}

async function freeBytes() {
  try {
    const { quota, usage } = await navigator.storage.estimate();
    return quota === undefined ? undefined : Math.max(0, quota - (usage ?? 0));
  } catch {
    return undefined;
  }
}

function startDiskStore(): Promise<FileStore | undefined> {
  if (typeof Worker === "undefined" || !navigator.storage?.getDirectory) {
    return Promise.resolve(undefined);
  }
  const tabId = crypto.randomUUID();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./receive-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return Promise.resolve(undefined);
  }
  const post = (request: WorkerRequest, transfer: Transferable[] = []) =>
    worker.postMessage(request, transfer);

  /** The item being written, which every worker reply is about. */
  let active:
    | {
        onStored: Progress;
        fail(error: Error): void;
        closed?: { resolve(sha256: string): void; reject(error: Error): void };
      }
    | undefined;

  const ready = new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), 5_000);
    worker.onerror = () => {
      window.clearTimeout(timer);
      resolve(false);
      active?.fail(new Error("Could not save the file on this device."));
    };
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const reply = event.data;
      if (reply.op === "ready") {
        window.clearTimeout(timer);
        resolve(reply.ok);
      } else if (reply.op === "written") {
        active?.onStored(reply.bytes);
      } else if (reply.op === "closed") {
        active?.closed?.resolve(reply.sha256);
      } else if (reply.op === "error") {
        active?.fail(new Error(reply.message));
      }
    };
    post({ op: "init", tabId });
  });

  return ready.then((ok) => {
    if (!ok) {
      worker.terminate();
      return undefined;
    }
    const store: FileStore = {
      onDisk: true,
      freeBytes,
      clear: () => post({ op: "clear" }),
      open(onStored, onError) {
        const name = crypto.randomUUID();
        let failure: Error | undefined;
        const item: NonNullable<typeof active> = {
          onStored,
          fail(error) {
            if (failure) return;
            failure = error;
            if (item.closed) item.closed.reject(error);
            else onError(error);
          },
        };
        active = item;
        post({ op: "open", name });
        return {
          write(chunk) {
            if (!failure) post({ op: "write", chunk }, [chunk]);
          },
          async finish() {
            if (failure) throw failure;
            const sha256 = await new Promise<string>((resolve, reject) => {
              item.closed = { resolve, reject };
              post({ op: "close" });
            });
            if (active === item) active = undefined;
            const root = await navigator.storage.getDirectory();
            const incoming = await root.getDirectoryHandle("incoming");
            const folder = await incoming.getDirectoryHandle(tabId);
            const blob = await (await folder.getFileHandle(name)).getFile();
            return { blob, sha256 };
          },
          discard() {
            if (active === item) active = undefined;
            item.closed?.reject(new Error("The file was discarded."));
            post({ op: "discard" });
          },
        };
      },
    };
    return store;
  });
}
