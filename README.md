# Chat Agent Bridge

Private chat archives that an AI agent can read over MCP. Each messaging platform is its own
deployment from this repo, with its own Worker, database, web app and collector: WhatsApp
(**WA Bridge**) and Telegram (**TG Bridge**). `packages/shared/src/platform.ts` lists the platforms: the Worker reads
its `PLATFORM` var, and the web app is built per platform with `vite build --mode <platform>`.

## WA Bridge

A private WhatsApp archive. Each allowlisted person links their own WhatsApp account as a linked
device; messages are stored per account and can be browsed in the web app or read by an AI agent
over MCP. Chats are never marked as read. Nothing is sent unless the account's owner lets AI
agents send messages (off by default).

This uses Baileys, an **unofficial** WhatsApp Web client. WhatsApp can restrict accounts that use
unofficial linked devices.

## How it fits together

| Part | Where it runs | What it does |
| --- | --- | --- |
| `apps/worker` | Cloudflare Worker (D1 + R2) | User API (`/api`), MCP server (`/mcp`), collector endpoints (`/collector`), and serves the web app |
| `apps/web` | Static assets served by the Worker | The archive UI: chats, threads, search, pairing, account menu |
| `apps/whatsapp-collector` | One long-running Node container with a `/data` volume | Holds every account's WhatsApp session and forwards events to the Worker |
| `apps/telegram-collector` | The same, for TG Bridge | Holds every account's Telegram session and forwards events to the Worker |
| `packages/shared` | — | The zod contract between collector, Worker and web app |
| `packages/collector-core` | — | What both collectors share: the sync loop, the durable outbox, the Worker client, the sender, reconciling, `/health` and logging |

**Accounts.** Cloudflare Access is the only allowlist. The first time an allowed email signs in,
the Worker creates its account; that person then links WhatsApp from the web app. There is no
per-person configuration anywhere: to add someone, add their email to the Access policy.

**Collector control.** The collector posts its state to `/collector/sync` every 5 seconds and gets
back the desired state of every account (linked or not, pairing requested or not), then converges
on it. There is no command queue: messages to send are listed in the same response while they are
pending, and the collector reports what became of them in its next sync. An account missing from
that list no longer exists, so the collector closes its session and deletes everything it kept
for it (credentials, queued events, pending media, poll secrets, sent-message markers).

## Development

```sh
bun install
bun run typecheck && bun run lint && bun run test
```

Run the app locally with fake data (no WhatsApp, no Cloudflare account needed):

```sh
bun run --filter @bridge/web build --mode whatsapp   # the Worker serves apps/web/dist/whatsapp
cd apps/worker
bun run dev:migrate                # apply migrations to the local D1
bun run dev:worker                 # http://localhost:8787
bun run dev:seed                   # fake archives for alice@, bob@ and carol@example.com
bun run dev:collector              # fake collector, so accounts do not read as offline
bun run dev:link <state> [email]   # connected | reconnecting | pairing-qr | pairing-code | unlinked | follow | offline
```

For TG Bridge, build with `--mode telegram` and pass `--env telegram` to `dev:migrate` and
`dev:worker`: it has its own local database. The other scripts ask the running Worker which
platform it serves and shape their fake ids after it; the fake Telegram collector asks for the
login code `12345` and the password `dev`.

Locally there is no Cloudflare Access, so `apps/worker/dev/entry.ts` supplies a fake identity. It
is only used by `wrangler.dev.jsonc` and is never part of the deployed Worker. Switch account by
opening `/__dev/as?email=bob@example.com`.

For UI work with hot reload, also run `bun run --filter @bridge/web dev --mode whatsapp` (http://localhost:5173,
proxied to the Worker).

## Deployment

### Cloudflare Worker and web app

CI only checks the code. Deploy each platform manually with its own database, bucket,
Access application and collector token. You can run either platform on its own.

1. From the repository root, run `bun install --frozen-lockfile` and copy
   `apps/worker/wrangler.example.jsonc` to `apps/worker/wrangler.jsonc`. Git ignores the copy.
   Tests use the example. Never deploy `wrangler.dev.jsonc`, which accepts fake identities.
2. In your Cloudflare account, create a D1 database and an R2 bucket. Configure a self-hosted
   Access application for your custom hostname. Restrict its policy to the people who should
   have accounts. For MCP clients, configure OAuth for the Access application.
3. Edit the top-level configuration for WhatsApp or `env.telegram` for Telegram. Set the route
   hostname, database name and ID, bucket name, and these variables.

   | Variable | Value |
   | --- | --- |
   | `APP_ORIGIN` | HTTPS origin matching the route, without a trailing slash |
   | `ACCESS_AUD` | Audience tag of that platform's Access application |
   | `ACCESS_ISSUER` | Your Access team origin, e.g. `https://your-team.cloudflareaccess.com` |

4. Authenticate Wrangler to the intended account. For WhatsApp, run the following from the
   repository root. Enter a fresh random secret when prompted and save it for the collector.

```sh
bun run --filter @bridge/web build --mode whatsapp
cd apps/worker
bunx wrangler secret put COLLECTOR_TOKEN
bunx wrangler d1 migrations apply DB --remote
bunx wrangler deploy
```

For Telegram, use `--mode telegram` in the build and append `--env telegram` to each of the
three Wrangler commands above. Set a two-day expiration rule on the Telegram bucket so cached
files outlive the one-day availability window. With the example bucket name, run
`bunx wrangler r2 bucket lifecycle add tg-bridge-media expire-fetched-media --expire-days 2`.

Use the Access-protected hostname for the web app and `/mcp`. Point the collector at the
Worker's separate `workers.dev` origin without an Access login. The Worker checks the collector
token on `/collector` and requires an Access identity for `/api` and `/mcp`.

### Railway setup

Create one service per collector with the repository root as its build context. Set the
Dockerfile path as described below, attach a persistent volume at `/data`, and configure the
service variables before starting it. Use one replica and set the health check to `/health`.
Keep the collector token and session volume private. Once the service is healthy, open the
protected web app and link your account.

### WhatsApp collector

Build the repo-root `Dockerfile` and run it as a single always-on instance with a persistent
volume at `/data` (WhatsApp credentials, the delivery outbox, pending media downloads, poll
secrets and markers of sent messages live there; treat it as a secret). The image refuses to start
when `DATA_DIR` is not a mounted volume, since everything saved there would be lost on the next
deploy.

| Variable | Required | Description |
| --- | --- | --- |
| `WORKER_URL` | Yes | Origin of the Worker hostname that is not behind Access |
| `COLLECTOR_TOKEN` | Yes | Same value as the Worker secret |
| `DATA_DIR` | No | Defaults to `/data` |
| `PORT` | No | Defaults to `3000`; only serves `GET /health` |
| `LOG_LEVEL` | No | Defaults to `info` |

`/health` returns 503 when the collector's sync loop has stopped turning for 60 seconds, so the
host can restart it. An unreachable or failing Worker does not make it unhealthy.

### Telegram collector

Build `apps/telegram-collector/Dockerfile` with the repo root as the build context (on Railway, a
second service with that Dockerfile path), and run it like the WhatsApp collector: a single
always-on instance with a persistent volume at `/data`. It takes the same variables, pointed at
TG Bridge's Worker, plus the app credentials from [my.telegram.org](https://my.telegram.org):

| Variable | Required | Description |
| --- | --- | --- |
| `TELEGRAM_API_ID` | Yes | The app's api_id |
| `TELEGRAM_API_HASH` | Yes | The app's api_hash |

It logs in as each user's own Telegram account through the official MTProto API (GramJS). Under
`DATA_DIR/accounts/<accountId>/` it keeps the session (treat it as a secret: it is a full login),
the access hashes Telegram needs to address a chat again after a restart, each chat's import
position and what polls need. Linking works by QR (`tg://login?token=…`, refreshed before it
expires) or by phone number: Telegram sends a login code, and the web app asks for it and for the
two-step verification password when the account has one. The password is checked with SRP, so it
never reaches Telegram, and neither it nor a code is ever logged.

## Behaviour worth knowing

- Linking imports whatever history WhatsApp chooses to provide; this can take a while.
- Photos, stickers, videos, voice messages, audio and documents are stored up to 50 MB each (never
  view-once). Larger or expired files still show their type, size and duration. History imports
  only fetch media from the last 90 days, and history media that has expired on WhatsApp's servers
  is not recovered: asking the phone to re-upload it would wake the phone for every file. Pending
  downloads survive collector restarts.
- TG Bridge imports all text history of every private chat, basic group and supergroup, newest
  first, at about one request a second; public supergroups and those with over 1000 members only
  get their last 30 days. Broadcast channels are never archived. After every reconnect, and every
  10 minutes while connected, each chat with newer messages is caught up from its newest archived
  one, so nothing sent during an outage (or dropped by Telegram's update stream) is lost. A chat
  the account can no longer read is skipped until a new message shows up in it. The
  account is kept offline (it never shows as online because of the collector) and nothing is ever
  marked read.
- TG Bridge stores nothing up front: Telegram keeps every file, and many are huge. A file is
  fetched when someone asks for it (the web app's download button, or an agent's `get_media`),
  up to 2 GB, and kept for a day; asked for again later, it is fetched again. The collector gets
  open requests in the sync response, reports progress in its next sync, and uploads large files
  in parts through `/collector/media/…/uploads`, so it needs no R2 credentials. A request with no
  word from the collector for five minutes is dropped.
- Stored files are only shown inline when they are a known image, video or audio type; everything
  else (every document, SVG, HTML…) downloads as an attachment.
- Polls show their options and votes. Votes cast while the collector is running are decrypted with
  the poll's secret, which the collector keeps under `DATA_DIR/polls`; votes on polls it never saw
  cannot be read.
- A message deleted for everyone loses its media and content in the archive too, but its text
  stays in its history, along with every earlier text of an edited message.
- **Let AI agents send messages** (account menu) adds a `send_message` MCP tool: text messages to
  a chat in the archive or to a new phone number, at most 20 an hour, only while WhatsApp is
  connected. Each message is sent at most once and never more than two minutes after it was
  asked for; the collector records every send under `DATA_DIR/sent` before making it.
- **Disconnect WhatsApp** removes the linked device and keeps the archive. **Delete archive**
  removes that account's stored messages and media from this service and disconnects.

## License

[MIT](LICENSE)
