import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import test from "node:test";

const PORT = 8789;
const BASE = `http://127.0.0.1:${PORT}`;
const AGENT_TOKEN = "dev-agent-token";
const WEBHOOK_SECRET = "dev-webhook-secret";

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/status`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Wrangler dev server did not become ready within ${timeoutMs}ms`);
}

function signWebhook(body) {
  const mac = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return `sha256=${mac}`;
}

test("hcf-status-service end-to-end local Wrangler Durable Object test", async (t) => {
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const child = spawn(
    npxCmd,
    ["wrangler", "dev", "--ip", "127.0.0.1", "--port", String(PORT), "--local"],
    { stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" },
  );

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  t.after(() => {
    if (!child.killed) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      } else {
        child.kill("SIGTERM");
      }
    }
  });

  try {
    await waitForServer(25000);
  } catch (err) {
    throw new Error(`${err.message}\nWrangler stderr:\n${stderr}`);
  }

  // 1. Public GET /status works
  const s0 = await (await fetch(`${BASE}/status`)).json();
  assert.equal(s0.org, "higher-category-formalization");
  assert.ok(Array.isArray(s0.activeLeases));

  // 2. Unauthorized write rejected
  const unauth = await fetch(`${BASE}/lease`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "repo:lean/issue:2", repo: "lean-formalizations", agentId: "alpha" }),
  });
  assert.equal(unauth.status, 401);

  const authHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${AGENT_TOKEN}`,
  };

  // 3. Atomic lease claim by alpha
  const scope = `repo:lean-formalizations/issue:2-${Date.now()}`;
  const claimRes = await fetch(`${BASE}/lease`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      scope,
      repo: "lean-formalizations",
      agentId: "agent-alpha",
      issue: 2,
      branch: "agent/lean/2-cofinality",
      summary: "Working on Quillen A",
    }),
  });
  assert.equal(claimRes.status, 201);
  const { lease } = await claimRes.json();
  assert.equal(lease.agentId, "agent-alpha");

  // 4. Conflicting claim by beta returns 409 Conflict
  const conflictRes = await fetch(`${BASE}/lease`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      scope,
      repo: "lean-formalizations",
      agentId: "agent-beta",
      issue: 2,
    }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.error, "lease_conflict");
  assert.equal(conflictBody.holder.agentId, "agent-alpha");

  // 5. Same agent renews cleanly (200) and heartbeats via PATCH
  const renewRes = await fetch(`${BASE}/lease`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ scope, repo: "lean-formalizations", agentId: "agent-alpha" }),
  });
  assert.equal(renewRes.status, 200);

  const badPatch = await fetch(`${BASE}/lease/${lease.id}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ agentId: "agent-beta", summary: "hijack" }),
  });
  assert.equal(badPatch.status, 403);

  const goodPatch = await fetch(`${BASE}/lease/${lease.id}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ agentId: "agent-alpha", summary: "Passed lake build" }),
  });
  assert.equal(goodPatch.status, 200);

  // 6. Agent handover event
  const evRes = await fetch(`${BASE}/event`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      actor: "agent-alpha",
      repo: "lean-formalizations",
      message: "Opened PR #2 for adversarial review",
    }),
  });
  assert.equal(evRes.status, 201);

  // 7. GitHub Webhook: bad signature rejected (401), valid HMAC accepted (200)
  const pushPayload = JSON.stringify({
    ref: "refs/heads/main",
    after: "d81b5ea6dd696f017f3c244e84e9f8c6261cf2eb",
    pusher: { name: "Yonoha" },
    head_commit: { message: "Prove pointwise left Kan pullback\nextra line" },
    repository: {
      name: "rzk-formalizations",
      visibility: "public",
      default_branch: "main",
    },
  });

  const badHook = await fetch(`${BASE}/webhook/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-hub-signature-256": "sha256=deadbeef",
    },
    body: pushPayload,
  });
  assert.equal(badHook.status, 401);

  const goodHook = await fetch(`${BASE}/webhook/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-hub-signature-256": signWebhook(pushPayload),
    },
    body: pushPayload,
  });
  assert.equal(goodHook.status, 200);

  // 8. GET /status reflects active lease, repo push state, and events
  const s1 = await (await fetch(`${BASE}/status`)).json();
  assert.ok(s1.activeLeases.some((l) => l.id === lease.id && l.summary === "Passed lake build"));
  const rzkRepo = s1.repos.find((r) => r.name === "rzk-formalizations");
  assert.ok(rzkRepo);
  assert.equal(rzkRepo.headSha, "d81b5ea6dd696f017f3c244e84e9f8c6261cf2eb");
  assert.equal(rzkRepo.lastPusher, "Yonoha");
  assert.ok(s1.recentEvents.some((e) => e.kind === "github.push" && e.repo === "rzk-formalizations"));

  // 9. Release lease -> beta can now acquire same scope
  const delRes = await fetch(`${BASE}/lease/${lease.id}`, {
    method: "DELETE",
    headers: authHeaders,
  });
  assert.equal(delRes.status, 200);

  const betaRes = await fetch(`${BASE}/lease`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ scope, repo: "lean-formalizations", agentId: "agent-beta" }),
  });
  assert.equal(betaRes.status, 201);
});
