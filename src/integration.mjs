/**
 * skgateway ⇄ skcapstone — optional integration bridge (polyglot, file-based).
 *
 * skgateway is a Node service and cannot import the Python `skcapstone.sdk`,
 * so this bridge integrates the *same way the Python SDK actually works* —
 * by writing to the shared, Syncthing-synced file tree under
 * `~/.skcapstone` (zero-broker, daemon-independent).  When that tree is
 * present (and `SK_STANDALONE` is unset) gateway SIEM events are shared on the
 * mesh-wide sk-alert bus and skgateway advertises itself to service discovery.
 * When it is absent, everything degrades to skgateway's native logging.
 *
 * Message + registry formats mirror skcapstone's `pubsub.PubSub.publish` and
 * `sdk.register_service`, so a Python consumer (`skcapstone alerts`,
 * `service_health`) reads them transparently.  See
 * skcapstone/docs/ADR-optional-integration-backbone.md (§3.5 polyglot bridge).
 *
 * Topic convention: `skgateway.<severity>` (severity ∈ info|warn|error|
 * critical); the SIEM event type travels in the payload `event` field.
 *
 * @module integration
 */

import { existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";

export const SERVICE = "skgateway";

const LOCAL_ADDRESSES = new BlockList();
LOCAL_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL_ADDRESSES.addAddress("0.0.0.0", "ipv4");
LOCAL_ADDRESSES.addAddress("::", "ipv6");
LOCAL_ADDRESSES.addAddress("::1", "ipv6");

/** sk-alert levels worth forwarding to the shared bus (info is dropped). */
const NOTIFY_LEVELS = new Set(["warn", "error", "critical"]);

/** skgateway SIEM severity → canonical sk-alert level. */
const SEVERITY_TO_LEVEL = {
  info: "info",
  warning: "warn",
  error: "error",
  critical: "critical",
};

/** Resolve the shared skcapstone root, honouring SKCAPSTONE_HOME. */
function sharedHome() {
  return process.env.SKCAPSTONE_HOME || join(homedir(), ".skcapstone");
}

/** Mirror skcapstone.pubsub._sanitize_topic for filesystem-safe topic dirs. */
function sanitizeTopic(topic) {
  return topic.split("/").join("--").split(" ").join("_");
}

/**
 * Whether skcapstone integration should be used from this process.
 * True iff SK_STANDALONE is unset and the shared home tree exists.
 * @returns {boolean}
 */
export function isPresent() {
  if (process.env.SK_STANDALONE) return false;
  try {
    return existsSync(sharedHome());
  } catch {
    return false;
  }
}

/** Map a skgateway SIEM severity to an sk-alert level. */
export function levelForSeverity(severity) {
  return SEVERITY_TO_LEVEL[String(severity || "").toLowerCase()] || "warn";
}

/** Atomic JSON write (temp + rename), mirroring the Python side. */
function atomicWriteJson(dir, filename, obj) {
  mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, filename);
  const tmpPath = join(dir, `.${filename}.${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(obj, null, 2));
  renameSync(tmpPath, finalPath);
  return finalPath;
}

/**
 * Publish an alert to the shared sk-alert bus when present, else log locally.
 *
 * @param {string} event     SIEM event type / name (stored in payload.event).
 * @param {object} [payload] JSON-serialisable detail body.
 * @param {string} [level]   info | warn | error | critical.
 * @returns {boolean} true if published to the shared bus, false on fallback.
 */
export function alert(event, payload = {}, level = "info") {
  const body = { event, ...payload };
  if (isPresent()) {
    try {
      const topic = `${SERVICE}.${level}`;
      const id = randomUUID().slice(0, 12);
      const msg = {
        message_id: id,
        topic,
        sender: SERVICE,
        payload: body,
        published_at: new Date().toISOString(),
        ttl_seconds: 86400,
        tags: [level],
      };
      const dir = join(sharedHome(), "pubsub", "topics", sanitizeTopic(topic));
      atomicWriteJson(dir, `msg-${id}.json`, msg);
      return true;
    } catch (e) {
      process.stderr.write(`[skgateway:integration] sk-alert publish failed: ${e.message}\n`);
    }
  }
  // native fallback — structured log at the matching level
  const line = `[${SERVICE}.${level}] ${JSON.stringify(body)}`;
  if (level === "error" || level === "critical") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
  return false;
}

/** Classification risk levels, lowest to highest (classifiers/classifier.mjs scoreRisk). */
export const RISK_LEVELS = ["normal", "sensitive", "suspicious", "critical"];

/**
 * Defaults for which `prompt.classified` events reach the shared bus. Mirrors
 * `classification.alert` in src/config.mjs; any field the caller leaves out
 * falls back to these.
 */
export const DEFAULT_CLASSIFICATION_ALERT = Object.freeze({
  min_risk_level: "suspicious",
  jailbreak: true,
  injection: true,
});

/**
 * Severity-less gateway audit events that are policy blocks and so worth a
 * warning on the shared bus. Every other severity-less event (identity.resolved,
 * client_auth.accepted, token_ratio.sample, ...) is routine and stays in the
 * audit log only.
 */
const POLICY_BLOCK_EVENT = /(?:^|[._])(?:denied|rate_limited)$/;
const POLICY_BLOCK_EVENTS = new Set(["client.alert"]);

/**
 * Whether a `prompt.classified` SIEM record is worth a warning: risk at or
 * above `min_risk_level`, a jailbreak signal or a prompt-injection signal (each
 * switchable). An unknown `min_risk_level` falls back to the default rather
 * than silently alerting on everything.
 *
 * @param {object} evt  record from classifiers/engine.mjs toSiemEvent().
 * @param {object} [rule] `classification.alert` config.
 * @returns {boolean}
 */
export function classificationWarrantsAlert(evt, rule = {}) {
  const r = { ...DEFAULT_CLASSIFICATION_ALERT, ...(rule || {}) };
  let min = RISK_LEVELS.indexOf(String(r.min_risk_level || "").toLowerCase());
  if (min < 0) min = RISK_LEVELS.indexOf(DEFAULT_CLASSIFICATION_ALERT.min_risk_level);
  const level = RISK_LEVELS.indexOf(String(evt?.risk_level || "normal").toLowerCase());
  if (level >= min) return true;
  if (r.jailbreak !== false && evt?.jailbreak === true) return true;
  if (r.injection !== false && evt?.injection === true) return true;
  return false;
}

/**
 * The sk-alert level for a SIEM event, or `info` when it should stay local.
 * An explicit `severity` wins. A severity-less record is judged by its
 * `event` name: classifications by {@link classificationWarrantsAlert},
 * policy blocks (including a `client.untagged` that was rejected) are
 * `warn`, anything else is routine `info`.
 *
 * @param {object} evt
 * @param {{classification?: object}} [opts]
 * @returns {string}
 */
export function alertLevelFor(evt, { classification } = {}) {
  if (evt.severity !== undefined && evt.severity !== null && evt.severity !== "") {
    return levelForSeverity(evt.severity);
  }
  const name = String(evt.event || evt.event_type || "");
  if (name === "prompt.classified") {
    return classificationWarrantsAlert(evt, classification) ? "warn" : "info";
  }
  if (POLICY_BLOCK_EVENTS.has(name) || POLICY_BLOCK_EVENT.test(name)) return "warn";
  if (name === "authz.decide" && evt.decision === "deny") return "warn";
  if (name === "client.untagged" && evt.rejected === true) return "warn";
  return "info";
}

/**
 * Forward a skgateway SIEM event to the shared bus, gated by level.
 * Routine `info` events are dropped to avoid flooding the mesh; warn and
 * above (rate limits, upstream/backend errors, policy blocks, risky or
 * jailbreak classifications) are shared. A record without a `severity` is no
 * longer treated as `warn`: that default published every routine
 * `prompt.classified` (and every other severity-less audit record) to
 * `skgateway.warn`, millions of files on a busy host.
 *
 * @param {{event_type?:string, event?:string, severity?:string, details?:object}} evt
 * @param {{classification?: object}} [opts] `classification` is the
 *   `classification.alert` config block.
 * @returns {boolean} true if forwarded to the shared bus.
 */
export function forwardSiemEvent(evt, opts = {}) {
  if (!evt || typeof evt !== "object") return false;
  const level = alertLevelFor(evt, opts);
  if (!NOTIFY_LEVELS.has(level)) return false;
  const { event_type, severity, details, ...rest } = evt;
  return alert(event_type || "siem_event", { severity, ...details, ...rest }, level);
}

/**
 * Advertise skgateway to skcapstone's discovery registry when present.
 *
 * @param {{healthUrl?:string, pidFile?:string}} [opts]
 * @returns {boolean} true if registered.
 */
export function registerService({ healthUrl = process.env.SKGATEWAY_HEALTH_URL || null, pidFile = null } = {}) {
  if (!isPresent() || !healthUrl) return false;
  // This registry is shared across hosts. Never publish a local-only address
  // or overwrite a valid deployment record from an unconfigured test process.
  try {
    const url = new URL(healthUrl);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const ip = host.replace(/^\[|\]$/g, "");
    const family = isIP(ip);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        host === "localhost" || host.endsWith(".localhost") ||
        (family && LOCAL_ADDRESSES.check(ip, family === 6 ? "ipv6" : "ipv4"))) return false;
  } catch {
    return false;
  }
  try {
    const entry = {
      name: SERVICE,
      health_url: healthUrl,
      pid_file: pidFile,
      registered_by: SERVICE,
      registered_at: new Date().toISOString(),
    };
    atomicWriteJson(join(sharedHome(), "registry"), `${SERVICE}.json`, entry);
    return true;
  } catch (e) {
    process.stderr.write(`[skgateway:integration] register failed: ${e.message}\n`);
    return false;
  }
}
