"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHUNK_BYTES,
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
} from "@imageshare/protocol";
import { authClient } from "@/lib/auth-client";

type DeviceStatus = "ready" | "busy" | "away";
type Device = { clientId: string; label: string; status: DeviceStatus };
type SelectedImage = { file: File; type: ImageType; size: number };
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
  ready: "Ready",
  busy: "Busy with another transfer",
  away: "In the background. Open ImageShare there to send to it.",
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

/** Running from the home screen rather than in a browser tab. */
function isStandalone() {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? "Edge"
    : /Firefox\/|FxiOS\//.test(ua)
      ? "Firefox"
      : /Chrome\/|CriOS\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "this device";
  return isStandalone() ? `ImageShare app on ${os}` : `${browser} on ${os}`;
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

export default function ImageShare() {
  const session = authClient.useSession();
  const userId = session.data?.user.id;

  // Sign-in
  const [standalone, setStandalone] = useState(false);
  const [preferCode, setPreferCode] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");

  // Sharing
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [connected, setConnected] = useState(false);
  const [selfLabel, setSelfLabel] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [selected, setSelected] = useState<SelectedImage[]>([]);
  const [incoming, setIncoming] = useState<Incoming>();
  const [active, setActive] = useState<{ direction: "send" | "receive" }>();
  const [images, setImages] = useState<ReceivedImage[]>([]);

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
  const fileInputRef = useRef<HTMLInputElement>(null);

  const codeMode = standalone || preferCode;
  const signalingHTTPOrigin =
    process.env.NEXT_PUBLIC_SIGNALING_HTTP_URL ??
    (typeof window === "undefined" ? "" : window.location.origin);

  useEffect(() => {
    setStandalone(isStandalone());
  }, []);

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
    (message: string) => {
      transferRef.current = undefined;
      disposePeer();
      setIncoming(undefined);
      setActive(undefined);
      setStatus(message);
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
      endTransfer("Transfer stopped.");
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
      const channel = peer.createDataChannel("imageshare-images", { ordered: true });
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
            setError("Lost the connection to ImageShare.");
            endTransfer("Transfer stopped.");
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
          setIncoming({ transferId, fromLabel, files });
          setActive({ direction: "receive" });
          setStatus("");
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
            setStatus(
              `Receiving ${bytesLabel(Number(message.bytesTransferred) || 0)} of ${bytesLabel(Number(message.totalBytes) || 0)}…`,
            );
          }
          return;
        case "transfer.complete":
          if (current?.direction === "send") {
            setSelected([]);
            if (fileInputRef.current) fileInputRef.current.value = "";
            endTransfer(
              `Sent ${imagesLabel(current.images.length)} to ${current.peerLabel}. Every file was verified on arrival.`,
            );
          } else if (current) {
            endTransfer(`Received ${imagesLabel(current.files.length)} from ${current.peerLabel}.`);
          }
          return;
        case "transfer.cancelled":
          if (current) {
            endTransfer(CANCEL_REASONS[String(message.reason)] ?? CANCEL_REASONS.cancelled!);
          }
          return;
        case "error":
          setError(String(message.message ?? "Signaling error."));
          // A refused request never gets a transfer.requested acknowledgement.
          if (transfer?.direction === "send" && !transfer.requested) endTransfer("");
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
      setConnected(false);
      setDevices([]);
    };
  }, [disposePeer, userId]);

  // ---- Actions -------------------------------------------------------------

  const requestSignIn = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setSubmitting(true);
    try {
      if (codeMode) {
        const result = await authClient.emailOtp.sendVerificationOtp({
          email,
          type: "sign-in",
        });
        if (result.error) {
          setError(result.error.message ?? "Could not send a sign-in code.");
          return;
        }
        setCode("");
        setCodeSent(true);
        setNotice(`We emailed a 6-digit code to ${email}. It expires in 5 minutes.`);
      } else {
        const result = await authClient.signIn.magicLink({ email, callbackURL: "/" });
        if (result.error) {
          setError(result.error.message ?? "Could not send a sign-in link.");
          return;
        }
        setNotice("Check your email for a sign-in link. Open it in this browser.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const verifyCode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const result = await authClient.signIn.emailOtp({ email, otp: code.trim() });
      if (result.error) {
        setError(result.error.message ?? "That code didn't work. Check it and try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const chooseImages = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    setError("");
    setSelected([]);
    if (files.length === 0) return;
    const chosen: SelectedImage[] = [];
    for (const file of files) {
      const type = sniffImageType(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
      if (!type) {
        setError(`${file.name} isn't a JPEG, PNG, GIF, WebP, or HEIC image.`);
        input.value = "";
        return;
      }
      chosen.push({ file, type, size: file.size });
    }
    const invalid = validateImageBatch(chosen.map(({ size, type }) => ({ size, type })));
    if (invalid) {
      setError(invalid);
      input.value = "";
      return;
    }
    setSelected(chosen);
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
    setActive({ direction: "send" });
    setStatus(`Asking ${device.label}…`);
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
    else endTransfer("Request declined.");
  };

  const cancel = () => {
    const transfer = transferRef.current;
    if (!transfer) return;
    send({ type: "transfer.cancel", transferId: transfer.id });
    endTransfer("Transfer cancelled.");
  };

  const download = (image: ReceivedImage, index: number) => {
    const extension = image.type.split("/")[1] ?? "img";
    const anchor = document.createElement("a");
    anchor.href = image.url;
    anchor.download = `imageshare-${index + 1}.${extension}`;
    anchor.click();
  };

  const clearImages = () => {
    imageUrlsRef.current.forEach(URL.revokeObjectURL);
    imageUrlsRef.current = [];
    setImages([]);
  };

  // ---- Views ---------------------------------------------------------------

  if (session.isPending) {
    return <main className="shell">Checking session…</main>;
  }

  if (typeof window !== "undefined" && !window.isSecureContext) {
    return (
      <main className="shell">
        <section className="card narrow">
          <h1>ImageShare needs HTTPS</h1>
          <p>
            Open this page over https:// (or on localhost). Browsers only allow the
            encryption and file checks ImageShare uses on secure pages.
          </p>
        </section>
      </main>
    );
  }

  if (!session.data?.user) {
    return (
      <main className="shell">
        <section className="card narrow">
          <p className="eyebrow">Private, direct image sharing</p>
          <h1>ImageShare</h1>
          <p>
            Sign in on each device you want to share between, such as your phone
            and your computer. Images go straight from one to the other.
          </p>
          {codeMode && codeSent ? (
            <form onSubmit={(event) => void verifyCode(event)}>
              <label>
                Sign-in code
                <input
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  maxLength={6}
                  pattern="[0-9]{6}"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))}
                />
              </label>
              <div className="actions">
                <button disabled={submitting} type="submit">
                  Sign in
                </button>
                <button
                  className="secondary"
                  onClick={() => {
                    setCodeSent(false);
                    setNotice("");
                    setError("");
                  }}
                  type="button"
                >
                  Use a different email
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={(event) => void requestSignIn(event)}>
              <label>
                Email address
                <input
                  autoComplete="email"
                  required
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <button disabled={submitting} type="submit">
                {codeMode ? "Email me a sign-in code" : "Email me a sign-in link"}
              </button>
            </form>
          )}
          <p className="status muted">{notice}</p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {!standalone && (
            <button
              className="link"
              onClick={() => {
                setPreferCode(!preferCode);
                setCodeSent(false);
                setNotice("");
                setError("");
              }}
              type="button"
            >
              {preferCode ? "Sign in with an email link instead" : "Sign in with a code instead"}
            </button>
          )}
        </section>
      </main>
    );
  }

  const busy = Boolean(active);
  const selectedBytes = selected.reduce((sum, image) => sum + image.size, 0);
  const incomingBytes = incoming?.files.reduce((sum, file) => sum + file.size, 0) ?? 0;

  return (
    <main className="shell">
      <section className="card">
        <div className="toolbar">
          <div>
            <p className="eyebrow">ImageShare</p>
            <p className="muted small">
              {session.data.user.email}
              <br />
              {selfLabel}
              {connected ? "" : " · Connecting…"}
            </p>
          </div>
          <button className="secondary" onClick={() => void authClient.signOut()} type="button">
            Sign out
          </button>
        </div>

        <p className="status" aria-live="polite">
          {status}
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        {incoming && (
          <section className="incoming" aria-live="assertive">
            <h2>Incoming images</h2>
            <p>
              {incoming.fromLabel} wants to send {imagesLabel(incoming.files.length)},{" "}
              {bytesLabel(incomingBytes)} in total. Nothing is sent until you accept.
            </p>
            <div className="actions">
              <button onClick={() => respond(true)} type="button">
                Accept
              </button>
              <button className="secondary" onClick={() => respond(false)} type="button">
                Decline
              </button>
            </div>
          </section>
        )}
        {active && !incoming && (
          <button className="secondary" onClick={cancel} type="button">
            Cancel transfer
          </button>
        )}

        <h2>Send images</h2>
        <label className="picker">
          <span>
            Choose up to {MAX_BATCH_FILES} images: JPEG, PNG, GIF, WebP, or HEIC, up to{" "}
            {bytesLabel(MAX_IMAGE_BYTES)} each.
          </span>
          <input
            accept="image/*"
            disabled={busy}
            multiple
            onChange={(event) => void chooseImages(event)}
            ref={fileInputRef}
            type="file"
          />
        </label>
        {selected.length > 0 && (
          <p className="muted">
            {imagesLabel(selected.length)} selected, {bytesLabel(selectedBytes)}. Choose a
            device to send to.
          </p>
        )}

        <h3>Your other devices</h3>
        {devices.length === 0 ? (
          <p className="muted">
            {connected
              ? "None yet. Open ImageShare on another device or browser and sign in with the same email."
              : "Connecting…"}
          </p>
        ) : (
          devices.map((device) => (
            <div className="device" key={device.clientId}>
              <div>
                <p>{device.label}</p>
                <p className="muted small">{DEVICE_STATUS_TEXT[device.status]}</p>
              </div>
              <button
                disabled={
                  !connected || busy || selected.length === 0 || device.status !== "ready"
                }
                onClick={() => sendTo(device)}
                type="button"
              >
                Send
              </button>
            </div>
          ))
        )}

        {images.length > 0 && (
          <>
            <h2>Received images</h2>
            <div className="image-grid">
              {images.map((image, index) => (
                <div className="received" key={image.url}>
                  {image.previewable ? (
                    // A local in-memory Blob URL, never a remote image.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img alt={`Received image ${index + 1}`} src={image.url} />
                  ) : (
                    <p className="muted">Preview unavailable for {image.type}.</p>
                  )}
                  <p className="small">{bytesLabel(image.size)}</p>
                  <button onClick={() => download(image, index)} type="button">
                    Download
                  </button>
                </div>
              ))}
            </div>
            <button className="secondary" onClick={clearImages} type="button">
              Clear received images
            </button>
          </>
        )}

        <p className="muted small footnote">
          Images go directly between your devices over an encrypted WebRTC connection.
          If a direct connection isn&apos;t possible, a relay forwards the encrypted
          traffic. Images are never uploaded to or stored on the server, and received
          images are kept only in this page until you close it.
        </p>
      </section>
    </main>
  );
}
