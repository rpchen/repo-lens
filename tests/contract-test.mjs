#!/usr/bin/env node
/**
 * Cross-skill contract and repository hygiene test for repo-lens.
 * Verifies all five guarantees in CONTRACT.md without launching a browser (~1-2s).
 *
 * Exit codes:
 *   0 = all checks passed
 *   1 = one or more checks failed
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_DIAGRAM_DIR = resolve(ROOT, 'skills', 'live-diagram');
const RPR_DIR = resolve(ROOT, 'skills', 'repo-product-research');
const LIVE_DIAGRAM_CLI = resolve(LIVE_DIAGRAM_DIR, 'scripts', 'cli.mjs');
const RPR_BROWSER_CHECK = resolve(RPR_DIR, 'scripts', 'check-report-browser.mjs');

const EXPECTED_TYPES = ['flow', 'class', 'lifecycle', 'sequence', 'scenario'];
const EXPECTED_POSTMESSAGE_TYPES = [
  'rpr-diagram-ready',
  'rpr-diagram-resize',
  'rpr-theme-change',
  'rpr-view-change',
];
const TEXT_EXTENSIONS = new Set([
  '.md', '.json', '.mjs', '.js', '.ts', '.py', '.ps1', '.sh',
  '.html', '.htm', '.css', '.yml', '.yaml', '.txt',
]);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const results = [];

async function runCase(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
    console.error(`FAIL  ${name}\n      ${err?.message ?? String(err)}`);
  }
}

function isValidSemVer2(v) {
  if (typeof v !== 'string') return false;
  const m = SEMVER_RE.exec(v);
  if (!m) return false;
  if (m[4]?.split('.').some(id => /^0\d+$/.test(id))) return false;
  return true;
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === '.git' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      out.push({ path: full, symlink: true });
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(full, out);
    } else if (st.isFile()) {
      out.push({ path: full, symlink: false });
    }
  }
  return out;
}

function readSkillFrontmatter(skillMdPath) {
  const text = readFileSync(skillMdPath, 'utf8');
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  assert.ok(m, `Missing YAML frontmatter in ${relative(ROOT, skillMdPath)}`);
  const name = /^\s*name:\s*["']?([^"'\n]+)["']?\s*$/m.exec(m[1]);
  const desc = /^\s*description:\s*(.+)$/m.exec(m[1]);
  assert.ok(name, `Missing name field in ${relative(ROOT, skillMdPath)}`);
  assert.ok(desc && desc[1].trim().length > 0, `Missing description field in ${relative(ROOT, skillMdPath)}`);
  return { name: name[1].trim(), description: desc[1].trim() };
}

// 1. CLI Version Handshake & Type Registry
await runCase('1.1 live-diagram cli --version / -v / version schema, types & CONTRACT.md parity', () => {
  const ldMeta = readSkillFrontmatter(resolve(LIVE_DIAGRAM_DIR, 'SKILL.md'));
  const rprMeta = readSkillFrontmatter(resolve(RPR_DIR, 'SKILL.md'));
  assert.equal(ldMeta.name, 'live-diagram');
  assert.equal(rprMeta.name, 'repo-product-research');

  const contractDoc = readFileSync(resolve(ROOT, 'CONTRACT.md'), 'utf8');
  const docContractVer = /`contractVersion:\s*([^`]+)`/.exec(contractDoc);
  assert.ok(docContractVer, 'Missing `contractVersion: ...` declaration in CONTRACT.md');

  const typesRun = spawnSync(process.execPath, [LIVE_DIAGRAM_CLI, 'types'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(typesRun.status, 0, `cli.mjs types failed: ${typesRun.stderr}`);
  const typesPayload = JSON.parse(typesRun.stdout);
  const registryTypes = Array.isArray(typesPayload)
    ? typesPayload
    : Array.isArray(typesPayload.types)
      ? typesPayload.types.map(t => (typeof t === 'string' ? t : t.type ?? t.name))
      : Object.keys(typesPayload.types ?? typesPayload);

  for (const flag of ['--version', '-v', 'version']) {
    const res = spawnSync(process.execPath, [LIVE_DIAGRAM_CLI, flag], { encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, `cli.mjs ${flag} exited ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'OK');
    assert.equal(payload.skill, 'live-diagram');
    assert.ok(isValidSemVer2(payload.version), `Invalid skill version: ${payload.version}`);
    assert.ok(isValidSemVer2(payload.contractVersion), `Invalid contractVersion: ${payload.contractVersion}`);
    assert.equal(payload.contractVersion.split('.')[0], '1', `Expected major 1 contractVersion, got ${payload.contractVersion}`);
    assert.equal(payload.contractVersion, docContractVer[1].trim(), `cli.mjs contractVersion != CONTRACT.md (${docContractVer[1].trim()})`);
    assert.deepEqual(payload.types, EXPECTED_TYPES);
    assert.deepEqual(payload.types, registryTypes);
  }

  const extraArg = spawnSync(process.execPath, [LIVE_DIAGRAM_CLI, '--version', 'extra'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(extraArg.status, 2, `Expected exit 2 for extra --version arg, got ${extraArg.status}`);
});

await runCase('1.2 check-report-browser rejects incompatible live-diagram contractVersion (fail-closed)', () => {
  const reportDemo = resolve(ROOT, 'docs', 'gallery', 'report-demo.html');
  assert.ok(existsSync(reportDemo), 'Missing docs/gallery/report-demo.html');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'repo-lens-contract-'));
  try {
    mkdirSync(join(tmpRoot, 'scripts', 'lib'), { recursive: true });
    writeFileSync(
      join(tmpRoot, 'scripts', 'cli.mjs'),
      'console.log(JSON.stringify({ status: "OK", skill: "live-diagram", version: "2.0.0", contractVersion: "2.0.0", types: ["flow"] }));\n',
      'utf8',
    );
    writeFileSync(join(tmpRoot, 'scripts', 'lib', 'cdp-browser.mjs'), 'export {};\n', 'utf8');

    const res = spawnSync(
      process.execPath,
      [RPR_BROWSER_CHECK, reportDemo, '--live-diagram', tmpRoot],
      { encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(res.status, 2, `Expected exit 2 on major 2 contract, got ${res.status} (stderr: ${res.stderr})`);
    const raw = (res.stdout || res.stderr || '').trim();
    const receipt = JSON.parse(raw);
    assert.equal(receipt.status, 'UNVERIFIED');
    assert.equal(receipt.reason, 'live-diagram-contract-incompatible');
    assert.deepEqual(receipt.violations, []);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 2. Stable Internal Module Exports & Shared Helper Parity
await runCase('2.1 cdp-browser.mjs exposes all 7 stable contract exports', async () => {
  const modUrl = pathToFileURL(resolve(LIVE_DIAGRAM_DIR, 'scripts', 'lib', 'cdp-browser.mjs')).href;
  const cdp = await import(modUrl);
  const expectedFunctions = [
    'discoverBrowser',
    'launchBrowser',
    'CdpSession',
    'terminateBrowserAndCleanProfile',
    'isSameFileIdentity',
    'writeReceiptSafe',
    'evalInBrowser',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof cdp[name], 'function', `Missing or non-function export "${name}" in cdp-browser.mjs`);
  }
});

await runCase('2.2 scripts/lib/is-main.mjs is byte-identical across both skills', () => {
  const a = readFileSync(resolve(LIVE_DIAGRAM_DIR, 'scripts', 'lib', 'is-main.mjs'));
  const b = readFileSync(resolve(RPR_DIR, 'scripts', 'lib', 'is-main.mjs'));
  assert.ok(a.equals(b), 'is-main.mjs drifted between live-diagram and repo-product-research');
});

// 3. Embedded Diagram postMessage Protocol (rpr-*)
await runCase('3.1 all 5 renderers and report-shell.html implement the rpr-* postMessage protocol', () => {
  const files = [
    ...EXPECTED_TYPES.map(t => resolve(LIVE_DIAGRAM_DIR, 'scripts', `render-${t}.mjs`)),
    resolve(RPR_DIR, 'assets', 'report-shell.html'),
    resolve(ROOT, 'docs', 'gallery', 'report-demo.html'),
  ];
  for (const file of files) {
    assert.ok(existsSync(file), `Missing protocol file: ${relative(ROOT, file)}`);
    const src = readFileSync(file, 'utf8');
    for (const msgType of EXPECTED_POSTMESSAGE_TYPES) {
      assert.ok(src.includes(msgType), `${relative(ROOT, file)} is missing protocol token "${msgType}"`);
    }
  }
});

// 4. Citation Contract (validPath parity + v3-strict round-trip)
await runCase('4.1 validPath parity & v3-strict citation round-trip across skills', async () => {
  const ldCite = await import(pathToFileURL(resolve(LIVE_DIAGRAM_DIR, 'scripts', 'lib', 'citation.mjs')).href);
  const rprCite = await import(pathToFileURL(resolve(RPR_DIR, 'scripts', 'citation-v3.mjs')).href);

  const pathSamples = [
    'src/index.ts',
    'apps/server/src/main.ts',
    'README.md',
    '',
    '/etc/passwd',
    'C:\\Users\\demo\\file.ts',
    'C:/Users/demo/file.ts',
    '../escape.ts',
    'a/./b.ts',
    'a//b.ts',
    'a\\b.ts',
  ];
  for (const sample of pathSamples) {
    assert.equal(
      ldCite.validPath(sample),
      rprCite.validPath(sample),
      `validPath mismatch for ${JSON.stringify(sample)}`,
    );
  }

  const source = {
    id: 'demo-repo',
    kind: 'git',
    revision: '0123456789abcdef0123456789abcdef01234567',
    repoWeb: 'https://github.com/example/demo-repo',
  };
  const built = rprCite.citation(source, 'src/core/engine.ts', 10, 24, '.');
  const normalized = ldCite.normalizeCitationEntry(built.html, 'contract-test', { mode: 'v3-strict' });
  assert.equal(normalized.kind, 'cite');
  assert.equal(normalized.html, built.html);
  assert.equal(normalized.href, built.attrs.href);
  assert.equal(normalized.label, built.label);

  assert.throws(
    () => ldCite.normalizeCitationEntry({ label: 'Docs', href: 'https://example.com' }, 'contract-test', { mode: 'v3-strict' }),
    /v3-strict/,
    'v3-strict mode must reject plain { label, href } links',
  );
});

// 5. Cross-Platform Hygiene, skillIdentity Invariance & Gallery Self-Containment
await runCase('5.1 zero symlinks, valid UTF-8 (no BOM), pure LF across managed, docs & test trees', () => {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  assert.ok(existsSync(resolve(ROOT, 'rules', 'agent-workflow.md')), 'Missing rules/agent-workflow.md');
  const roots = [
    LIVE_DIAGRAM_DIR,
    RPR_DIR,
    resolve(ROOT, 'rules'),
    resolve(ROOT, 'tests'),
    resolve(ROOT, 'docs'),
  ];
  const rootFiles = ['README.md', 'README.en.md', 'CONTRACT.md', 'CHANGELOG.md', 'LICENSE', '.gitattributes']
    .map(name => resolve(ROOT, name))
    .filter(p => existsSync(p));
  let checkedFiles = 0;

  const checkRegularFile = (filePath) => {
    const rel = relative(ROOT, filePath).replaceAll('\\', '/');
    const st = lstatSync(filePath);
    assert.equal(st.isSymbolicLink(), false, `Symlink forbidden: ${rel}`);
    checkedFiles += 1;

    const ext = extname(filePath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) && !['LICENSE', '.gitattributes'].includes(rel)) return;

    const buf = readFileSync(filePath);
    assert.ok(!(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `UTF-8 BOM forbidden: ${rel}`);
    assert.equal(buf.includes(0x0d), false, `CRLF (\\r) forbidden: ${rel}`);
    try {
      decoder.decode(buf);
    } catch {
      assert.fail(`Invalid UTF-8 bytes in: ${rel}`);
    }
  };

  for (const filePath of rootFiles) {
    checkRegularFile(filePath);
  }
  for (const dir of roots) {
    assert.ok(existsSync(dir), `Missing directory: ${relative(ROOT, dir)}`);
    for (const item of walkFiles(dir)) {
      const rel = relative(ROOT, item.path).replaceAll('\\', '/');
      assert.equal(item.symlink, false, `Symlink forbidden: ${rel}`);
      checkRegularFile(item.path);
    }
  }
  assert.ok(checkedFiles >= 60, `Expected >= 60 repository files checked, saw ${checkedFiles}`);
});

await runCase('5.2 bundled gallery diagrams and report demo exist and load zero external scripts/stylesheets', () => {
  const htmlFiles = [
    ...EXPECTED_TYPES.map(t => resolve(ROOT, 'docs', 'gallery', 'diagrams', `${t}.html`)),
    resolve(ROOT, 'docs', 'gallery', 'report-demo.html'),
    resolve(ROOT, 'docs', 'index.html'),
  ];
  for (const file of htmlFiles) {
    assert.ok(existsSync(file), `Missing gallery file: ${relative(ROOT, file)}`);
    const html = readFileSync(file, 'utf8');
    assert.equal(/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(html), false, `External script forbidden in ${relative(ROOT, file)}`);
    assert.equal(/<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i.test(html), false, `External stylesheet forbidden in ${relative(ROOT, file)}`);
  }
});

const failed = results.filter(r => !r.ok).length;
console.log(`\nCONTRACT TEST SUMMARY: TOTAL=${results.length} PASS=${results.length - failed} FAIL=${failed}`);
process.exit(failed === 0 ? 0 : 1);
