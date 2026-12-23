# Delima

Delima is a browser-based Matrix client for direct messages and group chats. It supports end-to-end encryption, file sharing, threads, polls, and search across chat history. A Windows desktop build is available, and Linux desktop packaging is configured for Ubuntu.

## Sign in

1. Open an existing Delima site or [run it locally](#run-locally).
2. Enter your full Matrix ID, such as `@alex:example.org`, or your homeserver address.
3. Select **Find sign-in options** and choose browser sign-in, single sign-on, or password if offered.
4. If **Decrypt your chats** appears, enter your **decryption password**. It may differ from your sign-in password. If you set up recovery with a key, use that key instead.

Open **Settings → Security → Set up a decryption password** to protect a new encrypted backup. If your account already has a backup, use its existing decryption password or recovery key to open your chats.

## Everyday tasks

| To | Do this |
| --- | --- |
| Start or join a chat | Select **New conversation**. Choose people or enter a room alias or ID under **Join a room**. |
| Tag someone | Type `@` and part of their name. Select a suggestion with Enter or Tab. |
| Find a message or file | Press Ctrl+K or ⌘K. Try `budget has:attachment` or use the search filters. |
| Browse older messages | Select **Go to date** above the chat. |
| Change the theme | Open your profile menu in the top right and choose a theme. |
| Adjust alerts | Open **Settings → Notifications** to choose mentions only or set quiet hours. |
| Search for GIFs | Add your GIPHY key in **Settings → API keys**, then choose **GIF** in a chat. |
| Start a call | Use the call buttons at the top of a chat. See [calling setup](docs/CALLING.md). |

**Use a trusted device.** Delima stores session credentials, drafts, and searchable text from decrypted messages in your browser without additional encryption. Global search can send your query to your homeserver.

[Keyboard shortcuts](docs/DESIGN_SYSTEM.md#keyboard-shortcuts) · [Troubleshooting and privacy](docs/KNOWN_LIMITATIONS.md) · [Feature guide](docs/USAGE.md) · [Windows desktop](docs/WINDOWS_DESKTOP.md) · [Linux desktop](docs/LINUX_DESKTOP.md)

## Run locally

Clone the repository, then choose Docker or Node.js.

```sh
git clone https://github.com/jbrgilbrech/delima-client.git
cd delima-client
```

**Docker**

```sh
docker build -t delima-client .
docker run --rm -p 127.0.0.1:3000:3000 delima-client
```

Open [http://localhost:3000](http://localhost:3000). See the [deployment guide](docs/DEPLOYMENT.md) for a self-hosted homeserver, HTTPS, and container upgrades.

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

Install the browser test dependency once with `npx playwright install chromium`. The tests use controlled fixtures and require no public Matrix account.

## Configuration

| Variable | Description |
| --- | --- |
| `NEXT_PUBLIC_DELIMA_ENABLE_DEMO` | Enables controlled demo fixtures for local QA. Keep it disabled in production. |
| `NEXT_PUBLIC_DELIMA_ELEMENT_CALL_URL` | Optional HTTPS origin for a standalone Element Call deployment. |

GIF search is optional. Each person adds a GIPHY web API key under **Settings → API keys** for their current session. Delima sends searches directly to GIPHY. [GIPHY API documentation](https://developers.giphy.com/docs/api/)

See [Calling from Delima](docs/CALLING.md) for TURN and MatrixRTC setup.

To run the demo fixtures locally:

```bash
NEXT_PUBLIC_DELIMA_ENABLE_DEMO=true npm run dev
```

Open [localhost:3000](http://localhost:3000). Use HTTPS for shared deployments. See [setup and testing](docs/ARCHITECTURE.md#setup-and-testing) for configuration and demo sign-in.
