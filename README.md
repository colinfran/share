# ImageShare

ImageShare sends images from a foreground iPhone app to a signed-in browser
session. The peers negotiate a WebRTC data channel; the web app and signaling
service never receive image bytes. If a direct peer connection is unavailable,
coturn temporarily relays encrypted WebRTC traffic.

## Repository

- `apps/web`: Next.js web app, Better Auth routes, and browser receiver.
- `apps/signaling`: authenticated WebSocket signaling and ephemeral presence.
- `packages/auth`: shared Better Auth and MongoDB setup.
- `packages/protocol`: transfer limits and shared protocol types.
- `ios`: SwiftUI app generated with XcodeGen; Swift packages are pinned in
  `Package.resolved`.
- `ops`: home-server Docker Compose and reverse-proxy configuration.

## Local development

Use Node.js 22 or newer and a MongoDB replica set. Copy `.env.example` to
`.env.local`, set `AUTH_ALLOWED_EMAILS` to the account email(s) permitted to
sign in, configure the database, Better Auth secret, public app URL, TURN
settings, and Franceschini Email API key, then install dependencies:

```bash
npm ci
npm run dev
```

The web app runs on port 3000 and the signaling service on port 3001. Local
development connects directly to the signaling service; the production reverse
proxy routes the web origin's `/signal` and signaling API paths. For a physical
iPhone, use a reachable HTTPS URL; the simulator's `localhost` is not the phone.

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
forwarding, MongoDB persistence, and the CGNAT limitation. Keep MongoDB private
to the Docker network. Never commit `.env.local` or production secrets.

## iOS

On macOS with Xcode and XcodeGen:

```bash
cd ios
xcodegen generate
open ImageShare.xcodeproj
```

Set `IMAGESHARE_API_BASE_URL` in the Xcode scheme to the HTTPS app origin and
configure the Associated Domains entitlement for the Universal Link domain.
