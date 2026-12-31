import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";

import * as gateway from "../src/proxy/router.mjs";

const MODEL = "qwen4-test-fixture";
const COOLDOWN = 30_000;

function quarantine(backend) {
  for (let i = 0; i < 3; i++) backend.recordModelClaimOutcome(MODEL, 502);
  assert.equal(backend.getModelClaimHealth(MODEL).quarantined, true);
}

test("Qwen4 readmission probes the exact local claim after each cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  let online = false;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(online ? 200 : 502, { "content-type": "application/json" });
    res.end(JSON.stringify(online ? {
      model: MODEL,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    } : { error: { message: "Synthetic backend restarting" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const router = gateway.createRouter({ backends: {
    local: { url: `http://127.0.0.1:${server.address().port}/v1`, auth_type: "none", models: [MODEL, "qwen4-*"] },
    remote: { url: "https://example.invalid/v1", auth_type: "none", models: [MODEL] },
  } });
  const local = router.getBackend("local");
  const remote = router.getBackend("remote");
  quarantine(local);
  quarantine(remote);
  for (let i = 0; i < 3; i++) local.recordModelClaimOutcome("qwen4-*", 502);
  const exact = router.routeExactBackend;
  const routed = t.mock.method(router, "routeExactBackend", (request, id) => {
    assert.equal(id, "local");
    return exact(request, id);
  });
  const recovery = gateway.startQwen4ClaimRecovery({ router, setIntervalFn: () => null });

  t.mock.timers.tick(COOLDOWN - 1);
  await recovery.tick();
  assert.equal(routed.mock.callCount(), 0);

  t.mock.timers.tick(1);
  assert.equal(local.tryAcquireModelClaimProbe(MODEL), true);
  await recovery.tick();
  assert.equal(requests.length, 0);
  local.releaseModelClaimProbe(MODEL);
  await Promise.all([recovery.tick(), recovery.tick()]);
  assert.equal(requests.length, 1);
  assert.equal(local.getModelClaimHealth(MODEL).retryAt, Date.now() + COOLDOWN);

  online = true;
  await recovery.tick();
  assert.equal(requests.length, 1);
  t.mock.timers.tick(COOLDOWN);
  await recovery.tick();
  await recovery.tick();

  assert.equal(routed.mock.callCount(), 2);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => request.model === MODEL && request.max_tokens === 512));
  assert.equal(local.getModelClaimHealth(MODEL).quarantined, false);
  assert.equal(remote.getModelClaimHealth(MODEL).quarantined, true);
  assert.equal(local.getModelClaimHealth("qwen4-*").quarantined, true);
});

test("Qwen4 readmission covers IP and bare host backends, never a public host", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const backend = (url) => ({ url, auth_type: "none", models: [MODEL] });
  const router = gateway.createRouter({ backends: {
    tailnet: backend("http://100.64.0.8:11439/v1"),
    bare: backend("http://qwen4-host:11439/v1"),
    remote: backend("https://example.invalid/v1"),
  } });
  for (const id of ["tailnet", "bare", "remote"]) quarantine(router.getBackend(id));
  const probed = [];
  t.mock.method(router, "routeExactBackend", (_request, id) => { probed.push(id); return []; });
  t.mock.timers.tick(COOLDOWN);
  await gateway.startQwen4ClaimRecovery({ router, setIntervalFn: () => null }).tick();
  assert.deepEqual(probed, ["tailnet", "bare"]);
});
