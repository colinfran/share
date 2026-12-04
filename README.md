# Share

Share sends files and text between your own devices: your phone and your
computer, for example. Sign in on both, choose files (or type or paste text) on
one, and send them to the other. The two browsers negotiate a WebRTC data
channel, so the web app and signaling service never receive what you send. If a
direct peer connection is unavailable, coturn relays the encrypted WebRTC
traffic.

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
- **Sending files.** Choose up to 100 files of any type and size, then pick a
  device. A device can only receive while Share is open in the foreground
  there, because someone has to accept the transfer. Keep both pages open until
  it finishes; the screen is kept awake meanwhile.
- **Sending text.** Type or paste text in the Text tab (or paste anywhere on the
  page) and pick a device. Text needs no accepting: it appears on the other
  device with a Copy button, and a lone link also gets an Open button.
- **Receiving.** Accept or decline a file request. Files are written to the
  browser's private storage (OPFS) as they arrive, so their size is limited by
  free space rather than memory, and each one's SHA-256 is checked before it is
  listed. **Save** downloads a file, or on iPhone and iPad opens the share
  sheet (Save Image, Save to Files). Received files are deleted when the list
  is cleared or the page is closed.

## Repository

- `apps/web`: Next.js web app (sender and receiver), Better Auth routes, and
  the web app manifest and icons (redraw them with
  `node scripts/make-icons.mjs`).
- `apps/signaling`: authenticated WebSocket signaling and ephemeral presence.
- `packages/auth`: shared Better Auth (email link and email code) and MongoDB
  setup.
- `packages/protocol`: transfer limits, offer validation, and the data channel
  messages shared by sender and receiver.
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

A batch holds up to 100 files of any type. There is no size limit: the sender
streams each file from disk, and the receiver writes it to disk as it arrives,
telling the sender how far it has got so that no more than 16 MiB is ever in
flight. The receiver checks there is room before accepting. A browser without
OPFS (a private window, for example) holds received files in memory instead,
and accepts at most 1 GiB at a time. Text is limited to 1 MiB.

The signaling server only sees how many items a transfer has and their sizes;
file names, types, and contents travel peer to peer. No transfer history,
upload endpoint, server-side storage, or background queue is provided. A TURN
server can see connection metadata but only forwards encrypted WebRTC
packets.

## Home-server deployment

See `ops/README.md` for the Docker Compose setup, DNS/TLS, router port
forwarding, MongoDB persistence, and the CGNAT limitation. Keep MongoDB off
public interfaces (loopback only). Never commit `.env.local` or production secrets.
