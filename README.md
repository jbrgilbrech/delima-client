# Delima

Delima is a fast, browser-based Matrix client for workplace conversations. It connects directly to a Matrix homeserver and provides messaging, encrypted history, local search, notifications, and a familiar team-chat experience.

## Highlights

- Matrix OAuth 2.0 browser sign-in with session refresh and revocation, plus homeserver discovery, password sign-in, and Matrix SSO.
- Direct messages, rooms, invitations, drafts, unread counts, and archived conversations.
- Replies, edits, redactions, searchable Unicode emoji for messages and reactions, and multi-year history navigation.
- GIF attachments, received stickers, and playback of supported audio and video files.
- Room joining by alias or ID, room leaving, and five appearance options.
- Encrypted-room decryption, device verification, key backup, and history recovery through `matrix-js-sdk`.
- Unified local search for people, conversations, messages, links, and attachment metadata.
- Presence, typing indicators, read receipts, browser notifications, and blocking.
- Responsive layouts, keyboard navigation, and accessible controls.

## Run locally

Requirements: Node.js `>=22.13.0`, npm, and a modern browser.

```bash
git clone <repository-url>
cd delima-client
npm ci
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

For Matrix.org, find the sign-in options using your full Matrix ID or `https://matrix-client.matrix.org`. On an HTTPS deployment, choose **Continue in browser** to sign in through the Matrix account service. For an HTTP localhost deployment, use **Continue with Single sign-on** if the server requires an HTTPS OAuth callback.

## Run with Docker

```bash
docker build -t delima-client .
docker run --rm -p 127.0.0.1:3000:3000 delima-client
```

Open [http://localhost:3000](http://localhost:3000). For a shared deployment, put the container behind an HTTPS reverse proxy. The image starts as an unprivileged user. Enter your Matrix account address or homeserver on the sign-in screen.

The container serves the web client. Delima connects to your Matrix homeserver from the browser and keeps its local session and history in that browser.

For browser tests, install Chromium once:

```bash
npx playwright install chromium
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server. |
| `npm run build` | Create a production build. |
| `npm run build:container` | Build the standalone Next.js server used by the Docker image. |
| `npm run start` | Serve the production build. |
| `npm test` | Run unit and integration tests. |
| `npm run test:e2e` | Run Playwright browser tests. |
| `npm run check` | Run typecheck, lint, tests, and the build. |

Tests use controlled fixtures and do not require a public Matrix account.

## Configuration

| Variable | Description |
| --- | --- |
| `NEXT_PUBLIC_DELIMA_ENABLE_DEMO` | Enables controlled demo fixtures for local QA. Keep it disabled in production. |

These values are compiled into browser code. Never put passwords, access tokens, recovery keys, or other secrets in `NEXT_PUBLIC_*` variables.

To run the demo fixtures locally:

```bash
NEXT_PUBLIC_DELIMA_ENABLE_DEMO=true npm run dev
```

Use disposable test credentials with the demo server address shown in `.env.example`. Demo mode tests the interface, not Matrix server or encryption interoperability.

## Data and encryption

Delima delegates encryption, cross-signing, secret storage, and key backup to the official Matrix SDK. Decrypted message text used for fast search is indexed locally in the browser and is never sent to Synapse.

Sessions, drafts, preferences, recent cache data, the local search index, and Matrix SDK stores are kept in browser storage. They are not encrypted by Delima itself, so use HTTPS and a trusted device.

## Limitations

Delima is early-stage software. The Matrix account service handles OAuth registration and account management. Delima still lacks Spaces, threads, polls, custom emoji packs, sticker sending, calls, screen sharing, multiple active accounts, background sync after the browser closes, and resumable uploads. Homeserver configuration affects sign-in, media, notifications, retention, and encrypted-history recovery.

See [Known limitations](docs/KNOWN_LIMITATIONS.md), the [Architecture](docs/ARCHITECTURE.md), and the [Phase 2 roadmap](docs/PHASE_2_ROADMAP.md) for more detail.
