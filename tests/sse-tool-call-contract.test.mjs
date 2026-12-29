import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";

import { createRouter, routeAndSend } from "../src/proxy/router.mjs";
import { enforceResponseContract } from "../src/proxy/response-contract.mjs";

const MODEL = "Qwen/Qwen3-30B-A3B";
const REQUESTED = "sk-qwen";
const LIVE_QWEN_MODEL = "qwen3.8-27b-huihui-abliterated-q4_k_m";

function sseBody(deltas) {
  const frames = deltas.map((entry) => `data: ${JSON.stringify({
    model: MODEL,
    choices: [{ index: 0, delta: entry.delta, finish_reason: entry.finishReason ?? null }],
  })}`);
  return Buffer.from([...frames, "data: [DONE]", ""].join("\n\n"));
}

function response(deltas) {
  return enforceResponseContract({
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": "999" },
    body: sseBody(deltas),
  }, REQUESTED);
}

function choicesResponse(chunks) {
  const frames = chunks.map((choices) => `data: ${JSON.stringify({ model: MODEL, choices })}`);
  return enforceResponseContract({
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": "999" },
    body: Buffer.from([...frames, "data: [DONE]", ""].join("\n\n")),
  }, REQUESTED);
}

function assertRejected(deltas, code = "invalid_upstream_tool_calls") {
  const result = response(deltas);
  assert.equal(result.status, 502);
  assert.equal(result.headers["content-type"], "application/json");
  assert.equal(result.headers["content-length"], undefined);
  assert.equal(JSON.parse(result.body).error.code, code);
  assert.equal(result.body.includes(Buffer.from("[DONE]")), false);
  assert.equal(result.body.includes(Buffer.from("private chain")), false);
}

function assertCompletionRejected(result) {
  assert.equal(result.status, 502);
  assert.equal(result.headers["content-type"], "application/json");
  assert.equal(result.headers["content-length"], undefined);
  assert.equal(JSON.parse(result.body).error.code, "invalid_upstream_completion");
  assert.equal(result.body.includes(Buffer.from("[DONE]")), false);
  assert.equal(result.body.includes(Buffer.from("private chain")), false);
}

function assertBoundedRejected(result) {
  assert.equal(result.status, 502);
  assert.equal(result.headers["content-type"], "application/json");
  assert.equal(result.headers["content-length"], undefined);
  assert.match(JSON.parse(result.body).error.code, /^(?:invalid_upstream_(?:completion|tool_calls)|empty_upstream_response)$/);
  assert.equal(result.body.includes(Buffer.from("[DONE]")), false);
  assert.equal(result.body.includes(Buffer.from("private chain")), false);
}

function rawResponse(lines) {
  return enforceResponseContract({
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": "999" },
    body: Buffer.from([...lines, ""].join("\n\n")),
  }, REQUESTED);
}

function contentFrame(finishReason, content = "PUBLIC_SYNTHETIC_OK", index = 0) {
  const choice = { index, delta: content === null ? {} : { content } };
  if (finishReason !== undefined) choice.finish_reason = finishReason;
  return `data: ${JSON.stringify({ model: MODEL, choices: [choice] })}`;
}

function sanitizedLiveQwenSse() {
  const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({
    choices: [{ finish_reason: finishReason, index: 0, delta }],
    created: 0,
    id: "sanitized-live-qwen",
    model: LIVE_QWEN_MODEL,
    system_fingerprint: "sanitized",
    object: "chat.completion.chunk",
  })}`;
  const reasoning = Array.from({ length: 31 }, (_, index) =>
    chunk({ reasoning_content: `PRIVATE_REASONING_MUST_NOT_LEAK_${index}` }));
  const content = ["PUBLIC", "_SYN", "TH", "ET", "IC", "_OK"].map((part) => chunk({ content: part }));
  const usage = `data: ${JSON.stringify({
    choices: [],
    created: 0,
    id: "sanitized-live-qwen",
    model: LIVE_QWEN_MODEL,
    system_fingerprint: "sanitized",
    object: "chat.completion.chunk",
    usage: {
      completion_tokens: 40,
      prompt_tokens: 65,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 0 },
    },
    timings: {
      cache_n: 0,
      prompt_n: 0,
      prompt_ms: 0,
      prompt_per_token_ms: 0,
      prompt_per_second: 0,
      predicted_n: 0,
      predicted_ms: 0,
      predicted_per_token_ms: 0,
      predicted_per_second: 0,
    },
  })}`;
  return Buffer.from([
    chunk({ role: "assistant", content: null }),
    ...reasoning,
    ...content,
    chunk({}, "stop"),
    usage,
    "data: [DONE]",
    "",
  ].join("\n\n"));
}

describe("completed SSE tool-call structure", () => {
  test("accepts sanitized concrete-Qwen live SSE framing", () => {
    const result = enforceResponseContract({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: sanitizedLiveQwenSse(),
    }, REQUESTED);
    assert.equal(result.status, 200);
    assert.equal(result.servedModel, LIVE_QWEN_MODEL);
    const visible = result.body.toString().split("\n")
      .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
      .map((line) => JSON.parse(line.slice(5)).choices?.[0]?.delta?.content || "")
      .join("");
    assert.equal(visible, "PUBLIC_SYNTHETIC_OK");
    assert.equal(result.body.includes(Buffer.from("PRIVATE_REASONING_MUST_NOT_LEAK")), false);
  });

  test("parent blocker rejects visible content with no terminal reason", () => {
    assertCompletionRejected(rawResponse([contentFrame(undefined), "data: [DONE]"]));
  });

  test("parent blocker rejects duplicate visible-content terminal reasons", () => {
    assertCompletionRejected(rawResponse([contentFrame("stop"), contentFrame("stop", null), "data: [DONE]"]));
  });

  test("parent blocker rejects conflicting visible-content terminal reasons", () => {
    assertCompletionRejected(rawResponse([contentFrame("stop"), contentFrame("length", null), "data: [DONE]"]));
  });

  test("parent blocker rejects unsupported visible-content terminal reason", () => {
    assertCompletionRejected(rawResponse([contentFrame("unsupported"), "data: [DONE]"]));
  });

  test("parent blocker rejects filtered visible-content success", () => {
    assertCompletionRejected(rawResponse([contentFrame("content_filter"), "data: [DONE]"]));
  });

  test("rejects semantic events after a choice terminal", () => {
    const tool = { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } };
    for (const frame of [
      contentFrame(null, "LATE"),
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: { content: "" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: { content: null }, finish_reason: null }] })}`,
      contentFrame(null, null),
      contentFrame("length", null),
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: { reasoning_content: "private chain" } }] })}`,
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: { role: "assistant" } }] })}`,
      `data: ${JSON.stringify({ model: MODEL, choices: [{ index: 0, delta: {} }] })}`,
    ]) {
      assertBoundedRejected(rawResponse([contentFrame("stop"), frame, "data: [DONE]"]));
    }
  });

  test("rejects semantic data after DONE while preserving transport lines", () => {
    const usage = `data: ${JSON.stringify({ model: MODEL, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}`;
    assertCompletionRejected(rawResponse([contentFrame("stop"), "data: [DONE]", usage]));
    assertCompletionRejected(rawResponse([contentFrame("stop"), "data: [DONE]", "data: {not-json}"]));
    assertCompletionRejected(rawResponse([contentFrame("stop"), "data: [DONE]", "data:"]));
    const result = rawResponse([contentFrame("stop"), "data: [DONE]", "", ": transport keepalive"]);
    assert.equal(result.status, 200);
    assert.match(result.body.toString(), /transport keepalive/);
  });

  test("accepts one bounded usage frame and rejects invalid usage", () => {
    const usageFrame = (usage, choices = []) => `data: ${JSON.stringify({ model: MODEL, choices, usage })}`;
    const valid = usageFrame({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    const result = rawResponse([contentFrame("stop"), valid, "data: [DONE]"]);
    assert.equal(result.status, 200);
    assert.match(result.body.toString(), /"total_tokens":5/);

    // A top-level `usage: null` is deliberately NOT in this rejected list: a
    // provider (DeepSeek among them) that sends `usage: null` on a non-final
    // chunk means "no usage in this frame yet", the same tolerance already
    // given to the nested prompt_tokens_details/completion_tokens_details
    // blocks (tests/usage-null-details.test.mjs). Omitting the `usage` key
    // entirely already validated; a present-but-null value must too.
    for (const usage of [
      [],
      { prompt_tokens: 1 },
      { prompt_tokens: 1, completion_tokens: "1", total_tokens: 2 },
      { prompt_tokens: 1, completion_tokens: 1, total_tokens: 3 },
      { prompt_tokens: 1, input_tokens: 1, completion_tokens: 1 },
      { prompt_tokens: 1_000_000_001, completion_tokens: 0 },
      { prompt_tokens: 600_000_000, completion_tokens: 600_000_000 },
    ]) assertCompletionRejected(rawResponse([contentFrame("stop"), usageFrame(usage), "data: [DONE]"]));

    assertCompletionRejected(rawResponse([contentFrame("stop"), valid, valid, "data: [DONE]"]));

    assert.equal(
      rawResponse([contentFrame("stop"), usageFrame(null), "data: [DONE]"]).status, 200,
      "a top-level usage: null frame must validate like an omitted usage key",
    );
  });

  test("accepts bounded reasoning-token usage details", () => {
    const usage = `data: ${JSON.stringify({ model: MODEL, choices: [], usage: {
        prompt_tokens: 10, completion_tokens: 7, total_tokens: 17,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 5 },
      } })}`;
    const result = rawResponse([contentFrame("stop", "OK"), usage, "data: [DONE]"]);
    assert.equal(result.status, 200);
  });

  test("rejects malformed concrete-Qwen prompt token details", () => {
    const usageFrame = (promptTokensDetails) => `data: ${JSON.stringify({
      model: MODEL,
      choices: [],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: 5,
        prompt_tokens_details: promptTokensDetails,
      },
    })}`;
    // `null` is deliberately NOT in this list. It was swept in when 73dc195
    // widened the contract to permit prompt_tokens_details at all (before that,
    // ANY unknown usage key was rejected); the subject of that change was
    // accepting a bounded {cached_tokens: N}, not ruling on null. Live on
    // 2026-09-11 the qwen3.8 vLLM on chiap08 was observed sending
    // prompt_tokens_details: null / completion_tokens_details: null, the normal
    // OpenAI-compatible way to say "no details". Rejecting that failed
    // hasValidUsage, set stream.invalidCompletion, and rewrote 200s carrying
    // perfectly valid tool_calls into 502 invalid_upstream_completion -- for
    // STREAMING callers only, since the non-stream path never runs this check.
    // Every agentic hermes cron failed 5/5 retries while an identical non-stream
    // curl returned 200. An uninformative accounting field is not evidence of a
    // bad completion, and null carries exactly as much information as omitting
    // the key, which this contract already accepts. See tests/usage-null-details.
    for (const details of [
      [],
      {},
      { cached_tokens: -1 },
      { cached_tokens: 4 },
      { cached_tokens: "0" },
      { cached_tokens: 0, extra: -1 },
      { cached_tokens: 0, extra: "0" },
    ]) assertCompletionRejected(rawResponse([contentFrame("stop"), usageFrame(details), "data: [DONE]"]));

    // null == absent, and absent is accepted.
    assert.equal(
      rawResponse([contentFrame("stop", "OK"), usageFrame(null), "data: [DONE]"]).status, 200,
      "prompt_tokens_details: null must validate like an omitted key",
    );
  });

  test("rejects duplicate semantic JSON members before parsing", () => {
    const usage = 'data: {"model":"Qwen/Qwen3-30B-A3B","choices":[],"usage":'
      + '{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5,'
      + '"prompt_tokens_details":{"cached_tokens":0,"cached_tokens":1}}}';
    assertCompletionRejected(rawResponse([contentFrame("stop"), usage, "data: [DONE]"]));
  });

  test("rejects duplicate decoded keys in every SSE contract object", () => {
    const validChoice = '"choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]';
    const duplicateFrames = [
      `data: {"model":"${MODEL}","model":"${MODEL}",${validChoice}}`,
      `data: {"model":"${MODEL}","choices":[{"index":0,"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}`,
      `data: {"model":"${MODEL}","choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK","content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}`,
      `data: {"model":"${MODEL}","attribution":{"agent":"public","agent":"public"},${validChoice}}`,
      `data: {"model":"${MODEL}","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`,
    ];
    for (const frame of duplicateFrames) assertBoundedRejected(rawResponse([frame, "data: [DONE]"]));

    const duplicateUsage = 'data: {"model":"Qwen/Qwen3-30B-A3B","choices":[],"usage":'
      + '{"prompt_tokens":3,"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}';
    assertCompletionRejected(rawResponse([contentFrame("stop"), duplicateUsage, "data: [DONE]"]));
  });

  test("rejects literal and escape-equivalent duplicate member names", () => {
    const frame = `data: {"model":"${MODEL}","choices":[{"index":0,"delta":`
      + '{"content":"PUBLIC_SYNTHETIC_OK","cont\\u0065nt":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}';
    assertBoundedRejected(rawResponse([frame, "data: [DONE]"]));

    const astral = `data: {"model":"${MODEL}","meta":{"😀":1,"\\uD83D\\uDE00":2},`
      + '"choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}';
    assertBoundedRejected(rawResponse([astral, "data: [DONE]"]));
  });

  test("keeps member-name scopes separate from strings and arrays", () => {
    const frame = `data: {"model":"${MODEL}",`
      + '"meta":{"left":{"same":1},"right":{"same":2},'
      + '"items":[{"same":3},{"same":4}],'
      + '"text":"key-looking: \\"same\\":1 and \\uD83D\\uDE00"},'
      + '"choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}';
    const result = rawResponse([frame, "data: [DONE]"]);
    assert.equal(result.status, 200);

    const longValue = `data: {"meta":{"text":"${"x".repeat(4_097)}"},`
      + '"choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}';
    assert.equal(rawResponse([longValue, "data: [DONE]"]).status, 200);
  });

  test("fails closed on malformed strings, structure, depth, and member count", () => {
    const validChoice = `,"choices":[{"index":0,"delta":{"content":"PUBLIC_SYNTHETIC_OK"},"finish_reason":"stop"}]}`;
    for (const malformed of [
      `data: {"model":"${MODEL}","bad":"\\q"${validChoice}`,
      `data: {"model":"${MODEL}","bad":"\\u12xz"${validChoice}`,
      `data: {"model":"${MODEL}","bad":"\\uD800"${validChoice}`,
      `data: {"model":"${MODEL}","bad":"\\uDC00"${validChoice}`,
      `data: {"model":"${MODEL}","bad":"\\uD800\\u0041"${validChoice}`,
      `data: {"model":"${MODEL}","bad":{"truncated":true`,
    ]) assertBoundedRejected(rawResponse([malformed, "data: [DONE]"]));

    const tooDeep = `data: {"meta":${"[".repeat(65)}0${"]".repeat(65)}${validChoice}`;
    assertBoundedRejected(rawResponse([tooDeep, "data: [DONE]"]));

    const members = Array.from({ length: 4_097 }, (_, index) => `"k${index}":0`).join(",");
    const tooMany = `data: {"meta":{${members}}${validChoice}`;
    assertBoundedRejected(rawResponse([tooMany, "data: [DONE]"]));

    const tooLongKey = `data: {"${"k".repeat(1_025)}":0${validChoice}`;
    assertBoundedRejected(rawResponse([tooLongKey, "data: [DONE]"]));
  });

  test("accepts terminal-only attached usage and rejects semantic usage frames", () => {
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    const usageFrame = (choices) => `data: ${JSON.stringify({ model: MODEL, choices, usage })}`;
    const tool = { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } };
    assert.equal(rawResponse([
      contentFrame(null, "PUBLIC_SYNTHETIC_OK"),
      usageFrame([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }]),
      "data: [DONE]",
    ]).status, 200);
    const cases = [
      [usageFrame([{ index: 0, delta: { content: "PUBLIC_SYNTHETIC_OK" }, finish_reason: "stop" }])],
      [usageFrame([{ index: 0, delta: { reasoning_content: "private chain" }, finish_reason: null }]), contentFrame("stop")],
      [usageFrame([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]), contentFrame("stop")],
      [usageFrame([{ index: 0, delta: { tool_calls: [tool] }, finish_reason: "tool_calls" }])],
      [usageFrame([{ index: 0, delta: { content: "PUBLIC_SYNTHETIC_OK" }, finish_reason: null }]), contentFrame("stop", null)],
      [usageFrame([
        { index: 0, delta: { content: "CHOICE_ZERO" }, finish_reason: "stop" },
        { index: 1, delta: { content: "CHOICE_ONE" }, finish_reason: "length" },
      ])],
    ];
    for (const frames of cases) {
      const result = rawResponse([...frames, "data: [DONE]"]);
      assert.equal(result.status, 502);
      assert.equal(result.headers["content-type"], "application/json");
      assert.equal(result.headers["content-length"], undefined);
      assert.equal(result.body.includes(Buffer.from("[DONE]")), false);
      assert.equal(result.body.includes(Buffer.from("PUBLIC_SYNTHETIC_OK")), false);
      assert.equal(result.body.includes(Buffer.from("private chain")), false);
      assert.equal(result.body.includes(Buffer.from("total_tokens")), false);
    }
  });

  test("requires usage-only choices after every choice completes", () => {
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    const frame = (choices) => `data: ${JSON.stringify({ model: MODEL, ...(choices === undefined ? {} : { choices }), usage })}`;
    for (const choices of [undefined, null, {}, [null]]) {
      const result = rawResponse([contentFrame("stop"), frame(choices), "data: [DONE]"]);
      assert.equal(result.status, 502);
      assert.equal(result.headers["content-type"], "application/json");
      assert.equal(result.body.includes(Buffer.from("[DONE]")), false);
      assert.equal(result.body.includes(Buffer.from("total_tokens")), false);
    }
    assertCompletionRejected(rawResponse([frame([]), contentFrame("stop"), "data: [DONE]"]));
    assertCompletionRejected(rawResponse([contentFrame(null), frame([]), contentFrame("stop", null), "data: [DONE]"]));
  });

  test("rejects DONE before every choice completes and any choice after DONE", () => {
    assertCompletionRejected(rawResponse([
      contentFrame(null),
      "data: [DONE]",
      contentFrame("stop", null),
    ]));
    assertCompletionRejected(rawResponse([
      contentFrame("stop"),
      "data: [DONE]",
      contentFrame(null, "LATE"),
    ]));
  });

  test("rejects missing and duplicate DONE markers", () => {
    assertCompletionRejected(rawResponse([contentFrame("stop")]));
    assertCompletionRejected(rawResponse([contentFrame("stop"), "data: [DONE]", "data: [DONE]"]));
  });

  test("keeps terminal state independent across interleaved choices", () => {
    const result = choicesResponse([
      [
        { index: 0, delta: { content: "CHOICE_ZERO" }, finish_reason: null },
        { index: 1, delta: { content: "CHOICE_ONE" }, finish_reason: null },
      ],
      [{ index: 1, delta: {}, finish_reason: "length" }],
      [{ index: 0, delta: {}, finish_reason: "stop" }],
    ]);
    assert.equal(result.status, 200);
    assert.match(result.body.toString(), /CHOICE_ZERO/);
    assert.match(result.body.toString(), /CHOICE_ONE/);
  });

  test("rejects tool completion without same-choice call evidence", () => {
    assertRejected([{ delta: { content: "PUBLIC_SYNTHETIC_OK" }, finishReason: "tool_calls" }]);
  });

  test("rejects a completed call with stop", () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } };
    assertRejected([{ delta: { tool_calls: [call] }, finishReason: "stop" }]);
  });

  test("rejects a completed call with length", () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } };
    assertRejected([{ delta: { tool_calls: [call] }, finishReason: "length" }]);
  });

  test("rejects missing, duplicate, conflicting, and unsupported tool terminal reasons", () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } };
    assertRejected([{ delta: { tool_calls: [call] } }]);
    assertRejected([
      { delta: { tool_calls: [call] }, finishReason: "tool_calls" },
      { delta: {}, finishReason: "tool_calls" },
    ]);
    assertRejected([
      { delta: { tool_calls: [call] }, finishReason: "tool_calls" },
      { delta: {}, finishReason: "stop" },
    ]);
    assertRejected([{ delta: { tool_calls: [call] }, finishReason: "content_filter" }]);
    assertRejected([{ delta: { tool_calls: [call] }, finishReason: "unsupported" }]);
  });

  test("rejects cross-choice output and terminal borrowing", () => {
    const result = choicesResponse([
      [
        { index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: null },
        { index: 1, delta: { content: "PUBLIC_SYNTHETIC_OK" }, finish_reason: "tool_calls" },
      ],
    ]);
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.body).error.code, "invalid_upstream_tool_calls");
  });

  test("rejects cross-choice visible-output borrowing", () => {
    const result = choicesResponse([[
      { index: 0, delta: { content: "PUBLIC_SYNTHETIC_OK" }, finish_reason: "stop" },
      { index: 1, delta: {}, finish_reason: "stop" },
    ]]);
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.body).error.code, "empty_upstream_response");
  });

  test("preserves independent content and interleaved tool choices", () => {
    const result = choicesResponse([
      [
        { index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{" } }] }, finish_reason: null },
        { index: 1, delta: { content: "PUBLIC_SYNTHETIC_OK" }, finish_reason: null },
      ],
      [
        { index: 1, delta: {}, finish_reason: "stop" },
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] }, finish_reason: "tool_calls" },
      ],
    ]);
    assert.equal(result.status, 200);
    assert.match(result.body.toString(), /PUBLIC_SYNTHETIC_OK/);
    assert.match(result.body.toString(), /call_1/);
  });

  test("preserves ordinary content-only stop and length", () => {
    for (const finishReason of ["stop", "length"]) {
      const result = response([{ delta: { content: "PUBLIC_SYNTHETIC_OK" }, finishReason }]);
      assert.equal(result.status, 200);
      assert.match(result.body.toString(), /PUBLIC_SYNTHETIC_OK/);
    }
  });

  test("reproduces and rejects an empty tool-call entry", () => {
    assertRejected([{ delta: { tool_calls: [{}] } }]);
  });

  test("rejects empty and non-array tool-call collections", () => {
    // Both are still rejected. They differ in WHY, and the code now says which.
    //
    // tool_calls: [] is the OpenAI shape for "no tool calls this turn", so it is
    // not malformed evidence, it is the absence of evidence. With no visible
    // content either, the stream carries nothing, which is empty_upstream_response.
    // Reporting that as invalid TOOL evidence sent debuggers after the wrong
    // thing, and rejecting it as malformed 502'd every provider that always
    // emits the key (NVIDIA returns {content, tool_calls: [], finish_reason}
    // on every plain chat turn).
    assertRejected([{ delta: { tool_calls: [] } }], "empty_upstream_response");
    // A non-array IS structurally wrong, so this stays invalid_upstream_tool_calls.
    assertRejected([{ delta: { tool_calls: {} } }]);
  });

  test("a delta carrying tool_calls: [] alongside real content is NOT rejected", () => {
    // The live regression: content present, tool_calls empty. Must pass.
    const result = response([
      { delta: { role: "assistant", content: "OK", tool_calls: [] }, finishReason: "stop" },
    ]);
    assert.equal(result.status, 200, "content is present, so this is a valid answer");
  });

  test("rejects missing or unsupported identity and type", () => {
    assertRejected([{ delta: { tool_calls: [{ index: 0, type: "function", function: { name: "lookup", arguments: "{}" } }] } }]);
    assertRejected([{ delta: { tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }]);
    assertRejected([{ delta: { tool_calls: [{ index: -1, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }]);
    assertRejected([{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "computer", function: { name: "lookup", arguments: "{}" } }] } }]);
  });

  test("rejects missing function, name, and arguments", () => {
    assertRejected([{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function" }] } }]);
    assertRejected([{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { arguments: "{}" } }] } }]);
    assertRejected([{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup" } }] } }]);
  });

  test("rejects incomplete and invalid JSON arguments", () => {
    for (const argumentsText of [
      '{"term":',
      "not json",
      '{"term":"public",}',
      '"scalar"',
      "null",
      "[]",
      '{"term":1,"\\u0074erm":2}',
      '{"term":"\\q"}',
      '{"term":"\\uD800"}',
    ]) {
      assertRejected([{ delta: { tool_calls: [{
        index: 0,
        id: "call_1",
        type: "function",
        function: { name: "lookup", arguments: argumentsText },
      }] } }]);
    }
  });

  test("rejects conflicting fragments and duplicate identities", () => {
    assertRejected([
      { delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{" } }] } },
      { delta: { tool_calls: [{ index: 0, id: "call_2", type: "function", function: { arguments: "}" } }] } },
    ]);
    assertRejected([
      { delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } },
      { delta: { tool_calls: [{ index: 1, id: "call_1", type: "function", function: { name: "search", arguments: "{}" } }] } },
    ]);
    assertRejected([
      { delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "" } }] } },
      { delta: { tool_calls: [{ index: 0, type: "computer", function: { name: "search", arguments: {} } }] } },
    ]);
  });

  test("rejects mixed visible content and malformed tool evidence", () => {
    assertRejected([{ delta: { content: "PUBLIC_SYNTHETIC_OK", reasoning_content: "private chain", tool_calls: [{}] } }]);
  });

  test("preserves a valid fragmented call", () => {
    const firstArguments = ' \n { "term" : ';
    const secondArguments = '"public" } \t ';
    const result = response([
      { delta: { reasoning_content: "private chain", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: firstArguments } }] } },
      { delta: { tool_calls: [{ index: 0, function: { arguments: secondArguments } }] } },
      { delta: {}, finishReason: "tool_calls" },
    ]);
    assert.equal(result.status, 200);
    const fragments = result.body.toString().split("\n")
      .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
      .map((line) => JSON.parse(line.slice(5)).choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments)
      .filter((value) => value !== undefined);
    assert.deepEqual(fragments, [firstArguments, secondArguments]);
    assert.equal(result.body.includes(Buffer.from("private chain")), false);
    assert.equal(result.servedModel, MODEL);
  });

  test("preserves valid fragmented parallel calls", () => {
    const result = response([
      { delta: { tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{" } },
        { index: 1, id: "call_2", type: "function", function: { name: "search", arguments: "{\"q\":" } },
      ] } },
      { delta: { tool_calls: [
        { index: 1, function: { arguments: "\"public\"}" } },
        { index: 0, function: { arguments: "}" } },
      ] } },
      { delta: {}, finishReason: "tool_calls" },
    ]);
    assert.equal(result.status, 200);
    assert.match(result.body.toString(), /call_1/);
    assert.match(result.body.toString(), /call_2/);
    assert.equal(result.servedModel, MODEL);
  });

  test("rejects ordinary visible content without a terminal reason", () => {
    const result = response([{ delta: { content: "PUBLIC_SYNTHETIC_OK", reasoning_content: "private chain" } }]);
    assertCompletionRejected(result);
  });

  test("shared route returns bounded failure and sanitized audit", async () => {
    const upstream = http.createServer((request, serverResponse) => {
      request.resume();
      serverResponse.writeHead(200, { "content-type": "text/event-stream" });
      serverResponse.end(sseBody([{ delta: { reasoning_content: "private chain", tool_calls: [{}] } }]));
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${upstream.address().port}/v1`;
      const router = createRouter({ backends: { qwen: { url, auth_type: "none", models: [REQUESTED] } } });
      const events = [];
      const result = await routeAndSend(router, { model: REQUESTED, agentId: "repair" },
        "/chat/completions", "POST", { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ model: REQUESTED, stream: true, messages: [] })), false,
        (event) => events.push(event));
      assert.equal(result.status, 502);
      assert.equal(JSON.parse(result.body).error.code, "invalid_upstream_tool_calls");
      assert.equal(events.findLast((event) => event.event_type === "response").details.status, 502);
      assert.equal(JSON.stringify(events).includes("private chain"), false);
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
});
