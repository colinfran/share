import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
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
const turnRealm = process.env.TURN_REALM ?? turnHost;
const turnSecret = process.env.TURN_SECRET;
const turnPort = Number(process.env.TURN_PORT ?? 3478);
const turnTlsPort = Number(process.env.TURN_TLS_PORT ?? 5349);
const turnTlsEnabled = process.env.TURN_TLS_ENABLED === "true";

type Role = "browser" | "ios";
type Session = { userId: string; sessionId: string; expiresAt: number };
type Peer = {
  socket: WebSocket;
  userId: string;
  sessionId: string;
  cookie: string;
  expiresAt: number;
  clientId?: string;
  role?: Role;
  label?: string;
  available: boolean;
  lastCheckedAt: number;
  lastHeartbeatAt: number;
  busy: boolean;
};
type Ticket = {
  userId: string;
  sessionId: string;
  cookie: string;
  expiresAt: number;
};
type Transfer = {
  id: string;
  userId: string;
  senderId: string;
  receiverId: string;
  files: OfferedImage[];
  state: "pending" | "accepted" | "active";
  timeout: NodeJS.Timeout;
};

const peers = new Map<WebSocket, Peer>();
const peersById = new Map<string, Peer>();
const tickets = new Map<string, Ticket>();
const transfers = new Map<string, Transfer>();
const rateLimits = new Map<string, { count: number; resetsAt: number }>();
const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

function getCookie(request: IncomingMessage) {
  return request.headers.cookie ?? "";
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

function json(response: import("node:http").ServerResponse, status: number, body: unknown) {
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

function receiversFor(userId: string) {
  const now = Date.now();
  return [...peersById.values()]
    .filter(
      (peer) =>
        peer.userId === userId &&
        peer.role === "browser" &&
        !peer.busy &&
        peer.available &&
        now - peer.lastHeartbeatAt < 60_000,
    )
    .map((peer) => ({
      clientId: peer.clientId,
      label: peer.label ?? "Browser tab",
      available: true,
    }));
}

function publishReceivers(userId: string) {
  const receivers = receiversFor(userId);
  for (const peer of peersById.values()) {
    if (peer.userId === userId && peer.role === "ios") {
      send(peer, { type: "presence.snapshot", receivers });
    }
  }
}

function cancelTransfer(transfer: Transfer, reason: string, notify = true) {
  clearTimeout(transfer.timeout);
  transfers.delete(transfer.id);
  const sender = peersById.get(transfer.senderId);
  const receiver = peersById.get(transfer.receiverId);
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
  publishReceivers(transfer.userId);
}

function activeTransfer(peer: Peer, transferId: unknown) {
  if (typeof transferId !== "string") return undefined;
  const transfer = transfers.get(transferId);
  if (
    !transfer ||
    transfer.state === "pending" ||
    (peer.clientId !== transfer.senderId && peer.clientId !== transfer.receiverId)
  ) {
    return undefined;
  }
  return transfer;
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

function register(peer: Peer, role: Role, label?: string) {
  if (peer.role) return;
  peer.role = role;
  peer.clientId = randomUUID();
  peer.label =
    role === "browser"
      ? (label?.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 60) || "Browser tab")
      : undefined;
  peer.lastHeartbeatAt = Date.now();
  peer.available = role === "browser";
  peersById.set(peer.clientId, peer);
  send(peer, { type: "hello", clientId: peer.clientId });
  publishReceivers(peer.userId);
}

async function consumeTicket(ticketValue: unknown): Promise<Ticket | undefined> {
  if (typeof ticketValue !== "string") return undefined;
  const ticket = tickets.get(ticketValue);
  tickets.delete(ticketValue);
  if (!ticket || ticket.expiresAt <= Date.now()) return undefined;
  const session = await getSession(ticket.cookie);
  if (
    !session ||
    session.userId !== ticket.userId ||
    session.sessionId !== ticket.sessionId
  ) {
    return undefined;
  }
  return ticket;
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

  if (!peer.role && message.type === "auth.ticket") {
    const ticket = await consumeTicket(message.ticket);
    if (!ticket) {
      peer.socket.close(1008, "Signaling ticket expired");
      return;
    }
    peer.userId = ticket.userId;
    peer.sessionId = ticket.sessionId;
    peer.cookie = ticket.cookie;
    peer.expiresAt = ticket.expiresAt;
    peer.lastCheckedAt = Date.now();
    send(peer, { type: "auth.ok" });
    return;
  }

  if (!peer.role && message.type === "hello") {
    if (message.role !== "browser" && message.role !== "ios") {
      sendError(peer, "INVALID_ROLE", "Unsupported client role.");
      return;
    }
    if (!(await refreshSession(peer))) {
      peer.socket.close(1008, "Session expired");
      return;
    }
    register(peer, message.role, typeof message.label === "string" ? message.label : undefined);
    return;
  }

  if (!peer.role || !peer.clientId) {
    sendError(peer, "NOT_AUTHENTICATED", "Authenticate before sending messages.");
    return;
  }
  if (!(await refreshSession(peer))) {
    peer.socket.close(1008, "Session expired");
    return;
  }

  if (message.type === "presence.heartbeat") {
    peer.lastHeartbeatAt = Date.now();
    if (peer.role === "browser") publishReceivers(peer.userId);
    return;
  }

  if (message.type === "presence.set") {
    if (peer.role !== "browser" || typeof message.available !== "boolean") {
      sendError(peer, "INVALID_PRESENCE", "Invalid presence update.");
      return;
    }
    peer.available = message.available;
    peer.lastHeartbeatAt = Date.now();
    publishReceivers(peer.userId);
    return;
  }

  if (message.type === "transfer.request") {
    if (peer.role !== "ios") {
      sendError(peer, "INVALID_SENDER", "Only the iPhone app can send images.");
      return;
    }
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
    const receiver = peersById.get(message.targetClientId);
    if (
      !receiver ||
      receiver.userId !== peer.userId ||
      receiver.role !== "browser" ||
      receiver.busy ||
      Date.now() - receiver.lastHeartbeatAt >= 60_000
    ) {
      sendError(peer, "RECEIVER_UNAVAILABLE", "That browser tab is no longer available.");
      publishReceivers(peer.userId);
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
    receiver.busy = true;
    send(receiver, {
      type: "transfer.request",
      transferId,
      fromClientId: peer.clientId,
      files: transfer.files,
    });
    send(peer, { type: "transfer.requested", transferId });
    publishReceivers(peer.userId);
    return;
  }

  const transferId = message.transferId;
  if (message.type === "transfer.accept" || message.type === "transfer.reject") {
    const transfer =
      typeof transferId === "string" ? transfers.get(transferId) : undefined;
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
    const transfer = activeTransfer(peer, transferId);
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

  if (
    (url.pathname === "/api/realtime-ticket" ||
      url.pathname === "/api/ice-config") &&
    request.method === "POST"
  ) {
    const cookie = getCookie(request);
    const session = await getSession(cookie);
    if (!session) {
      json(response, 401, { error: "Sign in again to continue." });
      return;
    }

    if (url.pathname === "/api/realtime-ticket") {
      const clientIP = request.socket.remoteAddress ?? "unknown";
      if (rateLimited(`ticket:${clientIP}`, 30, 60_000)) {
        json(response, 429, { error: "Too many signaling connections." });
        return;
      }
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, {
        userId: session.userId,
        sessionId: session.sessionId,
        cookie,
        expiresAt: Date.now() + 30_000,
      });
      json(response, 200, { ticket, expiresIn: 30 });
      return;
    }

    const iceServers: RTCIceServer[] = [];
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
    if (turnHost) {
      iceServers.unshift({ urls: `stun:${turnHost}:${turnPort}` });
    } else {
      iceServers.unshift({ urls: "stun:stun.l.google.com:19302" });
    }
    json(response, 200, iceServers);
    return;
  }

  json(response, 404, { error: "Not found." });
});

server.on("upgrade", async (request, socket, head) => {
  const origin = request.headers.origin;
  if (origin && origin !== appOrigin) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  try {
    const cookie = getCookie(request);
    const session = await getSession(cookie);
    if (cookie && !session) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      const peer: Peer | undefined = session
        ? {
            socket: websocket,
            ...session,
            cookie,
            lastCheckedAt: Date.now(),
            lastHeartbeatAt: Date.now(),
            available: false,
            busy: false,
          }
        : undefined;
      if (peer) peers.set(websocket, peer);
      websocketServer.emit("connection", websocket, request, peer);
    });
  } catch {
    socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    socket.destroy();
  }
});

websocketServer.on(
  "connection",
  (websocket: WebSocket, _request: IncomingMessage, initialPeer?: Peer) => {
    const peer =
      initialPeer ??
      ({
        socket: websocket,
        userId: "",
        sessionId: "",
        cookie: "",
        expiresAt: 0,
        lastCheckedAt: 0,
        lastHeartbeatAt: Date.now(),
        available: false,
        busy: false,
      } satisfies Peer);
    peers.set(websocket, peer);

    const authTimeout = setTimeout(() => {
      if (!peer.role) websocket.close(1008, "Authentication required");
    }, 5_000);

    websocket.on("message", (data, isBinary) => {
      void onMessage(peer, data, isBinary).catch(() => {
        sendError(peer, "INTERNAL_ERROR", "Could not process signaling message.");
      });
    });
    websocket.on("close", () => {
      clearTimeout(authTimeout);
      peers.delete(websocket);
      if (peer.clientId) peersById.delete(peer.clientId);
      for (const transfer of transfers.values()) {
        if (
          transfer.senderId === peer.clientId ||
          transfer.receiverId === peer.clientId
        ) {
          cancelTransfer(transfer, "peer_disconnected");
        }
      }
      if (peer.userId) publishReceivers(peer.userId);
    });
    websocket.on("error", () => websocket.close());
    if (initialPeer) clearTimeout(authTimeout);
  },
);

setInterval(() => {
  const now = Date.now();
  for (const [ticket, value] of tickets) {
    if (value.expiresAt <= now) tickets.delete(ticket);
  }
  for (const [key, value] of rateLimits) {
    if (value.resetsAt <= now) rateLimits.delete(key);
  }
  for (const peer of peersById.values()) {
    if (peer.socket.readyState === WebSocket.OPEN) peer.socket.ping();
    if (peer.role === "browser" && now - peer.lastHeartbeatAt >= 60_000) {
      peer.socket.close(1001, "Presence expired");
    }
  }
}, 10_000).unref();

server.listen(port, "0.0.0.0", () => {
  console.log(`Signaling service listening on ${port}`);
});
