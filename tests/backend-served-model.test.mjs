/**
 * backend-served-model.test.mjs: backends.<id>.model_aliases may map a gateway
 * id to "@served", so the upstream id is discovered from the upstream's own
 * GET /v1/models instead of hard-coded. The upstream can swap the model it
 * serves and the gateway id stays stable.
 *
 * Run with:  node --test tests/backend-served-model.test.mjs
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REG_DIR = mkdtempSync(join(tmpdir(), "skgw-bsm-"));
process.env.SKMODELS_REGISTRY = join(REG_DIR, "registry.yaml");
process.env.SKGATEWAY_MODEL_CATALOG_STORE_PATH = join(REG_DIR, "model_catalog_store.json");
writeFileSync(process.env.SKMODELS_REGISTRY, "backends: {}\nroles: {}\n", "utf8");

const { createRouter, routeAndSend, SERVED_MODEL_TTL_MS, SERVED_MODEL_RETRY_MS } = await import("../src/proxy/router.mjs");
const { assertProviderRoutes } = await import("../src/config.mjs");

// A vLLM-like upstream: GET /v1/models lists `state.served`, and a completion
// for any other id is a 404 "model does not exist". `state.listed` overrides
// what /v1/models reports (to model a listing that lags or rotates).
function swappableUpstream(served) {
  const state = { served, listed: null, modelsStatus: 200, seen: [], modelsHits: 0, port: 0 };
  let server;
  const handler = (req, res) => {
    let buf = "";
    req.on("data", (c) => { buf += c; });
    req.on("end", () => {
      if (req.method === "GET" && req.url.startsWith("/v1/models")) {
        state.modelsHits++;
        if (state.modelsStatus !== 200) {
          res.writeHead(state.modelsStatus, { "content-type": "application/json" });
          return res.end("{}");
        }
        const listed = typeof state.listed === "function" ? state.listed() : (state.listed ?? [state.served]);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: listed.map((id) => ({ id, object: "model" })) }));
      }
      const model = JSON.parse(buf || "{}").model;
      state.seen.push(model);
      if (model !== state.served) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "error", message: `The model \`${model}\` does not exist.`, code: 404 }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    });
  };
  const listen = (port) => new Promise((resolve) => {
    server = http.createServer(handler);
    server.listen(port, "127.0.0.1", () => { state.port = server.address().port; resolve(); });
  });
  state.stop = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  state.start = () => listen(state.port);
  return listen(0).then(() => {
    state.base = `http://127.0.0.1:${state.port}/v1`;
    return state;
  });
}

const H = { "content-type": "application/json" };
const send = (router, model) => routeAndSend(router, { model }, "/v1/chat/completions", "POST", H,
  Buffer.from(JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] })), false);

describe("model_aliases @served (discovered upstream id)", () => {
  let up, plain, router;

  before(async () => {
    up = await swappableUpstream("model-a");
    plain = await swappableUpstream("model-a");
    router = createRouter({
      backends: {
        "gw-one": { url: up.base, auth_type: "none", no_failover: true, priority: 3,
          models: ["gw-one"], model_aliases: { "gw-one": "@served" } },
        "gw-plain": { url: plain.base, auth_type: "none", no_failover: true, priority: 3,
          models: ["gw-plain"], model_aliases: { "gw-plain": "model-a" } },
      },
      failover: false,
    });
  });
  after(async () => { await up.stop(); await plain.stop(); });
  beforeEach(() => {
    up.served = "model-a"; up.listed = null; up.modelsStatus = 200; up.seen.length = 0; up.modelsHits = 0;
    router.getBackend("gw-one")._servedModel = null;
  });

  test("resolves the gateway id to the id the upstream lists", async () => {
    const res = await send(router, "gw-one");
    assert.equal(res.status, 200);
    assert.deepEqual(up.seen, ["model-a"]);
    assert.equal(up.modelsHits, 1);
  });

  test("caches the resolved id within the TTL", async () => {
    await send(router, "gw-one");
    await send(router, "gw-one");
    await send(router, "gw-one");
    assert.equal(up.modelsHits, 1);
    assert.deepEqual(up.seen, ["model-a", "model-a", "model-a"]);
  });

  test("concurrent first requests share one /v1/models lookup", async () => {
    const results = await Promise.all([send(router, "gw-one"), send(router, "gw-one"), send(router, "gw-one")]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.equal(up.modelsHits, 1);
  });

  test("re-resolves after the TTL", async () => {
    await send(router, "gw-one");
    up.served = "model-b";
    router.getBackend("gw-one")._servedModel.at -= SERVED_MODEL_TTL_MS + 1;
    const res = await send(router, "gw-one");
    assert.equal(res.status, 200);
    assert.equal(up.modelsHits, 2);
    assert.deepEqual(up.seen, ["model-a", "model-b"]);
  });

  test("a failed lookup keeps the cached id and backs off before the next one", async () => {
    await send(router, "gw-one");
    up.modelsStatus = 500;
    router.getBackend("gw-one")._servedModel.at -= SERVED_MODEL_TTL_MS + 1;
    const a = await send(router, "gw-one");
    const b = await send(router, "gw-one");
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.deepEqual(up.seen, ["model-a", "model-a", "model-a"]);
    assert.equal(up.modelsHits, 2, "one failed lookup, then the backoff holds");
    // once the backoff has passed it looks up again
    router.getBackend("gw-one")._servedModel.at -= SERVED_MODEL_RETRY_MS + 1;
    up.modelsStatus = 200;
    await send(router, "gw-one");
    assert.equal(up.modelsHits, 3);
  });

  test("a model swap is a 404, then one retry with the fresh id", async () => {
    await send(router, "gw-one");
    up.served = "model-b";
    const res = await send(router, "gw-one");
    assert.equal(res.status, 200);
    assert.deepEqual(up.seen, ["model-a", "model-a", "model-b"]);
    assert.equal(up.modelsHits, 2);
    // and the fresh id is now cached
    await send(router, "gw-one");
    assert.equal(up.modelsHits, 2);
    assert.equal(up.seen.at(-1), "model-b");
  });

  test("retries at most once, even if the listing keeps changing", async () => {
    let n = 0;
    up.served = "never-listed";
    up.listed = () => [`rotating-${n++}`];
    const res = await send(router, "gw-one");
    assert.equal(res.status, 404);
    assert.equal(up.seen.length, 2);
    assert.deepEqual(up.seen, ["rotating-0", "rotating-1"]);
  });

  test("no retry when the fresh listing names the same id", async () => {
    up.served = "never-listed";
    up.listed = ["model-a"];
    const res = await send(router, "gw-one");
    assert.equal(res.status, 404);
    assert.deepEqual(up.seen, ["model-a"]);
  });

  test("several served ids: the first listed wins", async () => {
    up.listed = ["model-a", "lora-x"];
    const res = await send(router, "gw-one");
    assert.equal(res.status, 200);
    assert.deepEqual(up.seen, ["model-a"]);
  });

  test("the gateway id never reaches the upstream", async () => {
    await send(router, "gw-one");
    assert.ok(!up.seen.includes("gw-one"));
  });

  test("a plain alias is unchanged: no /v1/models lookup, no 404 retry", async () => {
    plain.seen.length = 0; plain.modelsHits = 0;
    const ok = await send(router, "gw-plain");
    assert.equal(ok.status, 200);
    plain.served = "model-b";
    const miss = await send(router, "gw-plain");
    assert.equal(miss.status, 404);
    assert.deepEqual(plain.seen, ["model-a", "model-a"]);
    assert.equal(plain.modelsHits, 0);
    plain.served = "model-a";
  });

  test("upstream down with nothing cached: 502 without sending, then recovers", async () => {
    await up.stop();
    try {
      const res = await send(router, "gw-one");
      assert.equal(res.status, 502);
      assert.notEqual(res.backendId, "gw-plain");
    } finally {
      await up.start();
    }
    up.served = "model-c";
    router.getBackend("gw-one")._servedModel = null;
    const res = await send(router, "gw-one");
    assert.equal(res.status, 200);
    assert.equal(up.seen.at(-1), "model-c");
  });
});

describe("model_aliases @served config validation", () => {
  const check = (ma) => {
    const errs = [];
    try {
      assertProviderRoutes({ backends: { x: { url: "http://h/v1", auth_type: "none", models: ["m"], model_aliases: ma } } }, errs);
    } catch { /* it may throw after collecting */ }
    return errs.filter((e) => e.includes("model_aliases"));
  };
  test("accepts @served", () => assert.deepEqual(check({ m: "@served" }), []));
  test("rejects any other @ value (reserved)", () => assert.equal(check({ m: "@auto" }).length, 1));
  test("still accepts a plain upstream id", () => assert.deepEqual(check({ m: "model-a" }), []));
});
