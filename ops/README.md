# Home-server deployment

The app, signaling service, MongoDB, and TURN relay can all run on the same
computer with Docker Compose. Use a wired, always-on Linux host if possible.
The host must be reachable from the public internet: WebRTC cannot connect to
coturn through a standard HTTP-only tunnel.

## Required network setup

1. Give the server a reserved LAN address.
2. Create public DNS records for `imageshare.colinfran.com` and
   `turn.colinfran.com`, both pointing to the home's public IP. Configure
   dynamic DNS if that IP changes.
3. Forward TCP ports 80 and 443 to the host for Caddy/HTTPS.
4. Forward UDP and TCP 3478 and UDP 49160-49200 to the host for coturn.
5. Set `TURN_EXTERNAL_IP` to the public IP and `TURN_PRIVATE_IP` to the host's
   LAN IP. The coturn `external-ip` mapping is needed when running behind NAT.

If the ISP uses CGNAT or blocks inbound UDP, normal router forwarding will not
make TURN reachable. Obtain a public IP or add a separately reachable TURN
relay. A home computer cannot be its own public TURN fallback when outside
clients cannot reach it.

## Configure and run

Create `.env.production` in the repository root; it is ignored by git. Start
from the example, then set the values for your host:

```bash
cp .env.example .env.production
```

- `APP_ORIGIN=https://imageshare.colinfran.com`
- `APP_DOMAIN=imageshare.colinfran.com`
- `MONGODB_URI=mongodb://mongo:27017/?replicaSet=rs0`
- `USESEND_BASE_URL=https://franceschini.email`
- `USESEND_API_KEY` and a verified `AUTH_EMAIL_FROM`
- `AUTH_ALLOWED_EMAILS` as a comma-separated allowlist (start with your own
  email address)
- a unique `BETTER_AUTH_SECRET` and `TURN_SECRET`
- `TURN_REALM=colinfran.com`, `TURN_HOST=turn.colinfran.com`,
  `TURN_EXTERNAL_IP`, and `TURN_PRIVATE_IP`
- `TURN_TLS_ENABLED=false` for the initial TURN/UDP and TURN/TCP setup

Generate secrets locally (for example, `openssl rand -base64 32`) and do not
paste them into chat or commit them. Franceschini Email must have a valid API
key and permit the chosen sender address.

Check Docker is running, then launch:

```bash
docker info
docker compose --env-file .env.production -f ops/compose.yml up -d --build
```

HTTPS comes from the host's own Caddy (the systemd service that also serves the
other sites on this machine), not from a container. Compose publishes the web
app on `127.0.0.1:3020` and signaling on `127.0.0.1:3021`; add the site block
in `ops/Caddyfile` to the host Caddy once:

```bash
sudo tee -a /etc/caddy/Caddyfile < ops/Caddyfile
sudo systemctl reload caddy
```

Caddy then provisions the certificate for the app domain and proxies the
`/signal` WebSocket and signaling API paths to the signaling container. MongoDB
has a persistent Docker volume and is not published to the host. Back up `mongo_data` using a MongoDB-aware backup procedure and
store backups outside this computer.

The included coturn service enables UDP/TCP TURN on port 3478 and a constrained
UDP relay range. TURN-over-TLS is intentionally not enabled until a valid
certificate for the TURN hostname is mounted and configured; `turns:` should
only be enabled in the ICE configuration at that point. If a client network
only permits TURN over TLS on port 443, use a distinct public IP for coturn so
it does not conflict with Caddy.

## Privacy and operations

Keep MongoDB on the private Docker network and the signaling and Next.js
services bound to loopback, reachable only through Caddy. Do not expose port
27017. Configure router and host firewalls to allow
only the web and TURN ports above. Do not enable HTTP request-body logging,
WebSocket frame logging, packet capture, or TURN verbose payload diagnostics.
There is no image upload endpoint; only peer-to-peer WebRTC packets reach coturn.

Presence, tickets, and transfer state live in signaling-process memory. A
restart disconnects active transfers and clears presence; clients must reconnect
and retry. The MVP uses one signaling instance and needs no Redis.
