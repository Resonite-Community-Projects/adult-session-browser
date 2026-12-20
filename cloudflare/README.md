# Cloudflare Workers Deployment

This directory replaces `php/index.php` + Memcached with a **Cloudflare Worker** backed by a single **SQLite-backed Durable Object** (`SessionStore`).

## Architecture & Cost

- **Workers + SQLite Durable Object**: Runs on the **Workers Free** plan (up to 100,000 Worker requests/day and 100,000 Durable Object requests/day, 13,000 GB-s/day, 5 GB storage).
- **Strong consistency**: Unlike Workers KV (which is eventually consistent and limited to 1,000 writes/day on the free tier), a single `SessionStore` Durable Object reflects `POST` updates on the very next `GET`.
- **Plain text in & out**:
  - `GET` returns `Content-Type: text/plain; charset=utf-8` with the exact pipe-delimited format (`<session>;<communityname>;<communitydiscord>;<communitylogo>;<sessionpreview>;<sessionname>;<sessionhost>;<usercount>;<userlist>|...`).
  - `POST` accepts `application/x-www-form-urlencoded`, `text/plain` (query-string formatted), or `multipart/form-data`, and responds with `text/plain`.
- **5-minute server-side expiration**: Each `POST` sets an expiration timestamp 5 minutes (`300,000 ms`) in the future. Expired sessions are pruned on `GET` and cleaned up automatically via Durable Object `alarm()` even if no clients are polling.


## Setup & Deploy

1. Install dependencies from `cloudflare/`:

```bash
cd cloudflare
npm install
```

2. Configure your production access keys as a Cloudflare secret (comma-separated, replacing the default `KEY1,KEY2,KEY3` in `wrangler.jsonc`):

```bash
npx wrangler secret put ALLOWED_KEYS
```

3. Test locally:

```bash
npm run dev
```

4. Deploy to Cloudflare:

```bash
npm run deploy
```

## Quick Verification (`curl`)

```bash
# POST a session update (plain text / form-encoded)
curl -X POST http://localhost:8787 \
  -H "Content-Type: text/plain" \
  -d "oper=update&key=KEY1&session=S-U-123:test&communityname=TestComm&communitydiscord=discord.gg/test&communitylogo=https://example.com/logo.png&sessionpreview=https://example.com/prev.png&sessionname=Test+Session&sessionhost=HostUser&usercount=3&userlist=Alice,Bob,Carol"

# GET all active sessions
curl http://localhost:8787
```
