/**
 * focused-provider-configured.test.mjs: which instances can serve a focused
 * sk-<provider>-<bucket> id. Shapes are taken from the live nor and chi
 * configs (2026-12-09): nor has no zai/kimi/codex/deepseek backend at all,
 * chi names its Kimi backends kimi-for-coding and kimi-k3.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { focusedProviderConfigured, parseBucketId } from "../src/policy/buckets.mjs";

const addr = (id) => parseBucketId(id);

test("generic buckets never depend on a provider backend", () => {
  assert.equal(focusedProviderConfigured({ backends: {} }, addr("sk-l")), true);
  assert.equal(focusedProviderConfigured({ backends: {} }, addr("sk-m-internal")), true);
});

test("nor shape: no provider backends, every focused id is unconfigured", () => {
  const nor = { backends: { nvidia: {}, openrouter: { discovery: "free" }, anthropic: {}, "chiap08-qwen4": {} } };
  for (const id of ["sk-zai-s", "sk-glm-m", "sk-kimi-l", "sk-codex-s", "sk-deepseek-m", "sk-cursor-l"]) {
    assert.equal(focusedProviderConfigured(nor, addr(id)), false, id);
  }
});

test("chi shape: id, discovery and kimi-* backends all count; disabled ones do not", () => {
  const chi = { backends: {
    codex: {}, zai: { discovery: "zai" }, deepseek: {},
    "kimi-for-coding": { enabled: false }, "kimi-k3": { enabled: false },
  } };
  assert.equal(focusedProviderConfigured(chi, addr("sk-codex-m")), true);
  assert.equal(focusedProviderConfigured(chi, addr("sk-glm-l")), true, "glm folds into zai");
  assert.equal(focusedProviderConfigured(chi, addr("sk-deepseek-s")), true);
  assert.equal(focusedProviderConfigured(chi, addr("sk-kimi-l")), false, "both kimi backends disabled");
  chi.backends["kimi-for-coding"].enabled = true;
  assert.equal(focusedProviderConfigured(chi, addr("sk-kimi-l")), true, "kimi-for-coding is a kimi backend");
});

test("a backend may name its provider through discovery or provider", () => {
  assert.equal(focusedProviderConfigured({ backends: { "glm-coding": { discovery: "zai" } } }, addr("sk-zai-m")), true);
  assert.equal(focusedProviderConfigured({ backends: { gpt: { provider: "codex" } } }, addr("sk-codex-s")), true);
});

test("a catalog row attributed to the provider counts; noroc's backend-named rows do not", () => {
  const rows = [{ provider: "zai" }, { provider: "deepseek" }];
  assert.equal(focusedProviderConfigured({ backends: { zaiBackend: {} } }, addr("sk-glm-m"), rows), true);
  assert.equal(focusedProviderConfigured({ backends: {} }, addr("sk-kimi-m"), rows), false);
  const nor = [{ provider: "openrouter" }, { provider: "nvidia" }, { provider: "chiap08-qwen4" }];
  for (const id of ["sk-zai-l", "sk-glm-s", "sk-kimi-m", "sk-codex-l", "sk-deepseek-m"]) {
    assert.equal(focusedProviderConfigured({ backends: { nvidia: {}, openrouter: {} } }, addr(id), nor), false, id);
  }
});
