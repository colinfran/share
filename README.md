# Share

Share sends images between your own devices: your phone and your
computer, for example. Sign in on both, choose images on one, and accept them
on the other. The two browsers negotiate a WebRTC data channel, so the web app
and signaling service never receive image bytes. If a direct peer connection is
unavailable, coturn relays the encrypted WebRTC traffic.

It is a website that can also be installed: on a phone, use **Add to Home
Screen** (Safari's Share menu on iPhone, or the browser menu on Android).

## How it works

- **Signing in.** In a browser tab, sign in with an emailed link. In the
  installed home-screen app, sign in with an emailed 6-digit code instead: on
  iPhone a link opens in Safari, which does not share the app's sign-in. A tab
  can also choose "Sign in with a code instead". Only addresses in
  `AUTH_ALLOWED_EMAILS` receive links or codes.
- **Devices.** Every signed-in tab or installed app is a device. Each one lists
  your other devices and can both send and receive.
- **Sending.** Choose up to 10 images, then pick a device. A device can only
  receive while Share is open in the foreground there, because someone has
  to accept the transfer. Keep the sending page open until it finishes.
- **Receiving.** Accept or decline the request. The receiver checks each image's
  format and SHA-256 hash before showing it, and keeps it only in page memory
  until it is downloaded or the page is closed.

## Repository

- `apps/web`: Next.js web app (sender and receiver), Better Auth routes, and
  the web app manifest and icons.
- `apps/signaling`: authenticated WebSocket signaling and ephemeral presence.
- `packages/auth`: shared Better Auth (email link and email code) and MongoDB
  setup.
- `packages/protocol`: transfer limits, image type detection, and shared
  protocol types.
- `ops`: home-server Docker Compose and reverse-proxy configuration.

## Local development

Use Node.js 22 or newer. There is no separate dev database: `npm run dev` uses
the production MongoDB from `ops/compose.yml`, which is published on
`127.0.0.1:27017` for this machine only, so start that stack first. Copy `.env.example` to
`.env.local`, set `AUTH_ALLOWED_EMAILS` to the account email(s) permitted to
sign in, configure the database, Better Auth secret, public app URL, TURN
settings, and Franceschini Email API key, then install dependencies:

```bash
npm ci
npm run dev
```

The web app runs on `PORT` (default 3000) and the signaling service on port
3001. Local development connects directly to the signaling service; the
production reverse proxy routes the web origin's `/signal` and `/api/ice-config`
paths.

To try a transfer locally, open the app in two browser windows side by side
(not two tabs in one window: a background tab cannot receive). Phones need
HTTPS, because browsers only allow WebRTC encryption checks and installation on
secure pages. Use the deployed site for phone testing.

## Transfer limits

The MVP supports batches of up to 10 JPEG, PNG, GIF, WebP, or HEIC images, with
a maximum of 50 MiB per image and 100 MiB total per batch. A browser that cannot
preview HEIC still offers the original file for explicit download.

No transfer history, upload endpoint, server-side image storage, or background
queue is provided. Images stay in client memory until the user downloads or
dismisses them. A TURN server can see connection metadata but only forwards
encrypted WebRTC packets.

## Home-server deployment

See `ops/README.md` for the Docker Compose setup, DNS/TLS, router port
forwarding, MongoDB persistence, and the CGNAT limitation. Keep MongoDB off
public interfaces (loopback only). Never commit `.env.local` or production secrets.
