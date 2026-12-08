#!/usr/bin/env node
// Read-only companion to check-report.mjs: v3 package identity, not report acceptance.
import { readFileSync, realpathSync, statSync, lstatSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inspectSchema, validateSchema } from './schema-validation.mjs';

const failures = [], diagrams = [], interactiveDiagrams = [], packagedReceipts = [];
const base = process.cwd();
const fail = (category, detail) => failures.push({ category, detail });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalPath = file => { const real = realpathSync(file); return process.platform === 'win32' ? real.toLowerCase() : real; };
const inside = (root, path) => { const r = relative(root, path); return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`)); };
function bytes(path, category) {
  try { if (!statSync(path).isFile()) throw Error('not a regular file'); return readFileSync(path); }
  catch (e) { fail(category, `${path}: ${e.message}`); return null; }
}
function json(path, category) {
  const data = bytes(path, category); if (data === null) return null;
  try { const value = JSON.parse(data.toString('utf8')); if (!object(value)) throw Error('expected JSON object'); return value; }
  catch (e) { fail(category, `${path}: ${e.message}`); return null; }
}
function binding(receipt, expected, path, category) {
  // Native finalize receipts embed stage receipts; their recorded hashes must agree too.
  function visit(value, location = '$') {
    if (!value || typeof value !== 'object') return;
    for (const key of ['specification', 'artifact']) if (object(value[key]) && 'sha256' in value[key] && value[key].sha256 !== expected[key]) {
      fail(category, `${path} ${location}.${key}.sha256: expected ${expected[key]}, got ${String(value[key].sha256)}`);
    }
    for (const [key, child] of Object.entries(value)) if (child && typeof child === 'object') visit(child, `${location}.${key}`);
  }
  if (receipt.specification?.sha256 !== expected.specification || receipt.artifact?.sha256 !== expected.artifact) {
    fail(category, `${path}: top-level specification/artifact must bind current diagram ${expected.id}`);
  }
  visit(receipt);
}
function walk(root, directory) {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (e) { fail('package-scan', `${directory}: ${e.message}`); return; }
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) { fail('package-symlink', path); continue; }
    if (entry.isDirectory()) walk(root, path);
    else if (/\.finalize(?:-summary)?\.json$/i.test(entry.name)) checkPackaged(path);
  }
}
function checkPackaged(path) {
  const receipt = json(path, 'package-receipt-json');
  if (!receipt) return;
  const stem = basename(path).replace(/\.finalize(?:-summary)?\.json$/i, '');
  // Receipt filenames and native paths are independent locators. Ambiguity fails closed.
  const named = diagrams.filter(d => [basename(d.specPath).replace(/\.json$/i, ''), basename(d.htmlPath).replace(/\.html?$/i, ''), d.id].includes(stem));
  const located = diagrams.filter(d => (typeof receipt.specification?.path === 'string' && resolve(base, receipt.specification.path) === d.specPath) || (typeof receipt.artifact?.path === 'string' && resolve(base, receipt.artifact.path) === d.htmlPath));
  const candidates = [...new Set([...named, ...located])];
  const record = { path, sha256: hash(readFileSync(path)), diagramId: candidates.length === 1 ? candidates[0].id : null };
  packagedReceipts.push(record);
  if (candidates.length !== 1) { fail('package-receipt-unbound', `${path}: requires one declared current diagram, found ${candidates.length}`); return; }
  const expected = candidates[0];
  if (receipt.command !== 'finalize' || receipt.status !== 'pass' || receipt.ok === false) fail('package-receipt-status', path);
  binding(receipt, expected, path, 'package-receipt-identity');
}

let cfg, packageRoot = null, configSha256 = null;
try {
  if (process.argv.length !== 3) throw Error('usage: node check-package.mjs <v3-check.json>');
  const data = readFileSync(resolve(base, process.argv[2])); configSha256 = hash(data); cfg = JSON.parse(data.toString('utf8'));
  const schema = JSON.parse(readFileSync(new URL('../schemas/check-v3.schema.json', import.meta.url), 'utf8'));
  inspectSchema(schema);
  const errors = validateSchema(schema, cfg);
  if (errors.length) { for (const error of errors) fail('schema-input', error); }
  else {
    const report = resolve(base, cfg.report), reportBytes = bytes(report, 'report-file');
    if (reportBytes && hash(reportBytes) !== cfg.reportSha256) fail('report-identity', report);
    try { packageRoot = realpathSync(dirname(report)); } catch (e) { fail('package-root', e.message); }
    const ids = new Set(), assetKeys = new Set();
    if (reportBytes) { try { assetKeys.add(canonicalPath(report)); } catch {} }
    const interactiveList = cfg.interactiveDiagrams ?? [];
    if (cfg.allowNoDiagrams !== true && cfg.diagrams.length + interactiveList.length === 0) fail('diagram-missing', 'no diagrams declared');
    for (const d of cfg.diagrams) {
      if (ids.has(d.id)) fail('diagram-ambiguous', `duplicate id ${d.id}`); ids.add(d.id);
      const expected = { id: d.id, specPath: resolve(base, d.spec), htmlPath: resolve(base, d.html) };
      for (const [key, path] of [['specification', expected.specPath], ['artifact', expected.htmlPath]]) {
        const data = bytes(path, 'diagram-file'); expected[key] = data === null ? null : hash(data);
        try {
          const realPath = realpathSync(path);
          if (!packageRoot || !inside(packageRoot, realPath)) fail('diagram-outside-package', path);
          const ck = canonicalPath(path);
          if (assetKeys.has(ck)) fail('diagram-ambiguous', `shared asset ${path}`);
          assetKeys.add(ck);
        } catch (e) { fail('diagram-file', `${path}: ${e.message}`); }
      }
      json(expected.specPath, 'diagram-spec-json'); diagrams.push(expected);
      const receipts = Object.fromEntries(['delivery','finalize','browser','visual'].map(key => [key, json(resolve(base, d[key]), 'current-receipt-json')]));
      for (const key of ['delivery','finalize']) if (receipts[key]) {
        const r = receipts[key], path = resolve(base, d[key]);
        if (!['pass','current'].includes(r.status) || r.ok === false) fail('current-receipt-status', path);
        binding(r, expected, path, 'current-receipt-identity');
      }
      if (receipts.finalize) for (const stage of ['validate','deliver','check','browser-check']) {
        const r = receipts.finalize.stages?.[stage];
        if (r?.status !== 'pass' || r.exitCode !== 0 || r.ok === false || r.receipt?.ok === false) fail('current-finalize-stage', `${d.id}: ${stage}`);
      }
      for (const key of ['browser','visual']) if (receipts[key]) {
        const r = receipts[key];
        if (r.status !== 'pass' || r.ok === false || r.provenance !== 'current' || r.artifact?.sha256 !== expected.artifact || !receipts.delivery?.receiptId || r.deliveryReceiptId !== receipts.delivery.receiptId) fail('current-receipt-identity', `${d.id}: ${key}`);
      }
    }
    for (const d of interactiveList) {
      if (ids.has(d.id)) fail('interactive-diagram-ambiguous', `duplicate id ${d.id}`); ids.add(d.id);
      const htmlPath = resolve(base, d.html);
      let lst = null;
      try { lst = lstatSync(htmlPath); } catch (e) { fail('interactive-diagram-file', `${htmlPath}: ${e.message}`); continue; }
      if (lst.isSymbolicLink()) { fail('interactive-diagram-path', `symlink ${htmlPath}`); continue; }
      const data = bytes(htmlPath, 'interactive-diagram-file');
      const actualSha = data === null ? null : hash(data);
      if (actualSha && actualSha !== d.sha256) fail('interactive-diagram-identity', `${d.id}: expected ${d.sha256}, got ${actualSha}`);
      try {
        const realPath = realpathSync(htmlPath);
        if (!packageRoot || !inside(packageRoot, realPath)) fail('interactive-diagram-path', htmlPath);
        const ck = canonicalPath(htmlPath);
        if (assetKeys.has(ck)) fail('interactive-diagram-ambiguous', `shared asset ${htmlPath}`);
        assetKeys.add(ck);
      } catch (e) { fail('interactive-diagram-file', `${htmlPath}: ${e.message}`); }
      interactiveDiagrams.push({ id: d.id, htmlPath, sha256: actualSha });
    }
    if (packageRoot) walk(packageRoot, packageRoot);
  }
} catch (e) { fail('checker-input', e.message); }
console.log(JSON.stringify({ contractVersion: cfg?.contractVersion ?? null, status: failures.length ? 'FAIL' : 'PASS', scope: 'read-only package and declared receipt identity only', cwd: base, packageRoot, configSha256, checkerSha256: hash(readFileSync(fileURLToPath(import.meta.url))), diagrams, interactiveDiagrams, packagedReceipts, failures, limitations: ['Does not run check-report.mjs or verify source citations, semantic accuracy, coverage, readability, visual inspection or native tool authenticity.', 'Package means the report directory and its descendants; symlinks fail closed. Current diagram spec and HTML must be in that package.', 'Process receipts may be outside the reading package. No packaged finalize receipt is required; each one present must map unambiguously to one declared diagram.', 'Native receipt paths are locators; current spec and HTML bytes and every recorded nested identity are checked. The checker does not require portable receipts to retain their original absolute location.', 'No source, product, browser, network, indexing or installation operations are performed.'] }, null, 2));
process.exitCode = failures.length ? 1 : 0;
