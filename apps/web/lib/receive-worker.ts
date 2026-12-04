// Writes received files to the origin private file system (OPFS) off the main
// thread, hashing them as they arrive, so a file of any size never has to fit
// in memory. Synchronous access handles exist only in workers, and are the one
// OPFS write API that every current browser, Safari included, supports.
//
// Each tab writes into its own folder, incoming/<tabId>, and holds a Web Lock
// named after it while it is open. A tab starting up deletes the folders whose
// lock nobody holds: those tabs have closed.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { WorkerReply, WorkerRequest } from "./incoming";

/** Worker-only OPFS API, which lib.dom does not declare. */
type SyncAccessHandle = {
  write(buffer: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
};
type SyncFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
};
type ListableDirectory = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerReply): void;
};

let folder: FileSystemDirectoryHandle | undefined;
let current:
  | {
      name: string;
      access: SyncAccessHandle;
      hash: ReturnType<typeof sha256.create>;
      written: number;
    }
  | undefined;
/** A file whose write failed, kept until the page discards it. */
let failedName: string | undefined;

const lockName = (tabId: string) => `share-incoming:${tabId}`;

async function init(tabId: string) {
  const root = await navigator.storage.getDirectory();
  const incoming = await root.getDirectoryHandle("incoming", { create: true });
  if (navigator.locks) {
    // Hold this tab's lock for as long as the worker lives.
    await new Promise<void>((granted) => {
      void navigator.locks.request(lockName(tabId), () => {
        granted();
        return new Promise<never>(() => undefined);
      });
    });
    const held = new Set(
      ((await navigator.locks.query()).held ?? []).map((lock) => lock.name),
    );
    const stale: string[] = [];
    for await (const name of (incoming as ListableDirectory).keys()) {
      if (!held.has(lockName(name))) stale.push(name);
    }
    for (const name of stale) {
      await incoming.removeEntry(name, { recursive: true }).catch(() => undefined);
    }
  }
  folder = await incoming.getDirectoryHandle(tabId, { create: true });
  // Some browsers (private windows, older Safari) refuse sync access handles.
  const probe = (await folder.getFileHandle(".probe", { create: true })) as SyncFileHandle;
  (await probe.createSyncAccessHandle()).close();
  await folder.removeEntry(".probe");
}

function closeCurrent() {
  const file = current;
  current = undefined;
  try {
    file?.access.close();
  } catch {
    // Already closed.
  }
  return file;
}

async function handle(request: WorkerRequest) {
  switch (request.op) {
    case "init":
      try {
        await init(request.tabId);
        scope.postMessage({ op: "ready", ok: true });
      } catch {
        scope.postMessage({ op: "ready", ok: false });
      }
      return;
    case "open": {
      closeCurrent();
      const handle = (await folder!.getFileHandle(request.name, {
        create: true,
      })) as SyncFileHandle;
      current = {
        name: request.name,
        access: await handle.createSyncAccessHandle(),
        hash: sha256.create(),
        written: 0,
      };
      return;
    }
    case "write": {
      // A failed file is discarded by the page; drop what was already queued.
      if (!current) return;
      const bytes = new Uint8Array(request.chunk);
      for (let offset = 0; offset < bytes.length; ) {
        const written = current.access.write(bytes.subarray(offset), {
          at: current.written + offset,
        });
        if (written <= 0) throw new Error("Could not write the file to this device.");
        offset += written;
      }
      current.hash.update(bytes);
      current.written += bytes.length;
      scope.postMessage({ op: "written", bytes: current.written });
      return;
    }
    case "close": {
      if (!current) throw new Error("No file is being received.");
      current.access.flush();
      const file = closeCurrent()!;
      scope.postMessage({ op: "closed", sha256: bytesToHex(file.hash.digest()) });
      return;
    }
    case "discard": {
      const name = closeCurrent()?.name ?? failedName;
      failedName = undefined;
      if (name) await folder?.removeEntry(name).catch(() => undefined);
      return;
    }
    case "clear": {
      if (!folder) return;
      const names: string[] = [];
      for await (const name of (folder as ListableDirectory).keys()) {
        if (name !== current?.name) names.push(name);
      }
      for (const name of names) {
        await folder.removeEntry(name, { recursive: true }).catch(() => undefined);
      }
      return;
    }
  }
}

let queue = Promise.resolve();
scope.onmessage = (event) => {
  const request = event.data;
  queue = queue
    .then(() => handle(request))
    .catch((error: unknown) => {
      // Stop writing the file that failed; the page discards it.
      failedName = closeCurrent()?.name ?? failedName;
      const full = error instanceof DOMException && error.name === "QuotaExceededError";
      scope.postMessage({
        op: "error",
        message: full
          ? "This device ran out of storage space."
          : error instanceof Error
            ? error.message
            : "Could not save the file on this device.",
      });
    });
};
