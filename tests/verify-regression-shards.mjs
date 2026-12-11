import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shardCount = 3;
const suites = [
  { id: 'live', results: 63, geometry: 68, script: '../skills/live-diagram/scripts/test-live-diagram.mjs' },
  { id: 'interactive', results: 240, geometry: 0, script: '../skills/repo-product-research/scripts/test-interactive-diagrams.mjs' },
];
const receiptDir = process.argv[2];
assert.ok(receiptDir, 'Usage: node tests/verify-regression-shards.mjs RECEIPT_DIRECTORY');

const artifactNames = suites.flatMap(({ id }) => Array.from({ length: shardCount }, (_, offset) => `regression-${id}-${offset + 1}`));
assert.deepEqual(readdirSync(receiptDir).sort(), artifactNames.sort(), 'Missing or unexpected regression artifacts');

const rows = [];
for (const suite of suites) {
  const script = fileURLToPath(new URL(suite.script, import.meta.url));
  const plan = JSON.parse(execFileSync(process.execPath, [script, '--plan-shards', String(shardCount)], { encoding: 'utf8' }));
  assert.equal(plan.shards.length, shardCount, `${suite.id}: wrong shard count`);
  const allGroups = [];
  const results = [];
  const geometry = [];
  for (const [offset, shard] of plan.shards.entries()) {
    const index = offset + 1;
    const name = `regression-${suite.id}-${index}`;
    const receipt = JSON.parse(readFileSync(join(receiptDir, name, 'receipt.json'), 'utf8'));
    assert.equal(shard.index, index, `${name}: wrong planned index`);
    assert.deepEqual(receipt.shard, { index, count: shardCount }, `${name}: wrong receipt identity`);
    const actual = receipt.schedule.map(row => row.name);
    assert.deepEqual(actual.toSorted(), shard.groups.toSorted(), `${name}: missing, duplicate, or unexpected groups`);
    assert.ok(receipt.total > 0 && receipt.total === receipt.passed && receipt.total === receipt.results.length,
      `${name}: empty or incomplete results`);
    assert.ok(receipt.results.every(row => row.passed === true), `${name}: failing assertions`);
    assert.ok(receipt.browserVersion, `${name}: missing browser version`);
    assert.equal(receipt.hostLifecycle?.stats?.restarts, 0, `${name}: browser host restarted`);
    assert.ok(receipt.hostLifecycle?.close?.exited && receipt.hostLifecycle.close.profileRemoved,
      `${name}: browser or profile remains`);
    const nested = receipt.geometryResults ?? [];
    assert.equal(Boolean(nested.length), actual.includes('T9'), `${name}: geometry receipt must accompany T9`);
    assert.equal(Boolean(receipt.geometrySchedule?.length), actual.includes('T9'), `${name}: geometry schedule must accompany T9`);
    assert.ok(nested.every(row => row.passed === true), `${name}: failing geometry assertions`);
    const timings = [...receipt.schedule.filter(row => !row.nested), ...(receipt.geometrySchedule ?? [])];
    for (const row of timings) {
      assert.ok(Number.isFinite(row.startedAt) && row.finishedAt >= row.startedAt, `${name}: incomplete schedule for ${row.name}`);
      if (row.serial) {
        assert.ok(!timings.some(other => other !== row && other.startedAt < row.finishedAt && row.startedAt < other.finishedAt),
          `${name}: serial overlap in ${row.name}`);
      }
    }
    allGroups.push(...actual);
    results.push(...receipt.results);
    geometry.push(...nested);
    rows.push(`| ${suite.id} ${index}/${shardCount} | ${actual.length} | ${receipt.total} | ${nested.length} | ${receipt.browserVersion} |`);
  }
  assert.deepEqual(allGroups.toSorted(), plan.groups.toSorted(), `${suite.id}: incomplete or duplicated suite coverage`);
  assert.equal(results.length, suite.results, `${suite.id}: assertion count changed`);
  assert.equal(geometry.length, suite.geometry, `${suite.id}: geometry assertion count changed`);
  for (const entries of [results, geometry]) {
    assert.equal(new Set(entries.map(row => row.name)).size, entries.length, `${suite.id}: duplicate assertion names`);
  }
}

const summary = [
  '### Browser regression coverage',
  '',
  '| Shard | Groups | Assertions | Nested geometry | Browser |',
  '| --- | --- | --- | --- | --- |',
  ...rows,
  '',
].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
