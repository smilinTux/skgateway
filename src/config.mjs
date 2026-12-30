/**
 * config.mjs — YAML config loader for SKGateway
 *
 * Responsibilities
 * ────────────────
 * 1. Load `config/skgateway.yaml` (or the path set by SKGATEWAY_CONFIG).
 * 2. Deep-merge with hard-coded defaults so missing keys are always present.
 * 3. Apply environment-variable overrides (SKGATEWAY_PORT, SKGATEWAY_TARGET, …).
 * 4. Validate the merged config; throw a descriptive error on bad values.
 * 5. Listen for SIGHUP and hot-reload the file, emitting 'config-changed'.
 *
 * Usage
 * ─────
 *   import { loadConfig, getConfig } from './config.mjs';
 *
 *   const cfg = await loadConfig();           // first call — reads file
 *   cfg.on('config-changed', (newCfg) => {…}); // optional live updates
 *   const port = getConfig().server.port;      // sync access after load
 *
 * @module config
 */

import { EventEmitter } from 'node:events';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { load as yamlLoad } from 'js-yaml';
import { isRegistryRouted, loadRegistry, resolve as resolveRegistry } from './proxy/registry.mjs';
import { assertCodexConfigPurity, assertCodexRegistryPurity } from './policy/codex-purity.mjs';
import { normalizeGenericParticipation } from './policy/generic-participation.mjs';

// ─── paths ────────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Resolve `~` in a path string to the real home directory.
 * @param {string} p
 * @returns {string}
 */
function expandHome(p) {
  if (typeof p !== 'string') return p;
  return p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
}

/**
 * Runtime config path used when no explicit path and no SKGATEWAY_CONFIG env is
 * set. This is the Syncthing-synced location (same pattern the model registry
 * uses at ~/.skcapstone/models/registry.yaml). Editing this file on one host
 * and letting Syncthing propagate it replaces the old drift-prone workflow of
 * hand-editing the in-repo config/skgateway.yaml on every checkout.
 * @type {string}
 */
export const SYNCED_CONFIG_PATH = resolve(homedir(), '.skcapstone', 'gateway', 'skgateway.yaml');

/**
 * Per-estate runtime config path. One skgateway `main` serves estates that run
 * entirely different provider sets (nor: ccapi + local/free models; chi: glm,
 * kimi, codex, deepseek), so the estate name belongs in the FILENAME rather
 * than in a branch or a checkout. Set `$SKWORLD_ESTATE=nor` and this host reads
 * `~/.skcapstone/gateway/skgateway.nor.yaml`, which cannot collide with chi's
 * file even if the directory is synced to both.
 *
 * @param {string} estate
 * @returns {string}
 */
export function estateConfigPath(estate) {
  return resolve(homedir(), '.skcapstone', 'gateway', `skgateway.${estate}.yaml`);
}

/**
 * Resolve which skgateway.yaml to load, in precedence order:
 *   1. `explicit` (a function-arg / --config override) if provided
 *   2. `$SKGATEWAY_CONFIG` if set
 *   3. the per-estate synced path, when `$SKWORLD_ESTATE` is set and the file exists
 *   4. the Syncthing-synced path (SYNCED_CONFIG_PATH) if it exists on disk
 *   5. nothing -- throw
 * `~/` is expanded in 1 and 2 (systemd Environment= does not expand it).
 *
 * There is deliberately no in-repo fallback. `config/skgateway.yaml` is a real
 * 499-line estate config and `config/skgateway-codex.yaml` is chi's, so falling
 * through to either meant a host with a missing or misnamed runtime config
 * silently booted ANOTHER estate's provider set, endpoints and admission caps
 * instead of refusing to start. For a router that is worse than downtime: it
 * looks healthy while sending traffic to backends this estate does not own.
 * Those files stay in the tree because the test suite loads them as fixtures;
 * they are no longer a runtime fallback. Fail closed and say what to set.
 *
 * @param {string} [explicit]  Optional explicit override.
 * @returns {string} Absolute path to the config file to load.
 * @throws {Error} When no config can be resolved.
 */
export function resolveConfigPath(explicit) {
  if (explicit) return expandHome(explicit);
  if (process.env.SKGATEWAY_CONFIG) return expandHome(process.env.SKGATEWAY_CONFIG);
  const estate = (process.env.SKWORLD_ESTATE || '').trim();
  if (estate) {
    const perEstate = estateConfigPath(estate);
    if (existsSync(perEstate)) return perEstate;
  }
  if (existsSync(SYNCED_CONFIG_PATH)) return SYNCED_CONFIG_PATH;
  throw new Error(
    'skgateway: no runtime config found. Set $SKGATEWAY_CONFIG to an absolute ' +
      'path, or set $SKWORLD_ESTATE=<estate> and create ' +
      `${estateConfigPath(estate || '<estate>')}, or create ${SYNCED_CONFIG_PATH}. ` +
      'The in-repo config/ files are per-estate fixtures, not a fallback: booting ' +
      "another estate's provider set silently is worse than refusing to start.",
  );
}

// ─── defaults ─────────────────────────────────────────────────────────────────

/** @type {import('./config-types.d.ts').GatewayConfig} */
const DEFAULTS = {
  server: {
    port: 18780,
    dashboard_port: 18781,
    bind: '0.0.0.0',
  },

  backends: {
    nvidia: {
      url: 'https://integrate.api.nvidia.com/v1',
      auth_type: 'api_key',
      api_key_env: 'NVIDIA_API_KEY',
      models: ['moonshotai/kimi-k2.6', 'minimaxai/minimax-m2.7'],
      priority: 1,
    },
    anthropic: {
      url: 'https://api.anthropic.com/v1',
      auth_type: 'oauth',
      credentials_path: '~/.claude/.credentials.json',
      models: ['claude-opus-4-6', 'claude-sonnet-4-6'],
      priority: 2,
    },
    ollama: {
      url: 'http://192.168.0.100:11434/v1',
      auth_type: 'none',
      models: ['dolphin-*'],
      priority: 3,
    },
    openrouter: {
      url: 'https://openrouter.ai/api/v1',
      auth_type: 'api_key',
      api_key_env: 'OPENROUTER_API_KEY',
      discovery: 'free', // free | all
      max_concurrent: 10,
    },
  },

  tools: {
    guaranteed: ['exec', 'read', 'write', 'edit', 'message'],
    max_budget: 16,
    fallback_budget: 8,
    call_limit: 10,
  },

  sanitizer: {
    max_system_bytes: 40_000,
    max_body_bytes: 120_000,
    keep_start: 2,
    keep_end: 12,
    strip_thinking: true,
  },

  client_auth: {
    enabled: false,
    credentials_file: null,
    agent_header: 'x-agent-id',
    client_header: 'x-sk-client-id',
    revision_header: 'x-sk-credential-revision',
    expected_owner_uid: null,
    expected_group_gid: null,
    max_authorization_bytes: 4096,
    max_agent_id_bytes: 128,
    max_client_id_bytes: 128,
    max_revision_bytes: 128,
    max_token_bytes: 2048,
    max_request_body_bytes: 120000,
    max_credential_file_bytes: 1048576,
    max_credentials: 4096,
    denial_window_ms: 60000,
    denial_max: 120,
  },

  // Local-only speech-to-text / embeddings aliases (src/proxy/media-routes.mjs),
  // served from POST /v1/audio/transcriptions and POST /v1/embeddings. Each
  // alias (e.g. "sk-stt", "sk-embed") maps to exactly one backend URL; a down
  // backend returns an error to the caller rather than failing over, since
  // these routes exist for private audio/text (see media-routes.mjs header).
  // Passed through from the YAML `media:` block unchanged; empty by default so
  // both routes 400 with "unknown model" until a deployment configures aliases.
  media: {
    aliases: {},
  },

  operator_auth: {
    enabled: false,
    credentials_file: null,
    agent_header: 'x-sk-operator-id',
    client_header: 'x-sk-operator-client-id',
    revision_header: 'x-sk-operator-credential-revision',
    expected_owner_uid: null,
    expected_group_gid: null,
    max_authorization_bytes: 4096,
    max_agent_id_bytes: 128,
    max_client_id_bytes: 128,
    max_revision_bytes: 128,
    max_token_bytes: 2048,
    max_request_body_bytes: 65536,
    max_credential_file_bytes: 1048576,
    max_credentials: 256,
    denial_window_ms: 60000,
    denial_max: 30,
  },

  // Streaming → non-streaming auto-flip for upstream stability on large /
  // tool-heavy turns.  Independent of the tool-request path (which always
  // buffers upstream).  Used by shouldForceNonStream() in the classifier.
  streaming: {
    default: true,
    force_header: 'x-skgateway-nonstream',   // value 'force' or '1' triggers
    auto_nonstream: {
      enabled: true,
      trigger_if_body_bytes_ge: 40_000,      // ~10k tokens
      trigger_if_messages_ge: 6,
      trigger_if_tool_call_history_ge: 3,    // tool_call messages in history
      aggressive_models: [                   // match via includes() on model name
        'moonshotai/kimi-k2.6',
        'deepseek-ai/deepseek-v4',
        'qwen/qwen3-next',
      ],
    },
  },

  metrics: {
    enabled: true,
    db_path: './data/metrics.db',
    retention_days: 90,
    token_tracking: true,
    cost_tracking: true,
    pricing: {
      'claude-opus-4-7': { input: 15.00, output: 75.00, cache_read: 1.50, cache_write: 3.75 },
      'claude-sonnet-4-6': { input: 3.00, output: 15.00, cache_read: 0.30, cache_write: 0.375 },
      'claude-haiku-4-5': { input: 0.80, output: 4.00, cache_read: 0.08, cache_write: 0.10 },
      // Claude 5.5 family: priced 0. Every claude-* route goes through the
      // claude-code-api flat-subscription wrapper (the `anthropic` backend is
      // provider_purity: the subscription path is the only claude-* route), so the
      // incremental per-token price is zero. Cost dashboards must not invent
      // per-token prices for subscription inference. A 0 entry is still PRICED
      // (unpriced=false). Published list prices, for reference only, USD per MTok
      // (https://platform.claude.com/docs/en/about-claude/pricing, fetched 2026-11-12;
      // cache_write is the 5m write rate):
      //   claude-fable-5-2   in 8.00  out 40.00  cache_read 0.20  cache_write 10.00
      //   claude-opus-5-5    in 4.00  out 20.00  cache_read 0.20  cache_write 5.00
      //   claude-sonnet-5-5  in 2.00  out 10.00  cache_read 0.10  cache_write 2.50
      //   claude-haiku-5-5   in 0.10  out 0.50   cache_read 0.01  cache_write 0.125
      // The Haiku 5.5 list price above is the up-to-100k prompt tier, a floor
      // (over 100k it is 0.50 in / 2.50 out).
      'claude-fable-5-2': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'claude-opus-5-6': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'claude-opus-5-5': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'claude-sonnet-5-6': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'claude-sonnet-5-5': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'claude-haiku-5-5': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      'moonshotai/kimi-k2.6': { input: 0, output: 0 },
      'minimaxai/minimax-m2.7': { input: 0, output: 0 },
      'default_local': { input: 0, output: 0 },
    },
  },

  siem: {
    enabled: true,
    outputs: [
      { type: 'file', path: './logs/audit.jsonl', rotate_mb: 100 },
    ],
  },

  // Prompt classification engine (SKGateway P3.5). PASSIVE observability: labels
  // each request's intent/risk/jailbreak/injection and emits a `prompt.classified`
  // SIEM event. Deterministic keyword/regex — no network, sub-10ms — so it is safe
  // on the hot path. It never changes routing (that is the sk-auto DIFFICULTY
  // router's job); `gate` is a reserved forward-compat flag and defaults OFF so
  // classification can never block or reroute a request.
  //   enabled    — run the engine + emit SIEM labels (default true; pure observability)
  //   classifier — registered classifier name to use (default "heuristic")
  //   gate       — RESERVED: allow labels to influence routing/policy (default false)
  //   alert      : which classifications are also published to the shared
  //                sk-alert bus as `skgateway.warn` (src/integration.mjs). Every
  //                classification still goes to the audit log; only these leave
  //                the host. Routine ones stay local, so the bus is not flooded.
  //     min_risk_level: lowest risk level that warns: normal | sensitive |
  //                      suspicious | critical (default suspicious, score 6+)
  //     jailbreak:      warn on a detected jailbreak signal (default true)
  //     injection:      warn on a detected prompt-injection signal (default true)
  classification: {
    enabled: true,
    classifier: 'heuristic',
    gate: false,
    alert: {
      min_risk_level: 'suspicious',
      jailbreak: true,
      injection: true,
    },
  },

  // Evidence and budget monitoring (docs/EVIDENCE-BUDGET-MONITORING.md). OFF by
  // default: with it off the gateway serves no provider_usage or clients block
  // on /status, keeps no provider snapshot tables, polls no provider balance,
  // runs no client guard and has no /admin/clients/usage route.
  //   enabled           true turns it on. null (unset) means on only when
  //                     $SKGATEWAY_CLIENT_CAPS is set (the instance deployer sets
  //                     it when the config repo ships a client-caps.yaml); false
  //                     is off even then.
  //   client_caps       caps, limits and alerts file. Relative paths resolve
  //                     against this config file's folder. Unset: the
  //                     $SKGATEWAY_CLIENT_CAPS path, else client-caps.yaml next
  //                     to this config file.
  //   provider_backends backends listed in /status provider_usage (contract
  //                     skgw-provider-usage/1), each always present.
  // Privacy (docs/CONFIGURATION.md, "privacy"). content_logs: true logs as
  // before; false keeps request and response text out of every log line, SIEM
  // event, metrics.db and cache (src/privacy.mjs), and turns the semantic
  // cache shadow off, since it holds prompts and answers.
  privacy: {
    content_logs: true,
  },

  evidence_budget_monitoring: {
    enabled: null,
    client_caps: null,
    provider_backends: ['codex', 'deepseek', 'zai'],
  },

  dashboard: {
    enabled: true,
    refresh_ms: 5_000,
  },

  // Dead-alias auto-quarantine (SKGateway card 2d1f3a2c). Complements the
  // router's error-rate health machine + SPOF failover with a faster
  // CONSECUTIVE-failure trip: a backend alias that fails `threshold` requests in
  // a row is pulled OUT of rotation for `cooldown_ms`, after which one probe is
  // admitted; a success re-admits it. Quarantine + re-admit emit SIEM events.
  // Applied as the fleet-wide default; per-backend `quarantine_threshold` /
  // `quarantine_cooldown_ms` override it. threshold 0 disables the layer.
  quarantine: {
    threshold: 5,
    cooldown_ms: 30_000,
  },

  // Per-agent model routing (SKGateway P4.3, cards 45509bf5 / 7ec1d18a; folded
  // into the skmodels registry by CR-5.1). The per-agent pin is now the
  // `agent:<id>` CONTEXT in the skmodels registry (~/.skcapstone/models/
  // registry.yaml): the single source of truth the gateway already resolves
  // from (precedence context > service > role > default). There is no longer a
  // redundant `routing.per_agent` config copy: set an agent's model with
  //   skmodels set agent:<id> <role-or-model>
  // or via the skchat picker (skchat.agent_model), which writes the same key.
  //
  // strict_targets: PROVIDER-ROUTE ASSERTION. When true (default) the boot +
  // reload config validation fails fast if any registry `agent:*` context target
  // is a dangling reference (not a registry role, not a registry backend, and
  // not a model served by a declared backend). Set false to defer that check to first request.
  //
  // match_enabled: CAPABILITY-AWARE ROUTING MASTER GATE (design 7.2, cards
  // P4.1-P4.4), DEFAULT OFF. Governs BOTH the registry `@match` role ranking
  // branch (router.mjs) and the `x-sk-require` header escape hatch
  // (index.mjs). With it off the hot path is byte-identical to before those
  // cards existed: no rank call, no new candidates, no added latency. This
  // ships dark; the Phase 3 suggest-only `/admin/models/rank` API is the
  // soak period for observing rankings before they route a single request.
  routing: {
    strict_targets: true,
    match_enabled: false,
    // Generic bucket participation. Strict, hot-reloadable policy over the
    // open generic S/M/L buckets only: favor or disable a provider or model
    // there without touching direct routes or provider-focused
    // `sk-<provider>-<bucket>` routes. Normalized by
    // normalizeGenericParticipation() in validate(), so boot and SIGHUP
    // reload share one validator and an invalid candidate never replaces the
    // active policy. Empty (the default) means every routable provider
    // participates with weight 1; an operator's instance config sets its own
    // weights, never a site-specific default baked into this public repo.
    generic_participation: {
      providers: {},
      models: {},
      buckets: {},
    },
    // Operator-fenced model ids excluded from GENERIC bucket membership only
    // (never a focused or direct route). Survives a discovery refresh: the
    // exclusion is re-applied from this config on every catalog rebuild, so
    // a model cannot silently reappear in rotation just because discovery
    // re-fetched it.
    bucket_excluded_models: [],
    // GENERIC-bucket-only fences (sk-s/sk-m/sk-l/sk-xl and the other
    // provider-less buckets). bucket_excluded_models above applies to every
    // bucket including focused sk-<provider>-<bucket> aliases, so it cannot be
    // a fleet on/off switch. These two never touch focused or direct routes.
    //   generic_bucket_providers        allowed provider/backend names; [] = all
    //   generic_bucket_excluded_models  exact model ids kept out of generic buckets
    generic_bucket_providers: [],
    generic_bucket_excluded_models: [],
  },

  // CapAuth agent-identity (SKGateway P2.1). Every /v1/* request is resolved to
  // a verified agent identity used for routing / metrics / SIEM audit.
  //   allow_anonymous     — resolve unidentified callers to "anonymous" (default true)
  //   require_agent_id     — AUTH GATE: reject anonymous requests with 403. OFF by
  //                          default so the hot path is never blocked unless opted in.
  //   default_agent        — registry entry used for anonymous callers (or null)
  //   agents_dir           — override for ~/.skcapstone/agents discovery
  identity: {
    enabled: true,
    allow_anonymous: true,
    require_agent_id: false,
  },

  // SKWorld authorization (PDP delegation, SKWorld Authorization Standard §1 /
  // design doc L1.8). skgateway is the one non-Python PEP: it authenticates
  // locally (identity above), then delegates allow/deny to the capauth service's
  // POST /v1/authz/decide (never ports the PDP). Fail-closed on any error.
  //   enforce  — MASTER GATE. OFF by default (env SKGATEWAY_AUTHZ_ENFORCE or this
  //              flag). When OFF the gateway is byte-identical to today: no decide
  //              call, no behavior change. Only when ON are gated routes checked.
  //   url      — decide endpoint (or $CAPAUTH_AUTHZ_URL); base or full path.
  //   token    — bearer service token is read from $CAPAUTH_AUTHZ_TOKEN (never
  //              committed to config); missing token → every gated route denies.
  //   cache_ttl_ms — short ALLOW-only cache for hot paths (denies never cached).
  //   timeout_ms   — per-call transport timeout; a hung PDP denies, never stalls.
  //   trust_internal — "allow internal, gate external": when true (default) a
  //              request whose TCP peer is loopback / Tailscale CGNAT (100.64/10)
  //              / RFC1918 is allowed with NO PDP call; only external peers are
  //              delegated to the decide endpoint. Set false (or env
  //              SKGATEWAY_AUTHZ_TRUST_INTERNAL=0) for strict mode (gate all).
  authz: {
    enforce: false,
    url: null,
    cache_ttl_ms: 5000,
    timeout_ms: 2000,
    trust_internal: true,
    // The SKLegal lane is explicit and disabled by default. Each configured
    // route carries operator-trusted synthetic qualification scope. The lane
    // ignores caller scope headers, bypasses no internal peer, and never caches.
    sklegal_qualification: {
      enabled: false,
      url: null,
      service_credential_file: null,
      service_credential_max_age_ms: 300000,
      routes: [],
    },
  },

  // Dynamic provider model discovery (SKGateway dynamic-provider-model-discovery).
  // Periodically queries each declared backend's model-list endpoint and folds
  // newly seen models into the effective model set, instead of relying solely
  // on the static `models` arrays above.
  //   enabled: run the discovery poller (default true)
  //   refresh_seconds: how often to re-poll each provider (default 3600 = 1h)
  //   providers.<name>.enabled: include this provider in discovery
  //   providers.<name>.free_only: keep only models with zero listed cost
  //   providers.<name>.chat_only: drop non-chat-completions model types
  discovery: {
    enabled: true,
    refresh_seconds: 3600,
    providers: {
      nvidia: { enabled: true, free_only: true, chat_only: true },
      openrouter: { enabled: true, free_only: true, chat_only: true },
      anthropic: { enabled: false, free_only: false, chat_only: true },
    },
  },

  // Joule-economy P0 metering (energy_log). Reads a skmeter counter around
  // each upstream attempt and records measured or imputed joules.
  //   enabled          - MASTER GATE. OFF by default: shadow mode ships dark,
  //                      no meter reads, no behavior change, until a node's
  //                      meter config has been validated.
  //   read_timeout_ms  - hard ceiling per meter read; the meter is never worth
  //                      waiting on, so this must stay well under any
  //                      upstream timeout.
  //   meters           - backend id (exact, or the synthetic 'reg:<id>' form,
  //                      or the backend URL's host:port, or its host) ->
  //                      meter endpoint. See resolveMeterUrl() in
  //                      src/metrics/energy.mjs for the resolution order.
  //   coefficients     - model (exact or prefix) -> joules per token, used to
  //                      impute energy for backends that cannot be metered.
  //
  // REACHABILITY, the thing that silently breaks this: the URL below is
  // fetched BY THIS GATEWAY PROCESS, from the host the gateway runs on, which
  // on this fleet is not the GPU node. skmeter binds 127.0.0.1 by default, so
  // a meter left at its default bind answers nothing across the network and
  // every request quietly falls back to imputation while this config looks
  // wired. Widening skmeter's bind (SKMETER_BIND, see systemd/skmeter.service
  // in skcapstone) publishes a node's power telemetry to whoever can reach the
  // port, so it is a deliberate deployment decision, never a default. Validate
  // with scripts/skmeter-validate.sh pointed at THIS url before flipping
  // enabled, and read the recorded rows' basis afterwards: a table full of
  // imputed_local where measured_gpu was expected is what an unreachable meter
  // looks like from the outside.
  energy: {
    enabled: false,             // shadow mode ships OFF; flip per node after validation
    read_timeout_ms: 250,
    // backend id (or 'reg:<id>', or URL host:port, or URL host) -> meter endpoint
    meters: {},                 // e.g. { local: 'http://192.168.0.100:9420/energy' }
    // model (exact or prefix) -> joules per token, for unmeterable backends
    coefficients: {},
  },
};

// ─── deep merge ───────────────────────────────────────────────────────────────

/**
 * Recursively merge `src` into `target`.  Arrays in `src` replace (not concat)
 * arrays in `target` so list overrides work intuitively.
 *
 * @param {object} target
 * @param {object} src
 * @returns {object} mutated `target`
 */
function deepMerge(target, src) {
  if (!src || typeof src !== 'object') return target;
  for (const [key, val] of Object.entries(src)) {
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      typeof target[key] === 'object' &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      deepMerge(target[key], val);
    } else {
      target[key] = val;
    }
  }
  return target;
}

/**
 * Produce a deep clone of a plain object/array tree (no functions, Buffers, etc.).
 * @template T
 * @param {T} obj
 * @returns {T}
 */
function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/** True only for a YAML mapping, never null or an array. */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge one parsed config document over the defaults.
 *
 * `backends` is deliberately different from ordinary nested settings: when a
 * file declares the key, that mapping is the complete backend registry. This
 * makes omission an actual removal instead of allowing deepMerge() to restore
 * a same-named built-in backend. `enabled: false` is the explicit equivalent;
 * a disabled entry needs no url, auth, models, or priority because it is
 * removed before backend validation and before any consumer sees the config.
 *
 * @param {object} base mutable clone of DEFAULTS
 * @param {object} fromFile parsed YAML document
 * @returns {Set<string>} backend ids explicitly disabled or removed from defaults
 */
function mergeConfigDocument(base, fromFile) {
  if (!isMapping(fromFile)) {
    throw new ConfigError(['configuration document must be a YAML mapping']);
  }

  const hasBackends = Object.prototype.hasOwnProperty.call(fromFile, 'backends');
  const rest = { ...fromFile };
  delete rest.backends;
  deepMerge(base, rest);

  if (!hasBackends) return new Set();
  if (!isMapping(fromFile.backends)) {
    throw new ConfigError(['backends must be a mapping when declared']);
  }

  const problems = [];
  const configured = {};
  const removed = new Set(
    Object.keys(DEFAULTS.backends).filter(
      (id) => !Object.prototype.hasOwnProperty.call(fromFile.backends, id),
    ),
  );

  for (const [id, backend] of Object.entries(fromFile.backends)) {
    if (!isMapping(backend)) {
      problems.push(`backends.${id} must be an object or { enabled: false }`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(backend, 'enabled') && typeof backend.enabled !== 'boolean') {
      problems.push(`backends.${id}.enabled must be a boolean`);
      continue;
    }
    if (backend.enabled === false) {
      removed.add(id);
      continue;
    }
    const inherited = Object.prototype.hasOwnProperty.call(DEFAULTS.backends, id)
      ? deepClone(DEFAULTS.backends[id])
      : {};
    configured[id] = deepMerge(inherited, backend);
  }

  if (problems.length) throw new ConfigError(problems);
  base.backends = configured;
  return removed;
}

/**
 * A discovery provider without a same-named serving backend cannot produce a
 * routable catalog entry. Turn those inherited defaults off in the effective
 * config so removing a backend cannot leave provider polling or cached catalog
 * advertisement enabled behind it.
 */
function disableOrphanDiscoveryProviders(cfg) {
  const providers = cfg.discovery?.providers;
  if (!isMapping(providers)) return;
  for (const [id, provider] of Object.entries(providers)) {
    if (!Object.prototype.hasOwnProperty.call(cfg.backends || {}, id) && isMapping(provider)) {
      provider.enabled = false;
    }
  }
}

/**
 * Normalise the semantic-cache section. Always present, always OFF by default.
 * `shadow` records what WOULD have been served and serves nothing; `serve`
 * returns cached responses to clients. Shadow is the only default because the
 * hit rate on this fleet has never been measured.
 */
function normalizeSemanticCache(raw = {}) {
  const sc = raw && typeof raw === "object" ? raw : {};
  const mode = sc.mode === "serve" ? "serve" : "shadow";
  return {
    enabled: sc.enabled === true,
    mode,
    threshold: Number.isFinite(sc.threshold) ? sc.threshold : 0.92,
    ttl_seconds: Number.isFinite(sc.ttl_seconds) ? sc.ttl_seconds : 3600,
    max_entries: Number.isFinite(sc.max_entries) ? sc.max_entries : 2000,
    embed_url: typeof sc.embed_url === "string" && sc.embed_url
      ? sc.embed_url : "http://192.168.0.100:11438/v1/embeddings",
    embed_model: typeof sc.embed_model === "string" && sc.embed_model
      ? sc.embed_model : "mxbai-embed-large",
    embed_timeout_ms: Number.isFinite(sc.embed_timeout_ms) ? sc.embed_timeout_ms : 5000,
    categories: Array.isArray(sc.categories) && sc.categories.length
      ? sc.categories.filter((c) => typeof c === "string")
      : ["administrative", "system", "data_query"],
  };
}

// ─── env overrides ────────────────────────────────────────────────────────────

/**
 * Apply well-known SKGATEWAY_* environment variables onto a merged config.
 *
 * | Env var                  | Config path               |
 * |--------------------------|---------------------------|
 * | SKGATEWAY_PORT           | server.port               |
 * | SKGATEWAY_DASHBOARD_PORT | server.dashboard_port     |
 * | SKGATEWAY_BIND           | server.bind               |
 * | SKGATEWAY_TARGET         | backends.nvidia.url       |
 * | SKGATEWAY_NVIDIA_KEY_ENV | backends.nvidia.api_key_env |
 * | SKGATEWAY_METRICS_DB     | metrics.db_path           |
 * | SKGATEWAY_RETENTION_DAYS | metrics.retention_days    |
 * | SKGATEWAY_MODELS_REFRESH_S | discovery.refresh_seconds (positive number) |
 * | SKGATEWAY_SYSLOG_ENABLED | siem syslog output (on/off) |
 * | SKGATEWAY_SYSLOG_HOST    | syslog output host        |
 * | SKGATEWAY_SYSLOG_PORT    | syslog output port        |
 * | SKGATEWAY_SYSLOG_PROTOCOL| syslog transport (udp/tcp/tls/unix) |
 * | SKGATEWAY_SYSLOG_FACILITY| syslog facility (0-23)    |
 * | SKGATEWAY_SYSLOG_FORMAT  | syslog MSG format (cef/json) |
 * | SKGATEWAY_ES_ENABLED     | siem elasticsearch output (on/off) |
 * | SKGATEWAY_ES_ENDPOINT    | ES/OpenSearch base URL    |
 * | SKGATEWAY_ES_INDEX       | ES index name (may use %DATE%) |
 * | SKGATEWAY_ES_BATCH_SIZE  | ES bulk batch size        |
 * | SKGATEWAY_ES_FLUSH_MS    | ES flush interval (ms)    |
 * | SKGATEWAY_ES_API_KEY_ENV | NAME of env var holding an ES API key |
 * | SKGATEWAY_ES_BEARER_TOKEN_ENV | NAME of env var holding a bearer token |
 * | SKGATEWAY_ES_AUTH_HEADER_ENV  | NAME of env var holding a raw Authorization value |
 *
 * @param {object} cfg  Mutable merged config object.
 * @returns {object} Same object, mutated in place.
 */
export function applyEnvOverrides(cfg) {
  const e = process.env;

  if (e.SKGATEWAY_PORT)           cfg.server.port            = Number(e.SKGATEWAY_PORT);
  if (e.SKGATEWAY_DASHBOARD_PORT) cfg.server.dashboard_port  = Number(e.SKGATEWAY_DASHBOARD_PORT);
  if (e.SKGATEWAY_BIND)           cfg.server.bind            = e.SKGATEWAY_BIND;
  if (e.SKGATEWAY_TARGET || e.SKGATEWAY_NVIDIA_KEY_ENV) {
    if (!cfg.backends?.nvidia) {
      throw new ConfigError([
        'SKGATEWAY_TARGET/SKGATEWAY_NVIDIA_KEY_ENV cannot target removed backend "nvidia"',
      ]);
    }
    if (e.SKGATEWAY_TARGET) cfg.backends.nvidia.url = e.SKGATEWAY_TARGET;
    if (e.SKGATEWAY_NVIDIA_KEY_ENV) cfg.backends.nvidia.api_key_env = e.SKGATEWAY_NVIDIA_KEY_ENV;
  }
  if (e.SKGATEWAY_METRICS_DB)     cfg.metrics.db_path        = e.SKGATEWAY_METRICS_DB;
  if (e.SKGATEWAY_RETENTION_DAYS) cfg.metrics.retention_days = Number(e.SKGATEWAY_RETENTION_DAYS);

  // Discovery refresh interval (seconds). Lets ops retune how often the dynamic
  // NVIDIA/OpenRouter free-model catalog is re-polled without editing the yaml,
  // e.g. shorten it while a provider is churning. Ignored unless it parses to a
  // positive finite number, so a fat-fingered value can never disable the poller
  // or feed setInterval a NaN/negative delay.
  if (e.SKGATEWAY_MODELS_REFRESH_S !== undefined) {
    const secs = Number(e.SKGATEWAY_MODELS_REFRESH_S);
    if (Number.isFinite(secs) && secs > 0) {
      cfg.discovery = cfg.discovery || {};
      cfg.discovery.refresh_seconds = secs;
    }
  }

  applySyslogEnv(cfg, e);
  applyElasticsearchEnv(cfg, e);

  return cfg;
}

/**
 * Merge SKGATEWAY_SYSLOG_* environment variables into the SIEM syslog output.
 *
 * The syslog sink is DISABLED by default: it only becomes active when either a
 * `type: syslog` output is present in the YAML with `enabled: true`, or
 * `SKGATEWAY_SYSLOG_ENABLED` is set to a truthy value. Env values update the
 * first existing syslog output (creating one if none exists) so operators can
 * turn it on without editing the YAML.
 *
 * @param {object} cfg
 * @param {Record<string,string|undefined>} e  process.env
 */
function applySyslogEnv(cfg, e) {
  const touched =
    e.SKGATEWAY_SYSLOG_ENABLED  !== undefined ||
    e.SKGATEWAY_SYSLOG_HOST     !== undefined ||
    e.SKGATEWAY_SYSLOG_PORT     !== undefined ||
    e.SKGATEWAY_SYSLOG_PROTOCOL !== undefined ||
    e.SKGATEWAY_SYSLOG_FACILITY !== undefined ||
    e.SKGATEWAY_SYSLOG_FORMAT   !== undefined;

  if (!touched) return;

  cfg.siem = cfg.siem ?? {};
  cfg.siem.outputs = Array.isArray(cfg.siem.outputs) ? cfg.siem.outputs : [];

  let sink = cfg.siem.outputs.find((o) => o && o.type === 'syslog');
  if (!sink) {
    sink = { type: 'syslog' };
    cfg.siem.outputs.push(sink);
  }

  if (e.SKGATEWAY_SYSLOG_ENABLED !== undefined) {
    sink.enabled = /^(1|true|yes|on)$/i.test(e.SKGATEWAY_SYSLOG_ENABLED);
  }
  if (e.SKGATEWAY_SYSLOG_HOST     !== undefined) sink.host     = e.SKGATEWAY_SYSLOG_HOST;
  if (e.SKGATEWAY_SYSLOG_PORT     !== undefined) sink.port     = Number(e.SKGATEWAY_SYSLOG_PORT);
  if (e.SKGATEWAY_SYSLOG_PROTOCOL !== undefined) sink.protocol = e.SKGATEWAY_SYSLOG_PROTOCOL;
  if (e.SKGATEWAY_SYSLOG_FACILITY !== undefined) sink.facility = Number(e.SKGATEWAY_SYSLOG_FACILITY);
  if (e.SKGATEWAY_SYSLOG_FORMAT   !== undefined) sink.format   = e.SKGATEWAY_SYSLOG_FORMAT;
}

/**
 * Merge SKGATEWAY_ES_* environment variables into the SIEM Elasticsearch /
 * OpenSearch output.
 *
 * The ES sink is DISABLED by default: it only becomes active when either a
 * `type: elasticsearch` (or `opensearch`) output is present in the YAML with
 * `enabled: true` and an endpoint, or `SKGATEWAY_ES_ENABLED` is set truthy with
 * an endpoint. Env values update the first existing ES/OpenSearch output
 * (creating one if none exists) so operators can turn it on without editing the
 * YAML.
 *
 * NOTE: `SKGATEWAY_ES_API_KEY_ENV` / `SKGATEWAY_ES_BEARER_TOKEN_ENV` /
 * `SKGATEWAY_ES_AUTH_HEADER_ENV` carry the NAME of another env var that holds the
 * secret, never the secret itself. This keeps credentials out of config.
 *
 * @param {object} cfg
 * @param {Record<string,string|undefined>} e  process.env
 */
function applyElasticsearchEnv(cfg, e) {
  const touched =
    e.SKGATEWAY_ES_ENABLED         !== undefined ||
    e.SKGATEWAY_ES_ENDPOINT        !== undefined ||
    e.SKGATEWAY_ES_INDEX           !== undefined ||
    e.SKGATEWAY_ES_BATCH_SIZE      !== undefined ||
    e.SKGATEWAY_ES_FLUSH_MS        !== undefined ||
    e.SKGATEWAY_ES_API_KEY_ENV     !== undefined ||
    e.SKGATEWAY_ES_BEARER_TOKEN_ENV !== undefined ||
    e.SKGATEWAY_ES_AUTH_HEADER_ENV !== undefined;

  if (!touched) return;

  cfg.siem = cfg.siem ?? {};
  cfg.siem.outputs = Array.isArray(cfg.siem.outputs) ? cfg.siem.outputs : [];

  let sink = cfg.siem.outputs.find(
    (o) => o && (o.type === 'elasticsearch' || o.type === 'opensearch'),
  );
  if (!sink) {
    sink = { type: 'elasticsearch' };
    cfg.siem.outputs.push(sink);
  }

  if (e.SKGATEWAY_ES_ENABLED !== undefined) {
    sink.enabled = /^(1|true|yes|on)$/i.test(e.SKGATEWAY_ES_ENABLED);
  }
  if (e.SKGATEWAY_ES_ENDPOINT         !== undefined) sink.endpoint         = e.SKGATEWAY_ES_ENDPOINT;
  if (e.SKGATEWAY_ES_INDEX            !== undefined) sink.index            = e.SKGATEWAY_ES_INDEX;
  if (e.SKGATEWAY_ES_BATCH_SIZE       !== undefined) sink.batch_size       = Number(e.SKGATEWAY_ES_BATCH_SIZE);
  if (e.SKGATEWAY_ES_FLUSH_MS         !== undefined) sink.flush_ms         = Number(e.SKGATEWAY_ES_FLUSH_MS);
  if (e.SKGATEWAY_ES_API_KEY_ENV      !== undefined) sink.api_key_env      = e.SKGATEWAY_ES_API_KEY_ENV;
  if (e.SKGATEWAY_ES_BEARER_TOKEN_ENV !== undefined) sink.bearer_token_env = e.SKGATEWAY_ES_BEARER_TOKEN_ENV;
  if (e.SKGATEWAY_ES_AUTH_HEADER_ENV  !== undefined) sink.auth_header_env  = e.SKGATEWAY_ES_AUTH_HEADER_ENV;
}

// ─── validation ───────────────────────────────────────────────────────────────

const VALID_AUTH_TYPES = new Set(['api_key', 'oauth', 'bearer', 'none', 'codex_oauth', 'zai_oauth', 'kimi_oauth']);

/**
 * Test whether a model id matches a backend `models` pattern. Patterns may use
 * `*` as a wildcard (e.g. "dolphin-*"); an exact match is also accepted. Mirrors
 * the router's modelMatches() so the boot assertion agrees with live routing.
 *
 * @param {string} pattern
 * @param {string} model
 * @returns {boolean}
 */
function modelMatchesPattern(pattern, model) {
  if (!pattern || !model) return false;
  if (pattern === model) return true;
  const reStr = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$';
  return new RegExp(reStr, 'i').test(model);
}

/**
 * Provider-route consistency assertion (card 7ec1d18a).
 *
 * Runs at boot AND on every SIGHUP reload (both flow through validate()). Catches
 * a mis-wired provider route immediately (fail fast) instead of at first request:
 *
 *   1. auth completeness: a backend whose route can never authenticate is dead.
 *        oauth            requires credentials_path / credentials_file
 *        codex_oauth      requires credentials_path / credentials_file
 *                         (a Codex CLI auth.json; read-only, never refreshed)
 *        api_key | bearer requires api_key or api_key_env
 *        zai_oauth requires a ZCode credentials_path / credentials_file
 *   2. pooling.per_backend: every per-backend concurrency limit must name a
 *      declared backend (a limit on a nonexistent provider is dead config).
 *   3. registry `agent:*` contexts (CR-5.1): the per-agent pin now lives in the
 *      skmodels registry, not config. Every `agent:<id>` context target must
 *      resolve to a known route: a registry role (sk-* alias OR a named role-key
 *      in the registry `roles:` map, judged with the router's own
 *      isRegistryRouted predicate so config validation and the router agree), a
 *      registry backend the router can resolve, or a model served by at least
 *      one declared backend. A dangling target
 *      (typo'd model / removed backend) is rejected. Gated by
 *      routing.strict_targets (default true) so a deploy can opt out with
 *      strict_targets: false and defer the check to first request.
 *
 * Problems are appended to `errs`; the caller (validate) throws a single
 * ConfigError naming every bad route. Non-breaking for a valid config.
 *
 * Exposed for testing so the assertion can be exercised directly; it is also
 * invoked by validate() on every boot + reload.
 *
 * @param {object}   cfg
 * @param {string[]} [errs]  Mutable error accumulator (created if omitted).
 * @param {string}   [registryPath]  Registry file override (tests only); the
 *   live default (~/.skcapstone/models/registry.yaml or $SKMODELS_REGISTRY) is
 *   used at boot/reload.
 * @returns {string[]} The accumulated problems (empty when the routes are valid).
 */
export function assertProviderRoutes(
  cfg,
  errs = [],
  registryPath = undefined,
  removedBackendIds = new Set(),
) {
  const backends = (cfg.backends && typeof cfg.backends === 'object') ? cfg.backends : {};
  const backendIds = new Set(Object.keys(backends));

  // 1. Auth completeness per backend: a route that can never authenticate is a
  //    misconfiguration best caught at boot, not at the first 401/empty-header.
  for (const [name, backend] of Object.entries(backends)) {
    if (!backend || typeof backend !== 'object') continue;
    const auth = backend.auth_type;
    if (auth === 'oauth' && !backend.credentials_path && !backend.credentials_file) {
      errs.push(`backends.${name}.auth_type is "oauth" but no credentials_path/credentials_file is set`);
    }
    if ('context_limit' in backend && (!Number.isFinite(backend.context_limit) || backend.context_limit <= 0)) {
      errs.push(`backends.${name}.context_limit must be a positive number of tokens`);
    }
    if ('min_output_tokens' in backend &&
        (!Number.isFinite(backend.min_output_tokens) || backend.min_output_tokens <= 0)) {
      errs.push(`backends.${name}.min_output_tokens must be a positive number of tokens`);
    }
    if ('runaway_max_output_tokens' in backend &&
        (!Number.isInteger(backend.runaway_max_output_tokens) || backend.runaway_max_output_tokens < 16)) {
      errs.push(`backends.${name}.runaway_max_output_tokens must be an integer >= 16 (the Codex backend minimum)`);
    }
    if ('model_aliases' in backend) {
      const ma = backend.model_aliases;
      if (!ma || typeof ma !== 'object' || Array.isArray(ma) ||
          Object.entries(ma).some(([k, v]) => !k || typeof v !== 'string' || !v)) {
        errs.push(`backends.${name}.model_aliases must map gateway model ids to non-empty upstream model ids`);
      } else if (Object.values(ma).some((v) => v.startsWith('@') && v !== '@served')) {
        errs.push(`backends.${name}.model_aliases: "@served" is the only "@" value (it reads the id from the upstream's /v1/models)`);
      }
    }
    if ('require_observed_health' in backend && typeof backend.require_observed_health !== 'boolean') {
      errs.push(`backends.${name}.require_observed_health must be a boolean`);
    }
    if (auth === 'codex_oauth' && !backend.credentials_path && !backend.credentials_file) {
      errs.push(`backends.${name}.auth_type is "codex_oauth" but no credentials_path/credentials_file is set`);
    }
    if ('provider_purity' in backend && typeof backend.provider_purity !== 'boolean') {
      errs.push(`backends.${name}.provider_purity must be a boolean`);
    }
    if (auth === 'kimi_oauth' && !backend.credentials_path && !backend.credentials_file) {
      errs.push(`backends.${name}.auth_type is "kimi_oauth" but no credentials_path/credentials_file is set`);
    }
    if (auth === 'zai_oauth' && !backend.credentials_path && !backend.credentials_file) {
      errs.push(`backends.${name}.auth_type is "zai_oauth" but no credentials_path/credentials_file is set`);
    }
    if ((auth === 'api_key' || auth === 'bearer') && !backend.api_key && !backend.api_key_env) {
      errs.push(`backends.${name}.auth_type is "${auth}" but neither api_key nor api_key_env is set`);
    }
  }

  // 2. pooling.per_backend keys must reference a declared backend.
  const perBackend = cfg.pooling && typeof cfg.pooling === 'object' ? cfg.pooling.per_backend : null;
  if (perBackend && typeof perBackend === 'object') {
    for (const id of Object.keys(perBackend)) {
      if (!backendIds.has(id)) {
        errs.push(
          `pooling.per_backend.${id} references an unknown backend ` +
          `(declared backends: ${[...backendIds].join(', ') || 'none'})`,
        );
      }
    }
  }

  // 2b. Shared physical-capacity domains. A configured backend id and a
  // registry-materialised id (reg:<backend>) may be two logical doors to the
  // same llama service, so admission must join them explicitly. Registry ids
  // are syntax-checked rather than existence-checked: the registry is a
  // fail-soft, independently synced source and may be temporarily unavailable
  // while this config remains valid for direct routes.
  const capacityDomains = cfg.pooling && typeof cfg.pooling === 'object'
    ? cfg.pooling.capacity_domains
    : null;
  if (capacityDomains != null) {
    if (typeof capacityDomains !== 'object' || Array.isArray(capacityDomains)) {
      errs.push('pooling.capacity_domains must be an object');
    } else {
      const owners = new Map();
      for (const [domainId, domain] of Object.entries(capacityDomains)) {
        const prefix = `pooling.capacity_domains.${domainId}`;
        if (!domain || typeof domain !== 'object' || Array.isArray(domain)) {
          errs.push(`${prefix} must be an object`);
          continue;
        }
        if (!Number.isInteger(domain.max) || domain.max < 1) {
          errs.push(`${prefix}.max must be an integer >= 1`);
        }
        if (!Number.isInteger(domain.maxQueue) || domain.maxQueue < 0) {
          errs.push(`${prefix}.maxQueue must be an integer >= 0 (0 means fail fast)`);
        }
        if (!Number.isInteger(domain.queueTimeoutMs) || domain.queueTimeoutMs < 1) {
          errs.push(`${prefix}.queueTimeoutMs must be an integer >= 1`);
        }
        if (!Array.isArray(domain.members) || domain.members.length === 0) {
          errs.push(`${prefix}.members must be a non-empty array`);
          continue;
        }
        if (!domain.members.includes(domainId)) {
          errs.push(`${prefix}.members must include its stable domain id ${domainId}`);
        }
        for (const member of domain.members) {
          if (typeof member !== 'string' || member.length === 0) {
            errs.push(`${prefix}.members entries must be non-empty strings`);
            continue;
          }
          const configuredId = member.startsWith('reg:') ? member.slice(4) : member;
          if (removedBackendIds.has(configuredId)) {
            errs.push(`${prefix}.members references disabled or removed backend ${configuredId}`);
          }
          if (!backendIds.has(member) && !/^reg:[A-Za-z0-9._-]+$/.test(member)) {
            errs.push(
              `${prefix}.members contains unknown route ${member}; expected a declared ` +
              'backend or reg:<backend>',
            );
          }
          const prior = owners.get(member);
          if (prior) {
            errs.push(`${prefix}.members route ${member} already belongs to ${prior}`);
          } else {
            owners.set(member, domainId);
          }
        }
      }
    }
  }

  // 3. registry `agent:*` context targets must resolve to a known route (CR-5.1).
  //    The per-agent pin moved from config `routing.per_agent` into the skmodels
  //    registry `agent:<id>` contexts (the single source of truth). We validate
  //    the SAME property the old config check did, just read from the registry.
  const routing = cfg.routing && typeof cfg.routing === 'object' ? cfg.routing : {};
  const strict = routing.strict_targets !== false; // default strict
  if (strict) {
    // A target resolves if it is a concrete model served by a declared backend
    // OR the router would registry-route it. "Registry-routed" is judged with
    // the SAME predicate the router uses at request time (isRegistryRouted):
    // that covers both "sk-*" prefixed roles AND named role-keys declared in the
    // registry `roles:` map (e.g. "ornith-tiny": ornith). Deferring to
    // isRegistryRouted() is what makes config validation and the router agree on
    // what `ornith-tiny` is (a role), not a dangling model.
    const servedByBackend = (target) => {
      for (const backend of Object.values(backends)) {
        const models = Array.isArray(backend?.models) ? backend.models : [];
        if (models.some((pat) => modelMatchesPattern(pat, target))) return true;
      }
      return false;
    };
    let contexts = {};
    try {
      contexts = loadRegistry(registryPath).contexts || {};
    } catch {
      contexts = {}; // unreadable registry -> nothing to assert (fail open at boot)
    }
    for (const [key, target] of Object.entries(contexts)) {
      if (!key.startsWith('agent:')) continue;      // only per-agent pins here
      if (typeof target !== 'string' || !target.trim()) continue;
      const t = target.trim();
      if (isRegistryRouted({ model: t }, registryPath)) continue; // sk-* role or named registry role-key
      if (servedByBackend(t)) continue;             // concrete model on a backend
      // Registry backend name (e.g. "qwen4-chiap08"). Ask the router's own
      // resolver, so boot accepts exactly what a live request would.
      if (resolveRegistry({ context: key }, registryPath)) continue;
      errs.push(
        `registry context "${key}" -> "${t}" is a dangling route: no declared ` +
        `backend serves it and it is not a role or a usable backend in the ` +
        `skmodels registry ` +
        `(set routing.strict_targets: false to defer this to first request)`,
      );
    }
  }

  // Generic participation policy. Run the SAME strict normalizer at boot and
  // on every SIGHUP reload; on any schema violation push an error so the
  // candidate config is rejected and the active policy is left untouched.
  // Normalizing in place means consumers always read a frozen, validated
  // policy.
  try {
    const routing = cfg.routing;
    const normalized = normalizeGenericParticipation(
      routing && typeof routing === 'object'
        ? routing.generic_participation
        : undefined,
    );
    if (routing && typeof routing === 'object') {
      routing.generic_participation = normalized;
    }
  } catch (err) {
    errs.push(`routing.generic_participation: ${err.message}`);
  }

  // Codex is a provider boundary, not a capability hint. Validate both the
  // configured backends and live registry at boot and reload so a Codex-named
  // direct target, alias or bucket cannot point at another provider even
  // transiently.
  assertCodexConfigPurity(cfg, errs);
  try {
    assertCodexRegistryPurity(loadRegistry(registryPath), errs);
  } catch {
    errs.push('Codex provider-purity registry validation failed closed');
  }

  return errs;
}

/**
 * Throw a descriptive ConfigError if the merged config has obviously bad values.
 * This is intentionally lenient — it catches mis-types and clearly wrong values
 * rather than attempting a full JSON-Schema style validation.
 *
 * @param {object} cfg
 * @throws {ConfigError}
 */
function validate(cfg, removedBackendIds = new Set()) {
  const errs = [];

  const bucketExcluded = cfg.routing?.bucket_excluded_models;
  if (!Array.isArray(bucketExcluded) || bucketExcluded.some((id) =>
    typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id))) {
    errs.push('routing.bucket_excluded_models must be an array of exact model IDs');
  }
  const genericProviders = cfg.routing?.generic_bucket_providers;
  if (genericProviders !== undefined && (!Array.isArray(genericProviders) || genericProviders.some((id) =>
    typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(id)))) {
    errs.push('routing.generic_bucket_providers must be an array of provider/backend names');
  }
  const genericExcluded = cfg.routing?.generic_bucket_excluded_models;
  if (genericExcluded !== undefined && (!Array.isArray(genericExcluded) || genericExcluded.some((id) =>
    typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id)))) {
    errs.push('routing.generic_bucket_excluded_models must be an array of exact model IDs');
  }

  // model_cards: per-instance card fields layered over config/model-cards.overrides.yaml
  // (discovery.mjs loadCardOverrides). Lets an instance curate its own local models
  // (size_class, context_length, ...) without naming them in the public card file.
  if (cfg.model_cards !== undefined) {
    const mc = cfg.model_cards;
    if (!mc || typeof mc !== 'object' || Array.isArray(mc) ||
        Object.entries(mc).some(([id, card]) => !id || !card || typeof card !== 'object' || Array.isArray(card))) {
      errs.push('model_cards must map model ids to card objects');
    } else {
      for (const [id, card] of Object.entries(mc)) {
        if ('size_class' in card && !['S', 'M', 'L', 'XL'].includes(card.size_class)) {
          errs.push(`model_cards.${id}.size_class must be one of S, M, L, XL`);
        }
      }
    }
  }

  // server
  if (!Number.isInteger(cfg.server.port) || cfg.server.port < 1 || cfg.server.port > 65535)
    errs.push(`server.port must be 1–65535 (got ${cfg.server.port})`);
  if (!Number.isInteger(cfg.server.dashboard_port) || cfg.server.dashboard_port < 1 || cfg.server.dashboard_port > 65535)
    errs.push(`server.dashboard_port must be 1–65535 (got ${cfg.server.dashboard_port})`);
  if (cfg.server.port === cfg.server.dashboard_port)
    errs.push('server.port and server.dashboard_port must be different');
  if (typeof cfg.server.bind !== 'string')
    errs.push('server.bind must be a string');

  // backends
  if (!cfg.backends || typeof cfg.backends !== 'object')
    errs.push('backends must be an object');
  else {
    for (const [name, backend] of Object.entries(cfg.backends)) {
      if (!backend.url || typeof backend.url !== 'string')
        errs.push(`backends.${name}.url must be a non-empty string`);
      if (!VALID_AUTH_TYPES.has(backend.auth_type))
        errs.push(`backends.${name}.auth_type must be one of: ${[...VALID_AUTH_TYPES].join(', ')}`);
      // Discovery-driven backends (e.g. openrouter) intentionally have no
      // static `models` list, their catalog is populated at runtime by
      // discovery.mjs. Backend.matches() already treats an empty models list
      // as "accept everything", and Backend defaults a missing priority to
      // 99, so skip both checks for them rather than forcing a fake list.
      if (!backend.discovery) {
        if (!Array.isArray(backend.models) || backend.models.length === 0)
          errs.push(`backends.${name}.models must be a non-empty array`);
        if (!Number.isInteger(backend.priority) || backend.priority < 1)
          errs.push(`backends.${name}.priority must be a positive integer`);
      }
    }
  }

  // tools
  if (!Array.isArray(cfg.tools.guaranteed))
    errs.push('tools.guaranteed must be an array');
  if (!Number.isInteger(cfg.tools.max_budget) || cfg.tools.max_budget < 1)
    errs.push('tools.max_budget must be a positive integer');
  if (!Number.isInteger(cfg.tools.fallback_budget) || cfg.tools.fallback_budget < 1)
    errs.push('tools.fallback_budget must be a positive integer');
  if (cfg.tools.fallback_budget > cfg.tools.max_budget)
    errs.push('tools.fallback_budget must be <= tools.max_budget');
  if (!Number.isInteger(cfg.tools.call_limit) || cfg.tools.call_limit < 1)
    errs.push('tools.call_limit must be a positive integer');

  // sanitizer
  if (typeof cfg.sanitizer.max_system_bytes !== 'number' || cfg.sanitizer.max_system_bytes < 1)
    errs.push('sanitizer.max_system_bytes must be a positive number');
  if (typeof cfg.sanitizer.max_body_bytes !== 'number' || cfg.sanitizer.max_body_bytes < 1)
    errs.push('sanitizer.max_body_bytes must be a positive number');

  // estate-agent client authentication
  for (const [name, ca] of [['client_auth', cfg.client_auth], ['operator_auth', cfg.operator_auth]]) {
    if (!ca || typeof ca.enabled !== 'boolean') errs.push(`${name}.enabled must be a boolean`);
    if (ca?.enabled) {
      if (typeof ca.credentials_file !== 'string' || !ca.credentials_file) errs.push(`${name}.credentials_file must be set when enabled`);
      const expectedHeaders = name === 'client_auth'
        ? { agent_header: 'x-agent-id', client_header: 'x-sk-client-id', revision_header: 'x-sk-credential-revision' }
        : { agent_header: 'x-sk-operator-id', client_header: 'x-sk-operator-client-id', revision_header: 'x-sk-operator-credential-revision' };
      for (const [key, expected] of Object.entries(expectedHeaders)) {
        if (ca[key] !== expected) errs.push(`${name}.${key} must be ${expected}`);
      }
      if (!Number.isInteger(ca.expected_owner_uid) || ca.expected_owner_uid < 0) errs.push(`${name}.expected_owner_uid must be a non-negative integer`);
      if (ca.expected_group_gid != null && (!Number.isInteger(ca.expected_group_gid) || ca.expected_group_gid < 0)) errs.push(`${name}.expected_group_gid must be null or a non-negative integer`);
    }
    for (const key of ['max_authorization_bytes', 'max_agent_id_bytes', 'max_client_id_bytes', 'max_revision_bytes', 'max_token_bytes', 'max_request_body_bytes', 'max_credential_file_bytes', 'max_credentials', 'denial_window_ms', 'denial_max']) {
      if (!Number.isInteger(ca?.[key]) || ca[key] < 1) errs.push(`${name}.${key} must be a positive integer`);
    }
  }

  // privacy
  if (!cfg.privacy || typeof cfg.privacy.content_logs !== 'boolean')
    errs.push('privacy.content_logs must be a boolean');

  // metrics
  if (typeof cfg.metrics.enabled !== 'boolean')
    errs.push('metrics.enabled must be a boolean');
  if (typeof cfg.metrics.db_path !== 'string' || !cfg.metrics.db_path)
    errs.push('metrics.db_path must be a non-empty string');
  if (!Number.isInteger(cfg.metrics.retention_days) || cfg.metrics.retention_days < 1)
    errs.push('metrics.retention_days must be a positive integer');

  // SIEM
  if (typeof cfg.siem.enabled !== 'boolean')
    errs.push('siem.enabled must be a boolean');

  // dashboard
  if (typeof cfg.dashboard.enabled !== 'boolean')
    errs.push('dashboard.enabled must be a boolean');
  if (typeof cfg.dashboard.refresh_ms !== 'number' || cfg.dashboard.refresh_ms < 100)
    errs.push('dashboard.refresh_ms must be >= 100');

  // discovery
  if (typeof cfg.discovery.enabled !== 'boolean')
    errs.push('discovery.enabled must be a boolean');
  for (const [name, provider] of Object.entries(cfg.discovery.providers ?? {})) {
    if (typeof provider?.enabled !== 'boolean')
      errs.push(`discovery.providers.${name}.enabled must be a boolean`);
  }

  // authorization
  if (typeof cfg.authz.enforce !== 'boolean')
    errs.push('authz.enforce must be a boolean');
  if (typeof cfg.authz.trust_internal !== 'boolean')
    errs.push('authz.trust_internal must be a boolean');
  if (!Number.isFinite(cfg.authz.cache_ttl_ms) || cfg.authz.cache_ttl_ms < 0)
    errs.push('authz.cache_ttl_ms must be a non-negative number');

  // energy (joule-economy P0 metering)
  if (cfg.energy) {
    if (typeof cfg.energy.enabled !== 'boolean') {
      errs.push('energy.enabled must be a boolean');
    }
    if (cfg.energy.meters && typeof cfg.energy.meters !== 'object') {
      errs.push('energy.meters must be an object mapping backend id to meter URL');
    }
    if (cfg.energy.coefficients && typeof cfg.energy.coefficients !== 'object') {
      errs.push('energy.coefficients must be an object mapping model to joules-per-token');
    }
  }

  // Provider-route consistency (card 7ec1d18a): assert routes map to known
  // backends / resolvable aliases at boot AND reload, so a mis-wired route fails
  // fast here rather than silently mis-routing at first request.
  assertProviderRoutes(cfg, errs, undefined, removedBackendIds);

  if (errs.length) throw new ConfigError(errs);
}

/** @extends {Error} */
class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Config validation failed:\n  • ${problems.join('\n  • ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// ─── post-process ─────────────────────────────────────────────────────────────

/**
 * Resolve relative paths inside the config to absolute paths anchored at the
 * repo root (or expand `~` for home-relative paths).
 *
 * @param {object} cfg  Mutable config.
 * @returns {object}
 */
function resolvePaths(cfg) {
  // metrics.db_path
  if (cfg.metrics.db_path) {
    cfg.metrics.db_path = cfg.metrics.db_path.startsWith('~')
      ? expandHome(cfg.metrics.db_path)
      : resolve(REPO_ROOT, cfg.metrics.db_path);
  }

  if (cfg.client_auth?.credentials_file) {
    cfg.client_auth.credentials_file = cfg.client_auth.credentials_file.startsWith('~')
      ? expandHome(cfg.client_auth.credentials_file)
      : resolve(REPO_ROOT, cfg.client_auth.credentials_file);
  }
  if (cfg.operator_auth?.credentials_file) {
    cfg.operator_auth.credentials_file = cfg.operator_auth.credentials_file.startsWith('~')
      ? expandHome(cfg.operator_auth.credentials_file)
      : resolve(REPO_ROOT, cfg.operator_auth.credentials_file);
  }

  // siem output paths
  for (const out of (cfg.siem?.outputs ?? [])) {
    if (out.path) {
      out.path = out.path.startsWith('~')
        ? expandHome(out.path)
        : resolve(REPO_ROOT, out.path);
    }
  }

  // backend credentials paths
  for (const backend of Object.values(cfg.backends ?? {})) {
    if (backend.credentials_path) {
      backend.credentials_path = expandHome(backend.credentials_path);
    }
  }

  return cfg;
}

// ─── singleton state ──────────────────────────────────────────────────────────

/** Singleton EventEmitter that broadcasts config-changed events. */
const emitter = new EventEmitter();

/** Currently active (validated, resolved) config. */
let _current = null;

/** Absolute path of the config file being watched. */
let _configFilePath = null;

// ─── public API ───────────────────────────────────────────────────────────────

/**
 * Load, merge, validate and activate the gateway config.
 *
 * Safe to call multiple times — subsequent calls re-read the file and validate
 * without resetting the SIGHUP handler.  Returns the same EventEmitter every
 * time so callers can chain `.on('config-changed', …)` to the return value.
 *
 * @param {object}  [options]
 * @param {string}  [options.configPath]  Override the YAML file path.
 * @param {boolean} [options.silent]      If true, do not log to stderr.
 * @returns {Promise<EventEmitter & { current: () => object }>}
 */
export async function loadConfig({ configPath, silent = false } = {}) {
  _configFilePath = resolveConfigPath(configPath);

  _current = _readAndBuild(_configFilePath, silent);

  // Register SIGHUP handler only once.
  if (!_sighupRegistered) {
    process.on('SIGHUP', () => _handleSighup(silent));
    _sighupRegistered = true;
  }

  // Attach a convenience accessor to the emitter so callers can do:
  //   const cfg = await loadConfig();
  //   cfg.current().server.port
  emitter.current = getConfig;

  return emitter;
}

let _sighupRegistered = false;

/**
 * Synchronously return the current active config.
 * Throws if `loadConfig()` has not been called yet.
 *
 * @returns {object}
 */
export function getConfig() {
  if (!_current) throw new Error('Config not loaded — call loadConfig() first');
  return _current;
}

// ─── internal helpers ─────────────────────────────────────────────────────────

/**
 * Read the YAML file (if it exists), merge with defaults, apply env overrides,
 * validate, and return the finalised config object.
 *
 * @param {string}  filePath
 * @param {boolean} silent
 * @returns {object}
 */
/**
 * Settle the evidence_budget_monitoring section: a boolean `enabled` and an
 * absolute `client_caps` path. Exported for tests.
 *
 * @param {object} section  The merged section (defaults plus the file).
 * @param {string} configFile  The config file it came from.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{enabled: boolean, client_caps: string, provider_backends: string[]}}
 */
export function resolveEvidenceBudgetMonitoring(section = {}, configFile = SYNCED_CONFIG_PATH, env = process.env) {
  const s = section && typeof section === 'object' ? section : {};
  const envCaps = (env.SKGATEWAY_CLIENT_CAPS || '').trim();
  const enabled = s.enabled === true || ((s.enabled === null || s.enabled === undefined) && !!envCaps);
  const base = dirname(resolve(configFile));
  let caps = s.client_caps ? String(s.client_caps) : (envCaps || 'client-caps.yaml');
  caps = caps.startsWith('~') ? expandHome(caps) : resolve(base, caps);
  const backends = Array.isArray(s.provider_backends) && s.provider_backends.length
    ? s.provider_backends.map(String)
    : ['codex', 'deepseek', 'zai'];
  return { enabled, client_caps: caps, provider_backends: backends };
}

function _readAndBuild(filePath, silent) {
  const base = deepClone(DEFAULTS);

  let removedBackendIds = new Set();
  if (existsSync(filePath)) {
    let fromFile;
    try {
      const raw = readFileSync(filePath, 'utf8');
      fromFile = yamlLoad(raw) ?? {};
    } catch (err) {
      throw new ConfigError([`could not parse ${filePath}: ${err.message}`]);
    }
    removedBackendIds = mergeConfigDocument(base, fromFile);
    if (!silent) process.stderr.write(`[skgateway:config] Loaded ${filePath}\n`);
  } else {
    if (!silent) process.stderr.write(`[skgateway:config] ${filePath} not found — using defaults.\n`);
  }

  disableOrphanDiscoveryProviders(base);
  base.semantic_cache = normalizeSemanticCache(base.semantic_cache);
  applyEnvOverrides(base);
  resolvePaths(base);
  base.evidence_budget_monitoring = resolveEvidenceBudgetMonitoring(base.evidence_budget_monitoring, filePath);
  validate(base, removedBackendIds);   // throws ConfigError on bad values

  return base;
}

/**
 * Handle SIGHUP: reload config and emit 'config-changed' if successful.
 * On validation failure, log the error but keep the old config active.
 *
 * Returns the outcome instead of throwing, so BOTH the raw OS-signal listener
 * and reloadConfig() (its exported wrapper for tests/tooling) can observe
 * whether a reload actually applied. Previously this caught its own error and
 * never threw, which meant reloadConfig()'s own try/catch around this call
 * never fired: reloadConfig() silently reported `{ ok: true }` even when a
 * reload failed validation and the old config was kept.
 *
 * @param {boolean} silent
 * @returns {{ ok: boolean, error?: Error }}
 */
function _handleSighup(silent) {
  if (!silent) process.stderr.write('[skgateway:config] SIGHUP received — reloading config…\n');
  try {
    const next = _readAndBuild(_configFilePath, silent);
    const prev = _current;
    _current = next;
    emitter.emit('config-changed', next, prev);
    if (!silent) process.stderr.write('[skgateway:config] Config reloaded successfully.\n');
    return { ok: true };
  } catch (err) {
    process.stderr.write(`[skgateway:config] Reload failed — keeping old config: ${err.message}\n`);
    return { ok: false, error: err };
  }
}

/**
 * Exposed for testing: force a synchronous config reload without requiring SIGHUP.
 * Same semantics as the SIGHUP handler.
 *
 * @param {boolean} [silent=false]
 * @returns {{ ok: boolean, error?: Error }}
 */
export function reloadConfig(silent = false) {
  return _handleSighup(silent);
}

/**
 * Lookup the per-1M-token pricing for a given model name.
 *
 * A model that is present in the price table (even at $0, e.g. a local backend)
 * is considered *priced* (`unpriced: false`). Only a model with no exact and no
 * prefix match falls back to `default_local` and is flagged `unpriced: true` so
 * callers/dashboards can surface "cost unknown for this model".
 *
 * @param {string} model
 * @returns {{ input: number, output: number, cache_read?: number,
 *   cache_write?: number, unpriced: boolean }}
 */
export function getPricing(model) {
  const pricing = getConfig().metrics.pricing ?? {};

  // Exact match first
  if (pricing[model]) return { ...pricing[model], unpriced: false };

  // Prefix match (e.g. "claude-opus" matches "claude-opus-4-6"). Never treat
  // the "default_local" sentinel as a prefix — it is the unpriced fallback.
  for (const [key, val] of Object.entries(pricing)) {
    if (key !== 'default_local' && model && model.startsWith(key)) {
      return { ...val, unpriced: false };
    }
  }

  const fallback = pricing['default_local'] ?? { input: 0, output: 0 };
  return { ...fallback, unpriced: true };
}
