/**
 * empty-response-retry.test.mjs: a backend with empty_response_retries > 0
 * retries the same door once after an upstream 2xx with no visible content
 * (empty_upstream_response), so a single-door provider such as codex does not
 * end the caller's turn on one transient empty answer. Default 0 keeps the
 * old single-attempt behaviour.
 *
 * Run with:  node --test --import ./tests/_setup.mjs tests/empty-response-retry.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createRouter, routeAndSend } from "../src/proxy/router.mjs";
import { summarizeCodexSSE } from "../src/proxy/codex-adapter.mjs";

const HEADERS = { "content-type": "application/json" };
const completion = (model, content) => JSON.stringify({
  model,
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
});

// First request answers empty, later ones answer "ok".
function startUpstream(state) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const { model } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        state.calls += 1;
        res.writeHead(200, HEADERS);
        res.end(completion(model, state.calls === 1 ? "" : "ok"));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({
      base: `http://127.0.0.1:${server.address().port}/v1`,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

async function run(retries) {
  const state = { calls: 0 };
  const upstream = await startUpstream(state);
  try {
    const model = `test/empty-retry-${retries}-${Date.now()}`;
    const router = createRouter({ backends: { one: {
      url: upstream.base, auth_type: "none", models: [model], priority: 1,
      ...(retries ? { empty_response_retries: retries } : {}),
    } } });
    const body = Buffer.from(JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }));
    const result = await routeAndSend(router, { model, agentId: "test" },
      "/chat/completions", "POST", HEADERS, body, false);
    return { status: result.status, calls: state.calls };
  } finally {
    await upstream.close();
  }
}

test("empty answer is retried once on the same door when configured", async () => {
  assert.deepEqual(await run(1), { status: 200, calls: 2 });
  assert.deepEqual(await run(0), { status: 502, calls: 1 });
});

test("codex SSE summary carries event shape and error code, never content", () => {
  const sse = [
    'data: {"type":"response.created","response":{"status":"in_progress"}}',
    'data: {"type":"error","error":{"code":"server_error","message":"secret detail"}}',
  ].join("\n");
  const s = summarizeCodexSSE(sse);
  assert.equal(s.last, "error");
  assert.equal(s.errorCode, "server_error");
  assert.deepEqual(s.events, { "response.created": 1, error: 1 });
  assert.ok(!JSON.stringify(s).includes("secret"));
});
