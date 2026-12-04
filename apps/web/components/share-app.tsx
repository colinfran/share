"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  ClipboardPasteIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileArchiveIcon,
  FileIcon,
  FileImageIcon,
  FileMusicIcon,
  FilePlusIcon,
  FilesIcon,
  FileTextIcon,
  FileVideoCameraIcon,
  InfoIcon,
  LaptopIcon,
  LockKeyholeIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  PlusIcon,
  SendIcon,
  ShieldAlertIcon,
  SmartphoneIcon,
  TabletIcon,
  Trash2Icon,
  TypeIcon,
  XIcon,
} from "lucide-react";
import {
  CHUNK_BYTES,
  MAX_BATCH_ITEMS,
  MAX_BUFFERED_BYTES,
  MAX_TEXT_BYTES,
  MAX_UNSTORED_BYTES,
  SHA256_HEX,
  STORED_REPORT_BYTES,
  cleanFileName,
  cleanMimeType,
  isTextOnly,
  validateOffer,
  type DataChannelMessage,
  type ItemKind,
  type OfferedItem,
} from "@share/protocol";
import { AppLogo } from "@/components/app-logo";
import { CenteredPage } from "@/components/centered-page";
import { SignIn } from "@/components/sign-in";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { authClient } from "@/lib/auth-client";
import { deviceKind, deviceLabel } from "@/lib/device";
import {
  MEMORY_LIMIT_BYTES,
  clearReceivedFiles,
  getFileStore,
  memorySink,
  type Sink,
} from "@/lib/incoming";
import { cn } from "@/lib/utils";

type DeviceStatus = "ready" | "busy" | "away";
type Device = { clientId: string; label: string; status: DeviceStatus };
type Mode = "files" | "text";
type SelectedFile = { id: string; file: File };
/** One thing being sent. */
type Outgoing = { kind: "file"; file: File } | { kind: "text"; bytes: Uint8Array<ArrayBuffer> };
type Incoming = { transferId: string; fromLabel: string; items: OfferedItem[]; bytes: number };
type SendTransfer = {
  id: string;
  direction: "send";
  peerLabel: string;
  items: Outgoing[];
  /** The server accepted the request and forwarded it to the receiver. */
  requested: boolean;
  /** Everything was sent and acknowledged; the channel may now close. */
  finished?: boolean;
};
type ReceiveTransfer = {
  id: string;
  direction: "receive";
  peerLabel: string;
  items: OfferedItem[];
  bytes: number;
  /** Everything arrived and was checked; the channel may now close. */
  finished?: boolean;
};
/** The one transfer this tab is part of, if any. */
type Transfer = SendTransfer | ReceiveTransfer;
type ReceivedText = { id: string; kind: "text"; from: string; text: string };
type ReceivedFile = {
  id: string;
  kind: "file";
  from: string;
  /** Named and typed as sent; on disk unless this browser lacks OPFS. */
  file: File;
  /** Typed application/octet-stream, so following it can only download. */
  downloadUrl: string;
  /** Set for raster images. */
  previewUrl?: string;
};
type ReceivedItem = ReceivedText | ReceivedFile;
/** What the transfer card shows while a transfer is under way. */
type Active = { direction: "send" | "receive"; peerLabel: string; what: string };
/** How the last transfer ended, shown until dismissed or the next one starts. */
type Outcome = { tone: "success" | "info"; title: string; description?: string };
/** The item being received. */
type CurrentItem = {
  index: number;
  kind: ItemKind;
  size: number;
  name: string;
  mime: string;
  received: number;
  sink: Sink;
};
type Waiter = { resolve: () => void; reject: (reason: Error) => void };

const DEVICE_STATUS_TEXT: Record<DeviceStatus, string> = {
  ready: "Ready to receive",
  busy: "Busy with another transfer",
  away: "In the background. Open Share there to send to it.",
};

const DEVICE_STATUS_DOT: Record<DeviceStatus, string> = {
  ready: "bg-primary",
  busy: "bg-amber-500",
  away: "bg-muted-foreground/40",
};

const CANCEL_REASONS: Record<string, string> = {
  rejected: "The other device declined.",
  accept_timeout: "The request expired before it was accepted.",
  peer_disconnected: "The other device disconnected.",
  cancelled: "The transfer was cancelled.",
};

/** How long two devices get to find a route to each other before giving up. */
const CONNECT_TIMEOUT_MS = 25_000;
const CONNECT_FAILED =
  "Couldn't connect to the other device. Devices on the same Wi-Fi usually connect directly; across networks (like a phone on cellular) the relay server has to be reachable from the internet.";
/** The sender reads files from disk in blocks of this size. */
const READ_BYTES = 1024 * 1024;
/** Raster formats shown as thumbnails. SVG is left out on purpose: opened on
 * its own, an SVG blob URL would run the file's scripts on this site. */
const PREVIEW_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/heic",
  "image/heif",
]);

const encoder = new TextEncoder();

/** Thrown to unwind a send or receive after the transfer ended; never shown. */
class TransferEnded extends Error {}

function bytesLabel(bytes: number) {
  if (bytes < 1024 * 1024) {
    return `${bytes === 0 ? 0 : Math.max(1, Math.round(bytes / 1024))} KiB`;
  }
  const [value, unit] =
    bytes < 1024 ** 3 ? [bytes / 1024 ** 2, "MiB"] : [bytes / 1024 ** 3, "GiB"];
  const shown = value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1);
  return `${shown} ${unit}`;
}

/** "3 files", or "text" for a transfer that is a piece of text. */
function whatLabel(items: readonly { kind: ItemKind }[]) {
  if (items.length === 1 && items[0]!.kind === "text") return "text";
  return `${items.length} file${items.length === 1 ? "" : "s"}`;
}

function sizeOf(item: Outgoing) {
  return item.kind === "file" ? item.file.size : item.bytes.byteLength;
}

/** The URL, when the whole text is one web link. */
function singleLink(text: string) {
  const trimmed = text.trim();
  if (/\s/.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** iPhone and iPad save through the share sheet ("Save Image", "Save to Files"):
 * a download from the home-screen app has nowhere to go. */
function prefersShareSheet() {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

async function readBlock(file: File, start: number, end: number) {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.slice(start, end).arrayBuffer();
  } catch {
    throw new Error(`${file.name} couldn't be read. It may have been moved or changed.`);
  }
  if (buffer.byteLength !== end - start) {
    throw new Error(`${file.name} changed after it was chosen.`);
  }
  return new Uint8Array(buffer);
}

/** Resolves once the channel's send buffer drains below its low threshold. */
function drained(channel: RTCDataChannel) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      channel.removeEventListener("bufferedamountlow", onLow);
      channel.removeEventListener("close", onClose);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("The connection closed while sending."));
    };
    channel.addEventListener("bufferedamountlow", onLow);
    channel.addEventListener("close", onClose);
  });
}

/** Why this device can't take a transfer of this size, if it can't. */
async function storageProblem(bytes: number) {
  const store = await getFileStore();
  if (!store.onDisk) {
    return bytes > MEMORY_LIMIT_BYTES
      ? `This browser can't save files to disk here (in a private window, for example), so it can receive at most ${bytesLabel(MEMORY_LIMIT_BYTES)} at a time.`
      : undefined;
  }
  const free = await store.freeBytes();
  if (free !== undefined && bytes > free) {
    return `Not enough space on this device: the files need ${bytesLabel(bytes)} and ${bytesLabel(free)} is available.`;
  }
}

export default function ShareApp() {
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  // While signed out, better-auth marks the session pending again every time
  // it re-checks it, which it does whenever the app returns to the foreground
  // (say, from Mail with a sign-in code). Only the first check may show the
  // loading screen: replacing the sign-in form would lose the code step.
  const [sessionChecked, setSessionChecked] = useState(false);
  if (!sessionChecked && !session.isPending) setSessionChecked(true);

  const [error, setError] = useState("");
  /** What the current transfer is doing, in words. */
  const [status, setStatus] = useState("");
  /** Percent of the current transfer's bytes stored on the receiver. */
  const [progress, setProgress] = useState<number>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [connected, setConnected] = useState(false);
  const [selfLabel, setSelfLabel] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [mode, setMode] = useState<Mode>("files");
  const [selected, setSelected] = useState<SelectedFile[]>([]);
  const [text, setText] = useState("");
  const [incoming, setIncoming] = useState<Incoming>();
  const [active, setActive] = useState<Active>();
  const [received, setReceived] = useState<ReceivedItem[]>([]);
  const [dragging, setDragging] = useState(false);

  const socketRef = useRef<WebSocket | undefined>(undefined);
  const peerRef = useRef<RTCPeerConnection | undefined>(undefined);
  const channelRef = useRef<RTCDataChannel | undefined>(undefined);
  const transferRef = useRef<Transfer | undefined>(undefined);
  const iceQueueRef = useRef<RTCIceCandidateInit[]>([]);
  const dataQueueRef = useRef(Promise.resolve());
  // Receiving.
  const currentItemRef = useRef<CurrentItem | undefined>(undefined);
  /** Items of this batch that arrived and checked out. */
  const receivedCountRef = useRef(0);
  /** Bytes of this batch's finished items. */
  const storedBaseRef = useRef(0);
  const lastReportRef = useRef({ bytes: 0, at: 0 });
  const urlsRef = useRef<string[]>([]);
  // Sending.
  /** Bytes of this batch the receiver reports as stored. */
  const storedRef = useRef(0);
  const storedWaiterRef = useRef<Waiter | undefined>(undefined);
  const ackRef = useRef<(Waiter & { index: number }) | undefined>(undefined);

  const signalingHTTPOrigin =
    process.env.NEXT_PUBLIC_SIGNALING_HTTP_URL ??
    (typeof window === "undefined" ? "" : window.location.origin);

  const send = useCallback((message: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }, []);

  const disposePeer = useCallback(() => {
    channelRef.current?.close();
    peerRef.current?.close();
    channelRef.current = undefined;
    peerRef.current = undefined;
    currentItemRef.current?.sink.discard();
    currentItemRef.current = undefined;
    iceQueueRef.current = [];
    // A message still being handled may wait forever on a discarded file.
    dataQueueRef.current = Promise.resolve();
    ackRef.current?.reject(new TransferEnded());
    ackRef.current = undefined;
    storedWaiterRef.current?.reject(new TransferEnded());
    storedWaiterRef.current = undefined;
  }, []);

  /** Forgets the current transfer on this side. */
  const endTransfer = useCallback(
    (result?: Outcome) => {
      transferRef.current = undefined;
      disposePeer();
      setIncoming(undefined);
      setActive(undefined);
      setStatus("");
      setProgress(undefined);
      setOutcome(result);
    },
    [disposePeer],
  );

  /** Stops the transfer after a local failure and tells the other side. */
  const failTransfer = useCallback(
    (transferId: string, reason: unknown) => {
      if (reason instanceof TransferEnded || transferRef.current?.id !== transferId) {
        return;
      }
      setError(reason instanceof Error ? reason.message : "The transfer failed.");
      send({ type: "transfer.cancel", transferId });
      endTransfer();
    },
    [endTransfer, send],
  );

  const showProgress = useCallback(
    (direction: "send" | "receive", done: number, total: number) => {
      setStatus(
        `${direction === "send" ? "Sending" : "Receiving"} ${bytesLabel(done)} of ${bytesLabel(total)}… Keep this page open.`,
      );
      setProgress(total > 0 ? Math.min(100, (done / total) * 100) : undefined);
    },
    [],
  );

  /** A channel that closes before the transfer finished means it failed. */
  const watchClose = useCallback(
    (transferId: string, channel: RTCDataChannel) => {
      channel.onclose = () => {
        const transfer = transferRef.current;
        if (transfer?.id === transferId && !transfer.finished) {
          failTransfer(
            transferId,
            new Error("The connection closed before the transfer finished."),
          );
        }
      };
    },
    [failTransfer],
  );

  const flushIce = useCallback(async (peer: RTCPeerConnection) => {
    const queued = iceQueueRef.current;
    iceQueueRef.current = [];
    for (const candidate of queued) await peer.addIceCandidate(candidate);
  }, []);

  const createPeer = useCallback(
    async (transferId: string) => {
      const response = await fetch(new URL("/api/ice-config", signalingHTTPOrigin), {
        method: "POST",
        cache: "no-store",
        credentials: "include",
      });
      if (!response.ok) throw new Error("Could not get connection settings.");
      const iceServers = (await response.json()) as RTCIceServer[];
      if (transferRef.current?.id !== transferId) throw new TransferEnded();

      const peer = new RTCPeerConnection({ iceServers });
      peerRef.current = peer;
      peer.onicecandidate = (event) => {
        if (event.candidate) {
          send({ type: "rtc.ice", transferId, candidate: event.candidate.toJSON() });
        }
      };
      const connected = () =>
        peer.connectionState === "connected" ||
        peer.iceConnectionState === "connected" ||
        peer.iceConnectionState === "completed";
      // Some browsers sit in "checking" for a long time instead of failing.
      window.setTimeout(() => {
        if (!connected()) failTransfer(transferId, new Error(CONNECT_FAILED));
      }, CONNECT_TIMEOUT_MS);
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed") {
          failTransfer(transferId, new Error(CONNECT_FAILED));
        }
      };
      return peer;
    },
    [failTransfer, send, signalingHTTPOrigin],
  );

  // ---- Receiving -----------------------------------------------------------

  /** Tells the sender how much is stored (it waits when too far ahead) and
   * updates this side's progress, both throttled. */
  const reportStored = useCallback(
    (transfer: ReceiveTransfer, bytes: number) => {
      if (transferRef.current !== transfer) return;
      const last = lastReportRef.current;
      const done = bytes >= transfer.bytes;
      const channel = channelRef.current;
      if ((done || bytes - last.bytes >= STORED_REPORT_BYTES) && channel?.readyState === "open") {
        last.bytes = bytes;
        channel.send(JSON.stringify({ type: "stored", bytes } satisfies DataChannelMessage));
      }
      const now = performance.now();
      if (done || now - last.at >= 250) {
        last.at = now;
        showProgress("receive", bytes, transfer.bytes);
      }
    },
    [showProgress],
  );

  const handleData = useCallback(
    async (data: string | ArrayBuffer) => {
      const transfer = transferRef.current;
      if (transfer?.direction !== "receive") throw new TransferEnded();

      if (typeof data !== "string") {
        const current = currentItemRef.current;
        if (!current) throw new Error("Received data before the item it belongs to.");
        current.received += data.byteLength;
        if (current.received > current.size) {
          throw new Error("Received more data than the sender announced.");
        }
        current.sink.write(data);
        return;
      }

      const message = JSON.parse(data) as Record<string, unknown>;
      if (message.type === "item-start") {
        const index = receivedCountRef.current;
        const expected = transfer.items[index];
        if (
          !expected ||
          currentItemRef.current ||
          message.index !== index ||
          message.kind !== expected.kind ||
          message.size !== expected.size
        ) {
          throw new Error("What arrived doesn't match the accepted request.");
        }
        const base = storedBaseRef.current;
        const onStored = (bytes: number) => reportStored(transfer, base + bytes);
        let sink: Sink;
        if (expected.kind === "file") {
          const store = await getFileStore();
          if (transferRef.current !== transfer) throw new TransferEnded();
          sink = store.open(onStored, (reason) => failTransfer(transfer.id, reason));
        } else {
          sink = memorySink(onStored);
        }
        currentItemRef.current = {
          index,
          kind: expected.kind,
          size: expected.size,
          name: cleanFileName(message.name),
          mime: cleanMimeType(message.mime),
          received: 0,
          sink,
        };
        return;
      }

      if (message.type === "item-end") {
        const current = currentItemRef.current;
        if (!current || current.received !== current.size) {
          throw new Error("An item arrived incomplete.");
        }
        if (typeof message.sha256 !== "string" || !SHA256_HEX.test(message.sha256)) {
          throw new Error("The sender sent an invalid checksum.");
        }
        const { blob, sha256: digest } = await current.sink.finish();
        if (transferRef.current !== transfer) throw new TransferEnded();
        if (digest !== message.sha256) {
          throw new Error(
            current.kind === "text"
              ? "The text was damaged on the way."
              : `${current.name} was damaged on the way.`,
          );
        }
        currentItemRef.current = undefined;
        storedBaseRef.current += current.size;

        let item: ReceivedItem;
        if (current.kind === "text") {
          item = {
            id: crypto.randomUUID(),
            kind: "text",
            from: transfer.peerLabel,
            text: await blob.text(),
          };
        } else {
          const file = new File([blob], current.name, {
            type: current.mime || "application/octet-stream",
          });
          const downloadUrl = URL.createObjectURL(
            new Blob([blob], { type: "application/octet-stream" }),
          );
          const previewUrl = PREVIEW_TYPES.has(current.mime)
            ? URL.createObjectURL(file)
            : undefined;
          urlsRef.current.push(downloadUrl, ...(previewUrl ? [previewUrl] : []));
          item = {
            id: crypto.randomUUID(),
            kind: "file",
            from: transfer.peerLabel,
            file,
            downloadUrl,
            previewUrl,
          };
        }
        // Newest transfer first, each one's items in the order they were sent.
        const position = receivedCountRef.current;
        setReceived((previous) => [
          ...previous.slice(0, position),
          item,
          ...previous.slice(position),
        ]);
        channelRef.current?.send(
          JSON.stringify({ type: "item-ack", index: current.index } satisfies DataChannelMessage),
        );
        receivedCountRef.current += 1;
        return;
      }

      if (message.type === "batch-end") {
        if (receivedCountRef.current !== transfer.items.length) {
          throw new Error("The transfer ended before everything arrived.");
        }
        transfer.finished = true;
        send({ type: "transfer.complete", transferId: transfer.id });
      }
    },
    [failTransfer, reportStored, send],
  );

  const answerOffer = useCallback(
    async (transferId: string, description: RTCSessionDescriptionInit) => {
      const peer = await createPeer(transferId);
      peer.ondatachannel = (event) => {
        const channel = event.channel;
        channel.binaryType = "arraybuffer";
        channelRef.current = channel;
        watchClose(transferId, channel);
        channel.onopen = () => setStatus("Receiving… Keep this page open.");
        channel.onmessage = (message: MessageEvent<string | ArrayBuffer>) => {
          dataQueueRef.current = dataQueueRef.current
            .then(() => handleData(message.data))
            .catch((reason: unknown) => failTransfer(transferId, reason));
        };
      };
      await peer.setRemoteDescription(description);
      await flushIce(peer);
      await peer.setLocalDescription(await peer.createAnswer());
      send({ type: "rtc.answer", transferId, description: peer.localDescription });
    },
    [createPeer, failTransfer, flushIce, handleData, send, watchClose],
  );

  // ---- Sending -------------------------------------------------------------

  const sendBatch = useCallback(async (transferId: string, channel: RTCDataChannel) => {
    const transfer = transferRef.current;
    if (transfer?.id !== transferId || transfer.direction !== "send") {
      throw new TransferEnded();
    }
    const maxMessage = peerRef.current?.sctp?.maxMessageSize;
    const chunkBytes = maxMessage ? Math.min(CHUNK_BYTES, maxMessage) : CHUNK_BYTES;
    const storedMore = () =>
      new Promise<void>((resolve, reject) => {
        storedWaiterRef.current = { resolve, reject };
      });
    let sent = 0;

    for (const [index, item] of transfer.items.entries()) {
      const size = sizeOf(item);
      channel.send(
        JSON.stringify({
          type: "item-start",
          index,
          kind: item.kind,
          size,
          ...(item.kind === "file" ? { name: item.file.name, mime: item.file.type } : {}),
        } satisfies DataChannelMessage),
      );
      const hash = sha256.create();
      for (let offset = 0; offset < size; offset += READ_BYTES) {
        const end = Math.min(size, offset + READ_BYTES);
        const block =
          item.kind === "text"
            ? item.bytes.subarray(offset, end)
            : await readBlock(item.file, offset, end);
        hash.update(block);
        for (let at = 0; at < block.length; at += chunkBytes) {
          if (transferRef.current?.id !== transferId) throw new TransferEnded();
          if (channel.readyState !== "open") {
            throw new Error("The connection closed while sending.");
          }
          if (channel.bufferedAmount > MAX_BUFFERED_BYTES) await drained(channel);
          while (sent - storedRef.current > MAX_UNSTORED_BYTES) await storedMore();
          const piece = block.slice(at, at + chunkBytes);
          channel.send(piece);
          sent += piece.byteLength;
        }
      }
      const acknowledged = new Promise<void>((resolve, reject) => {
        ackRef.current = { index, resolve, reject };
      });
      channel.send(
        JSON.stringify({
          type: "item-end",
          sha256: bytesToHex(hash.digest()),
        } satisfies DataChannelMessage),
      );
      await acknowledged;
    }
    channel.send(JSON.stringify({ type: "batch-end" } satisfies DataChannelMessage));
    transfer.finished = true;
    setStatus("Waiting for the other device to finish…");
  }, []);

  const startOffer = useCallback(
    async (transferId: string) => {
      const transfer = transferRef.current;
      if (transfer?.id !== transferId || transfer.direction !== "send") return;
      const total = transfer.items.reduce((sum, item) => sum + sizeOf(item), 0);
      const peer = await createPeer(transferId);
      const channel = peer.createDataChannel("share", { ordered: true });
      channel.binaryType = "arraybuffer";
      channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES / 4;
      channelRef.current = channel;
      storedRef.current = 0;
      watchClose(transferId, channel);
      let lastShown = 0;
      channel.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (typeof event.data !== "string") return;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.type === "stored" && typeof message.bytes === "number") {
          storedRef.current = Math.max(storedRef.current, Math.min(message.bytes, total));
          const now = performance.now();
          if (storedRef.current === total || now - lastShown >= 250) {
            lastShown = now;
            showProgress("send", storedRef.current, total);
          }
          const waiter = storedWaiterRef.current;
          storedWaiterRef.current = undefined;
          waiter?.resolve();
        } else if (message.type === "item-ack") {
          const waiter = ackRef.current;
          if (waiter && message.index === waiter.index) {
            ackRef.current = undefined;
            waiter.resolve();
          }
        }
      };
      channel.onopen = () => {
        setStatus("Sending… Keep this page open.");
        void sendBatch(transferId, channel).catch((reason: unknown) =>
          failTransfer(transferId, reason),
        );
      };
      await peer.setLocalDescription(await peer.createOffer());
      send({ type: "rtc.offer", transferId, description: peer.localDescription });
    },
    [createPeer, failTransfer, send, sendBatch, showProgress, watchClose],
  );

  // ---- Signaling -----------------------------------------------------------

  const handleSignal = useCallback(
    (message: Record<string, unknown>) => {
      const transfer = transferRef.current;
      const current =
        transfer && message.transferId === transfer.id ? transfer : undefined;

      switch (message.type) {
        case "hello":
          setConnected(true);
          return;
        case "socket.closed":
          setConnected(false);
          setDevices([]);
          if (transfer) {
            setError("Lost the connection to Share. The transfer stopped.");
            endTransfer();
          }
          return;
        case "presence.snapshot":
          setDevices(Array.isArray(message.devices) ? (message.devices as Device[]) : []);
          return;
        case "transfer.request": {
          const transferId = message.transferId;
          const items = Array.isArray(message.items) ? (message.items as OfferedItem[]) : [];
          if (typeof transferId !== "string") return;
          if (transfer || validateOffer(items)) {
            send({ type: "transfer.reject", transferId });
            return;
          }
          const fromLabel =
            typeof message.fromLabel === "string" ? message.fromLabel : "Another device";
          const bytes = items.reduce((sum, item) => sum + item.size, 0);
          transferRef.current = {
            id: transferId,
            direction: "receive",
            peerLabel: fromLabel,
            items,
            bytes,
          };
          receivedCountRef.current = 0;
          storedBaseRef.current = 0;
          lastReportRef.current = { bytes: 0, at: 0 };
          setError("");
          setOutcome(undefined);
          setActive({ direction: "receive", peerLabel: fromLabel, what: whatLabel(items) });
          setProgress(undefined);
          if (isTextOnly(items)) {
            // Text is small and comes from one of this account's own devices.
            send({ type: "transfer.accept", transferId });
            setStatus("Connecting…");
          } else {
            setStatus("");
            setIncoming({ transferId, fromLabel, items, bytes });
          }
          return;
        }
        case "transfer.requested":
          if (current?.direction === "send") {
            current.requested = true;
            setStatus(`Waiting for ${current.peerLabel} to accept…`);
          }
          return;
        case "transfer.accepted":
          if (!current) return;
          setStatus("Connecting…");
          if (current.direction === "send") {
            void startOffer(current.id).catch((reason: unknown) =>
              failTransfer(current.id, reason),
            );
          }
          return;
        case "rtc.offer":
          if (current?.direction === "receive") {
            void answerOffer(
              current.id,
              message.description as RTCSessionDescriptionInit,
            ).catch((reason: unknown) => failTransfer(current.id, reason));
          }
          return;
        case "rtc.answer": {
          const peer = peerRef.current;
          if (current?.direction === "send" && peer) {
            void peer
              .setRemoteDescription(message.description as RTCSessionDescriptionInit)
              .then(() => flushIce(peer))
              .catch((reason: unknown) => failTransfer(current.id, reason));
          }
          return;
        }
        case "rtc.ice": {
          if (!current) return;
          const candidate = message.candidate as RTCIceCandidateInit;
          const peer = peerRef.current;
          if (peer?.remoteDescription) {
            void peer.addIceCandidate(candidate).catch(() => undefined);
          } else {
            iceQueueRef.current.push(candidate);
          }
          return;
        }
        case "transfer.complete":
          if (current?.direction === "send") {
            const sentText = isTextOnly(
              current.items.map((item) => ({ kind: item.kind, size: sizeOf(item) })),
            );
            if (sentText) setText("");
            else setSelected([]);
            endTransfer(
              sentText
                ? { tone: "success", title: `Sent text to ${current.peerLabel}` }
                : {
                    tone: "success",
                    title: `Sent ${whatLabel(current.items)} to ${current.peerLabel}`,
                    description: "Every file was checked on arrival.",
                  },
            );
          } else if (current) {
            // Received text shows up at the top of the list; that says enough.
            endTransfer(
              isTextOnly(current.items)
                ? undefined
                : {
                    tone: "success",
                    title: `Received ${whatLabel(current.items)} from ${current.peerLabel}`,
                    description:
                      "Every file was checked. Save the ones you want before closing this page.",
                  },
            );
          }
          return;
        case "transfer.cancelled":
          if (current) {
            endTransfer({
              tone: "info",
              title: CANCEL_REASONS[String(message.reason)] ?? CANCEL_REASONS.cancelled!,
            });
          }
          return;
        case "error":
          setError(String(message.message ?? "Signaling error."));
          // A refused request never gets a transfer.requested acknowledgement.
          if (transfer?.direction === "send" && !transfer.requested) endTransfer();
          return;
      }
    },
    [answerOffer, endTransfer, failTransfer, flushIce, send, startOffer],
  );

  const handleSignalRef = useRef(handleSignal);
  useEffect(() => {
    handleSignalRef.current = handleSignal;
  }, [handleSignal]);

  useEffect(() => {
    if (!userId) return;
    const label = deviceLabel();
    setSelfLabel(label);
    const url =
      process.env.NEXT_PUBLIC_SIGNALING_URL ??
      `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/signal`;
    const visible = () => document.visibilityState === "visible";
    let disposed = false;
    let attempts = 0;
    let retryTimer: number | undefined;

    const connect = () => {
      window.clearTimeout(retryTimer);
      const existing = socketRef.current;
      if (disposed || (existing && existing.readyState <= WebSocket.OPEN)) return;

      const socket = new WebSocket(url);
      socketRef.current = socket;
      socket.onopen = () => socket.send(JSON.stringify({ type: "hello", label }));
      socket.onmessage = (event) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.type === "hello") {
          attempts = 0;
          if (!visible()) {
            socket.send(JSON.stringify({ type: "presence.set", available: false }));
          }
        }
        handleSignalRef.current(message);
      };
      socket.onclose = () => {
        if (socketRef.current !== socket) return;
        socketRef.current = undefined;
        handleSignalRef.current({ type: "socket.closed" });
        if (disposed) return;
        // Phones drop sockets when locked or backgrounded; come back on our own.
        retryTimer = window.setTimeout(connect, Math.min(30_000, 1_000 * 2 ** attempts++));
      };
    };
    connect();

    const heartbeat = window.setInterval(() => {
      const socket = socketRef.current;
      if (socket?.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify(
          visible()
            ? { type: "presence.heartbeat" }
            : { type: "presence.set", available: false },
        ),
      );
    }, 20_000);
    const onVisibilityChange = () => {
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "presence.set", available: visible() }));
      } else if (visible()) {
        attempts = 0;
        connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      const socket = socketRef.current;
      socketRef.current = undefined;
      socket?.close();
      transferRef.current = undefined;
      disposePeer();
      urlsRef.current.forEach(URL.revokeObjectURL);
      urlsRef.current = [];
      clearReceivedFiles();
      setReceived([]);
      setIncoming(undefined);
      setActive(undefined);
      setStatus("");
      setProgress(undefined);
      setOutcome(undefined);
      setConnected(false);
      setDevices([]);
    };
  }, [disposePeer, userId]);

  // A phone that locks mid-transfer drops the connection, so keep the screen
  // on while one runs. The lock is lost when the page is hidden; take it again.
  const transferring = Boolean(active);
  useEffect(() => {
    if (!transferring || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | undefined;
    let done = false;
    const acquire = () => {
      if (done || document.visibilityState !== "visible") return;
      navigator.wakeLock.request("screen").then(
        (sentinel) => {
          if (done) void sentinel.release();
          else lock = sentinel;
        },
        () => undefined,
      );
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release();
    };
  }, [transferring]);

  // ---- Actions -------------------------------------------------------------

  /** Adds files to the selection, refusing ones that can't be read (folders). */
  const addFiles = async (files: File[]) => {
    if (transferRef.current || files.length === 0) return;
    setError("");
    setMode("files");
    if (selected.length + files.length > MAX_BATCH_ITEMS) {
      setError(`Send at most ${MAX_BATCH_ITEMS} files at a time.`);
      return;
    }
    for (const file of files) {
      try {
        await file.slice(0, 1).arrayBuffer();
      } catch {
        setError(`${file.name} can't be read. Folders can't be sent; choose the files inside.`);
        return;
      }
    }
    setSelected((previous) => [
      ...previous,
      ...files.map((file) => ({ id: crypto.randomUUID(), file })),
    ]);
  };

  // Pasting anywhere outside a text box adds the clipboard's files, or its text.
  const onPaste = (event: ClipboardEvent) => {
    if (!userId || transferRef.current) return;
    if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]")) {
      return;
    }
    const data = event.clipboardData;
    const files = Array.from(data?.files ?? []);
    const pasted = data?.getData("text/plain") ?? "";
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(files);
    } else if (pasted) {
      event.preventDefault();
      setError("");
      setMode("text");
      setText(pasted);
    }
  };
  const onPasteRef = useRef(onPaste);
  useEffect(() => {
    onPasteRef.current = onPaste;
  });
  useEffect(() => {
    const listener = (event: ClipboardEvent) => onPasteRef.current(event);
    document.addEventListener("paste", listener);
    return () => document.removeEventListener("paste", listener);
  }, []);

  const onFilesChosen = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    // Clear the input so choosing the same files again still fires a change.
    event.currentTarget.value = "";
    void addFiles(files);
  };

  const onDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    void addFiles(Array.from(event.dataTransfer.files));
  };

  const removeSelected = (id: string) => {
    setSelected((previous) => previous.filter((entry) => entry.id !== id));
  };

  const pasteFromClipboard = async () => {
    try {
      const value = await navigator.clipboard.readText();
      if (value) {
        setError("");
        setText(value);
      } else {
        setError("The clipboard has no text in it.");
      }
    } catch {
      setError("Couldn't read the clipboard. Paste into the box instead.");
    }
  };

  const textBytes = encoder.encode(text).byteLength;
  const textTooLong = textBytes > MAX_TEXT_BYTES;
  const payloadReady =
    mode === "files" ? selected.length > 0 : text.trim() !== "" && !textTooLong;

  const sendTo = (device: Device) => {
    if (transferRef.current || !payloadReady) return;
    const items: Outgoing[] =
      mode === "text"
        ? [{ kind: "text", bytes: encoder.encode(text) }]
        : selected.map(({ file }) => ({ kind: "file", file }));
    const transferId = crypto.randomUUID();
    transferRef.current = {
      id: transferId,
      direction: "send",
      peerLabel: device.label,
      items,
      requested: false,
    };
    setError("");
    setOutcome(undefined);
    setActive({ direction: "send", peerLabel: device.label, what: whatLabel(items) });
    setStatus(`Asking ${device.label} to accept…`);
    setProgress(undefined);
    send({
      type: "transfer.request",
      transferId,
      targetClientId: device.clientId,
      items: items.map((item) => ({ kind: item.kind, size: sizeOf(item) })),
    });
  };

  const respond = async (accept: boolean) => {
    const transfer = transferRef.current;
    if (transfer?.direction !== "receive") return;
    setIncoming(undefined);
    if (!accept) {
      send({ type: "transfer.reject", transferId: transfer.id });
      endTransfer();
      return;
    }
    setStatus("Checking free space…");
    const problem = await storageProblem(transfer.bytes);
    if (transferRef.current !== transfer) return;
    if (problem) {
      send({ type: "transfer.reject", transferId: transfer.id });
      endTransfer();
      setError(problem);
      return;
    }
    send({ type: "transfer.accept", transferId: transfer.id });
    setStatus("Connecting…");
  };

  const cancel = () => {
    const transfer = transferRef.current;
    if (!transfer) return;
    send({ type: "transfer.cancel", transferId: transfer.id });
    endTransfer();
  };

  const download = (item: ReceivedFile) => {
    const anchor = document.createElement("a");
    anchor.href = item.downloadUrl;
    anchor.download = item.file.name;
    anchor.click();
  };

  const save = (item: ReceivedFile) => {
    if (prefersShareSheet() && navigator.canShare?.({ files: [item.file] })) {
      navigator.share({ files: [item.file] }).catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        download(item);
      });
      return;
    }
    download(item);
  };

  const clearReceived = () => {
    urlsRef.current.forEach(URL.revokeObjectURL);
    urlsRef.current = [];
    setReceived([]);
    clearReceivedFiles();
  };

  // ---- Views ---------------------------------------------------------------

  if (!sessionChecked) {
    return (
      <CenteredPage>
        <AppLogo className="size-14" />
        <Spinner className="size-5 text-muted-foreground" />
      </CenteredPage>
    );
  }

  if (typeof window !== "undefined" && !window.isSecureContext) {
    return (
      <CenteredPage>
        <Card className="w-full max-w-sm">
          <CardHeader className="justify-items-center text-center">
            <IconBubble className="mb-2 size-12 bg-destructive/10 text-destructive [&_svg]:size-6">
              <ShieldAlertIcon />
            </IconBubble>
            <CardTitle className="text-lg">Share needs HTTPS</CardTitle>
            <CardDescription className="text-balance">
              Open this page over https:// (or on localhost). Browsers only allow the
              encryption and file checks Share uses on secure pages.
            </CardDescription>
          </CardHeader>
        </Card>
      </CenteredPage>
    );
  }

  if (!session.data?.user) {
    return <SignIn />;
  }

  const user = session.data.user;
  const busy = Boolean(active);
  const selectedBytes = selected.reduce((sum, entry) => sum + entry.file.size, 0);
  const selectedLabel = whatLabel(selected.map(() => ({ kind: "file" as const })));
  const canReadClipboard = Boolean(navigator.clipboard?.readText);
  const announcement = incoming
    ? `${incoming.fromLabel} wants to send ${whatLabel(incoming.items)}.`
    : (outcome?.title ?? status);

  return (
    <div
      className="flex min-h-svh flex-col"
      // Files dropped anywhere on the page join the selection. Without this, a
      // missed drop would open the file and lose this page's received files.
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (!busy && event.dataTransfer.types.includes("Files")) setDragging(true);
      }}
      onDrop={onDrop}
    >
      <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 w-full max-w-2xl items-center gap-2.5 px-4">
          <AppLogo className="size-7" />
          <span className="font-semibold tracking-tight">Share</span>
          <div className="ml-auto flex items-center gap-1.5">
            <ConnectionBadge connected={connected} />
            <AccountMenu email={user.email} selfLabel={selfLabel} />
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-4 pt-5 pb-10 sm:pt-8">
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>

        {error && (
          <Alert
            className="animate-in fade-in-0 slide-in-from-top-1 has-data-[slot=alert-action]:pr-10"
            variant="destructive"
          >
            <CircleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
            <DismissButton onClick={() => setError("")} />
          </Alert>
        )}

        {outcome && (
          <Alert
            className={cn(
              "animate-in fade-in-0 slide-in-from-top-1 has-data-[slot=alert-action]:pr-10",
              outcome.tone === "success" && "border-primary/25 bg-primary/5",
            )}
            // Announced through the live region above instead.
            role={undefined}
          >
            {outcome.tone === "success" ? (
              <CircleCheckIcon className="text-primary!" />
            ) : (
              <InfoIcon className="text-muted-foreground!" />
            )}
            <AlertTitle>{outcome.title}</AlertTitle>
            {outcome.description && <AlertDescription>{outcome.description}</AlertDescription>}
            <DismissButton onClick={() => setOutcome(undefined)} />
          </Alert>
        )}

        {incoming && (
          <Card className="shadow-lg ring-2 shadow-primary/10 ring-primary/50 animate-in fade-in-0 zoom-in-95">
            <CardHeader>
              <div className="flex items-start gap-3">
                <IconBubble>
                  <ArrowDownIcon />
                </IconBubble>
                <div className="min-w-0 space-y-1">
                  <CardTitle>
                    {incoming.fromLabel} wants to send you {whatLabel(incoming.items)}
                  </CardTitle>
                  <CardDescription>
                    {bytesLabel(incoming.bytes)} in total. Nothing is sent until you accept.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardFooter className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
              <Button
                onClick={() => void respond(false)}
                size="lg"
                type="button"
                variant="outline"
              >
                Decline
              </Button>
              <Button onClick={() => void respond(true)} size="lg" type="button">
                <DownloadIcon />
                Accept
              </Button>
            </CardFooter>
          </Card>
        )}

        {active && !incoming && (
          <Card className="animate-in fade-in-0">
            <CardHeader>
              <div className="flex min-w-0 items-start gap-3">
                <IconBubble>
                  {progress === undefined ? (
                    <Spinner />
                  ) : active.direction === "send" ? (
                    <ArrowUpIcon />
                  ) : (
                    <ArrowDownIcon />
                  )}
                </IconBubble>
                <div className="min-w-0 space-y-1">
                  <CardTitle>
                    {active.direction === "send"
                      ? `Sending ${active.what} to ${active.peerLabel}`
                      : `Receiving ${active.what} from ${active.peerLabel}`}
                  </CardTitle>
                  <CardDescription>{status || "Connecting…"}</CardDescription>
                </div>
              </div>
              <CardAction>
                <Button onClick={cancel} size="sm" type="button" variant="ghost">
                  Cancel
                </Button>
              </CardAction>
            </CardHeader>
            {progress !== undefined && (
              <CardContent className="flex items-center gap-3">
                <Progress aria-label="Transfer progress" className="h-2" value={progress} />
                <span className="w-9 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                  {Math.floor(progress)}%
                </span>
              </CardContent>
            )}
          </Card>
        )}

        {received.length > 0 && (
          <Card className="sm:[--card-spacing:--spacing(6)]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Received
                <Badge variant="secondary">{received.length}</Badge>
              </CardTitle>
              <CardDescription>Kept only in this page until you close it.</CardDescription>
              <CardAction>
                <Button onClick={clearReceived} size="sm" type="button" variant="ghost">
                  <Trash2Icon />
                  Clear
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-col gap-2">
                {received.map((item) => (
                  <li className="animate-in fade-in-0 zoom-in-95" key={item.id}>
                    {item.kind === "text" ? (
                      <ReceivedTextCard item={item} />
                    ) : (
                      <Item className="flex-nowrap" size="sm" variant="outline">
                        <ItemMedia className="size-10 overflow-hidden rounded-md bg-muted text-muted-foreground [&_svg]:size-5">
                          <FileThumb
                            name={item.file.name}
                            previewUrl={item.previewUrl}
                            type={item.file.type}
                          />
                        </ItemMedia>
                        <ItemContent className="min-w-0">
                          <ItemTitle className="block w-full truncate">{item.file.name}</ItemTitle>
                          <ItemDescription className="text-xs">
                            {bytesLabel(item.file.size)} · from {item.from}
                          </ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Button
                            aria-label={`Save ${item.file.name}`}
                            onClick={() => save(item)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            <DownloadIcon />
                            Save
                          </Button>
                        </ItemActions>
                      </Item>
                    )}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}

        <Card className="sm:[--card-spacing:--spacing(6)]">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StepNumber>1</StepNumber>
              Choose what to send
            </CardTitle>
            <CardDescription>
              {mode === "files"
                ? `Any kind of file, any size, up to ${MAX_BATCH_ITEMS} at a time.`
                : "Text arrives on the other device ready to copy, without asking first."}
              <span className="hidden pointer-fine:inline">
                {" "}
                You can also paste anywhere on this page.
              </span>
            </CardDescription>
            {mode === "files" && selected.length > 0 && !busy && (
              <CardAction>
                <Button onClick={() => setSelected([])} size="sm" type="button" variant="ghost">
                  Clear
                </Button>
              </CardAction>
            )}
          </CardHeader>
          <CardContent>
            <Tabs onValueChange={(value) => setMode(value as Mode)} value={mode}>
              <TabsList className="mb-2 w-full">
                <TabsTrigger disabled={busy} value="files">
                  <FilesIcon />
                  Files
                </TabsTrigger>
                <TabsTrigger disabled={busy} value="text">
                  <TypeIcon />
                  Text
                </TabsTrigger>
              </TabsList>

              <TabsContent value="files">
                {selected.length === 0 ? (
                  <label
                    className={cn(
                      "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-input bg-muted/40 px-6 py-10 text-center transition-colors hover:border-primary/50 hover:bg-accent/60 has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                      dragging && "border-primary bg-accent",
                      busy && "pointer-events-none opacity-50",
                    )}
                  >
                    <input
                      className="sr-only"
                      disabled={busy}
                      multiple
                      onChange={onFilesChosen}
                      type="file"
                    />
                    <IconBubble className="size-12 [&_svg]:size-6">
                      <FilePlusIcon />
                    </IconBubble>
                    <span className="space-y-0.5">
                      <span className="block font-medium">Choose files</span>
                      <span className="block text-sm text-muted-foreground pointer-coarse:hidden">
                        or drop them here
                      </span>
                    </span>
                  </label>
                ) : (
                  <>
                    <ul
                      className={cn(
                        "flex max-h-96 flex-col gap-2 overflow-y-auto rounded-lg transition-shadow",
                        dragging && "ring-2 ring-primary ring-offset-4 ring-offset-card",
                      )}
                    >
                      {selected.map(({ id, file }) => (
                        <li className="animate-in fade-in-0 zoom-in-95" key={id}>
                          <Item className="flex-nowrap" size="sm" variant="outline">
                            <ItemMedia className="size-10 overflow-hidden rounded-md bg-muted text-muted-foreground [&_svg]:size-5">
                              <LocalThumb file={file} />
                            </ItemMedia>
                            <ItemContent className="min-w-0">
                              <ItemTitle className="block w-full truncate">{file.name}</ItemTitle>
                              <ItemDescription className="text-xs">
                                {bytesLabel(file.size)}
                              </ItemDescription>
                            </ItemContent>
                            {!busy && (
                              <ItemActions>
                                <Button
                                  aria-label={`Remove ${file.name}`}
                                  onClick={() => removeSelected(id)}
                                  size="icon-sm"
                                  type="button"
                                  variant="ghost"
                                >
                                  <XIcon />
                                </Button>
                              </ItemActions>
                            )}
                          </Item>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-3 flex items-center justify-between gap-3">
                      <p className="text-sm text-muted-foreground">
                        {selectedLabel} · {bytesLabel(selectedBytes)}
                      </p>
                      {selected.length < MAX_BATCH_ITEMS && !busy && (
                        <label
                          className={cn(
                            buttonVariants({ size: "sm", variant: "outline" }),
                            "cursor-pointer has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                          )}
                        >
                          <input
                            className="sr-only"
                            multiple
                            onChange={onFilesChosen}
                            type="file"
                          />
                          <PlusIcon />
                          Add more
                        </label>
                      )}
                    </div>
                  </>
                )}
              </TabsContent>

              <TabsContent className="flex flex-col gap-2" value="text">
                <Textarea
                  aria-invalid={textTooLong || undefined}
                  aria-label="Text to send"
                  className="max-h-72 min-h-32"
                  disabled={busy}
                  onChange={(event) => setText(event.target.value)}
                  placeholder="Type or paste text, a link, a code…"
                  value={text}
                />
                <div className="flex min-h-7 items-center gap-1.5">
                  {canReadClipboard && (
                    <Button
                      disabled={busy}
                      onClick={() => void pasteFromClipboard()}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <ClipboardPasteIcon />
                      Paste
                    </Button>
                  )}
                  {text && !busy && (
                    <Button onClick={() => setText("")} size="sm" type="button" variant="ghost">
                      Clear
                    </Button>
                  )}
                  {textTooLong && (
                    <span className="ml-auto text-xs text-destructive tabular-nums">
                      {bytesLabel(textBytes)} is over the {bytesLabel(MAX_TEXT_BYTES)} limit
                    </span>
                  )}
                </div>
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>

        <Card className="sm:[--card-spacing:--spacing(6)]">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StepNumber>2</StepNumber>
              Send to a device
            </CardTitle>
            <CardDescription>
              {payloadReady
                ? mode === "files"
                  ? `Ready to send ${selectedLabel}, ${bytesLabel(selectedBytes)}.`
                  : "Ready to send the text."
                : mode === "files"
                  ? "Choose files first, then pick where to send them."
                  : "Write or paste some text first, then pick where to send it."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {devices.length === 0 ? (
              <Empty className="border border-dashed">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    {connected ? <MonitorSmartphoneIcon /> : <Spinner />}
                  </EmptyMedia>
                  <EmptyTitle>{connected ? "No other devices yet" : "Connecting…"}</EmptyTitle>
                  {connected && (
                    <EmptyDescription>
                      Open Share on another device or browser and sign in as{" "}
                      <span className="font-medium wrap-anywhere text-foreground">{user.email}</span>
                      .
                    </EmptyDescription>
                  )}
                </EmptyHeader>
              </Empty>
            ) : (
              <ItemGroup className="gap-2">
                {devices.map((device) => {
                  const DeviceIcon = DEVICE_ICONS[deviceKind(device.label)];
                  const canSend =
                    connected && !busy && payloadReady && device.status === "ready";
                  return (
                    <Item key={device.clientId} role="listitem" variant="outline">
                      <ItemMedia className="size-10 rounded-lg bg-muted text-muted-foreground [&_svg]:size-5">
                        <DeviceIcon />
                      </ItemMedia>
                      <ItemContent className="min-w-0">
                        <ItemTitle>{device.label}</ItemTitle>
                        <ItemDescription className="line-clamp-none text-xs">
                          <span
                            className={cn(
                              "mr-1.5 inline-block size-1.5 rounded-full align-middle",
                              DEVICE_STATUS_DOT[device.status],
                            )}
                          />
                          {DEVICE_STATUS_TEXT[device.status]}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Button
                          disabled={!canSend}
                          onClick={() => sendTo(device)}
                          type="button"
                          variant={canSend ? "default" : "outline"}
                        >
                          <SendIcon />
                          Send
                        </Button>
                      </ItemActions>
                    </Item>
                  );
                })}
              </ItemGroup>
            )}
          </CardContent>
        </Card>

        <footer className="mt-2 flex items-start gap-2.5 px-1 text-xs leading-relaxed text-muted-foreground">
          <LockKeyholeIcon className="mt-0.5 size-3.5 shrink-0" />
          <p>
            Files and text go directly between your devices over an encrypted WebRTC
            connection. If a direct connection isn&apos;t possible, a relay forwards the
            encrypted traffic. Nothing you send is uploaded to or stored on the server.
          </p>
        </footer>
      </main>

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-background/70 p-6 backdrop-blur-sm animate-in fade-in-0">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-primary bg-card px-10 py-8 text-center shadow-xl">
            <IconBubble className="size-12 [&_svg]:size-6">
              <FilePlusIcon />
            </IconBubble>
            <p className="font-medium">Drop files to add them</p>
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Presentational pieces ---------------------------------------------------

const DEVICE_ICONS = {
  phone: SmartphoneIcon,
  tablet: TabletIcon,
  computer: LaptopIcon,
} as const;

/** An icon for a file, from its MIME type or, failing that, its extension. */
function fileIcon(type: string, name: string) {
  const extension = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (type.startsWith("image/")) return FileImageIcon;
  if (type.startsWith("video/")) return FileVideoCameraIcon;
  if (type.startsWith("audio/")) return FileMusicIcon;
  if (
    /zip|compressed|tar|rar|7z/.test(type) ||
    ["zip", "gz", "tgz", "tar", "rar", "7z", "xz", "bz2"].includes(extension)
  ) {
    return FileArchiveIcon;
  }
  if (type.startsWith("text/") || type === "application/pdf" || /document|msword/.test(type)) {
    return FileTextIcon;
  }
  return FileIcon;
}

/** A thumbnail for raster images, otherwise an icon for the kind of file. */
function FileThumb({ name, type, previewUrl }: { name: string; type: string; previewUrl?: string }) {
  const [broken, setBroken] = useState(false);
  if (previewUrl && !broken) {
    // A local Blob URL, never a remote image.
    // eslint-disable-next-line @next/next/no-img-element
    return (
      <img
        alt=""
        className="size-full object-cover"
        onError={() => setBroken(true)}
        src={previewUrl}
      />
    );
  }
  const Icon = fileIcon(type, name);
  return <Icon />;
}

/** FileThumb for a file chosen on this device. */
function LocalThumb({ file }: { file: File }) {
  const previewable = PREVIEW_TYPES.has(file.type);
  const [url, setUrl] = useState<string>();

  useEffect(() => {
    if (!previewable) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file, previewable]);

  return <FileThumb name={file.name} previewUrl={url} type={file.type} />;
}

function ReceivedTextCard({ item }: { item: ReceivedText }) {
  const link = singleLink(item.text);
  return (
    <div className="overflow-hidden rounded-lg border">
      <p className="max-h-60 overflow-y-auto px-3 py-2.5 text-sm whitespace-pre-wrap wrap-anywhere">
        {item.text}
      </p>
      <div className="flex items-center gap-1.5 border-t bg-muted/40 py-1.5 pr-1.5 pl-3">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          Text from {item.from}
        </span>
        {link && (
          <Button asChild size="sm" variant="ghost">
            <a href={link} rel="noopener noreferrer" target="_blank">
              <ExternalLinkIcon />
              Open
            </a>
          </Button>
        )}
        <CopyButton text={item.text} />
      </div>
    </div>
  );
}

/** Copies with the Clipboard API, or the older execCommand where that's refused. */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      if (!ok) return;
    }
    setCopied(true);
  };

  return (
    <Button onClick={() => void copy()} size="sm" type="button">
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

function IconBubble({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary [&_svg]:size-5",
        className,
      )}
    >
      {children}
    </div>
  );
}

function StepNumber({ children }: { children: React.ReactNode }) {
  return (
    <span
      aria-hidden
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground"
    >
      {children}
    </span>
  );
}

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <AlertAction>
      <Button aria-label="Dismiss" onClick={onClick} size="icon-xs" type="button" variant="ghost">
        <XIcon />
      </Button>
    </AlertAction>
  );
}

function ConnectionBadge({ connected }: { connected: boolean }) {
  return (
    <Badge className="h-6 gap-1.5 px-2 text-muted-foreground" variant="outline">
      <span
        className={cn(
          "size-1.5 rounded-full",
          connected ? "bg-primary" : "animate-pulse bg-amber-500",
        )}
      />
      {connected ? "Online" : "Connecting"}
    </Badge>
  );
}

function AccountMenu({ email, selfLabel }: { email: string; selfLabel: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button aria-label="Account" className="rounded-full" size="icon-lg" variant="ghost">
          <Avatar>
            <AvatarFallback className="bg-primary/10 font-semibold text-primary">
              {email.charAt(0).toUpperCase()}
            </AvatarFallback>
          </Avatar>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="flex flex-col gap-0.5 px-2 py-1.5">
          <span className="truncate text-sm font-medium text-foreground">{email}</span>
          <span className="truncate font-normal">This device: {selfLabel}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void authClient.signOut()}>
          <LogOutIcon />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
