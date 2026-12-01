import { createHmac, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getAuth } from "@imageshare/auth";
import {
  MAX_BATCH_BYTES,
  validateImageBatch,
  type OfferedImage,
} from "@imageshare/protocol";
import { WebSocket, WebSocketServer } from "ws";

const port = Number(process.env.SIGNALING_PORT ?? 3001);
const appOrigin = process.env.APP_ORIGIN ?? "http://localhost:3000";
const turnHost = process.env.TURN_HOST;
const turnSecret = process.env.TURN_SECRET;
const turnPort = Number(process.env.TURN_PORT ?? 3478);
const turnTlsPort = Number(process.env.TURN_TLS_PORT ?? 5349);
const turnTlsEnabled = process.env.TURN_TLS_ENABLED === "true";

/** A tab that has not sent a heartbeat or presence update for this long is dropped. */
const PRESENCE_TTL_MS = 60_000;

type Session = { userId: string; sessionId: string; expiresAt: number };
/** One signed-in browser tab. Every tab can both send and receive. */
type Peer = {
  socket: WebSocket;
  userId: string;
  sessionId: string;
  cookie: string;
  expiresAt: number;
  clientId?: string;
  label?: string;
  /** The tab is in the foreground, so someone is there to accept a transfer. */
  available: boolean;
  lastCheckedAt: number;
  lastHeartbeatAt: number;
  busy: boolean;
};
type DeviceStatus = "ready" | "busy" | "away";
type Transfer = {
  id: string;
  userId: string;
  senderId: string;
  receiverId: string;
  files: OfferedImage[];
  state: "pending" | "accepted" | "active";
  timeout: NodeJS.Timeout;
};

const peersById = new Map<string, Peer>();
const transfers = new Map<string, Transfer>();
const rateLimits = new Map<string, { count: number; resetsAt: number }>();
const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

function getCookie(request: IncomingMessage) {
  return request.headers.cookie ?? "";
}

/** Signaling is only reachable through Caddy (or directly in development), so the
 * first X-Forwarded-For entry, which Caddy sets, is the visitor's address. */
function clientAddress(request: IncomingMessage) {
  const forwarded = request.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || request.socket.remoteAddress || "unknown";
}

async function getSession(cookie: string): Promise<Session | undefined> {
  if (!cookie) return undefined;
  const result = await getAuth().api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!result?.user || !result.session) return undefined;
  return {
    userId: result.user.id,
    sessionId: result.session.id,
    expiresAt: new Date(result.session.expiresAt).getTime(),
  };
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function rateLimited(key: string, maximum: number, windowMs: number) {
  const now = Date.now();
  const current = rateLimits.get(key);
  if (!current || current.resetsAt <= now) {
    rateLimits.set(key, { count: 1, resetsAt: now + windowMs });
    return false;
  }
  current.count += 1;
  return current.count > maximum;
}

function send(peer: Peer | undefined, message: Record<string, unknown>) {
  if (peer?.socket.readyState === WebSocket.OPEN) {
    peer.socket.send(JSON.stringify(message));
  }
}

function sendError(peer: Peer, code: string, message: string) {
  send(peer, { type: "error", code, message });
}

function isFresh(peer: Peer, now = Date.now()) {
  return now - peer.lastHeartbeatAt < PRESENCE_TTL_MS;
}

function statusOf(peer: Peer): DeviceStatus {
  if (peer.busy) return "busy";
  return peer.available ? "ready" : "away";
}

/** The viewer's other signed-in tabs, on this device or any other. */
function devicesFor(viewer: Peer) {
  const now = Date.now();
  return [...peersById.values()]
    .filter(
      (peer) =>
        peer.userId === viewer.userId &&
        peer.clientId !== viewer.clientId &&
        isFresh(peer, now),
    )
    .map((peer) => ({
      clientId: peer.clientId,
      label: peer.label ?? "Browser",
      status: statusOf(peer),
    }));
}

function publishPresence(userId: string) {
  for (const peer of peersById.values()) {
    if (peer.userId === userId) {
      send(peer, { type: "presence.snapshot", devices: devicesFor(peer) });
    }
  }
}

function cancelTransfer(transfer: Transfer, reason: string, notify = true) {
  clearTimeout(transfer.timeout);
  transfers.delete(transfer.id);
  const sender = peersById.get(transfer.senderId);
  const receiver = peersById.get(transfer.receiverId);
  if (sender) sender.busy = false;
  if (receiver) receiver.busy = false;
  if (notify) {
    send(sender, {
      type: "transfer.cancelled",
      transferId: transfer.id,
      reason,
    });
    send(receiver, {
      type: "transfer.cancelled",
      transferId: transfer.id,
      reason,
    });
  }
  publishPresence(transfer.userId);
}

/** A transfer this peer takes part in, in any state. */
function transferFor(peer: Peer, transferId: unknown) {
  if (typeof transferId !== "string") return undefined;
  const transfer = transfers.get(transferId);
  if (
    !transfer ||
    (peer.clientId !== transfer.senderId && peer.clientId !== transfer.receiverId)
  ) {
    return undefined;
  }
  return transfer;
}

/** A transfer this peer takes part in that the receiver has accepted. */
function activeTransfer(peer: Peer, transferId: unknown) {
  const transfer = transferFor(peer, transferId);
  return transfer?.state === "pending" ? undefined : transfer;
}

async function refreshSession(peer: Peer) {
  if (Date.now() - peer.lastCheckedAt < 30_000) {
    return Date.now() < peer.expiresAt;
  }
  const current = await getSession(peer.cookie);
  peer.lastCheckedAt = Date.now();
  if (
    !current ||
    current.userId !== peer.userId ||
    current.sessionId !== peer.sessionId
  ) {
    return false;
  }
  peer.expiresAt = current.expiresAt;
  return Date.now() < peer.expiresAt;
}

function register(peer: Peer, label?: string) {
  peer.clientId = randomUUID();
  peer.label =
    label?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) || "Browser";
  peer.lastHeartbeatAt = Date.now();
  peer.available = true;
  peersById.set(peer.clientId, peer);
  send(peer, { type: "hello", clientId: peer.clientId });
  publishPresence(peer.userId);
}

async function onMessage(peer: Peer, raw: WebSocket.RawData, isBinary: boolean) {
  if (isBinary) {
    peer.socket.close(1003, "Control channel accepts JSON only");
    return;
  }
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(raw.toString()) as Record<string, unknown>;
  } catch {
    sendError(peer, "INVALID_MESSAGE", "Expected a JSON control message.");
    return;
  }

  if (!(await refreshSession(peer))) {
    peer.socket.close(1008, "Session expired");
    return;
  }

  if (!peer.clientId) {
    if (message.type !== "hello") {
      sendError(peer, "NOT_REGISTERED", "Send hello before other messages.");
      return;
    }
    register(peer, typeof message.label === "string" ? message.label : undefined);
    return;
  }

  if (message.type === "presence.heartbeat") {
    peer.lastHeartbeatAt = Date.now();
    return;
  }

  if (message.type === "presence.set") {
    if (typeof message.available !== "boolean") {
      sendError(peer, "INVALID_PRESENCE", "Invalid presence update.");
      return;
    }
    const changed = peer.available !== message.available;
    peer.available = message.available;
    peer.lastHeartbeatAt = Date.now();
    if (changed) publishPresence(peer.userId);
    return;
  }

  if (message.type === "transfer.request") {
    if (rateLimited(`transfer:${peer.userId}`, 10, 60_000)) {
      sendError(peer, "RATE_LIMITED", "Too many transfer requests. Try again shortly.");
      return;
    }
    const files = message.files;
    const transferId = message.transferId;
    const invalid = Array.isArray(files)
      ? validateImageBatch(files)
      : "Invalid image list.";
    if (invalid) {
      sendError(peer, "INVALID_IMAGES", invalid);
      return;
    }
    const totalBytes = (files as OfferedImage[]).reduce(
      (sum, file) => sum + file.size,
      0,
    );
    if (totalBytes > MAX_BATCH_BYTES) {
      sendError(peer, "BATCH_TOO_LARGE", "The batch exceeds 100 MiB.");
      return;
    }
    if (
      typeof transferId !== "string" ||
      transferId.length > 80 ||
      transfers.has(transferId) ||
      typeof message.targetClientId !== "string"
    ) {
      sendError(peer, "INVALID_TRANSFER", "The transfer request is invalid.");
      return;
    }
    if (peer.busy) {
      sendError(peer, "BUSY", "Finish the current transfer first.");
      return;
    }
    const receiver = peersById.get(message.targetClientId);
    if (
      !receiver ||
      receiver === peer ||
      receiver.userId !== peer.userId ||
      !receiver.available ||
      receiver.busy ||
      !isFresh(receiver)
    ) {
      sendError(peer, "RECEIVER_UNAVAILABLE", "That device is no longer available.");
      publishPresence(peer.userId);
      return;
    }
    const timeout = setTimeout(() => {
      const current = transfers.get(transferId);
      if (current?.state === "pending") {
        cancelTransfer(current, "accept_timeout");
      }
    }, 60_000);
    const transfer: Transfer = {
      id: transferId,
      userId: peer.userId,
      senderId: peer.clientId,
      receiverId: receiver.clientId!,
      files: files as OfferedImage[],
      state: "pending",
      timeout,
    };
    transfers.set(transferId, transfer);
    peer.busy = true;
    receiver.busy = true;
    send(receiver, {
      type: "transfer.request",
      transferId,
      fromClientId: peer.clientId,
      fromLabel: peer.label,
      files: transfer.files,
    });
    send(peer, { type: "transfer.requested", transferId });
    publishPresence(peer.userId);
    return;
  }

  const transferId = message.transferId;
  if (message.type === "transfer.accept" || message.type === "transfer.reject") {
    const transfer = transferFor(peer, transferId);
    if (
      !transfer ||
      transfer.state !== "pending" ||
      peer.clientId !== transfer.receiverId
    ) {
      sendError(peer, "TRANSFER_NOT_PENDING", "This transfer request is no longer active.");
      return;
    }
    if (message.type === "transfer.reject") {
      cancelTransfer(transfer, "rejected");
      return;
    }
    clearTimeout(transfer.timeout);
    transfer.state = "accepted";
    send(peersById.get(transfer.senderId), {
      type: "transfer.accepted",
      transferId,
      peerClientId: transfer.receiverId,
    });
    send(peer, {
      type: "transfer.accepted",
      transferId,
      peerClientId: transfer.senderId,
    });
    return;
  }

  if (message.type === "transfer.cancel") {
    // Either side may cancel, including a sender withdrawing a pending request.
    const transfer = transferFor(peer, transferId);
    if (transfer) cancelTransfer(transfer, "cancelled");
    return;
  }

  if (message.type === "transfer.complete") {
    const transfer = activeTransfer(peer, transferId);
    if (!transfer || peer.clientId !== transfer.receiverId) {
      sendError(peer, "INVALID_COMPLETION", "Only the receiver can complete a transfer.");
      return;
    }
    send(peersById.get(transfer.senderId), {
      type: "transfer.complete",
      transferId,
    });
    send(peer, { type: "transfer.complete", transferId });
    cancelTransfer(transfer, "complete", false);
    return;
  }

  if (message.type === "transfer.progress") {
    const transfer = activeTransfer(peer, transferId);
    const bytesTransferred = message.bytesTransferred;
    const totalBytes = message.totalBytes;
    if (
      !transfer ||
      typeof bytesTransferred !== "number" ||
      typeof totalBytes !== "number" ||
      bytesTransferred < 0 ||
      totalBytes < 0 ||
      totalBytes > MAX_BATCH_BYTES ||
      bytesTransferred > totalBytes
    ) {
      sendError(peer, "INVALID_PROGRESS", "Invalid transfer progress.");
      return;
    }
    const otherId =
      peer.clientId === transfer.senderId ? transfer.receiverId : transfer.senderId;
    send(peersById.get(otherId), {
      type: "transfer.progress",
      transferId,
      bytesTransferred,
      totalBytes,
    });
    return;
  }

  if (
    message.type === "rtc.offer" ||
    message.type === "rtc.answer" ||
    message.type === "rtc.ice"
  ) {
    const transfer = activeTransfer(peer, transferId);
    if (!transfer) {
      sendError(peer, "TRANSFER_NOT_ACTIVE", "No active transfer for signaling.");
      return;
    }
    if (message.type === "rtc.offer" && peer.clientId !== transfer.senderId) {
      sendError(peer, "INVALID_OFFER", "Only the sender creates the connection offer.");
      return;
    }
    const targetId =
      peer.clientId === transfer.senderId ? transfer.receiverId : transfer.senderId;
    const payload =
      message.type === "rtc.ice"
        ? { candidate: message.candidate }
        : { description: message.description };
    send(peersById.get(targetId), {
      type: message.type,
      transferId,
      fromClientId: peer.clientId,
      ...payload,
    });
    if (message.type === "rtc.offer") transfer.state = "active";
    return;
  }

  sendError(peer, "UNKNOWN_MESSAGE", "Unsupported signaling message.");
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const origin = request.headers.origin;
  if (origin && origin !== appOrigin) {
    json(response, 403, { error: "Origin not allowed." });
    return;
  }
  if (origin === appOrigin) {
    response.setHeader("Access-Control-Allow-Origin", appOrigin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": appOrigin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    });
    response.end();
    return;
  }

  if (url.pathname === "/healthz" && request.method === "GET") {
    json(response, 200, { ok: true });
    return;
  }

  if (url.pathname === "/api/ice-config" && request.method === "POST") {
    const session = await getSession(getCookie(request));
    if (!session) {
      json(response, 401, { error: "Sign in again to continue." });
      return;
    }

    const iceServers: RTCIceServer[] = [];
    if (turnHost) iceServers.push({ urls: `stun:${turnHost}:${turnPort}` });
    // A public STUN server too, so devices can still find a direct route when
    // the home relay is unreachable (for example, ports not forwarded yet).
    iceServers.push({ urls: "stun:stun.l.google.com:19302" });
    if (turnHost && turnSecret) {
      const username = `${Math.floor(Date.now() / 1000) + 3600}:${session.userId}`;
      const credential = createHmac("sha1", turnSecret)
        .update(username)
        .digest("base64");
      const urls = [
        `turn:${turnHost}:${turnPort}?transport=udp`,
        `turn:${turnHost}:${turnPort}?transport=tcp`,
      ];
      if (turnTlsEnabled) {
        urls.push(`turns:${turnHost}:${turnTlsPort}?transport=tcp`);
      }
      iceServers.push(
        {
          urls,
          username,
          credential,
        },
      );
    }
    json(response, 200, iceServers);
    return;
  }

  json(response, 404, { error: "Not found." });
});

function reject(socket: import("node:stream").Duplex, status: string) {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

server.on("upgrade", async (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  if (url.pathname !== "/signal") {
    reject(socket, "404 Not Found");
    return;
  }
  // Browsers always send Origin on WebSocket handshakes; requiring an exact
  // match keeps other sites from riding the session cookie.
  if (request.headers.origin !== appOrigin) {
    reject(socket, "403 Forbidden");
    return;
  }
  if (rateLimited(`connect:${clientAddress(request)}`, 30, 60_000)) {
    reject(socket, "429 Too Many Requests");
    return;
  }
  try {
    const cookie = getCookie(request);
    const session = await getSession(cookie);
    if (!session) {
      reject(socket, "401 Unauthorized");
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      onConnection(websocket, {
        socket: websocket,
        ...session,
        cookie,
        lastCheckedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        available: false,
        busy: false,
      });
    });
  } catch {
    reject(socket, "503 Service Unavailable");
  }
});

function onConnection(websocket: WebSocket, peer: Peer) {
  const helloTimeout = setTimeout(() => {
    if (!peer.clientId) websocket.close(1008, "Expected hello");
  }, 5_000);

  websocket.on("message", (data, isBinary) => {
    void onMessage(peer, data, isBinary).catch(() => {
      sendError(peer, "INTERNAL_ERROR", "Could not process signaling message.");
    });
  });
  websocket.on("close", () => {
    clearTimeout(helloTimeout);
    if (!peer.clientId) return;
    peersById.delete(peer.clientId);
    for (const transfer of transfers.values()) {
      if (
        transfer.senderId === peer.clientId ||
        transfer.receiverId === peer.clientId
      ) {
        cancelTransfer(transfer, "peer_disconnected");
      }
    }
    publishPresence(peer.userId);
  });
  websocket.on("error", () => websocket.close());
}

setInterval(() => {
  const now = Date.now();
  for (const [key, value] of rateLimits) {
    if (value.resetsAt <= now) rateLimits.delete(key);
  }
  for (const peer of peersById.values()) {
    if (peer.socket.readyState === WebSocket.OPEN) peer.socket.ping();
    if (!isFresh(peer, now)) peer.socket.close(1001, "Presence expired");
  }
}, 10_000).unref();

server.listen(port, "0.0.0.0", () => {
  console.log(`Signaling service listening on ${port}`);
});
