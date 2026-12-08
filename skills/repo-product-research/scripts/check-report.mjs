#!/usr/bin/env node
// Transitional entry point. Legacy engines are preserved without claiming new-contract conformance.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
const arg = args[0];
const extra = args.slice(1);
if (!arg || extra.length > 1 || (extra.length === 1 && extra[0] !== '--check-active-ids')) {
  console.error('usage: node check-report.mjs <config.json> [--check-active-ids]');
  process.exit(2);
}
let cfg;
try { cfg = JSON.parse(readFileSync(arg, 'utf8')); } catch (e) { console.error(`config: ${e.message}`); process.exit(2); }
if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || (cfg.contractVersion !== undefined && ![2, 3].includes(cfg.contractVersion))) { console.error('config: unsupported contractVersion or non-object'); process.exit(2); }
if (extra.includes('--check-active-ids') && cfg.contractVersion !== 3) {
  console.error('usage: --check-active-ids is supported for contractVersion 3 only');
  process.exit(2);
}
const engine = [2, 3].includes(cfg.contractVersion) ? 'check-v2.mjs' : 'legacy-check.mjs';
if (cfg.contractVersion === 2) console.error('HISTORICAL V2 ONLY: not v3 citation conformance');
if (cfg.contractVersion === undefined) console.error('LEGACY CONTRACT ONLY: normalized into the common checker; strict legacy mutations run, not v2 conformance');
const forwardArgs = [join(dirname(fileURLToPath(import.meta.url)), engine), arg, ...(cfg.contractVersion === 3 ? extra : [])];
const result = spawnSync(process.execPath, forwardArgs, { stdio: 'inherit', cwd: process.cwd() });
if (result.error) { console.error(result.error.message); process.exit(2); }
process.exit(result.status ?? 2);
