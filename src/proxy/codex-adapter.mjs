/**
 * codex-adapter.mjs — translate OpenAI Chat Completions <-> the OpenAI Codex
 * Responses backend (https://chatgpt.com/backend-api/codex/responses).
 *
 * WHY THIS EXISTS. The gateway speaks the OpenAI /v1/chat/completions wire
 * format to clients, but an OpenAI *subscription* (ChatGPT Pro / ProLite, the
 * entitlement behind the Codex CLI) is NOT reachable through
 * https://api.openai.com/v1. That endpoint requires a Platform API key and
 * bills per token. The subscription quota is only served through the Codex
 * backend, which speaks the Responses API, requires SSE, and rejects several
 * standard chat-completions parameters. This adapter is the same shape of
 * bridge as anthropic-adapter.mjs (OpenAI client format in, provider-native
 * format out, buffered answer translated back), so every existing gateway
 * feature (buckets, @match ranking, sanitizer, failover, audit) composes with
 * a codex backend unchanged.
 *
 * MEASURED against the live backend 2026-08-22 (chatgpt.com, Codex CLI
 * 0.148.0 account auth, NOT assumed from docs):
 *
 *   POST /responses  requires stream:true ("Stream must be set to true").
 *   Unsupported parameters are hard 400s, not ignored:
 *     temperature, stop, max_tokens ("Unsupported parameter: <name>")
 *   max_output_tokens: a 400 on 2026-08-22, ACCEPTED and enforced when
 *     re-measured 2026-10-26 (gpt-6.1-sol, gpt-6-luna, gpt-5.6-sol/terra/luna):
 *     the stream ends with response.incomplete, incomplete_details.reason
 *     "max_output_tokens", usage.output_tokens == the cap (reasoning tokens
 *     count against it). Values below 16 are a 400; 1000000 is accepted. A
 *     function_call cut by the cap arrives as an output item with status
 *     "incomplete" and truncated arguments.
 *   Accepted: reasoning.effort, tools (FLAT {type:'function', name, ...},
 *     NOT the chat-completions {type:'function', function:{...}} nesting),
 *     tool_choice ('auto' | 'required' | {type:'function', name}),
 *     parallel_tool_calls, service_tier, include, prompt_cache_key.
 *   Auth headers: authorization: Bearer <access_token> PLUS
 *     chatgpt-account-id: <account_id> (without it the bearer is rejected),
 *     plus the Codex client identity headers originator/version below.
 *   Tool calls round-trip: output item {type:'function_call', call_id, name,
 *     arguments}; the next turn replays it and the matching
 *     {type:'function_call_output', call_id, output} item. Verified with a
 *     real two-turn call.
 *   Text answers arrive as output items {type:'message', role:'assistant',
 *     content:[{type:'output_text', text}]}. The final usage block rides the
 *     response.completed SSE event, not the items.
 *   Errors are FastAPI-shaped {"detail": "..."} (for example a model slug the
 *     account cannot serve: "The 'gpt-nope' model is not supported when using
 *     Codex with a ChatGPT account."), which OpenAI SDK clients cannot parse,
 *     so fromCodexResponse() reshapes non-2xx bodies into {error:{message}}.
 *
 * TOKEN MODEL, READ-ONLY BY DESIGN. The credentials file
 * (~/.codex/auth.json, shape {auth_mode:'chatgpt', tokens:{access_token,
 * refresh_token, id_token, account_id}, last_refresh}) is OWNED by a Codex CLI
 * login on its host machine. The refresh token is single-use and ROTATES on
 * every refresh, so a second refresher (this gateway) would invalidate the
 * CLI's own next refresh and silently kill the login the gateway depends on.
 * The Claude OAuth path (_refreshOAuth in router.mjs) can write back because
 * the gateway is that token's only consumer. Here it is not: this adapter and
 * the codex auth header builder NEVER refresh and NEVER write the file. Fresh
 * tokens arrive by re-syncing the file from the login host (see the backend
 * block in config/skgateway.yaml.example); a stale token simply 401s, the
 * router counts the failure, and failover covers the gap.
 *
 * @module proxy/codex-adapter
 */

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * Codex CLI version reported in the originator/version headers. The backend
 * gates /models on a client_version query param and the request identity
 * headers on a plausible CLI version, so this is functional, not cosmetic.
 * Bump together with the fleet's codex CLI.
 */
export const CODEX_CLI_VERSION = "0.170.0";

const SEMVER = /^\d+\.\d+\.\d+/;

/** Compare two x.y.z versions numerically: <0, 0, >0. */
export function compareVersions(a, b) {
  const pa = a.split(".").map((n) => parseInt(n, 10));
  const pb = b.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

let detected; // undefined = not probed yet, null = probe found nothing
let probeNote = ""; // why the probe found nothing, for the startup log

/**
 * Version of the Codex CLI installed on this host, from `codex --version`
 * (binary from SKGATEWAY_CODEX_BIN, else `codex` on PATH). Probed once and
 * cached; null when the CLI is missing, slow, or prints no version.
 * SKGATEWAY_CODEX_CLI_DETECT=off disables the probe.
 */
export function detectInstalledCodexVersion() {
  if (detected !== undefined) return detected;
  detected = null;
  if ((process.env.SKGATEWAY_CODEX_CLI_DETECT || "").trim().toLowerCase() === "off") {
    probeNote = "detection off";
    return detected;
  }
  try {
    const bin = (process.env.SKGATEWAY_CODEX_BIN || "").trim() || "codex";
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 3000,
      killSignal: "SIGKILL", // a wrapper that ignores SIGTERM must not hold the probe
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = /(\d+\.\d+\.\d+)/.exec(out);
    if (m) detected = m[1];
    else probeNote = "codex printed no version";
  } catch (e) {
    // missing or failing CLI: fall back to the built-in default
    probeNote = e?.code === "ENOENT" ? "codex not found, set SKGATEWAY_CODEX_BIN" : "codex --version failed";
  }
  return detected;
}

/** Test hook: forget the cached probe result. */
export function _resetCodexVersionProbe() {
  detected = undefined;
  probeNote = "";
}

/**
 * Effective Codex CLI version and where it came from. The backend gates
 * /models and request identity on this value (gpt-6.1-sol needs >= 0.163.0,
 * gpt-6.2-sol and gpt-6.2-astra need >= 0.170.0), so a stale value silently
 * hides new models. Order: SKGATEWAY_CODEX_CLI_VERSION (explicit pin), then
 * the installed CLI when it is newer than the built-in default, then the
 * built-in default. An older installed CLI never downgrades the default.
 */
export function codexCliVersionInfo() {
  const pinned = (process.env.SKGATEWAY_CODEX_CLI_VERSION || "").trim();
  if (SEMVER.test(pinned)) return { version: pinned, source: "env SKGATEWAY_CODEX_CLI_VERSION" };
  const installed = detectInstalledCodexVersion();
  if (installed && compareVersions(installed, CODEX_CLI_VERSION) > 0) {
    return { version: installed, source: "installed codex CLI" };
  }
  const why = installed ? `installed ${installed} not newer` : probeNote;
  return { version: CODEX_CLI_VERSION, source: why ? `built-in default, ${why}` : "built-in default" };
}

/** Effective Codex CLI version (see codexCliVersionInfo). */
export function codexCliVersion() {
  return codexCliVersionInfo().version;
}

/** Codex client identity sent on every /responses call (measured from the CLI). */
export const CODEX_ORIGINATOR = "codex_cli_rs";

/** Base URL of the Codex Responses backend (no trailing slash). */
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

/** Reasoning efforts the backend accepts (from its own /models declaration). */
const KNOWN_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);

/**
 * Chat-completions parameters the Codex backend hard-rejects with 400
 * "Unsupported parameter: <name>" (each measured live, see module doc).
 * Dropped from the translated request and never forwarded.
 */
const DROPPED_PARAMS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "temperature",
  "top_p",
  "stop",
  "stop_sequences",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "n",
  "seed",
  "user",
  "response_format",
  "stream_options",
];

/** Smallest max_output_tokens the backend accepts (measured 400 below it). */
export const CODEX_MIN_OUTPUT_TOKENS = 16;

/** Caller output-cap fields, in the order a cap is read from. */
const CALLER_CAP_PARAMS = ["max_output_tokens", "max_completion_tokens", "max_tokens"];

/** Is this backend one we must speak the Codex Responses API to? */
export function isCodexBackend(backend) {
  if (!backend) return false;
  if (backend.auth_type === "codex_oauth") return true;
  return /chatgpt\.com\/backend-api\/codex/.test(backend.url || "");
}

/**
 * Read a Codex CLI credentials file and return the auth headers the Codex
 * backend requires. Accepts both the CLI's on-disk shape
 * ({auth_mode, tokens:{access_token, account_id}}) and a flat
 * {access_token, account_id} file. Returns null when unreadable or when no
 * access token is present; NEVER throws and NEVER writes (see the module doc
 * for why refresh ownership stays with the Codex CLI).
 *
 * @param {string} path
 * @returns {{authorization: string, "chatgpt-account-id": string}|null}
 */
export function readCodexAuthHeaders(path) {
  if (!path) return null;
  try {
    const filePath = path.replace(/^~/, process.env.HOME || "");
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    const tokens = parsed && typeof parsed === "object" && parsed.tokens
      ? parsed.tokens
      : parsed;
    const accessToken = tokens.access_token || tokens.accessToken;
    const accountId = tokens.account_id || tokens.accountId;
    if (!accessToken) return null;
    const headers = { authorization: `Bearer ${accessToken}` };
    if (accountId) headers["chatgpt-account-id"] = accountId;
    return headers;
  } catch {
    return null;
  }
}

/**
 * Translate an OpenAI chat-completions request body into a Codex Responses
 * API request. Returns { path, headers, body, clientStream } for sendUpstream,
 * or null when the body is not a translatable JSON chat request (the caller
 * passes such bodies through untouched, matching the Anthropic adapter's
 * contract).
 *
 * `clientStream` reports whether the ORIGINAL client asked for stream:true.
 * The upstream call always streams (the backend rejects stream:false), so the
 * response side needs this flag to know whether to hand the client buffered
 * JSON or re-serialised SSE.
 *
 * RUNAWAY CEILING. `opts.runawayMaxOutputTokens` (backend config
 * `runaway_max_output_tokens`, 0/absent = off) is sent as the Responses
 * `max_output_tokens` on every request, raised to the caller's own cap when
 * the caller asked for MORE. A caller cap BELOW the ceiling is still not
 * forwarded: measured callers send small caps that the backend has always
 * ignored (Hermes aux lanes 16/64/96, skcall 150 with replies up to 161
 * tokens, Pi 16384), and since reasoning tokens count against the cap,
 * starting to honor them would truncate replies those sessions get today. The
 * ceiling exists for one failure: a reply that never ends (2026-10-26, ~100k
 * output tokens over 900 s until the hard deadline 504'd it). Off by default
 * so an instance without the key keeps today's wire byte for byte.
 *
 * @param {Buffer} openaiBody
 * PROMPT CACHE KEY (2026-11-13). The backend accepts `prompt_cache_key`
 * (measured, module doc) and routes cache hits by it, so every request gets
 * an opaque per-conversation key: sha256 of the client x-session-id header
 * (opts.sessionId), else of a client-sent prompt_cache_key, else of the
 * instructions plus the first user message (stable across turns of one
 * conversation; changes when a client compaction rewrites that message).
 * Only the hash is sent, never prompt text. SKGW_CODEX_PROMPT_CACHE_KEY=0
 * turns it off without a release.
 *
 * SESSION_ID HEADER (2026-11-18). The key alone is not enough: the same key
 * is also sent as the `session_id` request header, as the Codex CLI does.
 * MEASURED on chiap01 against the live backend (gpt-6-luna, ~9.8k-token
 * stable prefix, 5-turn append-only conversations, 3 runs each): follow-up
 * turns hit the cache 2 of 12 times with prompt_cache_key only (17 percent,
 * matching the 13 percent fleet rate seen 2026-11-11 to 18) and 9 of 12
 * times with the header added (75 percent). Live logs showed the same
 * shape before this: a stable key per conversation, mostly cached=0, an
 * occasional near-full hit, i.e. requests landing on a cold replica. The
 * header carries the same opaque hash, nothing more.
 *
 * @param {{runawayMaxOutputTokens?: number, sessionId?: string}} [opts]
 * @returns {{path: string, headers: Record<string,string>, body: Buffer, clientStream: boolean, dropped: string[], callerMaxTokens: number|null, maxOutputTokens: number|null}|null}
 */
export function toCodexRequest(openaiBody, opts = {}) {
  let req;
  try { req = JSON.parse(openaiBody.toString("utf-8")); }
  catch { return null; }
  if (!req || !Array.isArray(req.messages)) return null;

  // System messages become the Responses `instructions` field.
  const systemTexts = [];
  const items = [];
  for (const m of req.messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer") {
      const text = flattenContent(m.content);
      if (text) systemTexts.push(text);
      continue;
    }
    if (m.role === "tool") {
      // tool result -> function_call_output. OpenAI puts the call id on
      // tool_call_id; content may be a string or structured parts.
      const output = typeof m.content === "string"
        ? m.content
        : JSON.stringify(m.content ?? "");
      items.push({
        type: "function_call_output",
        call_id: m.tool_call_id || m.call_id || "",
        output,
      });
      continue;
    }
    if (m.role === "assistant") {
      const text = flattenContent(m.content);
      if (text) {
        items.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!tc || !tc.function) continue;
        items.push({
          type: "function_call",
          call_id: tc.id || "",
          name: tc.function.name || "",
          arguments: typeof tc.function.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {}),
        });
      }
      continue;
    }
    // user (and anything unknown defaults to user, mirroring the Anthropic
    // adapter): text stays input_text, image_url parts become input_image.
    items.push({ type: "message", role: "user", content: toUserContent(m.content) });
  }

  const out = {
    model: req.model,
    input: items,
    // The backend requires streaming; we buffer upstream SSE in sendUpstream
    // and re-serialise for the client only when the client asked for SSE.
    stream: true,
    store: false,
  };
  if (systemTexts.length) out.instructions = systemTexts.join("\n\n");

  let promptCacheKey = null;
  if (process.env.SKGW_CODEX_PROMPT_CACHE_KEY !== "0") {
    const firstUser = items.find((i) => i.type === "message" && i.role === "user");
    const seed = (typeof opts.sessionId === "string" && opts.sessionId)
      || (typeof req.prompt_cache_key === "string" && req.prompt_cache_key)
      || (out.instructions || "") + "\n" + JSON.stringify(firstUser?.content ?? "");
    promptCacheKey = "skgw-" + createHash("sha256").update(seed).digest("hex").slice(0, 40);
    out.prompt_cache_key = promptCacheKey;
  }

  if (Array.isArray(req.tools) && req.tools.length) {
    const tools = req.tools
      .filter((t) => t && t.type === "function" && t.function && t.function.name)
      .map((t) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description || "",
        parameters: t.function.parameters || { type: "object", properties: {} },
      }));
    if (tools.length) out.tools = tools;
  }

  if (req.tool_choice !== undefined) {
    const tc = req.tool_choice;
    if (tc === "auto" || tc === "none" || tc === "required") out.tool_choice = tc;
    else if (tc && typeof tc === "object" && tc.type === "function") {
      const name = tc.function?.name || tc.name;
      if (name) out.tool_choice = { type: "function", name };
    }
  }

  // Reasoning effort: the chat-completions field is reasoning_effort; Codex
  // config also uses model_reasoning_effort. Only forward efforts the
  // backend's own /models list declares (an unknown effort is a 400).
  const effort = req.reasoning_effort || req.model_reasoning_effort;
  if (typeof effort === "string" && KNOWN_EFFORTS.has(effort)) {
    out.reasoning = { effort };
  }

  // Measured-safe passthroughs.
  if (typeof req.parallel_tool_calls === "boolean") out.parallel_tool_calls = req.parallel_tool_calls;
  if (typeof req.service_tier === "string") out.service_tier = req.service_tier;

  // Drop hard-rejected params (measured 400s, see DROPPED_PARAMS) rather than
  // letting one unsupported knob fail the whole request.
  const dropped = [];
  for (const k of DROPPED_PARAMS) {
    if (k in req) dropped.push(k);
  }

  let callerMaxTokens = null;
  for (const k of CALLER_CAP_PARAMS) {
    if (Number.isFinite(req[k]) && req[k] > 0) { callerMaxTokens = Math.floor(req[k]); break; }
  }
  const ceiling = Number.isFinite(opts.runawayMaxOutputTokens) ? Math.floor(opts.runawayMaxOutputTokens) : 0;
  let maxOutputTokens = null;
  if (ceiling > 0) {
    maxOutputTokens = Math.max(ceiling, callerMaxTokens ?? 0, CODEX_MIN_OUTPUT_TOKENS);
    out.max_output_tokens = maxOutputTokens;
  }

  return {
    path: "/responses",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      originator: CODEX_ORIGINATOR,
      version: codexCliVersion(),
      ...(promptCacheKey ? { session_id: promptCacheKey } : {}),
    },
    body: Buffer.from(JSON.stringify(out), "utf-8"),
    clientStream: req.stream === true,
    dropped,
    callerMaxTokens,
    maxOutputTokens,
    promptCacheKey,
  };
}

/** Flatten OpenAI message content (string | parts array) to plain text. */
function flattenContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === "string" ? c : (c && typeof c.text === "string" ? c.text : "")))
      .filter((s) => s !== "")
      .join("\n");
  }
  return String(content ?? "");
}

/** Translate OpenAI user content into Responses input content parts. */
function toUserContent(content) {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (typeof c === "string") { if (c) parts.push({ type: "input_text", text: c }); continue; }
      if (!c || typeof c !== "object") continue;
      if (c.type === "text" && c.text) parts.push({ type: "input_text", text: c.text });
      else if (c.type === "image_url") {
        const url = typeof c.image_url === "string" ? c.image_url : c.image_url?.url;
        if (url) parts.push({ type: "input_image", image_url: url });
      }
    }
    if (parts.length) return parts;
  }
  return [{ type: "input_text", text: String(content ?? "") }];
}

/**
 * Parse a buffered Codex SSE stream into the complete final response object
 * and its assembled output items. Pure: text in, {response, items} out.
 * Returns null when the body is not parseable as Codex SSE.
 *
 * Items are taken from response.output_item.done events (verified to carry
 * complete message and function_call items) rather than the
 * response.completed payload's own output array, which was observed empty for
 * text answers on the live backend.
 *
 * @param {Buffer|string} body
 * @returns {{response: object, items: Array<object>}|null}
 */
export function parseCodexSSE(body) {
  const text = Buffer.isBuffer(body) ? body.toString("utf-8") : String(body || "");
  if (!text.includes("data:")) return null;
  const items = [];
  let response = null;
  let failed = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let evt;
    try { evt = JSON.parse(payload); } catch { continue; }
    if (evt.type === "response.output_item.done" && evt.item) items.push(evt.item);
    else if (evt.type === "response.completed" && evt.response) response = evt.response;
    else if (evt.type === "response.failed" || evt.type === "response.incomplete") {
      failed = evt.response || evt;
    }
  }
  if (!response && !failed && items.length === 0) return null;
  return { response: response || failed || {}, items, failed };
}

/**
 * Sanitized shape of a buffered Codex SSE body for diagnosing an empty
 * answer: event type counts, the last event type, the response status, the
 * incomplete reason and any error event code. Never content, never messages.
 *
 * @param {Buffer|string} body
 * @returns {{bytes:number, events:Record<string,number>, last:?string, status:?string, reason:?string, errorCode:?string}}
 */
export function summarizeCodexSSE(body) {
  const text = Buffer.isBuffer(body) ? body.toString("utf-8") : String(body || "");
  const slug = (v) => (typeof v === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : (v == null ? null : "<text>"));
  const out = { bytes: Buffer.byteLength(text), events: {}, last: null, status: null, reason: null, errorCode: null };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let evt;
    try { evt = JSON.parse(payload); } catch { continue; }
    const type = slug(evt.type) || "untyped";
    out.events[type] = (out.events[type] || 0) + 1;
    out.last = type;
    if (evt.response?.status) out.status = slug(evt.response.status);
    if (evt.response?.incomplete_details?.reason) out.reason = slug(evt.response.incomplete_details.reason);
    const err = evt.error || evt.response?.error;
    if (err) out.errorCode = slug(err.code || err.type) || "unknown";
  }
  return out;
}

function logEmptyCodex(body, model) {
  const s = summarizeCodexSSE(body);
  const events = Object.entries(s.events).map(([k, v]) => `${k}:${v}`).join(",");
  console.warn(
    `[codex] empty upstream answer model=${model} bytes=${s.bytes} last=${s.last} ` +
    `status=${s.status} reason=${s.reason} error=${s.errorCode} events=${events}`
  );
}

/**
 * Translate a buffered Codex /responses upstream answer (SSE text, or a
 * FastAPI error JSON on non-2xx) back into an OpenAI chat-completion
 * response the gateway can hand to any OpenAI client. Mirrors
 * toOpenAIResponse() in anthropic-adapter.mjs: non-2xx bodies are reshaped
 * (not invented) so SDK clients can parse them, 2xx bodies are translated.
 *
 * When clientStream is true the returned body is instead an OpenAI SSE byte
 * stream (role chunk, content chunks, tool_calls chunk, finish chunk with
 * usage, [DONE]), matching what stream.mjs emits for re-serialised JSON, so
 * clients that asked stream:true keep their wire contract.
 *
 * @param {{status:number, headers:object, body:Buffer}} raw buffered upstream result
 * @param {string} model model id to report when the upstream does not name one
 * @param {boolean} [clientStream=false] original client asked for stream:true
 * @returns {{status:number, headers:Record<string,string>, body:Buffer}}
 */
export function fromCodexResponse(raw, model, clientStream = false) {
  if (!raw) return raw;

  if (raw.status >= 300) {
    // {"detail": "..."} -> {"error": {"message": "..."}} (keep the status).
    let message = raw.body ? raw.body.toString("utf-8") : "";
    try {
      const parsed = JSON.parse(message);
      if (parsed && typeof parsed.detail === "string") message = parsed.detail;
    } catch { /* keep raw body text */ }
    const body = Buffer.from(JSON.stringify({
      error: { message, code: raw.status },
    }), "utf-8");
    return {
      ...raw,
      headers: { ...raw.headers, "content-type": "application/json", "content-length": body.length },
      body,
    };
  }

  const parsed = parseCodexSSE(raw.body);
  if (!parsed) {
    logEmptyCodex(raw.body, model);
    return raw; // not SSE we understand: pass through untouched
  }

  const { response, items } = parsed;
  const incomplete = response.status === "incomplete";
  let text = "";
  const toolCalls = [];
  for (const item of items) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === "output_text" && typeof part.text === "string") text += part.text;
      }
    } else if (item.type === "function_call" && item.status !== "incomplete") {
      // A call cut off by max_output_tokens carries truncated JSON arguments;
      // handing it to the client as executable would be worse than "length".
      toolCalls.push({
        id: item.call_id || "",
        type: "function",
        function: { name: item.name || "", arguments: item.arguments || "{}" },
      });
    }
  }

  const u = response.usage || {};
  const usage = {
    prompt_tokens: u.input_tokens ?? 0,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: u.total_tokens ?? ((u.input_tokens ?? 0) + (u.output_tokens ?? 0)),
  };
  // Responses API field; the response contract allows exactly this shape.
  const cached = u.input_tokens_details?.cached_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0 && cached <= usage.prompt_tokens) {
    usage.prompt_tokens_details = { cached_tokens: cached };
  }
  const cacheUsage = { input: usage.prompt_tokens, cached: usage.prompt_tokens_details?.cached_tokens ?? null };

  const finish = toolCalls.length
    ? "tool_calls"
    : (incomplete ? "length" : "stop");
  const incompleteReason = incomplete
    ? (response.incomplete_details?.reason || "incomplete")
    : null;

  if (!text && !toolCalls.length) logEmptyCodex(raw.body, model);
  const message = { role: "assistant", content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;

  const completion = {
    id: response.id || ("chatcmpl-codex-" + Date.now()),
    object: "chat.completion",
    created: typeof response.created_at === "number" ? response.created_at : Math.floor(Date.now() / 1000),
    model: response.model || model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage,
  };

  if (!clientStream) {
    const body = Buffer.from(JSON.stringify(completion), "utf-8");
    return {
      ...raw,
      headers: {
        ...raw.headers,
        "content-type": "application/json",
        "content-length": body.length,
      },
      body,
      incompleteReason,
      cacheUsage,
    };
  }

  // Client asked for SSE: serialise the buffered completion as OpenAI chunks
  // (same chunking scheme stream.mjs uses for JSON->SSE re-emission).
  const chunks = [];
  const base = {
    id: completion.id,
    object: "chat.completion.chunk",
    created: completion.created,
    model: completion.model,
  };
  chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
  for (let i = 0; i < text.length; i += 100) {
    chunks.push({
      ...base,
      choices: [{ index: 0, delta: { content: text.slice(i, i + 100) }, finish_reason: null }],
    });
  }
  if (toolCalls.length) {
    // OpenAI stream shape: every tool_calls fragment must carry its own
    // integer index. Without it the response contract (which validates
    // fragment.index per fragment) rejects the whole streamed turn as
    // invalid tool-call evidence and the client sees a 502. The non-stream
    // message shape above intentionally has no index; only the stream
    // fragments do.
    chunks.push({
      ...base,
      choices: [{
        index: 0,
        delta: { tool_calls: toolCalls.map((call, i) => ({ index: i, ...call })) },
        finish_reason: null,
      }],
    });
  }
  chunks.push({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  });
  // Canonical OpenAI tail: the usage chunk carries an EMPTY choices array and
  // nothing else. Combining usage with the finish chunk violates the response
  // contract (usage chunks must have choices.length === 0 and every choice
  // state already complete), which 502'd every streamed Codex completion.
  chunks.push({ ...base, choices: [], usage });

  const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const body = Buffer.from(sse, "utf-8");
  const headers = { ...raw.headers };
  delete headers["content-length"];
  headers["content-type"] = "text/event-stream; charset=utf-8";
  return { ...raw, headers, body, incompleteReason, cacheUsage };
}
