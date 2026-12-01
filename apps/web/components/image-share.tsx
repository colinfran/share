"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_IMAGE_BYTES,
  type OfferedImage,
} from "@imageshare/protocol";
import { authClient } from "@/lib/auth-client";

type Receiver = { clientId: string; label: string; available: boolean };
type Incoming = {
  transferId: string;
  senderClientId: string;
  files: OfferedImage[];
};
type ReceivedImage = {
  url?: string;
  type: string;
  size: number;
  previewable: boolean;
};
type CurrentFile = {
  index: number;
  size: number;
  type: string;
  sha256: string;
  received: number;
  parts: ArrayBuffer[];
};

function sniffImageType(bytes: Uint8Array) {
  const ascii = (start: number, length: number) =>
    String.fromCharCode(...bytes.slice(start, start + length));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  if (ascii(4, 4) === "ftyp") {
    const brand = ascii(8, 4);
    if (["heic", "heix", "hevc", "hevx"].includes(brand)) return "image/heic";
    if (["mif1", "msf1"].includes(brand)) return "image/heif";
  }
  return undefined;
}

const HASH_PATTERN = /^[a-f0-9]{64}$/;

function bytesLabel(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

export default function ImageShare() {
  const session = authClient.useSession();
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [receivers, setReceivers] = useState<Receiver[]>([]);
  const [incoming, setIncoming] = useState<Incoming>();
  const [images, setImages] = useState<ReceivedImage[]>([]);
  const [transferStatus, setTransferStatus] = useState("");
  const socketRef = useRef<WebSocket | undefined>(undefined);
  const peerRef = useRef<RTCPeerConnection | undefined>(undefined);
  const channelRef = useRef<RTCDataChannel | undefined>(undefined);
  const transferRef = useRef<Incoming | undefined>(undefined);
  const currentFileRef = useRef<CurrentFile | undefined>(undefined);
  const receivedCountRef = useRef(0);
  const dataQueueRef = useRef(Promise.resolve());
  const iceQueueRef = useRef<RTCIceCandidateInit[]>([]);
  const imageUrlsRef = useRef<string[]>([]);

  const send = useCallback((message: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }, []);

  const signalingHTTPOrigin =
    process.env.NEXT_PUBLIC_SIGNALING_HTTP_URL ??
    (typeof window === "undefined" ? "" : window.location.origin);

  const disposePeer = useCallback(() => {
    channelRef.current?.close();
    peerRef.current?.close();
    channelRef.current = undefined;
    peerRef.current = undefined;
    currentFileRef.current = undefined;
    iceQueueRef.current = [];
  }, []);

  const handleData = useCallback(
    async (data: string | ArrayBuffer) => {
      if (typeof data !== "string") {
        const current = currentFileRef.current;
        if (!current) throw new Error("Received image data without a manifest.");
        const chunk = data;
        current.received += chunk.byteLength;
        if (current.received > current.size) {
          throw new Error("Received more image data than declared.");
        }
        current.parts.push(chunk);
        return;
      }

      const message = JSON.parse(data) as Record<string, unknown>;
      if (message.type === "file-start") {
        if (
          typeof message.index !== "number" ||
          typeof message.size !== "number" ||
          typeof message.mime !== "string" ||
          typeof message.sha256 !== "string" ||
          !HASH_PATTERN.test(message.sha256) ||
          !Number.isSafeInteger(message.size) ||
          message.size <= 0 ||
          message.size > MAX_IMAGE_BYTES
        ) {
          throw new Error("The sender provided an invalid image manifest.");
        }
        const expected =
          typeof message.index === "number"
            ? transferRef.current?.files[message.index]
            : undefined;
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
          type: message.mime,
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
        const firstChunk = current.parts[0];
        if (!firstChunk || sniffImageType(new Uint8Array(firstChunk)) !== current.type) {
          throw new Error("The image bytes do not match the declared format.");
        }
        const digest = hex(
          await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
        );
        if (digest !== current.sha256) {
          throw new Error("Image integrity verification failed.");
        }

        const previewable = [
          "image/jpeg",
          "image/png",
          "image/gif",
          "image/webp",
        ].includes(current.type);
        const url = URL.createObjectURL(blob);
        imageUrlsRef.current.push(url);
        setImages((previous) => [
          ...previous,
          {
            url,
            type: current.type,
            size: current.size,
            previewable,
          },
        ]);
        channelRef.current?.send(
          JSON.stringify({ type: "file-ack", index: current.index }),
        );
        receivedCountRef.current += 1;
        currentFileRef.current = undefined;
        return;
      }

      if (message.type === "batch-end") {
        const transfer = transferRef.current;
        if (!transfer) throw new Error("No active transfer.");
        if (receivedCountRef.current !== transfer.files.length) {
          throw new Error("The batch ended before all images were verified.");
        }
        send({ type: "transfer.complete", transferId: transfer.transferId });
        setTransferStatus("Transfer complete.");
      }
    },
    [send],
  );

  const connectPeer = useCallback(async () => {
    const response = await fetch(
      new URL("/api/ice-config", signalingHTTPOrigin),
      {
      method: "POST",
      cache: "no-store",
        credentials: "include",
      },
    );
    if (!response.ok) throw new Error("Could not retrieve ICE configuration.");
    const iceServers = (await response.json()) as RTCIceServer[];
    disposePeer();

    const peer = new RTCPeerConnection({ iceServers });
    peerRef.current = peer;
    peer.onicecandidate = (event) => {
      if (event.candidate) {
        send({
          type: "rtc.ice",
          transferId: transferRef.current?.transferId,
          candidate: event.candidate.toJSON(),
        });
      }
    };
    peer.ondatachannel = (event) => {
      const channel = event.channel;
      channel.binaryType = "arraybuffer";
      channelRef.current = channel;
      channel.onmessage = (message) => {
        dataQueueRef.current = dataQueueRef.current
          .then(() => handleData(message.data))
          .catch((reason: unknown) => {
            const text =
              reason instanceof Error ? reason.message : "Image receive failed.";
            setError(text);
            send({
              type: "transfer.cancel",
              transferId: transferRef.current?.transferId,
              reason: "receive_failed",
            });
          });
      };
      channel.onopen = () => setTransferStatus("Receiving images…");
      channel.onclose = () => {
        if (transferRef.current) setTransferStatus("Connection closed.");
      };
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        setTransferStatus("Peer connection failed.");
      }
    };
    return peer;
  }, [disposePeer, handleData, send, signalingHTTPOrigin]);

  useEffect(() => {
    if (!session.data?.user) return;

    const configuredURL = process.env.NEXT_PUBLIC_SIGNALING_URL;
    const url =
      configuredURL ??
      `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/signal`;
    const socket = new WebSocket(url);
    socketRef.current = socket;

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          type: "hello",
          role: "browser",
          label: `${navigator.userAgent.includes("Safari") ? "Safari" : navigator.userAgent.includes("Firefox") ? "Firefox" : "Browser"} on ${navigator.platform || "device"}`,
        }),
      );
      if (document.visibilityState !== "visible") {
        socket.send(JSON.stringify({ type: "presence.set", available: false }));
      }
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (message.type === "hello") {
        if (document.visibilityState !== "visible") {
          send({ type: "presence.set", available: false });
        }
      } else if (message.type === "presence.snapshot") {
        setReceivers((message.receivers as Receiver[]) ?? []);
      } else if (message.type === "transfer.request") {
        const request: Incoming = {
          transferId: String(message.transferId),
          senderClientId: String(message.fromClientId),
          files: message.files as OfferedImage[],
        };
        transferRef.current = request;
        receivedCountRef.current = 0;
        setIncoming(request);
        setTransferStatus("Review the request before accepting.");
      } else if (message.type === "transfer.accepted") {
        setTransferStatus("Preparing secure connection…");
      } else if (message.type === "rtc.offer") {
        void (async () => {
          const peer = peerRef.current ?? (await connectPeer());
          await peer.setRemoteDescription(
            new RTCSessionDescription(message.description as RTCSessionDescriptionInit),
          );
          for (const candidate of iceQueueRef.current) {
            await peer.addIceCandidate(candidate);
          }
          iceQueueRef.current = [];
          const answer = await peer.createAnswer();
          await peer.setLocalDescription(answer);
          send({
            type: "rtc.answer",
            transferId: message.transferId,
            toClientId: message.fromClientId,
            description: peer.localDescription,
          });
        })().catch((reason: unknown) => {
          setError(reason instanceof Error ? reason.message : "Could not answer offer.");
        });
      } else if (message.type === "rtc.ice") {
        const candidate = message.candidate as RTCIceCandidateInit;
        if (peerRef.current?.remoteDescription) {
          void peerRef.current.addIceCandidate(candidate);
        } else {
          iceQueueRef.current.push(candidate);
        }
      } else if (message.type === "transfer.progress") {
        setTransferStatus(
          `Receiving ${bytesLabel(Number(message.bytesTransferred) || 0)} of ${bytesLabel(Number(message.totalBytes) || 0)}…`,
        );
      } else if (message.type === "transfer.complete") {
        setIncoming(undefined);
        transferRef.current = undefined;
        disposePeer();
        setTransferStatus("Transfer complete.");
      } else if (message.type === "transfer.cancelled") {
        setIncoming(undefined);
        transferRef.current = undefined;
        disposePeer();
        setTransferStatus("Transfer cancelled.");
      } else if (message.type === "error") {
        setError(String(message.message ?? "Signaling error."));
      }
    };
    socket.onerror = () => setError("Signaling connection failed.");
    socket.onclose = () => {
      setReceivers([]);
      setTransferStatus("Disconnected. Reopen this page to receive images.");
    };

    const heartbeat = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type:
              document.visibilityState === "visible"
                ? "presence.heartbeat"
                : "presence.set",
            ...(document.visibilityState === "visible"
              ? {}
              : { available: false }),
          }),
        );
      }
    }, 20_000);
    const visibilityHandler = () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "presence.set",
            available: document.visibilityState === "visible",
          }),
        );
      }
    };
    document.addEventListener("visibilitychange", visibilityHandler);

    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", visibilityHandler);
      socket.close();
      socketRef.current = undefined;
      disposePeer();
      imageUrlsRef.current.forEach(URL.revokeObjectURL);
      imageUrlsRef.current = [];
    };
  }, [connectPeer, disposePeer, send, session.data?.user]);

  const sendMagicLink = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    const result = await authClient.signIn.magicLink({
      email,
      callbackURL: "/",
      metadata: { client: "web" },
    });
    if (result.error) {
      setError(result.error.message ?? "Could not send sign-in link.");
      return;
    }
    setNotice("Check your email for a sign-in link.");
  };

  const respond = (accept: boolean) => {
    if (!incoming) return;
    send({
      type: accept ? "transfer.accept" : "transfer.reject",
      transferId: incoming.transferId,
    });
    if (!accept) {
      setIncoming(undefined);
      transferRef.current = undefined;
      setTransferStatus("Request declined.");
    } else {
      setTransferStatus("Connecting to iPhone…");
    }
  };

  const download = (image: ReceivedImage, index: number) => {
    if (!image.url) return;
    const extension = image.type.split("/")[1]?.replace("heic", "heic") ?? "img";
    const anchor = document.createElement("a");
    anchor.href = image.url;
    anchor.download = `imageshare-${index + 1}.${extension}`;
    anchor.click();
  };

  if (session.isPending) {
    return <main className="shell">Checking session…</main>;
  }

  if (!session.data?.user) {
    return (
      <main className="shell">
        <section className="card narrow">
          <p className="eyebrow">Private, direct image sharing</p>
          <h1>ImageShare</h1>
          <p>
            Sign in with an email link. Keep this page open to receive images
            from your iPhone.
          </p>
          <form onSubmit={sendMagicLink}>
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
            <button type="submit">Email me a sign-in link</button>
          </form>
          <p className="status muted">{notice}</p>
          {error && <p className="error">{error}</p>}
        </section>
      </main>
    );
  }

  const totalOffered =
    incoming?.files.reduce((sum, file) => sum + file.size, 0) ?? 0;

  return (
    <main className="shell">
      <section className="card">
        <div className="toolbar">
          <div>
            <p className="eyebrow">Receiving session</p>
            <h1>ImageShare</h1>
            <p className="muted">{session.data.user.email}</p>
          </div>
          <button onClick={() => void authClient.signOut()} type="button">
            Sign out
          </button>
        </div>

        <p className="status" aria-live="polite">
          {transferStatus || "This browser tab is ready to receive."}
        </p>
        {error && <p className="error">{error}</p>}
        <h2>Connected iPhones</h2>
        {receivers.length === 0 ? (
          <p className="muted">
            Open ImageShare on your iPhone and keep it in the foreground.
          </p>
        ) : (
          receivers.map((receiver) => (
            <div className="receiver" key={receiver.clientId}>
              <span>{receiver.label}</span>
              <span className="muted">
                {receiver.available ? "Ready" : "Sending"}
              </span>
            </div>
          ))
        )}

        {incoming && (
          <section className="incoming" aria-live="polite">
            <div>
              <h2>Incoming images</h2>
              <p>
                {incoming.files.length} image(s), {bytesLabel(totalOffered)}{" "}
                total. The sender will not send bytes until you accept.
              </p>
              {incoming.files.map((file, index) => (
                <p className="muted" key={`${file.type}-${index}`}>
                  Image {index + 1}: {file.type}, {bytesLabel(file.size)}
                </p>
              ))}
            </div>
            <button onClick={() => respond(true)} type="button">
              Accept
            </button>
            <button onClick={() => respond(false)} type="button">
              Decline
            </button>
          </section>
        )}

        {images.length > 0 && (
          <>
            <h2>Received images</h2>
            <div className="image-grid">
              {images.map((image, index) => (
                <div className="received" key={`${image.url}-${index}`}>
                  {image.previewable && image.url ? (
                    // This is a local in-memory Blob URL, never a remote image URL.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img alt={`Received image ${index + 1}`} src={image.url} />
                  ) : (
                    <p className="muted">
                      Preview unavailable for {image.type}.
                    </p>
                  )}
                  <p>{bytesLabel(image.size)}</p>
                  <button onClick={() => download(image, index)} type="button">
                    Download
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                imageUrlsRef.current.forEach(URL.revokeObjectURL);
                imageUrlsRef.current = [];
                setImages([]);
              }}
              type="button"
            >
              Clear received images
            </button>
          </>
        )}

        <p className="muted">
          Images travel directly over an encrypted WebRTC connection where
          possible. A TURN server may temporarily relay encrypted traffic; no
          image file is uploaded to or stored by the application server.
        </p>
      </section>
    </main>
  );
}
