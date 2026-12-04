"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  DownloadIcon,
  FileImageIcon,
  ImagePlusIcon,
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
  XIcon,
} from "lucide-react";
import {
  CHUNK_BYTES,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  MAX_BUFFERED_BYTES,
  MAX_IMAGE_BYTES,
  PREVIEWABLE_TYPES,
  SHA256_HEX,
  sniffImageType,
  validateImageBatch,
  type DataChannelMessage,
  type ImageType,
  type OfferedImage,
} from "@share/protocol";
import { AppLogo } from "@/components/app-logo";
import { CenteredPage } from "@/components/centered-page";
import { SignIn } from "@/components/sign-in";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { authClient } from "@/lib/auth-client";
import { deviceKind, deviceLabel } from "@/lib/device";
import { cn } from "@/lib/utils";

type DeviceStatus = "ready" | "busy" | "away";
type Device = { clientId: string; label: string; status: DeviceStatus };
type SelectedImage = { id: string; file: File; type: ImageType; size: number };
type Incoming = { transferId: string; fromLabel: string; files: OfferedImage[] };
/** The one transfer this tab is part of, if any. */
type Transfer =
  | {
      id: string;
      direction: "send";
      peerLabel: string;
      images: SelectedImage[];
      /** The server accepted the request and forwarded it to the receiver. */
      requested: boolean;
    }
  | { id: string; direction: "receive"; peerLabel: string; files: OfferedImage[] };
type ReceivedImage = { url: string; type: ImageType; size: number; previewable: boolean };
/** What the transfer card shows while a transfer is under way. */
type Active = { direction: "send" | "receive"; peerLabel: string; count: number; bytes: number };
/** How the last transfer ended, shown until dismissed or the next one starts. */
type Outcome = { tone: "success" | "info"; title: string; description?: string };
type CurrentFile = {
  index: number;
  size: number;
  type: ImageType;
  sha256: string;
  received: number;
  parts: ArrayBuffer[];
};
type AckWaiter = { index: number; resolve: () => void; reject: (reason: Error) => void };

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

/** Thrown to unwind a send or receive after the transfer ended; never shown. */
class TransferEnded extends Error {}

function bytesLabel(bytes: number) {
  if (bytes === 0) return "0\u00a0KiB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}\u00a0KiB`;
  const mebibytes = bytes / (1024 * 1024);
  const shown =
    mebibytes >= 10 || Number.isInteger(mebibytes) ? Math.round(mebibytes) : mebibytes.toFixed(1);
  return `${shown}\u00a0MiB`;
}

function imagesLabel(count: number) {
  return `${count} image${count === 1 ? "" : "s"}`;
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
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
  /** Percent of the current transfer's bytes sent, once sending starts. */
  const [progress, setProgress] = useState<number>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [connected, setConnected] = useState(false);
  const [selfLabel, setSelfLabel] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [selected, setSelected] = useState<SelectedImage[]>([]);
  const [incoming, setIncoming] = useState<Incoming>();
  const [active, setActive] = useState<Active>();
  const [images, setImages] = useState<ReceivedImage[]>([]);
  const [dragging, setDragging] = useState(false);

  const socketRef = useRef<WebSocket | undefined>(undefined);
  const peerRef = useRef<RTCPeerConnection | undefined>(undefined);
  const channelRef = useRef<RTCDataChannel | undefined>(undefined);
  const transferRef = useRef<Transfer | undefined>(undefined);
  const iceQueueRef = useRef<RTCIceCandidateInit[]>([]);
  const currentFileRef = useRef<CurrentFile | undefined>(undefined);
  const receivedCountRef = useRef(0);
  const dataQueueRef = useRef(Promise.resolve());
  const ackRef = useRef<AckWaiter | undefined>(undefined);
  const imageUrlsRef = useRef<string[]>([]);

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
    currentFileRef.current = undefined;
    iceQueueRef.current = [];
    ackRef.current?.reject(new TransferEnded());
    ackRef.current = undefined;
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

  const handleData = useCallback(
    async (data: string | ArrayBuffer) => {
      const transfer = transferRef.current;
      if (transfer?.direction !== "receive") throw new TransferEnded();

      if (typeof data !== "string") {
        const current = currentFileRef.current;
        if (!current) throw new Error("Received image data without a manifest.");
        current.received += data.byteLength;
        if (current.received > current.size) {
          throw new Error("Received more image data than declared.");
        }
        current.parts.push(data);
        return;
      }

      const message = JSON.parse(data) as Record<string, unknown>;
      if (message.type === "file-start") {
        if (
          typeof message.index !== "number" ||
          typeof message.size !== "number" ||
          typeof message.mime !== "string" ||
          typeof message.sha256 !== "string" ||
          !SHA256_HEX.test(message.sha256) ||
          !Number.isSafeInteger(message.size) ||
          message.size <= 0 ||
          message.size > MAX_IMAGE_BYTES
        ) {
          throw new Error("The sender provided an invalid image manifest.");
        }
        const expected = transfer.files[message.index];
        if (
          !expected ||
          message.index !== receivedCountRef.current ||
          expected.size !== message.size ||
          expected.type !== message.mime ||
          currentFileRef.current
        ) {
          throw new Error("Image metadata does not match the accepted request.");
        }
        currentFileRef.current = {
          index: message.index,
          size: message.size,
          type: expected.type,
          sha256: message.sha256,
          received: 0,
          parts: [],
        };
        return;
      }

      if (message.type === "file-end") {
        const current = currentFileRef.current;
        if (!current || current.received !== current.size) {
          throw new Error("The received image is incomplete.");
        }
        const blob = new Blob(current.parts, { type: current.type });
        const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
        if (sniffImageType(head) !== current.type) {
          throw new Error("The image bytes do not match the declared format.");
        }
        const digest = hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
        if (digest !== current.sha256) {
          throw new Error("Image integrity verification failed.");
        }

        const url = URL.createObjectURL(blob);
        imageUrlsRef.current.push(url);
        setImages((previous) => [
          ...previous,
          {
            url,
            type: current.type,
            size: current.size,
            previewable: PREVIEWABLE_TYPES.includes(current.type),
          },
        ]);
        channelRef.current?.send(
          JSON.stringify({ type: "file-ack", index: current.index } satisfies DataChannelMessage),
        );
        receivedCountRef.current += 1;
        currentFileRef.current = undefined;
        return;
      }

      if (message.type === "batch-end") {
        if (receivedCountRef.current !== transfer.files.length) {
          throw new Error("The batch ended before all images were verified.");
        }
        send({ type: "transfer.complete", transferId: transfer.id });
      }
    },
    [send],
  );

  const answerOffer = useCallback(
    async (transferId: string, description: RTCSessionDescriptionInit) => {
      const peer = await createPeer(transferId);
      peer.ondatachannel = (event) => {
        const channel = event.channel;
        channel.binaryType = "arraybuffer";
        channelRef.current = channel;
        channel.onopen = () => setStatus("Receiving images…");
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
    [createPeer, failTransfer, flushIce, handleData, send],
  );

  // ---- Sending -------------------------------------------------------------

  const sendBatch = useCallback(
    async (transferId: string, channel: RTCDataChannel) => {
      const transfer = transferRef.current;
      if (transfer?.id !== transferId || transfer.direction !== "send") {
        throw new TransferEnded();
      }
      const totalBytes = transfer.images.reduce((sum, image) => sum + image.size, 0);
      let completed = 0;
      let lastReport = 0;
      const report = (sent: number, force = false) => {
        const now = performance.now();
        if (!force && now - lastReport < 250) return;
        lastReport = now;
        setStatus(
          `Sending ${bytesLabel(sent)} of ${bytesLabel(totalBytes)}… Keep this page open.`,
        );
        setProgress(totalBytes > 0 ? (sent / totalBytes) * 100 : 0);
        send({ type: "transfer.progress", transferId, bytesTransferred: sent, totalBytes });
      };

      for (const [index, image] of transfer.images.entries()) {
        const bytes = await image.file.arrayBuffer();
        if (bytes.byteLength !== image.size) {
          throw new Error(`${image.file.name} changed after it was selected.`);
        }
        const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
        channel.send(
          JSON.stringify({
            type: "file-start",
            index,
            size: image.size,
            mime: image.type,
            sha256,
          } satisfies DataChannelMessage),
        );
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
          if (transferRef.current?.id !== transferId) throw new TransferEnded();
          if (channel.readyState !== "open") {
            throw new Error("The connection closed while sending.");
          }
          if (channel.bufferedAmount > MAX_BUFFERED_BYTES) await drained(channel);
          channel.send(bytes.slice(offset, offset + CHUNK_BYTES));
          report(completed + Math.min(offset + CHUNK_BYTES, bytes.byteLength));
        }
        const acknowledged = new Promise<void>((resolve, reject) => {
          ackRef.current = { index, resolve, reject };
        });
        channel.send(JSON.stringify({ type: "file-end" } satisfies DataChannelMessage));
        await acknowledged;
        completed += image.size;
        report(completed, true);
      }
      channel.send(JSON.stringify({ type: "batch-end" } satisfies DataChannelMessage));
      setStatus("Waiting for the other device to finish verifying…");
    },
    [send],
  );

  const startOffer = useCallback(
    async (transferId: string) => {
      const peer = await createPeer(transferId);
      const channel = peer.createDataChannel("share-images", { ordered: true });
      channel.binaryType = "arraybuffer";
      channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES / 4;
      channelRef.current = channel;
      channel.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data) as Partial<DataChannelMessage>;
        const waiter = ackRef.current;
        if (message.type === "file-ack" && waiter && message.index === waiter.index) {
          ackRef.current = undefined;
          waiter.resolve();
        }
      };
      channel.onopen = () => {
        setStatus("Sending images… Keep this page open.");
        void sendBatch(transferId, channel).catch((reason: unknown) =>
          failTransfer(transferId, reason),
        );
      };
      await peer.setLocalDescription(await peer.createOffer());
      send({ type: "rtc.offer", transferId, description: peer.localDescription });
    },
    [createPeer, failTransfer, send, sendBatch],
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
          const files = Array.isArray(message.files) ? (message.files as OfferedImage[]) : [];
          if (typeof transferId !== "string") return;
          if (transfer || validateImageBatch(files)) {
            send({ type: "transfer.reject", transferId });
            return;
          }
          const fromLabel =
            typeof message.fromLabel === "string" ? message.fromLabel : "Another device";
          transferRef.current = { id: transferId, direction: "receive", peerLabel: fromLabel, files };
          receivedCountRef.current = 0;
          setError("");
          setOutcome(undefined);
          setIncoming({ transferId, fromLabel, files });
          setActive({
            direction: "receive",
            peerLabel: fromLabel,
            count: files.length,
            bytes: files.reduce((sum, file) => sum + file.size, 0),
          });
          setStatus("");
          setProgress(undefined);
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
        case "transfer.progress":
          if (current?.direction === "receive") {
            const done = Number(message.bytesTransferred) || 0;
            const total = Number(message.totalBytes) || 0;
            setStatus(`Receiving ${bytesLabel(done)} of ${bytesLabel(total)}…`);
            setProgress(total > 0 ? Math.min(100, (done / total) * 100) : undefined);
          }
          return;
        case "transfer.complete":
          if (current?.direction === "send") {
            setSelected([]);
            endTransfer({
              tone: "success",
              title: `Sent ${imagesLabel(current.images.length)} to ${current.peerLabel}`,
              description: "Every file was verified on arrival.",
            });
          } else if (current) {
            endTransfer({
              tone: "success",
              title: `Received ${imagesLabel(current.files.length)} from ${current.peerLabel}`,
              description:
                "Every file was verified. Save the ones you want before closing this page.",
            });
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
      imageUrlsRef.current.forEach(URL.revokeObjectURL);
      imageUrlsRef.current = [];
      setImages([]);
      setIncoming(undefined);
      setActive(undefined);
      setStatus("");
      setProgress(undefined);
      setOutcome(undefined);
      setConnected(false);
      setDevices([]);
    };
  }, [disposePeer, userId]);

  // ---- Actions -------------------------------------------------------------

  /** Checks newly chosen images and adds them to (or replaces) the selection. */
  const pickFiles = async (files: File[], append: boolean) => {
    if (transferRef.current || files.length === 0) return;
    setError("");
    const chosen: SelectedImage[] = [];
    for (const file of files) {
      const type = sniffImageType(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
      if (!type) {
        setError(`${file.name} isn't a JPEG, PNG, GIF, WebP, or HEIC image.`);
        return;
      }
      chosen.push({ id: crypto.randomUUID(), file, type, size: file.size });
    }
    const batch = append ? [...selected, ...chosen] : chosen;
    const invalid = validateImageBatch(batch.map(({ size, type }) => ({ size, type })));
    if (invalid) {
      setError(invalid);
      return;
    }
    setSelected(batch);
  };

  const onFilesChosen = (event: React.ChangeEvent<HTMLInputElement>, append: boolean) => {
    const files = Array.from(event.currentTarget.files ?? []);
    // Clear the input so choosing the same files again still fires a change.
    event.currentTarget.value = "";
    void pickFiles(files, append);
  };

  const onDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    void pickFiles(Array.from(event.dataTransfer.files), selected.length > 0);
  };

  const removeSelected = (id: string) => {
    setSelected((previous) => previous.filter((image) => image.id !== id));
  };

  const sendTo = (device: Device) => {
    if (transferRef.current || selected.length === 0) return;
    const transferId = crypto.randomUUID();
    transferRef.current = {
      id: transferId,
      direction: "send",
      peerLabel: device.label,
      images: selected,
      requested: false,
    };
    setError("");
    setOutcome(undefined);
    setActive({
      direction: "send",
      peerLabel: device.label,
      count: selected.length,
      bytes: selected.reduce((sum, image) => sum + image.size, 0),
    });
    setStatus(`Asking ${device.label} to accept…`);
    setProgress(undefined);
    send({
      type: "transfer.request",
      transferId,
      targetClientId: device.clientId,
      files: selected.map(({ size, type }) => ({ size, type })),
    });
  };

  const respond = (accept: boolean) => {
    const transfer = transferRef.current;
    if (transfer?.direction !== "receive") return;
    send({ type: accept ? "transfer.accept" : "transfer.reject", transferId: transfer.id });
    setIncoming(undefined);
    if (accept) setStatus("Connecting…");
    else endTransfer();
  };

  const cancel = () => {
    const transfer = transferRef.current;
    if (!transfer) return;
    send({ type: "transfer.cancel", transferId: transfer.id });
    endTransfer();
  };

  const download = (image: ReceivedImage, index: number) => {
    const extension = image.type.split("/")[1] ?? "img";
    const anchor = document.createElement("a");
    anchor.href = image.url;
    anchor.download = `share-${index + 1}.${extension}`;
    anchor.click();
  };

  const clearImages = () => {
    imageUrlsRef.current.forEach(URL.revokeObjectURL);
    imageUrlsRef.current = [];
    setImages([]);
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
  const selectedBytes = selected.reduce((sum, image) => sum + image.size, 0);
  const incomingBytes = incoming?.files.reduce((sum, file) => sum + file.size, 0) ?? 0;
  const announcement = incoming
    ? `${incoming.fromLabel} wants to send ${imagesLabel(incoming.files.length)}.`
    : (outcome?.title ?? status);

  return (
    <div
      className="flex min-h-svh flex-col"
      // Images dropped anywhere on the page join the selection. Without this, a
      // missed drop would open the file and lose this page's received images.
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
                    {incoming.fromLabel} wants to send you {imagesLabel(incoming.files.length)}
                  </CardTitle>
                  <CardDescription>
                    {bytesLabel(incomingBytes)} in total. Nothing is sent until you accept.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardFooter className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
              <Button onClick={() => respond(false)} size="lg" type="button" variant="outline">
                Decline
              </Button>
              <Button onClick={() => respond(true)} size="lg" type="button">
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
                      ? `Sending ${imagesLabel(active.count)} to ${active.peerLabel}`
                      : `Receiving ${imagesLabel(active.count)} from ${active.peerLabel}`}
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

        {images.length > 0 && (
          <Card className="sm:[--card-spacing:--spacing(6)]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Received
                <Badge variant="secondary">{images.length}</Badge>
              </CardTitle>
              <CardDescription>
                Kept only in this page until you close it.
                <span className="hidden pointer-coarse:inline">
                  {" "}
                  Touch and hold an image to save it to your photos.
                </span>
              </CardDescription>
              <CardAction>
                <Button onClick={clearImages} size="sm" type="button" variant="ghost">
                  <Trash2Icon />
                  Clear
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {images.map((image, index) => (
                  <li
                    className="overflow-hidden rounded-lg border bg-card animate-in fade-in-0 zoom-in-95"
                    key={image.url}
                  >
                    <div className="aspect-square bg-muted">
                      {image.previewable ? (
                        // A local in-memory Blob URL, never a remote image.
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          alt={`Received image ${index + 1}`}
                          className="size-full object-cover"
                          src={image.url}
                        />
                      ) : (
                        <NoPreview type={image.type} />
                      )}
                    </div>
                    <div className="flex items-center gap-2 py-1.5 pr-1.5 pl-3">
                      <div className="min-w-0 flex-1 text-xs leading-tight">
                        <p className="font-medium">{formatName(image.type)}</p>
                        <p className="text-muted-foreground">{bytesLabel(image.size)}</p>
                      </div>
                      <Button
                        aria-label={`Download image ${index + 1}`}
                        onClick={() => download(image, index)}
                        size="icon"
                        title="Download"
                        type="button"
                        variant="ghost"
                      >
                        <DownloadIcon />
                      </Button>
                    </div>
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
              Choose images
            </CardTitle>
            <CardDescription>
              Up to {MAX_BATCH_FILES} JPEG, PNG, GIF, WebP, or HEIC images:{" "}
              {bytesLabel(MAX_IMAGE_BYTES)} each, {bytesLabel(MAX_BATCH_BYTES)} in total.
            </CardDescription>
            {selected.length > 0 && !busy && (
              <CardAction>
                <Button onClick={() => setSelected([])} size="sm" type="button" variant="ghost">
                  Clear
                </Button>
              </CardAction>
            )}
          </CardHeader>
          <CardContent>
            {selected.length === 0 ? (
              <label
                className={cn(
                  "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-input bg-muted/40 px-6 py-10 text-center transition-colors hover:border-primary/50 hover:bg-accent/60 has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                  dragging && "border-primary bg-accent",
                  busy && "pointer-events-none opacity-50",
                )}
              >
                <input
                  accept="image/*"
                  className="sr-only"
                  disabled={busy}
                  multiple
                  onChange={(event) => onFilesChosen(event, false)}
                  type="file"
                />
                <IconBubble className="size-12 [&_svg]:size-6">
                  <ImagePlusIcon />
                </IconBubble>
                <span className="space-y-0.5">
                  <span className="block font-medium">Choose images</span>
                  <span className="block text-sm text-muted-foreground pointer-coarse:hidden">
                    or drop them here
                  </span>
                </span>
              </label>
            ) : (
              <>
                <ul
                  className={cn(
                    "grid grid-cols-3 gap-2 rounded-lg transition-shadow sm:grid-cols-5",
                    dragging && "ring-2 ring-primary ring-offset-4 ring-offset-card",
                  )}
                >
                  {selected.map((image) => (
                    <li
                      className="relative aspect-square overflow-hidden rounded-lg border bg-muted animate-in fade-in-0 zoom-in-95"
                      key={image.id}
                    >
                      <SelectedThumb image={image} />
                      {!busy && (
                        <Button
                          aria-label={`Remove ${image.file.name}`}
                          className="absolute top-1 right-1 rounded-full shadow-sm"
                          onClick={() => removeSelected(image.id)}
                          size="icon-xs"
                          type="button"
                          variant="secondary"
                        >
                          <XIcon />
                        </Button>
                      )}
                    </li>
                  ))}
                  {selected.length < MAX_BATCH_FILES && !busy && (
                    <li>
                      <label className="flex aspect-square cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-input text-xs font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-primary has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50">
                        <input
                          accept="image/*"
                          className="sr-only"
                          multiple
                          onChange={(event) => onFilesChosen(event, true)}
                          type="file"
                        />
                        <PlusIcon className="size-5" />
                        Add
                      </label>
                    </li>
                  )}
                </ul>
                <p className="mt-3 text-sm text-muted-foreground">
                  {imagesLabel(selected.length)} · {bytesLabel(selectedBytes)}
                </p>
              </>
            )}
          </CardContent>
        </Card>

        <Card className="sm:[--card-spacing:--spacing(6)]">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <StepNumber>2</StepNumber>
              Send to a device
            </CardTitle>
            <CardDescription>
              {selected.length > 0
                ? `Ready to send ${imagesLabel(selected.length)}, ${bytesLabel(selectedBytes)}.`
                : "Choose images first, then pick where to send them."}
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
                    connected && !busy && selected.length > 0 && device.status === "ready";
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
            Images go directly between your devices over an encrypted WebRTC connection. If
            a direct connection isn&apos;t possible, a relay forwards the encrypted traffic.
            Images are never uploaded to or stored on the server.
          </p>
        </footer>
      </main>

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-background/70 p-6 backdrop-blur-sm animate-in fade-in-0">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-primary bg-card px-10 py-8 text-center shadow-xl">
            <IconBubble className="size-12 [&_svg]:size-6">
              <ImagePlusIcon />
            </IconBubble>
            <p className="font-medium">Drop images to add them</p>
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

/** "image/jpeg" → "JPEG". */
function formatName(type: ImageType) {
  return (type.split("/")[1] ?? "image").toUpperCase();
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

function NoPreview({ type }: { type: ImageType }) {
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-center text-xs text-muted-foreground">
      <FileImageIcon className="size-7" />
      No preview for {formatName(type)}
    </div>
  );
}

/** A thumbnail of an image chosen for sending, read from the local file. */
function SelectedThumb({ image }: { image: SelectedImage }) {
  const previewable = PREVIEWABLE_TYPES.includes(image.type);
  const [url, setUrl] = useState<string>();

  useEffect(() => {
    if (!previewable) return;
    const objectUrl = URL.createObjectURL(image.file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [image.file, previewable]);

  if (!previewable) return <NoPreview type={image.type} />;
  if (!url) return null;
  // A local Blob URL for a file the user picked, never a remote image.
  // eslint-disable-next-line @next/next/no-img-element
  return <img alt={image.file.name} className="size-full object-cover" src={url} />;
}
