# Home-server deployment

The app, signaling service, MongoDB, and TURN relay can all run on the same
computer with Docker Compose. Use a wired, always-on Linux host if possible.
The host must be reachable from the public internet: WebRTC cannot connect to
coturn through a standard HTTP-only tunnel.

## Required network setup

1. Give the server a reserved LAN address.
2. Create public DNS records for `share.colinfran.com` and
   `turn.colinfran.com`, both pointing to the home's public IP. Configure
   dynamic DNS if that IP changes.
3. Forward TCP ports 80 and 443 to the host for Caddy/HTTPS. That is the only
   forwarding required: the TURN relay is reached through Caddy on port 443
   (see "TURN relay" below).
4. Set `TURN_EXTERNAL_IP` to the public IP and `TURN_PRIVATE_IP` to the host's
   LAN IP. The coturn `external-ip` mapping is needed when running behind NAT.

Optional: forwarding UDP and TCP 3478 lets clients on open networks use the
relay over UDP, which is a little faster than TLS. The relay port range
(49160-49200) never needs forwarding, because when both devices are relayed
their traffic stays inside coturn.

If the ISP uses CGNAT, nothing on this host is reachable from outside, so the
app itself will not work either. Obtain a public IP first.

## Configure and run

Create `.env.production` in the repository root; it is ignored by git. Start
from the example, then set the values for your host:

```bash
cp .env.example .env.production
```

- `APP_ORIGIN=https://share.colinfran.com`
- `APP_DOMAIN=share.colinfran.com`
- `MONGODB_URI=mongodb://mongo:27017/?replicaSet=rs0`
- `USESEND_BASE_URL=https://franceschini.email`
- `USESEND_API_KEY` and a verified `AUTH_EMAIL_FROM`
- `AUTH_ALLOWED_EMAILS` as a comma-separated allowlist (start with your own
  email address)
- a unique `BETTER_AUTH_SECRET` and `TURN_SECRET`
- `TURN_REALM=colinfran.com`, `TURN_HOST=turn.colinfran.com`,
  `TURN_EXTERNAL_IP`, and `TURN_PRIVATE_IP`
- `TURN_TLS_ENABLED=true` and `TURN_TLS_PORT=443` once the host Caddy has the
  TURN route described below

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

## TURN relay

Work and school networks usually block the UDP and unusual ports that direct
WebRTC connections need, so transfers there go through coturn. Those networks
almost always allow port 443, so the host Caddy shares 443 with coturn by
hostname: its layer4 listener wrapper (already used to pass `franceschini.tv`
through) ends TLS for `turn.colinfran.com` and hands plain TURN to coturn. Add
this route inside `servers :443 { listener_wrappers { layer4 { ... } } }` in
`/etc/caddy/Caddyfile`, after the existing routes:

```caddyfile
@turn tls sni turn.colinfran.com
route @turn {
	tls
	proxy {
		upstream 127.0.0.1:3478
	}
}
```

and a site block so Caddy obtains and renews that certificate (TLS connections
for the name never reach it):

```caddyfile
turn.colinfran.com {
	respond "Share TURN relay" 200
}
```

coturn itself runs without TLS, relays only from `TURN_PRIVATE_IP`, and refuses
to relay to private, link-local, and CGNAT address ranges, so a TURN credential
cannot reach the router or other machines on the home network. Credentials are
issued only to signed-in users and expire after an hour.

## Privacy and operations

Keep MongoDB, signaling, and Next.js bound to loopback; the web services are
reachable only through Caddy, and MongoDB only from this machine (for
`npm run dev`). Never publish port 27017 on a public interface. Configure router and host firewalls to allow
only ports 80 and 443 (plus 3478 if you chose to forward it). Do not enable HTTP request-body logging,
WebSocket frame logging, packet capture, or TURN verbose payload diagnostics.
There is no image upload endpoint; only peer-to-peer WebRTC packets reach coturn.

Presence and transfer state live in signaling-process memory. A
restart disconnects active transfers and clears presence; clients must reconnect
and retry. The MVP uses one signaling instance and needs no Redis.
