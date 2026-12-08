/**
 * instance-model-cards.test.mjs: per-instance `model_cards:` layered over the
 * committed card overlay (config/model-cards.overrides.yaml).
 *
 * Why: a local model served under an instance-specific id has no card in the
 * shared file, so its size_class is unknown and it fails every bucket floor
 * above S. The instance config can now curate it without naming it publicly.
 *
 * Run with: node --test tests/instance-model-cards.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

import {
  loadCardOverrides,
  mergeCardOverrides,
  applyCardOverlay,
  instanceModelCards,
  CARD_OVERRIDES_PATH,
} from '../src/discovery.mjs';
import { meetsClassFloor } from '../src/policy/buckets.mjs';
import { loadConfig, getConfig } from '../src/config.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = mkdtempSync(join(tmpdir(), 'skgw-instance-cards-'));

test('mergeCardOverrides layers instance fields per id and per field', () => {
  const base = { a: { context_length: 1000, size_class: 'M', notes: 'shared' } };
  const merged = mergeCardOverrides(base, {
    a: { size_class: 'L' },
    b: { size_class: 'L', context_length: 262144 },
    bad: 'not-a-card',
  });
  assert.deepEqual(merged.a, { context_length: 1000, size_class: 'L', notes: 'shared' });
  assert.deepEqual(merged.b, { size_class: 'L', context_length: 262144 });
  assert.equal(merged.bad, undefined);
  assert.equal(base.a.size_class, 'M', 'base is not mutated');
});

test('loadCardOverrides on another path ignores instance cards unless passed', () => {
  const p = join(DIR, 'other.yaml');
  writeFileSync(p, 'overrides:\n  x: { size_class: S }\n');
  assert.deepEqual(loadCardOverrides(p), { x: { size_class: 'S' } });
  assert.deepEqual(
    loadCardOverrides(p, { instanceCards: { x: { size_class: 'L' }, y: { size_class: 'M' } } }),
    { x: { size_class: 'L' }, y: { size_class: 'M' } },
  );
});

test('an instance card lets a card-less local model clear an L floor', () => {
  const entry = { id: 'local-model-x', provider: 'local-x', free: true };
  assert.equal(meetsClassFloor(entry, 'L').ok, false, 'unknown size fails L');
  const overrides = loadCardOverrides(join(DIR, 'missing.yaml'), {
    instanceCards: { 'local-model-x': { size_class: 'L', tier: 'local' } },
  });
  const carded = applyCardOverlay(entry, overrides);
  const floor = meetsClassFloor(carded, 'L');
  assert.equal(floor.ok, true);
  assert.equal(floor.modelClass, 'L');
});

function writeConfig(name, modelCards) {
  const cfg = yaml.load(readFileSync(resolve(REPO_ROOT, 'config', 'skgateway.yaml'), 'utf8'));
  if (modelCards !== undefined) cfg.model_cards = modelCards;
  const p = join(DIR, name);
  writeFileSync(p, yaml.dump(cfg));
  return p;
}

test('config: valid model_cards load and reach the default overlay', async () => {
  await loadConfig({ configPath: writeConfig('ok.yaml', { 'local-model-x': { size_class: 'L' } }), silent: true });
  assert.deepEqual(getConfig().model_cards, { 'local-model-x': { size_class: 'L' } });
  assert.deepEqual(instanceModelCards(), { 'local-model-x': { size_class: 'L' } });
  const overrides = loadCardOverrides(CARD_OVERRIDES_PATH);
  assert.equal(overrides['local-model-x'].size_class, 'L');
  assert.ok(overrides['deepseek-ai/deepseek-v4-pro'], 'committed cards are still there');
});

test('config: a bad size_class or a non-object card is rejected', async () => {
  await assert.rejects(
    loadConfig({ configPath: writeConfig('bad-class.yaml', { m: { size_class: 'huge' } }), silent: true }),
    /model_cards\.m\.size_class must be one of S, M, L, XL/,
  );
  await assert.rejects(
    loadConfig({ configPath: writeConfig('bad-card.yaml', { m: 'L' }), silent: true }),
    /model_cards must map model ids to card objects/,
  );
});
