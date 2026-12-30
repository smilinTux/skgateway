/**
 * core.mjs — SKGateway unified proxy core
 *
 * Merges all functionality from nvidia-proxy.mjs and skgateway.mjs into a
 * single, modular, config-driven proxy core.  Neither file is auto-starting;
 * callers use `createProxyServer()` or `handleRequest()` directly.
 *
 * Architecture
 * ============
 *  - Tool reduction  → imported from tools.mjs (pluggable via config)
 *  - Sanitization    → imported from sanitizer.mjs (pluggable via config)
 *  - Upstream relay  → imported from upstream.mjs
 *  - SSE conversion  → sendOk() in this file (pure function, no I/O side-effects
 *                      beyond writing to the provided ServerResponse)
 *  - Retry/fallback  → proxyRequest() in this file, fully configurable
 *
 * The proxy implements the following retry strategy for /chat/completions
 * requests that carry tools:
 *
 *   Attempt 1  — proactively reduces to N tools (default 16: 5 guaranteed + 11 scored)
 *   Attempt 2  — 400 "single tool-calls": reduce to 8 tools, strip tool_call history
 *   Attempt 3  — 400 again: single tool with forced tool_choice
 *   Attempt 4  — 400 again: strip all tools, text-only response
 *
 * 429 rate-limit errors are handled with exponential backoff inside each
 * attempt; they do not consume an outer retry slot.
 *
 * Response fixups applied to every 200 from upstream (when tools are present):
 *  1. Content sanitization   — strips leaked Kimi K2.5 tool markup / thinking text
 *  2. Reasoning promotion    — moves `reasoning` field → `content` when content is empty
 *  3. Empty-content fallback — injects a fallback message so the client always gets text
 *  4. Ghost tool-call fix    — finish_reason="tool_calls" with no tool_calls → "stop"
 *  5. Hallucinated tool fix  — removes tool_calls whose names don't exist in allTools
 *  6. Multi-tool trim        — trims response to the first tool_call only
 *  7. Tool-round limit       — forces text-only after N consecutive tool rounds
 *
 * All requests with no tools, or non-chat-completion endpoints, are relayed
 * transparently without modification.
 *
 * Usage
 * =====
 *   import { createProxyServer } from "./core.mjs";
 *
 *   const server = createProxyServer({ port: 18780, targetUrl: "https://..." });
 *   server.listen(18780, "127.0.0.1");
 *
 * Or for embedding inside a larger HTTP server:
 *
 *   import { handleRequest, buildConfig } from "./core.mjs";
 *
 *   const cfg = buildConfig({ targetUrl: "https://..." });
 *   http.createServer((req, res) => handleRequest(req, res, cfg)).listen(18780);
 */

import http from "node:http";
import { URL } from "node:url";

import { sendUpstream } from "./upstream.mjs";
import { ingressRequestLimit, limitsForModel, requestLimitError, requestLimitResponse } from "./request-limits.mjs";
import { reduceTools, stripToolCallHistory } from "./tools.mjs";
import {
  normalizeSystemMessageOrder,
  sanitizeContent,
  trimHistoryToBudget,
} from "./sanitizer.mjs";
import { parseRetryAfter, jitteredBackoff } from "./retry.mjs";
import { shouldForceNonStream } from "../classifiers/classifier.mjs";
import { contentLogsOn, logText } from "../privacy.mjs";

// ---------------------------------------------------------------------------
// Default configuration
// ---------------------------------------------------------------------------

/**
 * Default configuration object.  All fields may be overridden by the
 * caller via `buildConfig()`.
 *
 * @type {ProxyConfig}
 */
export const DEFAULT_CONFIG = {
  /** Port the proxy HTTP server listens on (used by createProxyServer only). */
  port: parseInt(process.env.SKGATEWAY_PORT || process.env.NVIDIA_PROXY_PORT || "18780", 10),

  /** Bind address for the HTTP server (used by createProxyServer only). */
  bindHost: "127.0.0.1",

  /** Base URL of the upstream API (strip trailing /v1 if present). */
  targetUrl: process.env.SKGATEWAY_TARGET || process.env.NVIDIA_PROXY_TARGET || "https://integrate.api.nvidia.com/v1",

  /**
   * Maximum number of outer retry attempts per request.
   * Each attempt may consume several 429-retry slots internally.
   */
  maxRetries: 4,

  /**
   * Maximum number of 429 retries per outer attempt.
   * Reduced from 3 → 1 (May 15 2026) — NVIDIA NIM rate-window violations
   * compound when hermes-side retries + gateway-side retries cascade. One
   * retry that respects Retry-After is enough; escalate to L2/L3 sooner.
   */
  max429Retries: 1,

  /**
   * Fallback base delay (ms) for 429 backoff when the upstream omits a
   * Retry-After header.  Only used when the header is absent — when present
   * we honor the header (capped at rateLimitMaxMs).
   */
  rateLimitDelayMs: 2000,

  /** Hard cap on any single 429 wait (ms).  Prevents 10-min Retry-After holds. */
  rateLimitMaxMs: 30000,

  /**
   * Maximum byte length of the full request body before conversation
   * history trimming kicks in.
   */
  maxBodyBytes: 120000,

  /**
   * Maximum total byte length of all system messages before system
   * prompt trimming kicks in.
   */
  maxSystemBytes: 40000,

  /**
   * Tool count threshold for proactive reduction on the first attempt.
   * If the client sends more tools than this, the proxy reduces to this
   * count before the first upstream call.
   */
  proactiveToolLimit: 16,

  /**
   * Number of consecutive tool-call rounds (user→tool result→…) before
   * the proxy strips all tools and forces a text-only response.
   * nvidia-proxy.mjs used 20; skgateway.mjs used 10.
   * We default to the more conservative 20 (matches the more evolved file).
   */
  toolRoundLimit: 20,

  /**
   * Fallback text injected when the model returns an empty response with
   * no tool calls.  Override to customise per-deployment.
   */
  emptyResponseFallback:
    "I ran into a wall on that one — could you give me a bit more context or rephrase? I want to help but I'm not sure how to proceed.",

  /**
   * Minimum character length of `reasoning` content before it is
   * promoted to `content`.  nvidia-proxy.mjs used 300; skgateway.mjs used 150.
   * We default to 300 (the more conservative, less chatty threshold).
   */
  reasoningPromoteThreshold: 300,

  /**
   * Logger interface.  Replace with a structured logger if needed.
   * Must expose `log(msg)`, `warn(msg)`, `error(msg)`.
   */
  logger: {
    log: (msg) => console.log(`[skgateway] ${msg}`),
    warn: (msg) => console.warn(`[skgateway] ${msg}`),
    error: (msg) => console.error(`[skgateway] ${msg}`),
  },

  /**
   * Per-model body/system byte limits.  Keys are exact model IDs, or a
   * family key ending in `*` (e.g. `claude-*`); an exact ID wins.
   * When a request matches, maxBodyBytes and maxSystemBytes are overridden
   * for that request only — global defaults apply to everything else.
   *
   * Example YAML:
   *   model_limits:
   *     moonshotai/kimi-k2.6: { max_body_bytes: 800000, max_system_bytes: 320000 }
   *
   * @type {Record<string, { maxBodyBytes?: number, maxSystemBytes?: number }>}
   */
  modelLimits: {},

  /**
   * Tag used in log lines.  Defaults to "skgateway".
   * Set to "nvidia-proxy" when running in legacy compatibility mode.
   */
  logTag: "skgateway",

  /**
   * Pluggable tool reducer.  Receives `(tools, messages, max)` and
   * returns the reduced array.  Defaults to reduceTools from tools.mjs.
   * @type {function(Array, Array, number): Array}
   */
  toolReducer: null, // resolved to reduceTools in buildConfig()

  /**
   * Pluggable content sanitizer.  Receives `(text)` and returns cleaned
   * text.  Defaults to sanitizeContent from sanitizer.mjs.
   * @type {function(string): string}
   */
  sanitizer: null, // resolved to sanitizeContent in buildConfig()

  /**
   * Streaming → non-streaming auto-flip policy.  Consumed by
   * shouldForceNonStream() to decide when a client's `stream:true` request
   * should be buffered upstream and re-emitted as SSE.  Overridable via
   * buildConfig({ streaming: {...} }) or the YAML config.
   */
  streaming: {
    default: true,
    force_header: "x-skgateway-nonstream",
    auto_nonstream: {
      enabled: true,
      trigger_if_body_bytes_ge: 40000,
      trigger_if_messages_ge: 6,
      trigger_if_tool_call_history_ge: 3,
      aggressive_models: [
        "nvidia/moonshotai/kimi-k2-instruct-0905",
        "kimi-k2.5",
        "kimi-k2-instruct",
      ],
    },
  },

  /**
   * Optional SIEM event hook.  Called as `siem({ event, ...fields })` on
   * notable gateway decisions (non-stream flip, tool reduction, etc.).
   * Left null by default — index.mjs injects a real hook.
   * @type {?function(object): void}
   */
  siem: null,
};

/**
 * @typedef {typeof DEFAULT_CONFIG} ProxyConfig
 */

/**
 * Build a fully-resolved config by merging caller overrides with defaults.
 * This is the canonical way to create a config object — it resolves
 * pluggable function defaults so callers don't have to import them.
 *
 * @param {Partial<ProxyConfig>} overrides
 * @returns {ProxyConfig}
 */
export function buildConfig(overrides = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...overrides };

  // Resolve pluggable defaults after merge so caller can still override.
  //
  // The scaffold tools.mjs `reduceTools` has signature:
  //   reduceTools(tools, messages, config, max)
  // Core calls the reducer as:
  //   cfg.toolReducer(tools, messages, max)
  // We wrap to bridge the two signatures so the scaffold implementation works
  // as the default without modification.
  if (!cfg.toolReducer) {
    cfg.toolReducer = (tools, messages, max) => reduceTools(tools, messages, {}, max);
  }
  if (!cfg.sanitizer)   cfg.sanitizer = sanitizeContent;

  // Normalise targetUrl: always a URL object pointing at the origin (no /v1)
  if (typeof cfg.targetUrl === "string") {
    cfg.targetUrl = new URL(cfg.targetUrl.replace(/\/v1\/?$/, ""));
  }

  // Build a tagged logger if the caller passed a plain logTag with no logger override
  if (!overrides.logger && overrides.logTag && overrides.logTag !== DEFAULT_CONFIG.logTag) {
    cfg.logger = {
      log:   (msg) => console.log(`[${cfg.logTag}] ${msg}`),
      warn:  (msg) => console.warn(`[${cfg.logTag}] ${msg}`),
      error: (msg) => console.error(`[${cfg.logTag}] ${msg}`),
    };
  }

  return cfg;
}

// ---------------------------------------------------------------------------
// System instruction injected into every tool request
// ---------------------------------------------------------------------------

const SINGLE_TOOL_INSTRUCTION =
  "You MUST call exactly ONE tool per response. Never call multiple tools at once.";

// ---------------------------------------------------------------------------
// Per-model tool-call round counters
// Keyed by model name.  Counts consecutive tool result turns since the last
// user message.  Shared across all requests in the same process.
// ---------------------------------------------------------------------------

const toolCallCounters = new Map();

// ---------------------------------------------------------------------------
// SSE / response sending
// ---------------------------------------------------------------------------

/**
 * Apply the response fixups shared by the standalone core and the composed
 * gateway entrypoint. Mutates the parsed response in place.
 *
 * @param {object} resBody Parsed JSON response body from upstream.
 * @param {ProxyConfig} cfg Active proxy config.
 * @returns {object} The same response object after normalization.
 */
export function normalizeSuccessfulResponse(resBody, cfg) {
  const log = cfg.logger.log.bind(cfg.logger);
  const sanitize = cfg.sanitizer;
  const choice = resBody.choices?.[0];

  if (choice?.message?.content) {
    choice.message.content = sanitize(choice.message.content);
  }

  const hadReasoning = !!(choice?.message?.reasoning || choice?.message?.reasoning_content);

  if (choice?.message && !choice.message.content && choice.message.reasoning) {
    const cleaned = sanitize(choice.message.reasoning.trim());
    if (cleaned.length > cfg.reasoningPromoteThreshold) {
      choice.message.content = cleaned;
      log(`promoted reasoning to content (${cleaned.length} chars)`);
    } else if (cleaned.length > 0) {
      log(`suppressed short reasoning (${cleaned.length} chars)` + (contentLogsOn() ? `: ${cleaned.slice(0, 80)}...` : ""));
    } else {
      log("suppressed empty reasoning after sanitization");
    }
    delete choice.message.reasoning;
  }

  if (choice?.message && !choice.message.tool_calls?.length && choice.finish_reason !== "tool_calls") {
    if (!choice.message.content || choice.message.content.trim().length === 0) {
      if (hadReasoning) {
        log("suppressed reasoning-only turn (no content, no tool calls)");
      } else {
        choice.message.content = cfg.emptyResponseFallback;
        log("injected fallback for empty text response");
      }
    }
  }

  return resBody;
}

/**
 * Sanitize a buffered successful JSON response while preserving the exact
 * upstream bytes when no fixup is needed.
 *
 * @param {Buffer} body Buffered upstream response.
 * @param {ProxyConfig} cfg Active proxy config.
 * @returns {Buffer}
 */
export function sanitizeSuccessfulResponseBody(body, cfg) {
  const parsed = JSON.parse(body.toString("utf-8"));
  const before = JSON.stringify(parsed);
  normalizeSuccessfulResponse(parsed, cfg);
  const after = JSON.stringify(parsed);
  return after === before ? body : Buffer.from(after, "utf-8");
}

/**
 * Sanitize and send a successful (200) response to the client.
 *
 * When `asSSE` is true the JSON non-streaming response is converted to a
 * Server-Sent Events stream (data: [chunk]\\n\\n … data: [DONE]\\n\\n) so that
 * clients which requested `stream: true` receive the expected format.
 *
 * The function applies the following fixups before sending:
 *  - Content sanitization via config.sanitizer
 *  - `reasoning` → `content` promotion when content is empty
 *  - Empty-content fallback injection
 *
 * @param {http.ServerResponse} clientRes
 * @param {object} resBody  Parsed JSON response body from upstream.
 * @param {Record<string, string>} headers  Upstream response headers.
 * @param {boolean} asSSE  Whether to re-emit as SSE (client asked for stream).
 * @param {ProxyConfig} cfg  Active proxy config.
 */
export function sendOk(clientRes, resBody, headers, asSSE, cfg) {
  normalizeSuccessfulResponse(resBody, cfg);

  // --- Send the response ---
  if (asSSE) {
    // Client requested streaming — convert the buffered JSON response to SSE
    if (!clientRes.headersSent) {
      const sseHeaders = { ...headers };
      sseHeaders["content-type"] = "text/event-stream; charset=utf-8";
      delete sseHeaders["content-length"];
      delete sseHeaders["transfer-encoding"];
      sseHeaders["cache-control"] = "no-cache";
      clientRes.writeHead(200, sseHeaders);
    }

    const base = {
      id:      resBody.id,
      object:  "chat.completion.chunk",
      created: resBody.created,
      model:   resBody.model,
    };
    const sseChoice = resBody.choices?.[0];

    if (!sseChoice) {
      clientRes.write("data: [DONE]\n\n");
      clientRes.end();
      return;
    }

    const msg = sseChoice.message || {};

    // Chunk 1: role delta
    clientRes.write(
      `data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: msg.role || "assistant" }, finish_reason: null }],
      })}\n\n`,
    );

    // Chunk 2: content (split into 100-char pieces for proper streaming behaviour)
    const content = msg.content || "";
    if (content) {
      const chunkSize = 100;
      for (let i = 0; i < content.length; i += chunkSize) {
        clientRes.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { content: content.slice(i, i + chunkSize) }, finish_reason: null }],
          })}\n\n`,
        );
      }
    }

    // Chunk 3: tool calls (sent as a single delta — client must handle the full array)
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      clientRes.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { tool_calls: msg.tool_calls }, finish_reason: null }],
        })}\n\n`,
      );
    }

    // Chunk 4: finish chunk (with optional usage)
    if (resBody.usage) {
      clientRes.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: sseChoice.finish_reason || "stop" }],
          usage: resBody.usage,
        })}\n\n`,
      );
    } else {
      clientRes.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: sseChoice.finish_reason || "stop" }],
        })}\n\n`,
      );
    }

    clientRes.write("data: [DONE]\n\n");
    clientRes.end();
  } else {
    // Non-streaming: send as a plain JSON response
    const outBody = Buffer.from(JSON.stringify(resBody), "utf-8");
    const outHeaders = { ...headers };
    outHeaders["content-length"] = outBody.length;
    clientRes.writeHead(200, outHeaders);
    clientRes.end(outBody);
  }
}

// ---------------------------------------------------------------------------
// Conversation history trimming
// ---------------------------------------------------------------------------

/**
 * Trim tool-result message content that is excessively large.
 * Modifies `parsed.messages` in place.
 * Truncates string content at 1500 chars; array content items at 1500 chars each.
 *
 * @param {object} parsed  Parsed request body (mutated in place).
 */
function truncateLargeToolResults(parsed) {
  if (!Array.isArray(parsed.messages)) return;
  for (const m of parsed.messages) {
    if (m.role === "tool" || m.role === "toolResult") {
      if (typeof m.content === "string" && m.content.length > 1500) {
        m.content = m.content.slice(0, 1500) + "\n...[truncated]";
      } else if (Array.isArray(m.content)) {
        for (const c of m.content) {
          if (c.type === "text" && typeof c.text === "string" && c.text.length > 1500) {
            c.text = c.text.slice(0, 1500) + "\n...[truncated]";
          }
        }
      }
    }
  }
}

/**
 * Trim conversation history to keep the total body size under
 * `cfg.maxBodyBytes`.
 *
 * Strategy (in order):
 *  1. Truncate large tool result messages (1500 char cap per result).
 *  2. Drop middle messages (keep first 2 + last N non-system messages).
 *     N starts at min(12, len-2) and decreases until size is under budget.
 *  3. Aggressive fallback: system + first user + last 4 non-system.
 *  4. Aggressive fallback: system + first user + last 2 non-system.
 *  5. Absolute last resort: system + first user + last 2.
 *
 * Always preserves system messages and the very first non-system messages
 * so identity / rehydration context survives trimming.
 *
 * @param {object} parsed  Parsed request body (mutated in place).
 * @param {ProxyConfig} cfg
 */
export function trimConversationHistory(parsed, cfg) {
  // Logical GLM limits are resolved at dispatch. Silently trimming here hides
  // the real context size from native workers and prevents their compaction.
  // Ingress and per-candidate transport limits still reject oversized bodies.
  if (/^sk-(?:glm|zai)-(?:s|m|l)$/.test(parsed.model)) return;
  if (!Array.isArray(parsed.messages) || parsed.messages.length < 6) return;

  // Pass 1: truncate large tool results - ONLY over budget. This used to run
  // unconditionally for every 6+ message conversation, silently cutting tool
  // results to 1500 chars even when the body was far under maxBodyBytes
  // (found 2026-09-03: deterministic, so retries sent the same cut context).
  const size = Buffer.byteLength(JSON.stringify(parsed), "utf-8");
  if (size > cfg.maxBodyBytes) {
    const bigTools = parsed.messages.filter(
      (m) => (m.role === "tool" || m.role === "toolResult")
        && typeof m.content === "string" && m.content.length > 1500,
    ).length;
    if (bigTools > 0) {
      truncateLargeToolResults(parsed);
      cfg.logger.log(`truncated ${bigTools} large tool result(s) to 1500 chars (body ${size} > ${cfg.maxBodyBytes})`);
    }
  }

  // Passes 2-5: delegate to the canonical history-trim algorithm in
  // sanitizer.mjs. Single source of truth — fixes to the trim/repair logic
  // (e.g. repairToolPairing for the 2026-05-16 kimi-k2.6 CJK incident) only
  // need to land in one place.
  trimHistoryToBudget(parsed, {
    maxBodyBytes: cfg.maxBodyBytes,
    keepStart: 2,
    keepEnd: 12,
    label: "proxy",
    log: cfg.logger.log.bind(cfg.logger),
    aggressiveNotice: "[earlier messages trimmed — answer the user's request using tool results below]",
  });
}

/**
 * Trim system messages to keep total system content under
 * `cfg.maxSystemBytes`.
 *
 * Finds the largest system message(s) and truncates them, keeping the
 * first 3000 chars + last 1000 chars with a notice in the middle.
 * Only messages larger than 4000 chars are candidates for trimming.
 *
 * @param {object} parsed  Parsed request body (mutated in place).
 * @param {ProxyConfig} cfg
 */
export function trimSystemMessages(parsed, cfg) {
  if (!Array.isArray(parsed.messages)) return;

  const log = cfg.logger.log.bind(cfg.logger);
  const systemMsgs = parsed.messages.filter(
    (m) => m.role === "system" && typeof m.content === "string",
  );
  if (systemMsgs.length === 0) return;

  const before = systemMsgs.reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf-8"), 0);
  if (before <= cfg.maxSystemBytes) return;

  // Sort largest first — trim in descending size order
  const sorted = [...systemMsgs].sort((a, b) => b.content.length - a.content.length);
  let trimmedCount = 0;

  for (const msg of sorted) {
    // Re-measure after each trim to avoid over-trimming
    const currentTotal = parsed.messages
      .filter((m) => m.role === "system" && typeof m.content === "string")
      .reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf-8"), 0);
    if (currentTotal <= cfg.maxSystemBytes) break;

    // Skip messages already small enough
    if (msg.content.length <= 4000) break;

    const head = msg.content.slice(0, 3000);
    const tail = msg.content.slice(-1000);
    msg.content =
      head +
      "\n\n[...content trimmed to save context — use skmemory_ritual tool for full identity...]\n\n" +
      tail;
    trimmedCount++;
  }

  if (trimmedCount > 0) {
    const after = parsed.messages
      .filter((m) => m.role === "system" && typeof m.content === "string")
      .reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf-8"), 0);
    log(`trimmed system prompt: ${before} → ${after} bytes (${trimmedCount} messages trimmed)`);
  }
}

/**
 * Apply the configured global or per-model request limits to a tool request.
 * Non-tool requests are left byte-for-byte unchanged by returning `body: null`.
 * A request that still exceeds either limit after the existing trim stages is
 * rejected by the caller instead of being sent upstream unsanitized.
 *
 * @param {object} parsed Parsed request body (mutated in place when applicable).
 * @param {ProxyConfig} cfg Active proxy config.
 * @returns {{applied:boolean, ok:boolean, body:Buffer|null, bodyBytes:number, systemBytes:number}}
 */
export function applyModelLimits(parsed, cfg) {
  if (!parsed || !Array.isArray(parsed.tools) || parsed.tools.length === 0) {
    return { applied: false, ok: true, body: null, bodyBytes: 0, systemBytes: 0 };
  }

  const perModel = limitsForModel(cfg.modelLimits, parsed.model);
  const effectiveCfg = perModel ? { ...cfg, ...perModel } : cfg;

  trimSystemMessages(parsed, effectiveCfg);
  trimConversationHistory(parsed, effectiveCfg);

  const body = Buffer.from(JSON.stringify(parsed), "utf-8");
  const systemBytes = Array.isArray(parsed.messages)
    ? parsed.messages
      .filter((message) => message.role === "system" && typeof message.content === "string")
      .reduce((sum, message) => sum + Buffer.byteLength(message.content, "utf-8"), 0)
    : 0;
  const bodyBytes = body.length;
  const ok = bodyBytes <= effectiveCfg.maxBodyBytes && systemBytes <= effectiveCfg.maxSystemBytes;

  return { applied: true, ok, body, bodyBytes, systemBytes };
}

// ---------------------------------------------------------------------------
// SSE keep-alive helpers
// ---------------------------------------------------------------------------

/**
 * Start sending SSE keep-alive comment frames (`: keep-alive\n\n`) to the
 * client every 5 seconds while the upstream call is in progress.
 *
 * This prevents the client's connection from timing out during long NVIDIA
 * NIM inference calls and keeps the UI "typing" indicator alive.
 *
 * Must be paired with `stopSSEKeepAlive()`.
 *
 * @param {http.ServerResponse} clientRes
 * @param {{ sseStarted: boolean, keepAliveTimer: NodeJS.Timeout|null }} state
 *   Mutable state object shared with `stopSSEKeepAlive`.
 * @param {boolean} wasStreaming  Whether the original client request had `stream: true`.
 */
function startSSEKeepAlive(clientRes, state, wasStreaming) {
  if (!wasStreaming || state.sseStarted) return;
  state.sseStarted = true;
  clientRes.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });
  state.keepAliveTimer = setInterval(() => {
    try { clientRes.write(": keep-alive\n\n"); } catch { /* client disconnected */ }
  }, 5000);
}

/**
 * Stop the SSE keep-alive interval started by `startSSEKeepAlive`.
 *
 * @param {{ keepAliveTimer: NodeJS.Timeout|null }} state
 */
function stopSSEKeepAlive(state) {
  if (state.keepAliveTimer) {
    clearInterval(state.keepAliveTimer);
    state.keepAliveTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Core request handler
// ---------------------------------------------------------------------------

/**
 * Handle a single incoming HTTP request.
 *
 * This is the primary entry point when embedding the proxy core inside a
 * larger HTTP server.  `createProxyServer()` calls this internally.
 *
 * Requests that are not `/chat/completions` POST with a JSON body, or that
 * carry no tools, are relayed transparently without any modification.
 *
 * @param {http.IncomingMessage} clientReq  Incoming request from the client.
 * @param {http.ServerResponse}  clientRes  Response to write to the client.
 * @param {ProxyConfig}          cfg        Resolved proxy configuration.
 * @returns {Promise<void>}
 */
/**
 * Raise explicit sub-floor chat-completion token caps to a reasoning floor for thinking
 * models, so <think> tokens do not starve the visible answer to empty. Mutates
 * `parsed` in place. Never lowers a higher cap; leaves omitted token caps
 * untouched. Returns true when it changed the value.
 *
 * @param {object} parsed  Parsed request body (mutated).
 * @param {{reasoningFloorMaxTokens:number, reasoningModels:string[]}} cfg
 * @param {string} model   Resolved concrete model id.
 * @param {function(string): void} [log]
 * @returns {boolean}
 */
export function applyReasoningFloor(parsed, cfg, model, log = () => {}) {
  if (!(cfg.reasoningFloorMaxTokens > 0) ||
      !Array.isArray(cfg.reasoningModels) ||
      !cfg.reasoningModels.includes(model)) return false;
  let changed = false;
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    if (parsed[key] != null && parsed[key] < cfg.reasoningFloorMaxTokens) {
      log(`reasoning floor: model=${model} ${key} ${parsed[key]} -> ${cfg.reasoningFloorMaxTokens}`);
      parsed[key] = cfg.reasoningFloorMaxTokens;
      changed = true;
    }
  }
  return changed;
}

export async function handleRequest(clientReq, clientRes, cfg) {
  const log   = cfg.logger.log.bind(cfg.logger);
  const warn  = cfg.logger.warn.bind(cfg.logger);
  const error = cfg.logger.error.bind(cfg.logger);

  // --- Buffer the full request body ---
  // The model isn't known yet (routing happens after the body is read), so
  // the ingress ceiling admits the largest body any configured model may
  // send; a tighter per-model bound is enforced below once parsed.
  const transportConfig = {
    sanitizer: { max_body_bytes: cfg.maxBodyBytes, max_system_bytes: cfg.maxSystemBytes },
    model_limits: Object.fromEntries(Object.entries(cfg.modelLimits || {}).map(([model, limits]) =>
      [model, { max_body_bytes: limits.maxBodyBytes, max_system_bytes: limits.maxSystemBytes }])),
  };
  const ingressLimit = ingressRequestLimit(transportConfig);
  const reject = (rejection) => {
    const result = requestLimitResponse(rejection);
    clientRes.writeHead(result.status, result.headers);
    clientRes.end(result.body);
  };
  const chunks = [];
  let receivedBytes = 0;
  for await (const chunk of clientReq) {
    receivedBytes += chunk.length;
    if (receivedBytes > ingressLimit) {
      reject({
        message: "Request body exceeds the configured transport limit; history was not modified",
        code: "request_too_large", type: "invalid_request_error", param: "body",
        actual_bytes: receivedBytes, limit_bytes: ingressLimit, retryable: false,
      });
      return;
    }
    chunks.push(chunk);
  }
  let body = Buffer.concat(chunks);

  const contentType = clientReq.headers["content-type"] || "";
  const isChatCompletion =
    contentType.includes("application/json") &&
    clientReq.url.includes("/chat/completions");

  // --- Attempt to parse as JSON for chat completion requests ---
  let parsed = null;
  if (isChatCompletion) {
    try {
      parsed = JSON.parse(body.toString("utf-8"));
      if (normalizeSystemMessageOrder(parsed.messages)) {
        body = Buffer.from(JSON.stringify(parsed), "utf-8");
      }
    } catch {
      // Parse failure — fall through to transparent relay
    }
  }

  // --- Explicit byte-limit rejection, once the concrete model is known ---
  // A request whose size is dominated by its tool definitions gets one
  // retry: reduce to the same proactive tool budget the tool-processing path
  // below would apply anyway, and re-check before rejecting. This lets a
  // caller that shipped its full toolset (instead of declaring
  // enabled_toolsets) succeed on the first request rather than being bounced
  // to retry smaller itself.
  if (parsed) {
    const perModelCfg = { ...cfg, ...limitsForModel(cfg.modelLimits, parsed.model) };
    let rejection = requestLimitError(body, perModelCfg);
    if (rejection && Array.isArray(parsed.tools) && parsed.tools.length > cfg.proactiveToolLimit) {
      const reducedTools = cfg.toolReducer(parsed.tools, parsed.messages, cfg.proactiveToolLimit);
      const reducedBody = Buffer.from(JSON.stringify({ ...parsed, tools: reducedTools }), "utf-8");
      const retryRejection = requestLimitError(reducedBody, perModelCfg);
      if (retryRejection) {
        rejection = retryRejection;
      } else {
        log(`request limit retry: reduced ${parsed.tools.length}->${reducedTools.length} tools, now within limit`);
        parsed.tools = reducedTools;
        body = reducedBody;
        rejection = null;
      }
    }
    if (rejection) { reject(rejection); return; }
  }

  // --- Transparent relay for non-tool or non-chat requests ---
  // Before handing off, check the non-streaming classifier: large non-tool
  // chat/completions on flaky upstreams (NVIDIA NIM) benefit from the same
  // buffer-and-reemit strategy the tool path uses below.  This keeps the
  // client-side SSE contract intact while removing the mid-stream-drop
  // failure mode.
  if (!parsed || !parsed.tools || !Array.isArray(parsed.tools) || parsed.tools.length === 0) {
    if (parsed && isChatCompletion) {
      const decision = shouldForceNonStream(
        parsed, clientReq.headers, body.length, cfg.streaming || {},
      );
      if (decision.force && parsed.stream) {
        const wasStreaming = true;
        parsed.stream = false;
        delete parsed.stream_options;
        log(`non-stream flip: model=${parsed.model || "?"} reason=${decision.reason} bodyLen=${body.length}`);
        if (typeof cfg.siem === "function") {
          try {
            cfg.siem({
              event: "nonstream_flip",
              model: parsed.model || null,
              reason: decision.reason,
              body_bytes: body.length,
              messages: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
              ts: new Date().toISOString(),
            });
          } catch (e) { warn(`siem hook failed: ${e.message}`); }
        }

        const sseState = { sseStarted: false, keepAliveTimer: null };
        if (wasStreaming) startSSEKeepAlive(clientRes, sseState, wasStreaming);

        const reqBody = Buffer.from(JSON.stringify(parsed), "utf-8");
        const res = await sendUpstream(
          clientReq.url, clientReq.method, clientReq.headers, reqBody, cfg.targetUrl,
        );
        stopSSEKeepAlive(sseState);

        if (res.status === 200) {
          let resBody;
          try {
            resBody = JSON.parse(res.body.toString("utf-8"));
          } catch (e) {
            error(`non-stream flip: upstream returned non-JSON despite stream:false: ${e.message}`);
            if (!clientRes.headersSent) {
              clientRes.writeHead(res.status, res.headers);
            }
            clientRes.end(res.body);
            return;
          }
          sendOk(clientRes, resBody, res.headers, wasStreaming, cfg);
          return;
        }

        // Non-200: pass through as-is.  If SSE headers already sent via
        // keep-alive start, fall back to an error data frame + [DONE].
        if (clientRes.headersSent) {
          const errPayload = { error: { message: res.body.toString("utf-8"), code: res.status } };
          clientRes.write(`data: ${JSON.stringify(errPayload)}\n\n`);
          clientRes.write("data: [DONE]\n\n");
          clientRes.end();
        } else {
          clientRes.writeHead(res.status, res.headers);
          clientRes.end(res.body);
        }
        return;
      }
    }

    const res = await sendUpstream(
      clientReq.url, clientReq.method, clientReq.headers, body, cfg.targetUrl,
    );
    clientRes.writeHead(res.status, res.headers);
    clientRes.end(res.body);
    return;
  }

  // --- Tool request processing ---
  const allTools = [...parsed.tools]; // preserve original full tool list for validation

  // Force non-streaming: the proxy must buffer the full response to inspect
  // and fix tool calls.  The SSE keep-alive mechanism compensates on the
  // client side by sending comment frames while we wait.
  const wasStreaming = parsed.stream;
  parsed.stream = false;
  delete parsed.stream_options;

  // Disable parallel tool calls (NVIDIA NIM ignores this, but it's a hint)
  parsed.parallel_tool_calls = false;

  // --- Proactive tool reduction ---
  // With 94 tools the model almost always tries parallel calls.
  // Reduce to proactiveToolLimit most relevant tools on first attempt.
  if (allTools.length > cfg.proactiveToolLimit) {
    parsed.tools = cfg.toolReducer(allTools, parsed.messages, cfg.proactiveToolLimit);
    const names = parsed.tools.map((t) => t.function?.name).join(",");
    log(`proactive reduction: ${allTools.length}→${parsed.tools.length} tools [${names}]`);
  }

  // --- Inject single-tool instruction (idempotent) ---
  if (Array.isArray(parsed.messages)) {
    const hasInstruction = parsed.messages.some(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("ONE tool at a time"),
    );
    if (!hasInstruction) {
      parsed.messages.unshift({ role: "system", content: SINGLE_TOOL_INSTRUCTION });
    }
  }

  // --- Apply global or per-model request limits ---
  const limitResult = applyModelLimits(parsed, cfg);
  if (!limitResult.ok) {
    clientRes.writeHead(413, { "content-type": "application/json" });
    clientRes.end(JSON.stringify({
      error: {
        message: "Request still exceeds configured model limits after trimming",
        code: "model_limit_exceeded",
        status: 413,
      },
    }));
    return;
  }

  // --- Tool round limit check ---
  // Track consecutive tool result turns per model to prevent infinite loops.
  if (Array.isArray(parsed.messages) && parsed.tools?.length > 0) {
    const modelKey     = parsed.model || "unknown";
    const nonSystemMsgs = parsed.messages.filter((m) => m.role !== "system");
    const lastNonSystem = nonSystemMsgs[nonSystemMsgs.length - 1];
    const hasToolResult = lastNonSystem?.role === "tool" || lastNonSystem?.role === "toolResult";

    let counter = toolCallCounters.get(modelKey) || 0;
    if (hasToolResult) {
      counter++;
    } else if (lastNonSystem?.role === "user") {
      // New user turn resets the counter
      counter = 0;
    }
    toolCallCounters.set(modelKey, counter);

    if (counter >= cfg.toolRoundLimit) {
      log(`TOOL LIMIT: ${counter} consecutive tool rounds (${modelKey}) — stripping tools, forcing text response`);
      parsed.tools = [];
      delete parsed.tool_choice;
      parsed.messages.push({
        role: "system",
        content:
          `STOP calling tools. You have made ${cfg.toolRoundLimit}+ tool calls already. ` +
          "NOW respond to the user with a comprehensive text answer based on what you've gathered. " +
          "Do NOT call any more tools. Do NOT output any special tokens or markup like " +
          "<|tool_call_begin|> or <|tool_calls_section_begin|>. Write plain text only. " +
          "Start your response with a greeting or summary — no XML, no special tokens, just normal language.",
      });
      toolCallCounters.set(modelKey, 0);
    }
  }

  normalizeSystemMessageOrder(parsed.messages);

  const model = parsed.model || "unknown";

  // --- Untrimmed-toolset warning ---
  // Fires once per request when the caller hasn't reduced its tool inventory
  // before sending.  The gateway *does* run its own keyword-routed reduction
  // downstream (~16 tools target), but a 200+ tool body still costs us:
  //   - bigger JSON ⇒ slower upstream parse ⇒ higher 429 risk on rate-limited
  //     providers (NVIDIA NIM in particular).
  //   - signals the caller (Hermes cron job, etc.) is missing an
  //     ``enabled_toolsets`` declaration and is shipping the full toolset.
  // Threshold of 64 is well above the post-reduction target (16) and well below
  // typical full-Hermes (~241), so it fires cleanly on real offenders.
  const incomingToolCount = parsed.tools ? parsed.tools.length : 0;
  if (incomingToolCount > 64) {
    log(
      `WARN: untrimmed toolset model=${model} tools=${incomingToolCount} ` +
      `(threshold=64) — caller likely missing enabled_toolsets / tool-budget. ` +
      `Reduction will run, but consider declaring upstream.`,
    );
  }

  // --- SSE keep-alive state ---
  const sseState = { sseStarted: false, keepAliveTimer: null };

  // --- Retry loop ---
  for (let attempt = 1; attempt <= cfg.maxRetries; attempt++) {
    const currentToolCount = parsed.tools ? parsed.tools.length : 0;
    const reqBody = Buffer.from(JSON.stringify(parsed), "utf-8");
    log(
      `${new Date().toISOString()} attempt=${attempt} model=${model} ` +
      `tools=${currentToolCount} bodyLen=${reqBody.length}`,
    );

    // Start SSE keep-alive while upstream processes (only if client wanted streaming)
    if (wasStreaming) startSSEKeepAlive(clientRes, sseState, wasStreaming);

    // --- Inner 429 retry loop ---
    // Honors upstream Retry-After header (delta-seconds or HTTP-date), capped
    // at cfg.rateLimitMaxMs to prevent 10-minute holds.  Falls back to
    // jittered exponential backoff when no header is present.
    let res;
    for (let r429 = 0; r429 <= cfg.max429Retries; r429++) {
      res = await sendUpstream(
        clientReq.url, clientReq.method, clientReq.headers, reqBody, cfg.targetUrl,
      );
      if (res.status !== 429 || r429 === cfg.max429Retries) break;
      const headerWait = parseRetryAfter(res.headers?.["retry-after"], -1);
      const fallback = Math.min(
        cfg.rateLimitMaxMs,
        jitteredBackoff(r429, cfg.rateLimitDelayMs, cfg.rateLimitMaxMs),
      );
      const delay = headerWait >= 0
        ? Math.min(headerWait, cfg.rateLimitMaxMs)
        : Math.max(cfg.rateLimitDelayMs, fallback);
      const src = headerWait >= 0 ? "Retry-After header" : "jittered fallback";
      log(`429 rate limited, waiting ${delay}ms via ${src} (retry ${r429 + 1}/${cfg.max429Retries})...`);
      await new Promise((r) => setTimeout(r, delay));
    }

    // --- Handle 400 "single tool-calls" rejection ---
    // NVIDIA NIM returns a 400 with the text "single tool-calls" when the
    // model's training causes it to attempt parallel tool calls despite our
    // instruction.  We progressively reduce and retry.
    if (res.status === 400) {
      const errText = res.body.toString("utf-8");
      if (errText.includes("single tool-calls") && attempt < cfg.maxRetries) {
        log(`400 parallel tool-calls rejected, retrying (${attempt}/${cfg.maxRetries})...`);

        if (attempt === 1) {
          // Attempt 2: reduce to 8 tools + strip tool_call history.
          // Tool call history in prior turns "teaches" the model to call
          // multiple tools, so stripping it is critical here.
          parsed.tools = cfg.toolReducer(allTools, parsed.messages, 8);
          stripToolCallHistory(parsed.messages);
          const toolNames = parsed.tools.map((t) => t.function?.name).join(",");
          log(`retry: ${parsed.tools.length} tools [${toolNames}], stripped history`);
        } else if (attempt === 2) {
          // Attempt 3: single tool with forced tool_choice
          parsed.tools = cfg.toolReducer(allTools, parsed.messages, 1);
          const topTool = parsed.tools[0]?.function?.name;
          if (topTool) {
            parsed.tool_choice = { type: "function", function: { name: topTool } };
          }
          log(`retry: 1 tool, forced=${topTool}`);
        } else {
          // Attempt 4 (final): strip all tools, text-only response
          delete parsed.tools;
          delete parsed.tool_choice;
          delete parsed.parallel_tool_calls;
          stripToolCallHistory(parsed.messages);
          log(`final retry: stripped all tools, text-only`);
        }
        continue;
      }
    }

    // --- Log tool call / text response summary ---
    if (res.status === 200) {
      try {
        const peek = JSON.parse(res.body.toString("utf-8"));
        const tc = peek.choices?.[0]?.message?.tool_calls;
        if (tc && tc.length > 0) {
          const names = tc.map((c) => c.function?.name).join(", ");
          log(`model called: [${contentLogsOn() ? names : "names withheld"}] (${tc.length} calls)`);
        } else {
          const content  = peek.choices?.[0]?.message?.content;
          const fr       = peek.choices?.[0]?.finish_reason;
          log(`model response: text (${content ? content.length : 0} chars) finish_reason=${fr}`);
          if (!content || content.length === 0) {
            log(`EMPTY RESPONSE DEBUG: ${logText(JSON.stringify(peek.choices?.[0]), 500)}`);
          }
        }
      } catch {
        // Body is not JSON (shouldn't happen — we forced stream: false) — ignore
      }
    }

    // --- Fixup: Ghost tool calls ---
    // finish_reason says "tool_calls" but there are no tool_calls in the message.
    // Fix by resetting finish_reason to "stop" and delivering the text response.
    if (res.status === 200 && parsed.tools) {
      try {
        const resBody = JSON.parse(res.body.toString("utf-8"));
        const choice  = resBody.choices?.[0];
        if (
          choice &&
          (choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call") &&
          !choice.message?.tool_calls?.length
        ) {
          warn(`GHOST TOOL CALL: finish_reason=${choice.finish_reason} but no tool_calls — fixing to stop`);
          choice.finish_reason = "stop";
          stopSSEKeepAlive(sseState);
          sendOk(clientRes, resBody, res.headers, wasStreaming, cfg);
          return;
        }
      } catch {
        // Not JSON — pass through
      }
    }

    // --- Fixup: Hallucinated / invalid tool names ("callauto" bug) ---
    // Some models (notably Kimi K2.5) occasionally invent tool names that
    // were never in the provided tool list.  Strip invalid calls; if all
    // calls are invalid, fall back to text-only.
    if (res.status === 200 && parsed.tools) {
      try {
        const resBody = JSON.parse(res.body.toString("utf-8"));
        const choice  = resBody.choices?.[0];
        if (choice?.message?.tool_calls) {
          // Validate against the FULL original tool list, not the reduced set
          const allToolNames = new Set(allTools.map((t) => t.function?.name));
          const invalidCalls = choice.message.tool_calls.filter(
            (tc) => !tc.function?.name || !allToolNames.has(tc.function.name),
          );
          if (invalidCalls.length > 0) {
            const badNames = invalidCalls.map((tc) => tc.function?.name || "(empty)").join(", ");
            warn(`CALLAUTO DETECTED: invalid tool names [${contentLogsOn() ? badNames : `${invalidCalls.length} withheld`}], stripping tool_calls, returning text-only`);
            choice.message.tool_calls = choice.message.tool_calls.filter(
              (tc) => tc.function?.name && allToolNames.has(tc.function.name),
            );
            if (choice.message.tool_calls.length === 0) {
              delete choice.message.tool_calls;
              choice.finish_reason = "stop";
            }
            stopSSEKeepAlive(sseState);
            sendOk(clientRes, resBody, res.headers, wasStreaming, cfg);
            return;
          }
        }
      } catch {
        // Not JSON — pass through
      }
    }

    // --- Fixup: Multi-tool response trim ---
    // Even after all our efforts, the model may return multiple tool_calls.
    // We trim to just the first one.  This is the last line of defence.
    if (res.status === 200 && parsed.tools) {
      try {
        const resBody = JSON.parse(res.body.toString("utf-8"));
        const choice  = resBody.choices?.[0];
        if (choice?.message?.tool_calls && choice.message.tool_calls.length > 1) {
          log(
            `trimming ${choice.message.tool_calls.length} tool_calls to 1 ` +
            `(${choice.message.tool_calls[0].function?.name})`,
          );
          choice.message.tool_calls = [choice.message.tool_calls[0]];
          stopSSEKeepAlive(sseState);
          sendOk(clientRes, resBody, res.headers, wasStreaming, cfg);
          return;
        }
      } catch {
        // Not JSON or parse error — pass through as-is
      }
    }

    // --- Final dispatch: success or non-retryable error ---
    stopSSEKeepAlive(sseState);

    if (res.status >= 400) {
      error(`${res.status} ERROR: ${logText(res.body.toString("utf-8"), 300)}`);
      if (!clientRes.headersSent) {
        clientRes.writeHead(res.status, res.headers);
      }
      clientRes.end(res.body);
      return;
    }

    log(`${res.status} OK (attempt ${attempt})`);

    if (wasStreaming && res.status === 200) {
      try {
        const resBody = JSON.parse(res.body.toString("utf-8"));
        sendOk(clientRes, resBody, res.headers, true, cfg);
      } catch {
        // Can't parse as JSON — send raw body as-is
        if (!clientRes.headersSent) {
          clientRes.writeHead(res.status, res.headers);
        }
        clientRes.end(res.body);
      }
    } else {
      if (!clientRes.headersSent) {
        clientRes.writeHead(res.status, res.headers);
      }
      clientRes.end(res.body);
    }
    return;
  }
  // Exhausted all attempts without returning — should not happen in practice
  // (the last attempt always falls through to the final dispatch above).
  stopSSEKeepAlive(sseState);
  if (!clientRes.headersSent) {
    clientRes.writeHead(503, { "content-type": "application/json" });
  }
  clientRes.end(JSON.stringify({ error: { message: "All upstream attempts exhausted" } }));
}

// ---------------------------------------------------------------------------
// HTTP server factory
// ---------------------------------------------------------------------------

/**
 * Create an HTTP server pre-wired to the proxy request handler.
 *
 * The server is NOT started (no `.listen()` call).  The caller is responsible
 * for calling `server.listen(port, host)` and handling `SIGINT`/`SIGTERM`.
 *
 * @param {Partial<ProxyConfig>} configOverrides
 *   Optional config overrides merged with `DEFAULT_CONFIG` via `buildConfig()`.
 * @returns {{ server: http.Server, cfg: ProxyConfig }}
 *   The HTTP server instance and the resolved config (useful for logging bind address).
 *
 * @example
 * const { server, cfg } = createProxyServer({ port: 18780 });
 * server.listen(cfg.port, cfg.bindHost, () => {
 *   console.log(`Listening on http://${cfg.bindHost}:${cfg.port}`);
 * });
 */
export function createProxyServer(configOverrides = {}) {
  const cfg = buildConfig(configOverrides);
  const server = http.createServer((req, res) => handleRequest(req, res, cfg));
  return { server, cfg };
}

/**
 * Convenience: create AND start the proxy server, logging startup info.
 *
 * Attaches `SIGINT`/`SIGTERM` handlers for graceful shutdown.
 *
 * @param {Partial<ProxyConfig>} configOverrides
 * @returns {{ server: http.Server, cfg: ProxyConfig }}
 */
export function startProxyServer(configOverrides = {}) {
  const { server, cfg } = createProxyServer(configOverrides);
  const log = cfg.logger.log.bind(cfg.logger);

  server.listen(cfg.port, cfg.bindHost, () => {
    log(`listening on http://${cfg.bindHost}:${cfg.port}`);
    log(`proxying to ${cfg.targetUrl.origin}`);
    log(
      `retry strategy: ${cfg.proactiveToolLimit} tools (5 guaranteed)` +
      `→8 tools→1 tool (forced)→text-only (max ${cfg.maxRetries} attempts)`,
    );
    log(`also trims multi-tool responses to single tool call`);
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      log(`${sig} received, shutting down`);
      server.close(() => process.exit(0));
    });
  }

  return { server, cfg };
}
