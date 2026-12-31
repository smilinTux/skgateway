/**
 * buckets.mjs: address a POOL by what the work is, not by naming a model.
 *
 * Card 2ba73bf9 / C9. Every rot problem in the 767adc4e epic came from
 * something naming a specific model id that then went stale: the static nvidia
 * list, the hardcoded local-failover model, registry roles pinned to one
 * backend, `local_fallback` down to a single entry. A bucket cannot rot. Only
 * its MEMBERSHIP changes, and membership is derived rather than written down.
 * This turns a maintenance problem into a scheduling problem.
 *
 * A BUCKET IS (model_class, sensitivity), both taken verbatim from the
 * canonical grade vocabulary mirrored at docs/specs/joule-grade-vocabulary.json:
 *
 *   model_class  S/M/L/XL, the capability FLOOR for the work. The grader has
 *                already computed it as CLASS[max(size_rank, risk_rank)], so
 *                the bucket layer consumes a grade and never re-grades.
 *                Floor is HARD (never route below it). Ceiling is SOFT (a
 *                bigger model is allowed, and records an escalation_reason).
 *   sensitivity  public/internal/secret, DATA EXPOSURE, explicitly independent
 *                of blast radius. Resolves to a trust-zone ceiling via
 *                policy/sensitivity.mjs (card 45d7a30b / N1).
 *
 * TWO THINGS NAMED S/M/L/XL, AND THEY ARE NOT THE SAME THING. The Joule `size`
 * axis (and therefore `model_class`) is about the WORK: "XL: Architecture,
 * changes contracts others depend on". Card f942d93b (N2) also produced a
 * `size_class` on each model card, and that one is MODEL PARAMETER COUNT: a 9B
 * is M, a 550B-a55b is XL. Parameter size is a useful PRIOR for whether a model
 * can meet a capability floor. It is not the same claim, and conflating them
 * would let a large-but-weak model satisfy an XL floor purely by being large.
 * Every function here says which axis it means.
 *
 * ADDRESSING: a bucket is a MODEL ID. `sk-xl-secret`, `sk-l-internal`,
 * `sk-s-public`. Every OpenAI-compatible client already sends a model string,
 * so a harness configures one value and nothing else changes. This is a
 * generalization of a mechanism that already exists: `sk-default`, `sk-heavy`
 * and `sk-auto` are exactly this, except each resolves to a single pinned
 * backend. A bucket replaces the pin with a live pool.
 *
 * @module policy/buckets
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

import { resolveZoneCeiling, isZoneAllowed, TRUST_ZONES } from './sensitivity.mjs';
import {
  genericParticipationDecision,
  genericPolicyRevision,
} from './generic-participation.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** The mirrored canonical vocabulary. Consumed, never retyped. */
export const GRADE_VOCABULARY_PATH = resolvePath(
  __dirname, '..', '..', 'docs', 'specs', 'joule-grade-vocabulary.json',
);

let _vocab = null;

/**
 * Load the canonical enums. Fail-soft with the same values the mirror holds,
 * because a missing docs file must not take routing down, and
 * tests/grade-vocabulary.test.mjs already fails CI if the mirror drifts.
 */
export function gradeVocabulary(path = GRADE_VOCABULARY_PATH) {
  if (_vocab) return _vocab;
  try {
    _vocab = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    _vocab = {
      model_class: { values: ['S', 'M', 'L', 'XL'] },
      size: { ranks: { S: 0, M: 1, L: 2, XL: 3 } },
      sensitivity: { values: ['public', 'internal', 'secret'] },
    };
  }
  return _vocab;
}

/** Rank of a model_class letter. Higher means more capable is required. */
export function classRank(cls, vocab = gradeVocabulary()) {
  const ranks = vocab?.size?.ranks || { S: 0, M: 1, L: 2, XL: 3 };
  const r = ranks[String(cls || '').toUpperCase()];
  return typeof r === 'number' ? r : null;
}

/** Bucket ids look like `sk-<class>-<sensitivity>`, case-insensitive. */
const BUCKET_RE = /^sk-(s|m|l|xl)-(public|internal|secret)$/i;
const SHORT_BUCKET_RE = /^sk-(s|m|l|xl)$/i;
const PROVIDER_BUCKET_RE = /^sk-(zai|glm|kimi|codex|cursor|deepseek)-(s|m|l)$/i;

const PROVIDER_ALIASES = Object.freeze({ glm: 'zai' });
const PUBLIC_L_SUBSCRIPTION_PROVIDERS = new Set(['zai', 'codex']);

/**
 * Paid cloud providers that also satisfy `sk-l-public` by per-model
 * qualification. DeepSeek publishes no pricing in its catalog (`free: false`,
 * tier `paid-cloud`), so it is not a subscription and not a free pool, but a
 * DeepSeek model that independently clears the L floor is a remote pool whose
 * exposure ceiling is unchanged: it sits in the least-trusted zone, which
 * `public` already admits and `internal`/`secret` still refuse. Admitting it
 * widens MEMBERSHIP only, exactly like the free-remote pools above.
 */
const PUBLIC_L_PAID_CLOUD_PROVIDERS = new Set(['deepseek']);

/**
 * Free remote pools that also satisfy `sk-l-public`, alongside the paid
 * subscriptions above.
 *
 * Card a46b53e restricted this bucket to subscription providers for one
 * reason, stated in its test name: keep public L work OFF sovereign-local
 * hardware. Nothing about that intent excludes a free REMOTE pool, and the
 * narrow allowlist it shipped had a practical cost — on a fleet with no Z.ai,
 * Kimi or Codex credentials configured, `sk-l-public` fail-closed 503 with all
 * 20 catalog members rejected for the same reason, while `sk-xl-public` and
 * `sk-m-public` served fine. A public bucket that no deployment can satisfy
 * teaches callers to stop using buckets.
 *
 * Both pools here are discovered `free_only` (skgateway.yaml `discovery:
 * free`), and both sit in trust zone 2, which `public` already admits and
 * `internal`/`secret` still refuse. So this widens the MEMBERSHIP of a bucket
 * whose exposure ceiling is unchanged; it does not relax the ceiling, and the
 * local-exclusion the card cared about still holds.
 */
const PUBLIC_L_FREE_REMOTE_PROVIDERS = new Set(['openrouter', 'nvidia']);

/**
 * Per-token providers that join `sk-l` / `sk-l-public` only where the operator
 * names them in `routing.generic_bucket_providers`. Claude may bill per call,
 * so an instance that never listed it does not start spending on an upgrade.
 */
const PUBLIC_L_OPT_IN_PROVIDERS = new Set(['anthropic']);

function providerOwns(entry, requested) {
  if (!requested) return true;
  const provider = String(entry?.provider || '').toLowerCase();
  const owner = PROVIDER_ALIASES[requested] || requested;
  if (owner === 'kimi') return provider === 'kimi' || provider.startsWith('kimi-');
  return provider === owner;
}

export function publicLSubscriptionOwns(entry, bucket, routing) {
  if (bucket.provider || !['sk-l-public', 'sk-l'].includes(bucket.bucket)) return true;
  const provider = String(entry?.provider || '').toLowerCase();
  return PUBLIC_L_SUBSCRIPTION_PROVIDERS.has(provider)
    || PUBLIC_L_FREE_REMOTE_PROVIDERS.has(provider)
    || PUBLIC_L_PAID_CLOUD_PROVIDERS.has(provider)
    || (PUBLIC_L_OPT_IN_PROVIDERS.has(provider)
      && Array.isArray(routing?.generic_bucket_providers)
      && routing.generic_bucket_providers.some((name) => String(name).toLowerCase() === provider))
    || provider === 'kimi' || provider.startsWith('kimi-');
}

/** True for a provider-less bucket (sk-m, sk-m-public, ...), never a focused alias. */
export function isGenericBucket(bucket) {
  return Boolean(bucket) && !bucket.provider;
}

/**
 * Operator fence for GENERIC bucket membership only, read from gateway config:
 *
 *   routing.generic_bucket_providers        provider/backend names allowed as
 *                                           generic members; empty = all
 *   routing.generic_bucket_excluded_models  exact ids kept out of generic buckets
 *
 * Focused `sk-<provider>-<bucket>` aliases and explicit model requests never
 * consult this, which is the point: the fleet can turn a model on or off for
 * sk-s/sk-m/sk-l/sk-xl without touching the provider-focused routes other
 * consumers depend on. A provider name matches the entry's provider (with the
 * glm->zai alias and the kimi-* family) or the serving backend id (owned_by).
 *
 * @param {object} [routing] config.routing
 * @returns {(entry: object) => boolean} true when the entry may be a generic member
 */
export function genericBucketFence(routing = {}) {
  const norm = (v) => {
    const s = String(v || '').toLowerCase();
    return PROVIDER_ALIASES[s] || s;
  };
  const providers = new Set((Array.isArray(routing?.generic_bucket_providers)
    ? routing.generic_bucket_providers : []).map(norm).filter(Boolean));
  const excluded = new Set(Array.isArray(routing?.generic_bucket_excluded_models)
    ? routing.generic_bucket_excluded_models : []);
  return (entry) => {
    if (excluded.has(entry?.id)) return false;
    if (providers.size === 0) return true;
    for (const candidate of [entry?.provider, entry?.owned_by]) {
      const name = norm(candidate);
      if (!name) continue;
      if (providers.has(name)) return true;
      if (providers.has('kimi') && name.startsWith('kimi-')) return true;
    }
    return false;
  };
}

/**
 * Parse a model id as a bucket address, or null when it is an ordinary id.
 *
 * Deliberately strict: a near-miss like `sk-xl-secrets` must NOT resolve to
 * something permissive. But strictness here is only half the job, and the
 * comment that used to sit at this spot claimed the other half was already
 * done. It said a near miss "gets today's not-found behavior, which is loud".
 * THAT WAS FALSE, and measuring it is what produced `looksLikeBucketAttempt()`
 * below: returning null merely means "not a bucket", and every `sk-*` id is
 * then swallowed by `isRegistryRouted()` and resolved through the registry's
 * `defaults.role`, which on this fleet is `sk-auto`, a difficulty classifier.
 * So `sk-xl-secrets` did not 404 and did not 503. It returned 200 from
 * whatever model the classifier picked, with no capability floor and no trust
 * zone ceiling applied. One transposed letter discarded every guarantee the
 * bucket layer exists to provide, silently. A comment that overstates a
 * guarantee is how that survived, so it is corrected rather than softened.
 *
 * This function's own contract is unchanged (strict parse or null). The loud
 * behaviour lives in `looksLikeBucketAttempt()` and its caller.
 *
 * @param {string} id
 * @returns {{bucket: string, model_class: string, sensitivity: string}|null}
 */
export function parseBucketId(id) {
  if (typeof id !== 'string') return null;
  const value = id.trim();
  const m = BUCKET_RE.exec(value);
  if (m) return {
    bucket: `sk-${m[1].toLowerCase()}-${m[2].toLowerCase()}`,
    model_class: m[1].toUpperCase(),
    sensitivity: m[2].toLowerCase(),
  };
  const short = SHORT_BUCKET_RE.exec(value);
  if (short) return {
    bucket: `sk-${short[1].toLowerCase()}`,
    model_class: short[1].toUpperCase(),
    sensitivity: 'public',
  };
  const focused = PROVIDER_BUCKET_RE.exec(value);
  if (!focused) return null;
  return {
    bucket: `sk-${focused[1].toLowerCase()}-${focused[2].toLowerCase()}`,
    model_class: focused[2].toUpperCase(),
    sensitivity: 'public',
    provider: PROVIDER_ALIASES[focused[1].toLowerCase()] || focused[1].toLowerCase(),
  };
}

/**
 * Can this gateway instance ever serve a focused bucket's provider?
 *
 * A focused `sk-<provider>-<bucket>` id can only be served by that provider
 * (glm is folded into zai by parseBucketId; kimi also covers `kimi-*` such as
 * `kimi-for-coding`). The provider counts as present when an enabled backend
 * belongs to it (by id, `discovery` or `provider`), or when a catalog row is
 * already attributed to it and is not owned by a disabled backend. Otherwise
 * the id can never be answered here: the catalog omits it and a request gets a
 * plain 404 instead of a capability-floor 503. Generic buckets (no provider)
 * always count as present.
 *
 * @param {object} cfg gateway config
 * @param {{provider?: string}} addr parsed bucket address
 * @param {Array<{provider?: string}>} [catalog] rows that may already carry the provider
 * @returns {boolean}
 */
export function focusedProviderConfigured(cfg, addr, catalog = []) {
  if (!addr?.provider) return true;
  // A catalog row already attributed to the provider counts too: discovery
  // names rows after their backend, but hand-built and registry rows can carry
  // the provider directly.
  const disabled = (name) => cfg?.backends?.[name]?.enabled === false;
  if (Array.isArray(catalog) && catalog.some((row) =>
    providerOwns(row, addr.provider) && !disabled(row?.provider) && !disabled(row?.backend))) return true;
  const entry = { provider: '' };
  return Object.entries(cfg?.backends || {}).some(([id, backend]) => {
    if (!backend || typeof backend !== 'object' || backend.enabled === false) return false;
    // A backend names its provider by id (`zai`, `codex`), by `discovery`
    // (`discovery: zai`) or by an explicit `provider`. Matched with the same
    // rule bucket membership uses, so kimi covers `kimi-for-coding`.
    return [id, backend.discovery, backend.provider].some((name) => {
      if (typeof name !== 'string' || !name) return false;
      entry.provider = name;
      return providerOwns(entry, addr.provider);
    });
  });
}

/** True when this model id addresses a bucket rather than a model. */
export function isBucketId(id) {
  return parseBucketId(id) !== null;
}

/**
 * An id shaped like `sk-<a>-<b>` and nothing more. Three dash-separated parts,
 * the first literally `sk`. `sk-default` has two parts and never matches;
 * `sk-code-review-fast` has four and never matches.
 */
const BUCKET_SHAPE_RE = /^sk-([^-]*)-([^-]*)$/i;
const FOCUSED_BUCKET_SHAPE_RE = /^sk-(zai|glm|kimi|codex|cursor|deepseek)-([^-]+)$/i;

/**
 * Did the caller MEAN to address a bucket and get it wrong?
 *
 * The dangerous case is not an unrecognized id. It is an id that is one
 * character away from a sovereignty boundary and silently routes as if no
 * boundary had been asked for. So this answers a narrower question than
 * "is this unknown": it answers "does this look like somebody aiming at a
 * bucket and missing".
 *
 * CONSERVATIVE ON PURPOSE, because a false positive here 503s live traffic.
 * Three conditions must all hold:
 *
 *   1. the id is not already a VALID bucket (that case is handled upstream);
 *   2. the id has the exact `sk-<a>-<b>` shape, which no role in the live
 *      registry has: `sk-default`, `sk-auto`, `sk-heavy`, `sk-synth`,
 *      `sk-code`, `sk-vision`, `sk-creative`, `sk-embed` are all two-part, and
 *      `ornith-tiny` does not start with `sk-` at all;
 *   3. at least one of the two segments is a REAL token from the canonical
 *      grade vocabulary, either a model_class letter in the first position or
 *      a sensitivity word in the second.
 *
 * Condition 3 is what keeps this from becoming a generic `sk-a-b` ban. A
 * future role called `sk-code-review` has neither a class letter first nor a
 * sensitivity word second, so it is not an attempt and routes untouched.
 * `sk-xl-secrets` (class letter, misspelled sensitivity) and `sk-xxl-secret`
 * (bad class letter, real sensitivity) both are.
 *
 * The vocabulary is read through `classRank()` and `gradeVocabulary()`, the
 * same functions the rest of this module uses. There is deliberately no second
 * copy of the S/M/L/XL or public/internal/secret lists here: a policy check
 * that keeps its own copy of the vocabulary is how two gates end up
 * disagreeing.
 *
 * Detection only. Whether an attempt is fatal is the caller's decision, since
 * only the caller knows whether bucket routing is armed and whether the
 * registry explicitly defines this id.
 *
 * @param {string} id
 * @param {object} [vocab]
 * @returns {{attempted: boolean, reason: string|null}}
 */
export function looksLikeBucketAttempt(id, vocab = gradeVocabulary()) {
  if (typeof id !== 'string') return { attempted: false, reason: null };
  const trimmed = id.trim();
  if (parseBucketId(trimmed)) return { attempted: false, reason: null };
  const focused = FOCUSED_BUCKET_SHAPE_RE.exec(trimmed);
  if (focused) {
    return {
      attempted: true,
      reason: `provider-focused buckets support only S, M, or L; received "${focused[2]}"`,
    };
  }
  const m = BUCKET_SHAPE_RE.exec(trimmed);
  if (!m) return { attempted: false, reason: null };

  const classPart = m[1].toLowerCase();
  const sensPart = m[2].toLowerCase();
  const sensValues = vocab?.sensitivity?.values || ['public', 'internal', 'secret'];
  const classOk = classRank(classPart, vocab) !== null;
  const sensOk = sensValues.map((s) => String(s).toLowerCase()).includes(sensPart);

  if (classOk && !sensOk) {
    return {
      attempted: true,
      reason: `model_class "${classPart.toUpperCase()}" is valid but sensitivity "${sensPart}" is not`,
    };
  }
  if (sensOk && !classOk) {
    return {
      attempted: true,
      reason: `sensitivity "${sensPart}" is valid but model_class "${classPart}" is not`,
    };
  }
  // Neither half is vocabulary, so this is an ordinary three-part id, not a
  // missed bucket. (Both halves valid is impossible here: parseBucketId would
  // have matched.)
  return { attempted: false, reason: null };
}

/**
 * Every bucket address the taxonomy defines. Used by /admin/buckets and to
 * advertise buckets on /v1/models so a picker can offer them.
 */
export function allBuckets(vocab = gradeVocabulary()) {
  const classes = vocab?.model_class?.values || ['S', 'M', 'L', 'XL'];
  const sens = vocab?.sensitivity?.values || ['public', 'internal', 'secret'];
  const out = [];
  for (const c of classes) {
    for (const s of sens) {
      out.push({ bucket: `sk-${String(c).toLowerCase()}-${s}`, model_class: String(c).toUpperCase(), sensitivity: s });
    }
  }
  for (const c of classes) out.push({ bucket: `sk-${String(c).toLowerCase()}`, model_class: String(c).toUpperCase(), sensitivity: 'public' });
  // Cursor parses fail-closed now but is advertised only after its transport
  // adapter and health probes qualify it.
  for (const provider of ['zai', 'glm', 'kimi', 'codex', 'deepseek']) {
    for (const c of classes.filter((value) => value !== 'XL')) {
      out.push({
        bucket: `sk-${provider}-${String(c).toLowerCase()}`,
        model_class: String(c).toUpperCase(),
        sensitivity: 'public',
        provider: PROVIDER_ALIASES[provider] || provider,
      });
    }
  }
  return out;
}


/**
 * What the MEASURED capabilities cap a model's class at.
 *
 * Card 2ba73bf9 (C9) says membership must rest on what a model demonstrably
 * does. Card C9's assessment half produces `measured_capabilities` on the
 * lifecycle record: tool_call, structured_output, instruction_following,
 * min_output_tokens, each `pass` / `fail` / `unmeasured`.
 *
 * MEASUREMENT CAN ONLY LOWER A CLASS, NEVER RAISE IT. This is the honest
 * constraint and it is easy to get wrong. Passing a tool-call assertion proves
 * a model can emit a well-formed tool_call; it proves nothing about whether it
 * can do architecture-level reasoning, which is what an XL floor claims. So a
 * measured PASS is not evidence for a high class, it is only the absence of
 * evidence against one. A measured FAIL is strong evidence against, because a
 * model that cannot hold a tool call cannot do agentic work at any size.
 *
 * `unmeasured` caps nothing. A model throttled during assessment (429) or one
 * we simply have not got to yet must not be demoted for being popular or new.
 * That is the same distinction the assessment half draws between "unmeasured"
 * and "incapable", and losing it here would undo it.
 *
 * @param {object} measured `measured_capabilities` from the lifecycle record
 * @returns {{cap: string|null, reason: string|null}} cap is a class letter
 */
export function measuredClassCeiling(measured) {
  if (!measured || typeof measured !== 'object') return { cap: null, reason: null };
  const status = (k) => measured?.[k]?.status || null;

  // Cannot hold a tool call: no amount of parameters makes this agent-capable.
  if (status('tool_call') === 'fail') {
    return { cap: 'S', reason: 'measured tool_call fail' };
  }
  // Cannot honor a schema or follow an exact instruction: usable for prose,
  // not for work that another system has to consume.
  if (status('structured_output') === 'fail' || status('instruction_following') === 'fail') {
    return { cap: 'M', reason: 'measured structured_output/instruction_following fail' };
  }
  return { cap: null, reason: null };
}

/**
 * Fold the declared prior with the measured ceiling into one effective class.
 *
 * @param {string|null} declared parameter-size class (card f942d93b), a PRIOR
 * @param {object} measured measured_capabilities
 * @returns {{cls: string|null, basis: string}}
 */
export function effectiveClass(declared, measured) {
  const { cap, reason } = measuredClassCeiling(measured);
  if (!declared) {
    // No prior. A measured cap still tells us the model is at most `cap`, but
    // with nothing to fold it into we only know an upper bound, not a value.
    return cap ? { cls: cap, basis: `measured-ceiling (${reason})` } : { cls: null, basis: 'unknown' };
  }
  if (!cap) return { cls: declared, basis: 'declared-size-prior' };
  const dRank = classRank(declared);
  const cRank = classRank(cap);
  if (dRank === null || cRank === null) return { cls: declared, basis: 'declared-size-prior' };
  return cRank < dRank
    ? { cls: cap, basis: `measured-ceiling (${reason}) below declared ${declared}` }
    : { cls: declared, basis: 'declared-size-prior' };
}

const QUALIFICATION_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * Fold a reviewed qualification into a declared capability prior.
 * An absent or unreviewed result preserves existing behavior. Once a result
 * is marked reviewed, malformed, failed, or expired evidence fails closed for
 * generic membership. A passing result can lower the prior and cannot raise it.
 */
export function effectiveQualifiedClass(declared, qualification, now = Date.now()) {
  if (!qualification || qualification.reviewed !== true) {
    return { cls: declared || null, basis: declared ? 'declared-size-prior' : 'unknown', eligible: true };
  }
  const hashesValid = ['case_set_hash', 'response_schema_hash', 'result_hash']
    .every((key) => QUALIFICATION_HASH_RE.test(qualification[key] || ''));
  const expiresAt = Date.parse(qualification.expires_at);
  if (!hashesValid || !Number.isFinite(expiresAt) || !Number.isFinite(now)) {
    return { cls: null, basis: 'reviewed-qualification-malformed', eligible: false };
  }
  if (expiresAt <= now) {
    return { cls: null, basis: 'reviewed-qualification-expired', eligible: false };
  }
  if (qualification.status !== 'pass') {
    return { cls: null, basis: 'reviewed-qualification-failed', eligible: false };
  }
  const declaredRank = classRank(declared);
  const qualifiedRank = classRank(qualification.qualified_class);
  if (declaredRank === null || qualifiedRank === null) {
    return { cls: null, basis: 'reviewed-qualification-malformed', eligible: false };
  }
  const cls = declaredRank <= qualifiedRank ? declared : qualification.qualified_class;
  return {
    cls,
    basis: cls === declared
      ? 'reviewed-qualification capped by declared prior'
      : `reviewed-qualification ${qualification.qualified_class} below declared ${declared}`,
    eligible: true,
  };
}

/**
 * Does this model meet the bucket's capability FLOOR?
 *
 * The floor is HARD per the vocabulary: never route graded work to a model
 * below its class. Evidence order matters:
 *
 *   1. a MEASURED capability class, when an assessment has produced one
 *   2. otherwise the model's declared parameter size_class as a PRIOR
 *   3. otherwise unknown, which does NOT satisfy any floor above S
 *
 * Unknown failing the floor is the same discipline as N1's unknown trust zone.
 * A model we have never assessed and whose size we cannot read is not evidence
 * of capability, and treating absence as sufficient is how a bucket ends up
 * promising XL work and delivering a model that cannot hold a tool call.
 *
 * @param {object} entry merged catalog entry with `capabilities` and `card`
 * @param {string} floorClass required model_class
 * @returns {{ok: boolean, basis: string, modelClass: string|null}}
 */
export function meetsClassFloor(entry, floorClass, {
  applyReviewedQualification = false,
  now = Date.now(),
} = {}) {
  const need = classRank(floorClass);
  if (need === null) return { ok: false, basis: 'unknown-floor', modelClass: null };

  const caps = entry?.capabilities || {};

  // PRIOR, not proof. size_class here is PARAMETER SIZE (card f942d93b), a
  // different axis from the work-difficulty class this floor is expressed in.
  // It correlates well enough to be useful and is explicitly labelled a prior
  // so nobody later mistakes it for an assessment.
  const declared = caps.size_class || entry?.card?.size_class || null;
  const measured = entry?.lifecycle?.measured_capabilities || entry?.measured_capabilities || null;

  let { cls, basis } = effectiveClass(declared, measured);
  if (applyReviewedQualification && entry?.card?.qualification?.reviewed === true) {
    const qualified = effectiveQualifiedClass(declared, entry.card.qualification, now);
    if (!qualified.eligible) {
      return { ok: false, basis: qualified.basis, modelClass: null };
    }
    if (!cls || classRank(qualified.cls) < classRank(cls)) {
      cls = qualified.cls;
      basis = qualified.basis;
    }
  }
  if (!cls) {
    // S is the floor everything clears; anything higher needs actual evidence.
    return { ok: need === 0, basis: 'unknown', modelClass: null };
  }
  const have = classRank(cls);
  return { ok: have !== null && have >= need, basis, modelClass: cls };
}

/**
 * Does this REQUEST need a tool-capable model? True only for a non-empty
 * `tools` array on the OpenAI request body.
 *
 * Deriving the requirement from the request is what keeps the gate below from
 * shrinking availability: traffic that never asked for tools keeps the whole
 * fleet. Card P4.3's `x-sk-require: tool_use` header is the EXPLICIT form of
 * the same requirement and is unimplemented (it depends on the `@match`
 * pipeline, `routing.match_enabled`, which is off). This covers the case that
 * matters today, where the caller already told us by sending tools.
 *
 * @param {object|null} requestBody parsed OpenAI request body
 * @returns {boolean}
 */
export function requiresToolUse(requestBody) {
  const tools = requestBody?.tools;
  return Array.isArray(tools) && tools.length > 0;
}

/**
 * Tool-call evidence for one catalog entry, measurement over declaration.
 *
 * A card `supported_parameters: [tools]` is a CLAIM by the provider. A probe
 * result is evidence. They disagree in practice: on this fleet 2026-08-29
 * `mistralai/mistral-nemotron` emits tool_calls but fails every reasoning
 * probe, while `nvidia/ising-calibration-1.5-31b` answers in prose and never
 * emits a tool_call at all. So a measured failure overrides a claiming card,
 * and an unknown is NOT treated as capable: absence of evidence is the same
 * discipline meetsClassFloor() already applies to an unknown size class.
 *
 * @param {object} entry merged catalog entry
 * @returns {{ok: boolean, basis: string}}
 */
export function toolUseEvidence(entry) {
  const measured = entry?.lifecycle?.measured_capabilities || entry?.measured_capabilities || null;
  const status = measured?.tool_call?.status || null;
  if (status === 'fail') return { ok: false, basis: 'measured tool_call fail' };
  if (status === 'pass') return { ok: true, basis: 'measured tool_call pass' };
  const score = entry?.capabilities?.tool_use?.score;
  if (score >= 1) return { ok: true, basis: 'card declares tools' };
  return { ok: false, basis: score === 0 ? 'card declares no tools' : 'no tool_use signal' };
}

const SAFE_CAPACITY_REASONS = new Set([
  'authentication_failure', 'backend_cooldown', 'malformed_response',
  'quarantine', 'rate_limited', 'response_budget', 'subscription_exhausted',
]);

/** Return public-safe operator detail for a capacity-throttled model. */
export function capacityRoutabilityRejection(capacity) {
  if (capacity?.state !== 'throttled') return null;
  return {
    reason: 'not routable (capacity)',
    capacity_reason: SAFE_CAPACITY_REASONS.has(capacity.reason) ? capacity.reason : 'throttled',
    ...(Number.isFinite(capacity.retry_at) && capacity.retry_at >= 0
      ? { retry_at: capacity.retry_at }
      : {}),
  };
}

/**
 * Resolve a bucket to its eligible members, with the rejects and why.
 *
 * Returns rejects because an empty pool must produce a 503 an operator can act
 * on. "No models available" with no reasons is an outage report; "3 excluded,
 * 2 below the L floor and 1 in trust zone 2" is a decision.
 *
 * @param {object} args
 * @param {{model_class:string, sensitivity:string}} args.bucket
 * @param {Array<object>} args.catalog merged catalog entries
 * @param {Record<string,number>} [args.sensitivityPolicy]
 * @param {(e:object)=>boolean} [args.isRoutable] lifecycle gate, injected
 * @param {(e:object)=>object|null} [args.getRoutabilityRejection] optional
 *   operator detail for a rejected entry; routing callers leave this unset
 * @param {boolean} [args.requireToolUse] when the caller sent a `tools` array,
 *   admit only models with affirmative tool-call evidence
 * @param {object} [args.routing] config.routing. Models and providers disabled
 *   for this bucket in `generic_participation` are rejected here, for every
 *   class including XL, whose selection never reads the weights.
 * @returns {{members: Array<object>, rejected: Array<object>, ceiling: number}}
 */
export function resolveBucket({
  bucket, catalog = [], sensitivityPolicy, isRoutable = () => true,
  getRoutabilityRejection, requireToolUse = false, routing,
}) {
  const { ceiling } = resolveZoneCeiling(bucket.sensitivity, sensitivityPolicy);
  const members = [];
  const rejected = [];

  for (const entry of catalog) {
    if (!providerOwns(entry, bucket.provider)) {
      rejected.push({ id: entry.id, reason: `provider ${entry?.provider || 'unknown'} does not match ${bucket.provider}` });
      continue;
    }
    if (!publicLSubscriptionOwns(entry, bucket, routing)) {
      rejected.push({ id: entry.id, reason: 'sk-l-public admits only remote pools: Z.ai, Kimi or Codex subscriptions, or the OpenRouter/NIM free tiers' });
      continue;
    }
    if (routing?.generic_participation && isGenericBucket(bucket)
      && !genericParticipationDecision(entry, bucket, routing.generic_participation).eligible) {
      rejected.push({ id: entry.id, reason: 'disabled by generic_participation' });
      continue;
    }
    const routabilityRejection = getRoutabilityRejection?.(entry);
    if (routabilityRejection) {
      rejected.push({ id: entry.id, ...routabilityRejection });
      continue;
    }
    if (!isRoutable(entry)) {
      rejected.push({ id: entry.id, reason: 'not routable (lifecycle)' });
      continue;
    }
    const zone = entry?.capabilities?.trust_zone;
    if (!isZoneAllowed(zone, ceiling)) {
      rejected.push({
        id: entry.id,
        reason: typeof zone === 'number'
          ? `trust_zone ${zone} exceeds ceiling ${ceiling} for sensitivity=${bucket.sensitivity}`
          : `trust_zone unknown, treated as least trusted (${TRUST_ZONES.FREE_REMOTE})`,
      });
      continue;
    }
    const floor = meetsClassFloor(entry, bucket.model_class, {
      applyReviewedQualification: !bucket.provider,
    });
    if (!floor.ok) {
      rejected.push({
        id: entry.id,
        reason: `class ${floor.modelClass || 'unknown'} (${floor.basis}) below floor ${bucket.model_class}`,
      });
      continue;
    }
    if (requireToolUse) {
      const tools = toolUseEvidence(entry);
      if (!tools.ok) {
        rejected.push({ id: entry.id, reason: `request sent tools; ${tools.basis}` });
        continue;
      }
    }
    members.push({
      id: entry.id,
      ...(entry.provider ? {
        provider: PROVIDER_ALIASES[String(entry.provider).toLowerCase()] ||
          String(entry.provider).toLowerCase(),
      } : {}),
      class_basis: floor.basis,
      model_class: floor.modelClass,
      trust_zone: zone ?? null,
      // Alias count is not physical capacity. Models declared by the same
      // backend URL share one resource id, so four request aliases for one
      // llama-server remain four addressable members but one physical server.
      physical_resource_id: entry?.url
        ? `${entry.provider || 'backend'}@${entry.url}`
        : (entry?.provider || `model:${entry.id}`),
      // Preference metadata is copied only after the independent trust ceiling
      // has admitted the model. Neither field can expand this resolved set.
      family: entry?.card?.family ?? null,
      ...(entry?.card?.family == null && entry?.card?.unfamilied_reason
        ? { unfamilied_reason: entry.card.unfamilied_reason }
        : {}),
      cost_tier: entry?.card?.cost_tier ?? null,
    });
  }

  return { members, rejected, ceiling };
}

/** Honest physical capacity view: aliases on one service count once. */
export function physicalCapacity(members = []) {
  const services = new Map();
  for (const member of members) {
    const service = member?.physical_service || member?.backend || member?.id;
    if (!services.has(service)) {
      services.set(service, { service, backend: member?.backend || null, models: [] });
    }
    services.get(service).models.push(member.id);
  }
  return [...services.values()];
}

/**
 * Validate a comma-separated family preference string.
 *
 * Preference uses a comma-separated contract (x-sk-prefer: "claude,codex,free")
 * and is validated as broad family tokens or 'sovereign'/'free' keywords.
 * Raw model ids (containing slashes, version patterns, or vendor prefixes) are rejected.
 * The 'free' keyword is refused outside public sensitivity.
 *
 * @param {string|null} preferenceStr comma-separated preference string
 * @param {string} sensitivity the job sensitivity level
 * @returns {{valid: boolean, preference: Array<string>|null, reason: string|null}}
 */
export function validateFamilyPreference(preferenceStr, sensitivity = 'public') {
  if (!preferenceStr || typeof preferenceStr !== 'string') {
    return { valid: true, preference: null, reason: null };
  }

  // Parse comma-separated string
  const parts = preferenceStr.split(',').map(p => p.trim()).filter(p => p.length > 0);
  if (parts.length === 0) {
    return { valid: true, preference: null, reason: null };
  }

  const preference = [];

  for (const entry of parts) {
    const trimmed = entry.toLowerCase();

    // Reject raw model ids: they contain slashes, versions, or vendor-specific patterns
    if (trimmed.includes('/') ||
        /-\d+\.\d+(-|$)/.test(trimmed) ||  // -3.5-, -4.0-, etc.
        /-v\d+(-|$)/.test(trimmed) ||      // -v1-, -v2-, etc.
        /-\d+(?:k|b|m|t)$/.test(trimmed)) { // -128k, -70b, -7b, etc.
      return {
        valid: false,
        preference: null,
        reason: `preference must name a family, not a raw model id: "${entry}"`,
      };
    }

    // Validate the special 'free' and 'sovereign' keywords
    if (trimmed === 'free') {
      // 'free' is ONLY allowed at public sensitivity
      if (sensitivity !== 'public') {
        return {
          valid: false,
          preference: null,
          reason: `prefer "free" is not allowed at sensitivity="${sensitivity}"; free remote providers train on submitted content`,
        };
      }
      preference.push('free');
      continue;
    }

    if (trimmed === 'sovereign') {
      preference.push('sovereign');
      continue;
    }

    // Validate it's a plausible family name (alphanumeric, hyphens, underscores)
    if (!/^[a-z][a-z0-9-_]*$/.test(trimmed)) {
      return {
        valid: false,
        preference: null,
        reason: `invalid family name "${entry}": must start with a letter and contain only letters, digits, hyphens, and underscores`,
      };
    }

    preference.push(trimmed);
  }

  return {
    valid: true,
    preference,
    reason: null,
  };
}

/**
 * Apply a family preference to an already-resolved member set.
 *
 * THE INVARIANT: this function NEVER widens the member set. It ONLY reorders
 * the already-resolved members to put preferred families earlier in the list.
 * If no member matches any preference, the original order is preserved.
 *
 * The 'free' special keyword matches members with cost_tier='free-remote'.
 * The 'sovereign' special keyword matches members with trust_zone='sovereign'.
 * Regular family names match against the top-level 'family' field on member.
 *
 * @param {Array<object>} members members already admitted by resolveBucket
 * @param {Array<string>} preference ordered list of family names or 'free'/'sovereign'
 * @returns {Array<object>} reordered members, same length as input
 */
export function applyFamilyPreference(members, preference) {
  if (!Array.isArray(members) || members.length === 0) {
    return members;
  }

  if (!preference || !Array.isArray(preference) || preference.length === 0) {
    return members;
  }

  // Partition members into three buckets: matched, unmatched
  const matched = [];
  const unmatched = [];
  const seenIds = new Set();

  for (const rawPref of preference) {
    // validateFamilyPreference() already lowercases, but applyFamilyPreference
    // is exported and called directly (tests, and any future caller that has a
    // preference from somewhere other than the header). Normalise here too so
    // matching is case-insensitive regardless of who calls it.
    const pref = typeof rawPref === 'string' ? rawPref.toLowerCase() : rawPref;
    for (const member of members) {
      if (seenIds.has(member.id)) continue;

      let isMatch = false;

      if (pref === 'free') {
        // Special case: 'free' matches the free-remote cost tier
        isMatch = member.cost_tier === 'free-remote';
      } else if (pref === 'sovereign') {
        // Special case: 'sovereign' matches the sovereign trust zone
        isMatch = member.trust_zone === 'sovereign';
      } else {
        // Regular family name matches against member.family (top-level field)
        isMatch = member.family?.toLowerCase() === pref;
      }

      if (isMatch) {
        matched.push(member);
        seenIds.add(member.id);
      }
    }
  }

  // Collect all unmatched members in their original order
  for (const member of members) {
    if (!seenIds.has(member.id)) {
      unmatched.push(member);
    }
  }

  // Return preferred first, then the rest in original order
  return [...matched, ...unmatched];
}

/** Cost preference, deliberately independent from trust-zone order. */
export const COST_TIER_ORDER = Object.freeze(['local', 'free-remote', 'paid-cloud']);

/**
 * Return the complete eligible failover chain in cost order.
 *
 * `resolveBucket()` has already applied the capability floor and trust ceiling.
 * This function therefore accepts ONLY that resolved member array and never
 * consults sensitivity or admits another model. The cost ladder remains the
 * deliberate inverse of trust for `free-remote`: free is cheaper than paid,
 * even though it is less trusted. Unknown cost metadata sorts last.
 *
 * Catalog order is the deterministic tie break. The counter rotates each
 * equal-cost tier so one local model is not hammered while its equally cheap
 * peer idles. A request exhausts that cheapest tier before trying the next.
 *
 * @param {Array<object>} members members already admitted by resolveBucket
 * @param {number} counter monotonically increasing per bucket
 * @returns {Array<object>}
 */
export function orderMembersByCost(members, counter = 0) {
  if (!Array.isArray(members) || members.length === 0) return [];
  const groups = new Map();
  for (const member of members) {
    const rank = COST_TIER_ORDER.indexOf(member?.cost_tier);
    const key = rank === -1 ? COST_TIER_ORDER.length : rank;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(member);
  }

  const n = Math.abs(Math.trunc(counter));
  const ordered = [];
  for (const key of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(key);
    const start = n % group.length;
    ordered.push(...group.slice(start), ...group.slice(0, start));
  }
  return ordered;
}

/**
 * Order an admitted bucket pool by class fit, then cost.
 *
 * A model_class is a floor, so larger models remain valid failover candidates.
 * They must not, however, win every bucket merely because they share the
 * cheapest cost tier. The nearest class AT OR ABOVE the requested floor is
 * preferred; cost and rotation break ties within that class. This makes S, M,
 * L and XL useful addresses while preserving upward-only capability failover.
 *
 * This function only reorders members already admitted by resolveBucket(). It
 * cannot widen the sensitivity ceiling, and it must not let a member BELOW the
 * class floor look "nearest" either: a signed rank difference lets a cheaper
 * under-floor member outscore a correctly-floored one (a rank one notch below
 * the floor and one notch above both have |distance| 1, but only the one above
 * is actually admissible as a floor). Below-floor members sort last, same as
 * an unrecognised class, so they never win the "closest class" comparison.
 *
 * @param {Array<object>} members members already admitted by resolveBucket
 * @param {string|null} requestedClass bucket model_class
 * @param {number} counter monotonically increasing per bucket
 * @returns {Array<object>}
 */
export function orderMembersForClass(members, requestedClass, counter = 0) {
  const costOrdered = orderMembersByCost(members, counter);
  const requestedRank = classRank(requestedClass);
  if (requestedRank === null) return costOrdered;

  return costOrdered
    .map((member, index) => ({ member, index, rank: classRank(member.model_class) }))
    .sort((a, b) => {
      const aDistance = a.rank === null || a.rank < requestedRank
        ? Number.POSITIVE_INFINITY
        : a.rank - requestedRank;
      const bDistance = b.rank === null || b.rank < requestedRank
        ? Number.POSITIVE_INFINITY
        : b.rank - requestedRank;
      return aDistance - bDistance || a.index - b.index;
    })
    .map(({ member }) => member);
}

/**
 * Order a generic bucket's eligible members by bounded provider tickets.
 * Provider aliases collapse before weights are counted, and model aliases do
 * not create additional tickets. The returned first member is the selection;
 * the rest form a deterministic failover chain containing enabled providers
 * only. Focused provider routes keep their existing cost order.
 */
export function orderMembersByGenericWeight(members, counter, bucket, policy) {
  if (!Array.isArray(members) || members.length === 0) return [];
  if (!Number.isSafeInteger(counter) || counter < 0) return [];

  const parsed = typeof bucket === 'string' ? parseBucketId(bucket) : bucket;
  if (!parsed || typeof parsed.bucket !== 'string') return [];
  const revision = genericPolicyRevision(policy);

  if (parsed.provider) {
    return orderMembersByCost(members, counter).map((member) => ({
      ...member,
      generic_policy_revision: revision,
      generic_rotation_counter: counter,
      generic_provider_weight: 1,
      generic_participation_reason: 'focused-route',
    }));
  }

  const seenModelProviders = new Map();
  const groups = new Map();
  for (const member of [...members].sort((a, b) =>
    String(a?.id || '').localeCompare(String(b?.id || '')))) {
    const provider = PROVIDER_ALIASES[String(member?.provider || '').toLowerCase()] ||
      String(member?.provider || '').toLowerCase();
    if (!provider || !member?.id) return [];
    const previous = seenModelProviders.get(member.id);
    if (previous && previous !== provider) return [];
    seenModelProviders.set(member.id, provider);

    const decision = genericParticipationDecision({ ...member, provider }, parsed, policy);
    if (!decision.eligible || decision.weight === 0) continue;
    if (!groups.has(provider)) groups.set(provider, { members: [], decisions: [] });
    groups.get(provider).members.push({ ...member, provider });
    groups.get(provider).decisions.push(decision);
  }

  const families = [...groups.keys()].sort();
  const weighted = [];
  let totalWeight = 0;
  for (const provider of families) {
    const group = groups.get(provider);
    const providerDecision = genericParticipationDecision({ provider }, parsed, policy);
    const modelWeights = new Set(group.decisions
      .filter((decision) => decision.scope === 'model' || decision.scope === 'bucket-model')
      .map((decision) => decision.weight));
    if (modelWeights.size > 1) return [];
    const weight = modelWeights.size === 1 ? [...modelWeights][0] : providerDecision.weight;
    if (!providerDecision.eligible || !Number.isInteger(weight) || weight <= 0) continue;
    totalWeight += weight;
    weighted.push({ provider, weight, group });
  }
  if (!Number.isSafeInteger(totalWeight) || totalWeight <= 0) return [];

  const ticket = counter % totalWeight;
  let cursor = 0;
  let selectedIndex = -1;
  for (let i = 0; i < weighted.length; i++) {
    cursor += weighted[i].weight;
    if (ticket < cursor) {
      selectedIndex = i;
      break;
    }
  }
  if (selectedIndex < 0) return [];

  const providerOrder = [
    ...weighted.slice(selectedIndex),
    ...weighted.slice(0, selectedIndex),
  ];
  const ordered = [];
  for (const item of providerOrder) {
    const models = item.group.members;
    const start = counter % models.length;
    for (const member of [...models.slice(start), ...models.slice(0, start)]) {
      const decision = genericParticipationDecision(member, parsed, policy);
      ordered.push({
        ...member,
        generic_policy_revision: revision,
        generic_rotation_counter: counter,
        generic_provider_weight: item.weight,
        generic_participation_reason: decision.reason,
      });
    }
  }
  return ordered;
}

/**
 * Pick which member serves THIS request.
 *
 * Selection first chooses the closest admitted model_class, then rotates only
 * within that class's cheapest cost tier. Larger classes and costlier tiers
 * remain failover candidates through orderMembersForClass().
 *
 * An optional family preference is applied within the selected class and cost
 * tier. It never widens the member set or crosses the sensitivity ceiling.
 *
 * @param {Array<object>} members members already admitted by resolveBucket
 * @param {number} counter monotonically increasing per bucket
 * @param {Array<string>|null} [familyPreference=null] ordered list of family names or 'free'/'sovereign'
 * @param {string|null} [requestedClass=null] bucket model_class
 * @returns {object|null}
 */
export function selectMember(members, counter = 0, familyPreference = null, requestedClass = null) {
  const ordered = orderMembersForClass(members, requestedClass, counter);
  if (ordered.length === 0) return null;

  // Without a requested class this helper retains its historical pool
  // semantics: all admitted members participate in cost-tier rotation. The
  // class-specific narrowing is only meaningful for an addressed bucket.
  const closestClass = requestedClass === null ? null : ordered[0].model_class;
  const closestMembers = closestClass === null
    ? ordered
    : ordered.filter((member) => member.model_class === closestClass);

  // `closestMembers` is a filtered slice of `ordered`, which orderMembersForClass()
  // already produced from a single counter-rotated orderMembersByCost() pass (the
  // class-distance sort is stable, so it preserves that cost order within any one
  // class). Re-running orderMembersByCost() here on the same counter would rotate
  // a second time and could cancel the first rotation out entirely, e.g. two
  // 'local' members would get rotated, then un-rotated, and the same member would
  // be picked on every request regardless of counter. Read the cheapest tier
  // straight off the already-ordered slice instead of re-deriving it.
  const cheapestTier = closestMembers[0].cost_tier;
  const cheapestMembers = closestMembers.filter((member) => member.cost_tier === cheapestTier);
  const preferredInCheapest = applyFamilyPreference(cheapestMembers, familyPreference);

  return preferredInCheapest[0] || null;
}
