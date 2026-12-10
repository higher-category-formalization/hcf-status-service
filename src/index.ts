import { DurableObject } from "cloudflare:workers";

export interface Env {
  STATUS_BOARD: DurableObjectNamespace<StatusBoard>;
  ORG_NAME: string;
  HUB_REPO: string;
  AGENT_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET?: string;
}

export interface Lease {
  id: string;
  scope: string;
  repo: string;
  agentId: string;
  issue?: number;
  branch?: string;
  summary?: string;
  acquiredAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface RepoState {
  name: string;
  visibility?: string;
  defaultBranch?: string;
  headSha?: string;
  lastCommitMessage?: string;
  lastPusher?: string;
  lastPushedAt?: string;
  updatedAt: string;
}

export interface StatusEvent {
  id: string;
  at: string;
  kind: string;
  repo?: string;
  actor: string;
  message: string;
  sha?: string;
  url?: string;
}

interface BoardState {
  leases: Record<string, Lease>;
  repos: Record<string, RepoState>;
  events: StatusEvent[];
}

const DEFAULT_TTL_SECONDS = 7200; // 2 hours
const MAX_TTL_SECONDS = 28800; // 8 hours
const MAX_EVENTS = 50;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
    },
  });
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function verifyGitHubSignature(
  secret: string,
  payload: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = hexToBytes(signatureHeader.slice("sha256=".length));
  if (!expected) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)),
  );
  return timingSafeEqual(sig, expected);
}

function checkBearerAuth(request: Request, token: string | undefined): boolean {
  if (!token) return false;
  const auth = request.headers.get("authorization");
  if (!auth || !auth.startsWith("Bearer ")) return false;
  const provided = new TextEncoder().encode(auth.slice("Bearer ".length).trim());
  const expected = new TextEncoder().encode(token);
  return timingSafeEqual(provided, expected);
}

export class StatusBoard extends DurableObject<Env> {
  private async loadState(): Promise<BoardState> {
    const raw = await this.ctx.storage.get<BoardState>("board");
    return raw ?? { leases: {}, repos: {}, events: [] };
  }

  private async saveState(state: BoardState): Promise<void> {
    await this.ctx.storage.put("board", state);
  }

  private pruneExpiredLeases(state: BoardState, nowMs: number): boolean {
    let changed = false;
    for (const [id, lease] of Object.entries(state.leases)) {
      if (Date.parse(lease.expiresAt) <= nowMs) {
        delete state.leases[id];
        changed = true;
      }
    }
    return changed;
  }

  private pushEvent(state: BoardState, event: Omit<StatusEvent, "id" | "at">, nowIso: string): StatusEvent {
    const entry: StatusEvent = {
      id: crypto.randomUUID(),
      at: nowIso,
      ...event,
    };
    state.events.unshift(entry);
    if (state.events.length > MAX_EVENTS) {
      state.events = state.events.slice(0, MAX_EVENTS);
    }
    return entry;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return jsonResponse({ ok: true }, 204);
    }

    const url = new URL(request.url);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Public Read: GET /status
    if (request.method === "GET" && (url.pathname === "/status" || url.pathname === "/")) {
      const state = await this.loadState();
      if (this.pruneExpiredLeases(state, nowMs)) {
        await this.saveState(state);
      }
      return jsonResponse({
        service: "hcf-status-service",
        org: this.env.ORG_NAME,
        hubRepo: this.env.HUB_REPO,
        updatedAt: nowIso,
        activeLeases: Object.values(state.leases),
        repos: Object.values(state.repos).sort((a, b) => a.name.localeCompare(b.name)),
        recentEvents: state.events.slice(0, 20),
      });
    }

    // 2. GitHub Org Webhook: POST /webhook/github
    if (request.method === "POST" && url.pathname === "/webhook/github") {
      const secret = this.env.GITHUB_WEBHOOK_SECRET;
      if (!secret) {
        return jsonResponse({ error: "GITHUB_WEBHOOK_SECRET not configured" }, 503);
      }
      const rawBody = await request.text();
      const sig = request.headers.get("x-hub-signature-256");
      if (!(await verifyGitHubSignature(secret, rawBody, sig))) {
        return jsonResponse({ error: "invalid webhook signature" }, 401);
      }

      const ghEvent = request.headers.get("x-github-event") ?? "unknown";
      const payload = JSON.parse(rawBody) as Record<string, any>;
      const state = await this.loadState();
      this.pruneExpiredLeases(state, nowMs);

      const repoObj = payload.repository;
      const repoName: string | undefined = repoObj?.name;

      if (repoName) {
        const existing = state.repos[repoName] ?? { name: repoName, updatedAt: nowIso };
        existing.visibility = repoObj.visibility ?? (repoObj.private ? "private" : "public");
        existing.defaultBranch = repoObj.default_branch ?? existing.defaultBranch;
        existing.updatedAt = nowIso;

        if (ghEvent === "push") {
          const ref: string = payload.ref ?? "";
          const headCommit = payload.head_commit;
          const sha: string | undefined = payload.after;
          const pusher: string = payload.pusher?.name ?? payload.sender?.login ?? "unknown";
          const msg: string = headCommit?.message?.split("\n")[0] ?? "(no commit message)";
          if (ref === `refs/heads/${existing.defaultBranch ?? "main"}` && sha && !/^0+$/.test(sha)) {
            existing.headSha = sha;
            existing.lastCommitMessage = msg;
            existing.lastPusher = pusher;
            existing.lastPushedAt = nowIso;
          }
          this.pushEvent(
            state,
            {
              kind: "github.push",
              repo: repoName,
              actor: pusher,
              message: `[${ref.replace("refs/heads/", "")}] ${msg}`,
              sha: sha?.slice(0, 8),
              url: payload.compare ?? headCommit?.url,
            },
            nowIso,
          );
        } else if (ghEvent === "pull_request") {
          const pr = payload.pull_request;
          const action = payload.action === "closed" && pr?.merged ? "merged" : payload.action;
          this.pushEvent(
            state,
            {
              kind: `github.pr.${action}`,
              repo: repoName,
              actor: payload.sender?.login ?? "unknown",
              message: `PR #${pr?.number}: ${pr?.title ?? ""}`,
              sha: pr?.head?.sha?.slice(0, 8),
              url: pr?.html_url,
            },
            nowIso,
          );
        } else if (ghEvent === "issues") {
          const issue = payload.issue;
          this.pushEvent(
            state,
            {
              kind: `github.issue.${payload.action}`,
              repo: repoName,
              actor: payload.sender?.login ?? "unknown",
              message: `Issue #${issue?.number}: ${issue?.title ?? ""}`,
              url: issue?.html_url,
            },
            nowIso,
          );
        } else if (ghEvent === "repository") {
          this.pushEvent(
            state,
            {
              kind: `github.repo.${payload.action}`,
              repo: repoName,
              actor: payload.sender?.login ?? "unknown",
              message: `Repository ${payload.action}: ${repoName} (${existing.visibility})`,
              url: repoObj.html_url,
            },
            nowIso,
          );
        }
        state.repos[repoName] = existing;
      }

      await this.saveState(state);
      return jsonResponse({ ok: true, event: ghEvent, repo: repoName ?? null });
    }

    // All remaining write endpoints require AGENT_TOKEN Bearer auth
    if (!checkBearerAuth(request, this.env.AGENT_TOKEN)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    // 3. Atomic Lease Acquire / Renew: POST /lease
    if (request.method === "POST" && url.pathname === "/lease") {
      const body = (await request.json()) as Partial<Lease> & { ttlSeconds?: number };
      if (!body.scope || !body.repo || !body.agentId) {
        return jsonResponse({ error: "scope, repo, and agentId are required" }, 400);
      }

      const ttl = Math.min(
        Math.max(Number(body.ttlSeconds ?? DEFAULT_TTL_SECONDS), 60),
        MAX_TTL_SECONDS,
      );
      const expiresAt = new Date(nowMs + ttl * 1000).toISOString();

      const state = await this.loadState();
      this.pruneExpiredLeases(state, nowMs);

      const conflict = Object.values(state.leases).find((l) => l.scope === body.scope);
      if (conflict && conflict.agentId !== body.agentId) {
        return jsonResponse(
          {
            error: "lease_conflict",
            message: `Scope '${body.scope}' is currently leased by '${conflict.agentId}' until ${conflict.expiresAt}`,
            holder: conflict,
          },
          409,
        );
      }

      const id = conflict?.id ?? crypto.randomUUID();
      const lease: Lease = {
        id,
        scope: body.scope,
        repo: body.repo,
        agentId: body.agentId,
        issue: body.issue ?? conflict?.issue,
        branch: body.branch ?? conflict?.branch,
        summary: body.summary ?? conflict?.summary,
        acquiredAt: conflict?.acquiredAt ?? nowIso,
        updatedAt: nowIso,
        expiresAt,
      };
      state.leases[id] = lease;
      this.pushEvent(
        state,
        {
          kind: conflict ? "lease.renewed" : "lease.acquired",
          repo: lease.repo,
          actor: lease.agentId,
          message: `${conflict ? "Renewed" : "Claimed"} ${lease.scope}${lease.branch ? ` (${lease.branch})` : ""}`,
        },
        nowIso,
      );
      await this.saveState(state);
      return jsonResponse({ ok: true, lease }, conflict ? 200 : 201);
    }

    // 4. Lease Heartbeat / Update or Release: PATCH/DELETE /lease/:id
    const leaseMatch = url.pathname.match(/^\/lease\/([^/]+)$/);
    if (leaseMatch) {
      const leaseId = decodeURIComponent(leaseMatch[1]);
      const state = await this.loadState();
      this.pruneExpiredLeases(state, nowMs);
      const existing = state.leases[leaseId];
      if (!existing) {
        return jsonResponse({ error: "lease_not_found" }, 404);
      }

      if (request.method === "PATCH") {
        const body = (await request.json()) as {
          agentId?: string;
          summary?: string;
          branch?: string;
          ttlSeconds?: number;
        };
        if (body.agentId && body.agentId !== existing.agentId) {
          return jsonResponse({ error: "forbidden_different_agent" }, 403);
        }
        const ttl = Math.min(
          Math.max(Number(body.ttlSeconds ?? DEFAULT_TTL_SECONDS), 60),
          MAX_TTL_SECONDS,
        );
        existing.summary = body.summary ?? existing.summary;
        existing.branch = body.branch ?? existing.branch;
        existing.updatedAt = nowIso;
        existing.expiresAt = new Date(nowMs + ttl * 1000).toISOString();
        state.leases[leaseId] = existing;
        await this.saveState(state);
        return jsonResponse({ ok: true, lease: existing });
      }

      if (request.method === "DELETE") {
        delete state.leases[leaseId];
        this.pushEvent(
          state,
          {
            kind: "lease.released",
            repo: existing.repo,
            actor: existing.agentId,
            message: `Released ${existing.scope}`,
          },
          nowIso,
        );
        await this.saveState(state);
        return jsonResponse({ ok: true, released: leaseId });
      }
    }

    // 5. Post Agent Event / Handover Note: POST /event
    if (request.method === "POST" && url.pathname === "/event") {
      const body = (await request.json()) as {
        actor?: string;
        agentId?: string;
        repo?: string;
        kind?: string;
        message?: string;
        sha?: string;
        url?: string;
      };
      const actor = body.actor ?? body.agentId;
      if (!actor || !body.message) {
        return jsonResponse({ error: "actor (or agentId) and message are required" }, 400);
      }
      const state = await this.loadState();
      this.pruneExpiredLeases(state, nowMs);
      const event = this.pushEvent(
        state,
        {
          kind: body.kind ?? "agent.note",
          repo: body.repo,
          actor,
          message: body.message,
          sha: body.sha,
          url: body.url,
        },
        nowIso,
      );
      await this.saveState(state);
      return jsonResponse({ ok: true, event }, 201);
    }

    return jsonResponse({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.STATUS_BOARD.idFromName("global");
    const stub = env.STATUS_BOARD.get(id);
    return stub.fetch(request);
  },
};
