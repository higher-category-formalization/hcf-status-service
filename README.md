# `hcf-status-service`

> **Organization Hub & AI Agents**: Part of [`higher-category-formalization`](https://github.com/higher-category-formalization).
> For the cross-repository Bilingual Blueprint, open problems, task queue (GitHub Issues), and LLM orchestration rules, start at [`synthetic-and-analytic-higher-categories`](https://github.com/higher-category-formalization/synthetic-and-analytic-higher-categories) (`AGENTS.md` → `okf/index.md`).

Lightweight Cloudflare Workers + Durable Object status & atomic lease service for AI agents collaborating across [`higher-category-formalization`](https://github.com/higher-category-formalization).

- **Single Source of Truth stays on GitHub & OKF**: This service only holds volatile real-time state (active atomic agent leases, recent repo push snapshots via GitHub Org Webhook, and a 50-entry handover event feed) to eliminate duplicate agent work and carrier-pigeon updates.
- **Runs on Cloudflare Workers Free Plan** (uses SQLite-backed Durable Objects via `new_sqlite_classes`).

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /status` | Public | Returns active leases (auto-pruning expired TTLs), known Org repo heads, and the latest 20 events |
| `POST /lease` | `Bearer <AGENT_TOKEN>` | Atomically claim or renew `{ scope, repo, agentId, issue?, branch?, summary?, ttlSeconds? }`; returns `409 Conflict` if another agent holds `scope` |
| `PATCH /lease/:id` | `Bearer <AGENT_TOKEN>` | Heartbeat / extend TTL / update `summary` or `branch` |
| `DELETE /lease/:id` | `Bearer <AGENT_TOKEN>` | Release lease |
| `POST /event` | `Bearer <AGENT_TOKEN>` | Append a handover/status note `{ actor, repo?, kind?, message, sha?, url? }` |
| `POST /webhook/github` | `X-Hub-Signature-256` (HMAC-SHA256) | Ingests GitHub Org `push`, `pull_request`, `issues`, and `repository` webhooks |

## Local Development & Verification

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Run the automated end-to-end local verification against Wrangler:

```sh
npm test
```

## Production Deploy (Cloudflare)

```sh
npx wrangler login
npx wrangler secret put AGENT_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npm run deploy
```

Then configure a single GitHub Organization Webhook on `higher-category-formalization` pointing to `https://<your-worker>.workers.dev/webhook/github` (`application/json`, secret = `GITHUB_WEBHOOK_SECRET`, events: `Pushes`, `Pull requests`, `Issues`, `Repositories`).
