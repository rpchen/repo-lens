#!/usr/bin/env node
// Automated positive & negative (mutation) test suite for v3 interactiveDiagrams report checks
// and black-box external live-diagram CLI integration.
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync,
  symlinkSync, linkSync, unlinkSync, rmdirSync, readdirSync, existsSync, statSync,
} from 'node:fs';
import { resolve, dirname, relative, join, basename } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { createCaseRegistry, mapSeries, parseSuiteArgs, runProcessAsync } from './regression-suite.mjs';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { citation, inspect as inspectCitations } from './citation-v3.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const skillRoot = resolve(here, '..');
const checkReportScript = resolve(here, 'check-report.mjs');
const checkReportBrowserScript = resolve(here, 'check-report-browser.mjs');
const browserDiagnostics = [];
const checkPackageScript = resolve(here, 'check-package.mjs');
const checkV2Script = resolve(here, 'check-v2.mjs');
const citationScript = resolve(here, 'citation-v3.mjs');
const buildCfgScript = resolve(here, 'build-check-config.mjs');
const deliveryAuditScript = resolve(here, 'delivery-audit.py');
const reportShellPath = resolve(skillRoot, 'assets', 'report-shell.html');

function normalizeCliCandidate(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const p = resolve(rawPath);
  if (!existsSync(p)) return null;
  const st = statSync(p);
  if (st.isDirectory()) {
    const nested = resolve(p, 'scripts', 'cli.mjs');
    return existsSync(nested) && statSync(nested).isFile() ? nested : null;
  }
  return st.isFile() && basename(p) === 'cli.mjs' ? p : null;
}

const liveDiagramInstallHint = 'Install both skills via "npx skills add rpchen/repo-lens" or pass --live-diagram <path> / set LIVE_DIAGRAM_ROOT.';

function resolveLiveDiagramCli(overrideArg) {
  const candidates = [];
  if (overrideArg) {
    const resolved = normalizeCliCandidate(overrideArg);
    if (!resolved) {
      console.error(`--live-diagram path does not resolve to an existing cli.mjs: ${overrideArg}. ${liveDiagramInstallHint}`);
      process.exit(1);
    }
    return resolved;
  }
  if (process.env.LIVE_DIAGRAM_CLI) candidates.push(process.env.LIVE_DIAGRAM_CLI);
  if (process.env.LIVE_DIAGRAM_ROOT) candidates.push(process.env.LIVE_DIAGRAM_ROOT);
  candidates.push(resolve(skillRoot, '..', 'live-diagram', 'scripts', 'cli.mjs'));
  candidates.push(resolve(homedir(), '.agents', 'skills', 'live-diagram', 'scripts', 'cli.mjs'));
  for (const c of candidates) {
    const resolved = normalizeCliCandidate(c);
    if (resolved) return resolved;
  }
  console.error(`live-diagram CLI not found. Checked: ${candidates.join(', ')}. ${liveDiagramInstallHint}`);
  process.exit(1);
}

let options;
try {
  options = parseSuiteArgs(process.argv.slice(2), ['live-diagram']);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const liveDiagramCli = resolveLiveDiagramCli(options['live-diagram']);
const cdpBrowserPath = resolve(dirname(liveDiagramCli), 'lib', 'cdp-browser.mjs');
if (!existsSync(cdpBrowserPath)) {
  console.error(`live-diagram lib/cdp-browser.mjs not found alongside ${liveDiagramCli}. ${liveDiagramInstallHint}`);
  process.exit(1);
}
const { evalInBrowser: originalEval, withBrowser } = await import(pathToFileURL(cdpBrowserPath).href);
let suiteHost;
let hostLifecycle;
const evalInBrowser = (p, expr, o = {}) => originalEval(p, expr, { host: suiteHost, ...o });
if (typeof originalEval !== 'function') {
  console.error(`evalInBrowser export missing in ${cdpBrowserPath}`);
  process.exit(1);
}

async function runLiveDiagramCli(args, cwd = process.cwd()) {
  const res = await runProcessAsync(process.execPath, [liveDiagramCli, ...args], { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  let parsed = null;
  try { parsed = JSON.parse((res.stdout || '').trim()); } catch {}
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json: parsed };
}

async function renderViaLiveDiagram(type, specObj, outHtmlPath, specDir) {
  const specPath = resolve(specDir, `${specObj.diagramId || type}-${Date.now()}-${Math.random().toString(16).slice(2)}.spec.json`);
  writeFileSync(specPath, JSON.stringify(specObj, null, 2), 'utf8');
  return await runLiveDiagramCli(['render', type, specPath, outHtmlPath], specDir);
}

function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex'); }
function sha256Buf(b) { return createHash('sha256').update(b).digest('hex'); }

function makePng(width, height) {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdrLen = Buffer.alloc(4); ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; ihdrData[9] = 2;
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeValidPng(width, height, rgb = [59, 130, 246]) {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let b = 0; b < 8; b += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[rowOff + 1 + x * 3] = rgb[0];
      raw[rowOff + 1 + x * 3 + 1] = rgb[1];
      raw[rowOff + 1 + x * 3 + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function computeSkillIdentity(rootDir) {
  const files = [];
  const items = [];
  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = resolve(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        const rel = relative(rootDir, p).split('\\').join('/');
        const digest = sha256File(p);
        files.push({ path: p, sha256: digest });
        items.push(`${rel}\0${digest}\n`);
      }
    }
  }
  walk(rootDir);
  items.sort();
  return { name: 'repo-product-research', root: rootDir, packageSha256: sha256Buf(items.join('')), files };
}

async function runScriptAsync(script, cfgPath, cwd, extraArgs = []) {
  const res = await runProcessAsync(process.execPath, [script, cfgPath, ...extraArgs], { cwd, encoding: 'utf8' });
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: parsed };
}

async function runBrowserCheck(reportPath, extraArgs = [], cwd = workRoot, maxBuffer = 20 * 1024 * 1024) {
  const cliArgs = extraArgs.includes('--live-diagram') ? extraArgs : ['--live-diagram', liveDiagramCli, ...extraArgs];
  const started = Date.now();
  let env;
  if (process.env.LIVE_DIAGRAM_TRACE_FILE) {
    let parentContext;
    try { parentContext = JSON.parse(process.env.LIVE_DIAGRAM_TRACE_CTX ?? '{}'); } catch {}
    env = {
      ...process.env,
      LIVE_DIAGRAM_TRACE_CTX: JSON.stringify({ ...parentContext, case: basename(cwd) }),
    };
  }
  const res = await runProcessAsync(
    process.execPath, [checkReportBrowserScript, reportPath, ...cliArgs],
    { cwd, encoding: 'utf8', ...(env && { env }), ...(maxBuffer && { maxBuffer }) },
  );
  const finishedAt = Date.now();
  const elapsedMs = finishedAt - started;
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  let json = null;
  try { json = JSON.parse(stdout.trim()); } catch {}
  let diag;
  if ((res.status !== 0 && res.status !== 1) || json === null) {
    diag = {
      report: reportPath,
      cwd,
      args: extraArgs,
      pid: res.pid ?? null,
      elapsedMs,
      exit: res.status,
      signal: res.signal ?? null,
      reason: json?.reason ?? json?.unverifiedReason ?? null,
      detail: json?.detail ?? null,
      failedTargetAttachments: json?.telemetrySummary?.flatMap(t => t.failedTargetAttachments ?? []).length ?? null,
      stdoutParse: !stdout.trim() ? 'empty' : (json ? 'ok' : 'invalid'),
      ...(json ? {} : { stdoutTail: stdout.slice(-2000) }),
      stderrTail: stderr.slice(-4000),
    };
    browserDiagnostics.push(diag);
  }
  return { status: res.status, pid: res.pid, elapsedMs, stdout, stderr, json, diag };
}

async function makeZipArchive(zipPath, entries) {
  const py = `import sys, zipfile, json
p = sys.argv[1]
items = json.loads(sys.argv[2])
with zipfile.ZipFile(p, 'w') as zf:
    for name, content in items.items():
        zf.writestr(name, content)
`;
  const r = await runProcessAsync('python', ['-c', py, zipPath, JSON.stringify(entries)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`zip failed: ${r.stderr}`);
}

const workRoot = options.shardPlan ? null : mkdtempSync(join(tmpdir(), 'rpr-interactive-test-'));
let suiteReceipt;
let browserVersion;

const run = async host => {
  const cases = createCaseRegistry(workRoot);
  suiteHost = host;
  browserVersion = host?.browserVersion;
  // Version handshake exits before report validation or any browser launch.
  cases.add("version", async (results, workRoot) => {
    const missingReport = resolve(workRoot, 'missing-report.html');
    const missingRoot = resolve(workRoot, 'missing-live-diagram');
    const missingOut = resolve(workRoot, 'missing-live-diagram-receipt.json');
    const missing = await runBrowserCheck(missingReport, [
      '--live-diagram', missingRoot, '--out', missingOut,
    ], workRoot, null);
    let missingOnDisk = null;
    try { missingOnDisk = JSON.parse(readFileSync(missingOut, 'utf8')); } catch {}
    const missingDetail = missing.json?.detail ?? '';
    results.push({
      name: 'Version handshake: missing dependency reports install and path overrides',
      kind: 'negative',
      passed: missing.status === 2 && missing.json?.status === 'UNVERIFIED'
        && missing.json?.reason === 'live-diagram-cdp-missing'
        && missingDetail.includes('npx skills add rpchen/repo-lens')
        && missingDetail.includes('--live-diagram <path>')
        && missingDetail.includes('LIVE_DIAGRAM_ROOT')
        && missingOnDisk?.status === missing.json?.status && missingOnDisk?.reason === missing.json?.reason,
      detail: { exit: missing.status, receipt: missing.json, onDisk: missingOnDisk, ...(missing.diag && { diag: missing.diag }) },
    });

    const baseReply = { status: 'OK', skill: 'live-diagram', contractVersion: '1.0.0' };
    const reply = value => `console.log(${JSON.stringify(JSON.stringify(value))});`;
    const versionReply = contractVersion => reply({ ...baseReply, contractVersion });
    const cases = [
      { name: 'old CLI exits 2', code: 'process.exitCode = 2;', diagnostic: 'exited with code 2', writeReceipt: true },
      { name: 'invalid JSON', code: 'console.log("not JSON");' },
      { name: 'null JSON', code: reply(null) },
      { name: 'array JSON', code: reply([baseReply]) },
      { name: 'wrong status', code: reply({ ...baseReply, status: 'FAIL' }) },
      { name: 'wrong skill', code: reply({ ...baseReply, skill: 'other-skill' }) },
      { name: 'other major', code: versionReply('2.0.0') },
      { name: 'leading zero in minor', code: versionReply('1.02.0') },
      { name: 'pre-release below minimum', code: versionReply('1.0.0-alpha') },
      { name: 'invalid version string', code: versionReply('next') },
      { name: 'non-string version', code: versionReply(1) },
      { name: 'leading zero in numeric pre-release', code: versionReply('1.2.0-alpha.01') },
      { name: 'empty build identifier', code: versionReply('1.2.0+build..7') },
      { name: 'timeout even with valid stdout', code: `${reply(baseReply)} setTimeout(() => {}, 10000);`, diagnostic: 'timed out after 5000 ms' },
      { name: 'minimum stable version', code: reply(baseReply), compatible: true },
      { name: 'minimum with build metadata', code: versionReply('1.0.0+001'), compatible: true },
      { name: 'newer compatible version', code: versionReply('1.2.0'), compatible: true },
      { name: 'pre-release above minimum', code: versionReply('1.0.1-rc.0'), compatible: true },
      { name: 'compatible build with extra fields', code: reply({ ...baseReply, contractVersion: '1.2.0+build.7', extra: true }), compatible: true },
    ];
    const cdpStub = `export * from ${JSON.stringify(pathToFileURL(cdpBrowserPath).href)};\n`;
    for (const [index, sample] of cases.entries()) {
      const stubRoot = resolve(workRoot, `live-diagram-contract-${index}`);
      const scripts = resolve(stubRoot, 'scripts');
      const stubCli = resolve(scripts, 'cli.mjs');
      mkdirSync(resolve(scripts, 'lib'), { recursive: true });
      writeFileSync(resolve(scripts, 'lib', 'cdp-browser.mjs'), cdpStub, 'utf8');
      writeFileSync(stubCli, `if (process.argv.length !== 3 || process.argv[2] !== '--version') process.exit(3);\n${sample.code}\n`, 'utf8');
      const out = resolve(stubRoot, 'receipt.json');
      const result = await runBrowserCheck(missingReport, [
        '--live-diagram', stubCli,
        ...(sample.writeReceipt ? ['--out', out] : []),
      ], workRoot, null);
      const expectedReason = sample.compatible ? 'report-not-found' : 'live-diagram-contract-incompatible';
      let onDisk = null;
      if (sample.writeReceipt) {
        try { onDisk = JSON.parse(readFileSync(out, 'utf8')); } catch {}
      }
      results.push({
        name: `Version handshake: ${sample.name}`,
        kind: sample.compatible ? 'positive' : 'negative',
        passed: result.status === 2 && result.json?.status === 'UNVERIFIED' && result.json?.reason === expectedReason
          && Array.isArray(result.json.violations) && result.json.violations.length === 0
          && (sample.compatible || result.json.detail?.includes('npx skills add rpchen/repo-lens'))
          && (!sample.diagnostic || result.json.detail?.includes(sample.diagnostic))
          && (!sample.writeReceipt || (onDisk?.status === result.json.status && onDisk?.reason === result.json.reason)),
        detail: { exit: result.status, receipt: result.json, ...(sample.writeReceipt ? { onDisk } : {}), ...(result.diag && { diag: result.diag }) },
      });
    }
  });

  let gitRoot, gitEnv, gitRev, gitSource, archRoot, archSource, skillId;
  if (!options.shardPlan) {
    // 1. Create tiny git repo source
    gitRoot = resolve(workRoot, 'repo-git');
    mkdirSync(resolve(gitRoot, 'src'), { recursive: true });
    writeFileSync(resolve(gitRoot, 'src/app.ts'), 'export function start() {\n  return runStep(1);\n}\nexport function runStep(n: number) {\n  return n + 1;\n}\n', 'utf8');
    gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'init']]) {
      const r = await runProcessAsync('git', ['-C', gitRoot, ...args], { env: gitEnv, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    }
    gitRev = (await runProcessAsync('git', ['-C', gitRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).stdout.trim();
    gitSource = { id: 'demo', kind: 'git', root: gitRoot, revision: gitRev, origin: 'https://example.com/org/demo.git', repoWeb: 'https://example.com/org/demo' };

    // 2. Create outside-package fixed archive source
    archRoot = resolve(workRoot, 'archive-extracted');
    mkdirSync(resolve(archRoot, 'pkg'), { recursive: true });
    const archFileContent = 'line1\nline2\nline3\nline4\n';
    writeFileSync(resolve(archRoot, 'pkg/worker.js'), archFileContent, 'utf8');
    const archZip = resolve(workRoot, 'demo-1.0.0.zip');
    await makeZipArchive(archZip, { 'pkg/worker.js': archFileContent });
    archSource = { id: 'arch', kind: 'archive', archive: archZip, root: archRoot, version: '1.0.0', sha256: sha256File(archZip) };

    skillId = computeSkillIdentity(skillRoot);
  }

  // Helper to build a clean isolated fixture case
  let caseCounter = 0;
  function buildFixture(opts = {}) {
    caseCounter += 1;
    const caseDir = resolve(workRoot, `case-${caseCounter}`);
    const pkgDir = resolve(caseDir, 'pkg');
    const diagDir = resolve(pkgDir, 'diagrams');
    const receiptsDir = resolve(caseDir, 'receipts');
    mkdirSync(diagDir, { recursive: true });
    mkdirSync(receiptsDir, { recursive: true });

    const reportPath = resolve(pkgDir, 'report.html');
    const interactivePath = resolve(diagDir, 'core-flow.html');

    // Optional Archify fixture
    let archifyEntry = null;
    let archifyLinksHtml = '';
    if (opts.withArchify !== false) {
      const specPath = resolve(diagDir, 'a1.json');
      const aHtmlPath = resolve(diagDir, 'a1.html');
      const previewLight = resolve(diagDir, 'a1-light.png');
      const previewDark = resolve(diagDir, 'a1-dark.png');
      const specObj = {
        diagram_type: 'architecture',
        meta: { quality_profile: 'showcase', repository: { url: gitSource.origin, revision: gitSource.revision } },
        components: [{ id: 'c1', label: 'App', sources: [{ path: 'src/app.ts', line: 1, end_line: 3 }] }],
      };
      writeFileSync(specPath, JSON.stringify(specObj, null, 2), 'utf8');
      writeFileSync(aHtmlPath, '<!doctype html><html><body><h1>Archify</h1></body></html>', 'utf8');
      const p1440L = makePng(1440, 900), p1440D = makePng(1440, 900);
      const p2048L = makePng(2048, 1320), p2048D = makePng(2048, 1320);
      writeFileSync(resolve(receiptsDir, 'a1-1440-light.png'), p1440L);
      writeFileSync(resolve(receiptsDir, 'a1-1440-dark.png'), p1440D);
      writeFileSync(resolve(receiptsDir, 'a1-2048-light.png'), p2048L);
      writeFileSync(resolve(receiptsDir, 'a1-2048-dark.png'), p2048D);
      writeFileSync(previewLight, p1440L);
      writeFileSync(previewDark, p1440D);
      const specSha = sha256File(specPath), aHtmlSha = sha256File(aHtmlPath);
      const delPath = resolve(receiptsDir, 'a1.delivery.json');
      const finPath = resolve(receiptsDir, 'a1.finalize.json');
      const bcPath = resolve(receiptsDir, 'a1.browser.json');
      const vcPath = resolve(receiptsDir, 'a1.visual.json');
      writeFileSync(delPath, JSON.stringify({ status: 'pass', ok: true, receiptId: 'rcpt-1', specification: { sha256: specSha }, artifact: { sha256: aHtmlSha } }), 'utf8');
      writeFileSync(finPath, JSON.stringify({
        command: 'finalize', status: 'pass', ok: true,
        specification: { sha256: specSha }, artifact: { sha256: aHtmlSha },
        stages: {
          validate: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
          deliver: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
          check: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
          'browser-check': { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
        },
      }), 'utf8');
      writeFileSync(bcPath, JSON.stringify({ status: 'pass', ok: true, provenance: 'current', deliveryReceiptId: 'rcpt-1', artifact: { sha256: aHtmlSha } }), 'utf8');
      writeFileSync(vcPath, JSON.stringify({
        status: 'pass', ok: true, provenance: 'current', deliveryReceiptId: 'rcpt-1', artifact: { sha256: aHtmlSha },
        captures: {
          screenshots: [
            { width: 1440, height: 900, theme: 'light', file: 'a1-1440-light.png' },
            { width: 1440, height: 900, theme: 'dark', file: 'a1-1440-dark.png' },
            { width: 2048, height: 1320, theme: 'light', file: 'a1-2048-light.png' },
            { width: 2048, height: 1320, theme: 'dark', file: 'a1-2048-dark.png' },
          ],
        },
        sidecars: {
          files: [
            { file: 'a1-1440-light.png', sha256: sha256Buf(p1440L) },
            { file: 'a1-1440-dark.png', sha256: sha256Buf(p1440D) },
            { file: 'a1-2048-light.png', sha256: sha256Buf(p2048L) },
            { file: 'a1-2048-dark.png', sha256: sha256Buf(p2048D) },
          ],
        },
      }), 'utf8');
      archifyEntry = {
        id: opts.archifyId ?? 'a1',
        spec: specPath, html: aHtmlPath, delivery: delPath, finalize: finPath, browser: bcPath, visual: vcPath,
        sourceId: 'demo', previews: { light: previewLight, dark: previewDark },
      };
      archifyLinksHtml = `<figure><img src="diagrams/a1-light.png" data-light="diagrams/a1-light.png" data-dark="diagrams/a1-dark.png"><a href="diagrams/a1.html">view</a><a href="diagrams/a1.json">spec</a></figure>`;
    }

    // Build interactive diagram HTML
    let interactiveEntries = undefined;
    let interactiveEmbedHtml = '';
    if (opts.withInteractive) {
      const node1Cite = opts.useArchiveInChild
        ? citation(archSource, 'pkg/worker.js', 1, 3, diagDir, caseDir).html
        : citation(gitSource, 'src/app.ts', 1, 3, diagDir, caseDir).html;
      const node2Cite = citation(gitSource, 'src/app.ts', 4, 6, diagDir, caseDir).html;

      let childHtml = opts.customChildHtml ?? `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Core Flow</title>${opts.childHeadExtra ?? ''}<style>.box{color:black;}${opts.childCssExtra ?? ''}</style></head>
<body>
  <div class="diagram-shell">
    <svg viewBox="0 0 400 120">
      <g class="node" data-node-id="n1" role="button" tabindex="0"><rect width="120" height="40"/></g>
      <g class="node" data-node-id="n2" role="button" tabindex="0"><rect x="200" width="120" height="40"/></g>
      ${opts.extraCanvasNode ?? ''}
    </svg>
    <details id="diagram-source-index" open>
      <summary>节点说明与源码索引</summary>
      <article data-node-id="n1"><p>启动入口</p>${opts.overrideNode1Cite ?? node1Cite}</article>
      <article data-node-id="n2"><p>步骤执行</p>${opts.overrideNode2Cite ?? node2Cite}</article>
      ${opts.extraIndexEntry ?? ''}
    </details>
    ${opts.childBodyExtra ?? ''}
  </div>
  <script>${opts.childScript ?? 'document.documentElement.dataset.js = "1";'}</script>
</body></html>`;

      writeFileSync(interactivePath, childHtml, 'utf8');
      let declaredPath = interactivePath;
      if (opts.useSymlinkChild) {
        const outsidePath = resolve(caseDir, 'outside-core.html');
        writeFileSync(outsidePath, childHtml, 'utf8');
        const linkPath = resolve(diagDir, 'link-core.html');
        symlinkSync(outsidePath, linkPath);
        declaredPath = linkPath;
      } else if (opts.outsidePackageChild) {
        const outsidePath = resolve(caseDir, 'outside-core.html');
        writeFileSync(outsidePath, childHtml, 'utf8');
        declaredPath = outsidePath;
      }
      const declaredSha = opts.tamperInteractiveSha ? '0'.repeat(64) : sha256File(declaredPath);
      interactiveEntries = [{ id: opts.interactiveId ?? 'core-flow', html: declaredPath, sha256: declaredSha }];
      const relChild = opts.useSymlinkChild ? 'diagrams/link-core.html' : 'diagrams/core-flow.html';
      interactiveEmbedHtml = opts.customEmbedHtml ?? `<figure class="interactive-diagram-figure" data-diagram-id="${opts.interactiveId ?? 'core-flow'}"><iframe src="${relChild}" title="Core Flow" height="420"></iframe><figcaption><a href="${relChild}" target="_blank" rel="noopener noreferrer">独立全屏打开</a></figcaption></figure>`;
    } else if (opts.explicitEmptyInteractive) {
      interactiveEntries = [];
    }

    const reportCite = citation(gitSource, 'src/app.ts', 1, 3, pkgDir, caseDir).html;
    const reportHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Test Report</title>${opts.reportHeadExtra ?? ''}</head><body><main><p>主流程启动${reportCite}</p>${opts.reportBodyExtra ?? ''}${archifyLinksHtml}${interactiveEmbedHtml}</main></body></html>`;
    writeFileSync(reportPath, reportHtml, 'utf8');

    const sources = opts.useArchiveInChild ? [gitSource, archSource] : [gitSource];
    const cfgObj = {
      contractVersion: 3,
      report: reportPath,
      reportSha256: sha256File(reportPath),
      sources,
      evidence: [],
      diagrams: archifyEntry ? [archifyEntry] : [],
      ...(interactiveEntries !== undefined ? { interactiveDiagrams: interactiveEntries } : {}),
      skillIdentity: skillId,
      workspaceMaterials: opts.workspaceMaterials ?? [],
    };
    if (opts.withLegacyExpectedIdentity) {
      cfgObj.expectedIdentity = {
        reportSha256: cfgObj.reportSha256,
        checkerSha256: sha256File(checkV2Script),
        skillPackageSha256: skillId.packageSha256,
        sources: sources.map(s => ({ id: s.id, kind: s.kind, revision: s.revision, version: s.version, sha256: s.sha256 })),
        diagrams: archifyEntry ? [{ id: archifyEntry.id, files: { spec: sha256File(archifyEntry.spec), html: sha256File(archifyEntry.html), delivery: sha256File(archifyEntry.delivery), finalize: sha256File(archifyEntry.finalize), browser: sha256File(archifyEntry.browser), visual: sha256File(archifyEntry.visual) } }] : [],
      };
    }
    if (opts.withMatchingExpectedInteractive) {
      cfgObj.expectedIdentity.interactiveDiagrams = interactiveEntries.map(d => ({ id: d.id, html: d.sha256 }));
    }
    if (opts.withWrongExpectedInteractive) {
      cfgObj.expectedIdentity.interactiveDiagrams = [{ id: interactiveEntries[0].id, html: 'f'.repeat(64) }];
    }
    const cfgPath = resolve(caseDir, 'check.json');
    writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2), 'utf8');
    return { cfgPath, caseDir, interactivePath, reportPath };
  }

  function expectPass(name, fn) {
    cases.add(name, async results => {
      const out = await fn();
      const ok = out.every(r => r.status === 0 && r.json?.status === 'PASS');
      results.push({ name, kind: 'positive', passed: ok, details: ok ? 'PASS' : out.map(r => ({ status: r.status, failures: r.json?.failures, stderr: r.stderr })) });
    });
  }

  function expectFail(name, expectedCats, fn) {
    cases.add(name, async results => {
      const out = await fn();
      const cats = new Set(out.flatMap(r => (r.json?.failures ?? []).map(f => f.category)));
      const allFailed = out.every(r => r.status !== 0 && r.json?.status === 'FAIL');
      const matched = expectedCats.every(c => cats.has(c));
      const ok = allFailed && matched;
      results.push({ name, kind: 'negative', passed: ok, expected: expectedCats, observed: [...cats] });
    });
  }

  // === POSITIVE CASES (6) ===
  expectPass('P1: Legacy pure-Archify v3 config (no interactiveDiagrams)', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: false });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P2: Legacy pure-Archify v3 with 5-field expectedIdentity', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: false, withLegacyExpectedIdentity: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P3: Mixed v3 config (Archify + interactiveDiagrams)', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P4: Compact v3 config (diagrams: [] + 1 interactiveDiagram)', async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P5: Matching expectedIdentity.interactiveDiagrams', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: true, withLegacyExpectedIdentity: true, withMatchingExpectedInteractive: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P6: Subdirectory interactive diagram citing outside-package fixed archive', async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, useArchiveInChild: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P7: Historical contractVersion 2 duplicate diagram preserves v9.1 behavior (no interactive-diagram-ambiguous)', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: false });
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.contractVersion = 2;
    cfg.evidence = [{ sourceId: 'demo', href: `https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3`, path: 'src/app.ts', start: 1, end: 3 }];
    cfg.diagrams = [cfg.diagrams[0], { ...cfg.diagrams[0] }];
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P7b: Historical contractVersion 2 CSS comment with quoted whitespace url preserves v9.1 PASS', async () => {
    const f = buildFixture({ withArchify: true, withInteractive: false, reportHeadExtra: '<style>/* body { background-image: url("local asset.png"); } */</style>' });
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.contractVersion = 2;
    cfg.evidence = [{ sourceId: 'demo', href: `https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3`, path: 'src/app.ts', start: 1, end: 3 }];
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P8: v3 child diagram CSS comment with quoted whitespace url ignored cleanly', async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childCssExtra: ' /* body { background-image: url("local asset.png"); } */' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P8b: v3 unquoted data: url containing /* followed by real comment passes cleanly', async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childCssExtra: ' :root { --icon: url(data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3Ctext%3E/*%3C/text%3E%3C/svg%3E); } /* body { background-image: url("ignored.png"); } */',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P9: MathML non-HTML annotation-xml keeps foreign mode so <template/> self-closes and active figure passes', async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<math><annotation-xml encoding="application/xml"><template/><svg><foreignObject><figure><iframe src="diagrams/core-flow.html"></iframe><a href="diagrams/core-flow.html">open</a></figure></foreignObject></svg></annotation-xml></math>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectPass('P10: live-diagram CLI (flow v3-strict) render + check passes check-report and check-package end-to-end', async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const c2 = citation(gitSource, 'src/app.ts', 4, 5, dirname(f.interactivePath), workRoot).html;
    const rRender = await renderViaLiveDiagram('flow', {
      diagramId: 'core-flow',
      citationMode: 'v3-strict',
      title: 'Demo Core Flow',
      subtitle: '2D architecture test',
      views: [{
        id: 'main',
        tabLabel: 'Main',
        width: 900,
        height: 360,
        zones: [{ label: 'Entry', tone: 'blue', x: 20, y: 20, w: 860, h: 300 }],
        nodes: [
          { id: 'n1', title: 'Ingress', code: 'start()', summary: 'Accept call', tone: 'blue', shape: 'double', x: 50, y: 60, w: 200, h: 88, popover: { pills: [{ text: 'start()', tone: 'blue' }], body: 'Entry guard.' }, citations: [c1] },
          { id: 'n2', title: 'Commit', code: 'commit()', summary: 'Persist state', tone: 'green', shape: 'card', x: 350, y: 60, w: 200, h: 88, popover: { pills: [{ text: 'commit()', tone: 'green' }], body: 'Atomic sink.' }, citations: [c2] },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[250, 104], [350, 104]], label: 'cmd', labelPos: [300, 104] }],
      }],
    }, f.interactivePath, f.caseDir);
    if (rRender.status !== 0) {
      return [{ status: rRender.status, json: { status: 'FAIL', failures: [{ category: 'live-diagram-render', detail: rRender.stderr || rRender.stdout }] }, stderr: rRender.stderr }];
    }
    const rCheck = await runLiveDiagramCli(['check', 'flow', f.interactivePath], f.caseDir);
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [rCheck, await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  // === NEGATIVE CASES (18+) ===
  expectFail('N1a: Empty diagrams + no interactiveDiagrams fails check-report', ['diagram-missing'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: false });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N1b: Empty diagrams + empty interactiveDiagrams fails check-package', ['diagram-missing'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: false, explicitEmptyInteractive: true });
    return [await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N2: Tampered interactiveDiagrams sha256 fails both checkers', ['interactive-diagram-identity'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, tamperInteractiveSha: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N3: Inert <template> embed + link rejected', ['interactive-diagram-embed', 'interactive-diagram-link'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<template><figure><iframe src="diagrams/core-flow.html"></iframe><a href="diagrams/core-flow.html">open</a></figure></template>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N3b: HTML5 non-void <template/> stays open and rejects inert embed + link', ['interactive-diagram-embed', 'interactive-diagram-link'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<template/><figure><iframe src="diagrams/core-flow.html"></iframe><a href="diagrams/core-flow.html">open</a></figure></template>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N3c: <svg><foreignObject><template/> restores HTML context and rejects inert embed + link', ['interactive-diagram-embed', 'interactive-diagram-link'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<svg><foreignObject><template/><figure><iframe src="diagrams/core-flow.html"></iframe><a href="diagrams/core-flow.html">open</a></figure></template></foreignObject></svg>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N3d: MathML HTML-encoded annotation-xml restores HTML context and rejects <template/> inert embed', ['interactive-diagram-embed', 'interactive-diagram-link'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<math><annotation-xml encoding="text/html"><template/><figure><iframe src="diagrams/core-flow.html"></iframe><a href="diagrams/core-flow.html">open</a></figure></template></annotation-xml></math>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N4: iframe and full-screen link not in same <figure>', ['interactive-diagram-embed'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<figure><iframe src="diagrams/core-flow.html"></iframe></figure><p><a href="diagrams/core-flow.html">open</a></p>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N4b: Fragment-only #diagram-source-index link cannot satisfy standalone full-screen link', ['interactive-diagram-link'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<figure><iframe src="diagrams/core-flow.html"></iframe><figcaption><a href="diagrams/core-flow.html#diagram-source-index">index</a></figcaption></figure>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N5: iframe with srcdoc excluded from valid embed', ['interactive-diagram-embed'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      customEmbedHtml: '<figure><iframe src="diagrams/core-flow.html" srcdoc="<p>override</p>"></iframe><a href="diagrams/core-flow.html">open</a></figure>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N6a: <base href> in interactive-enabled report rejected', ['unsupported-base'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, reportHeadExtra: '<base href="./sub/">' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N6b: <noscript><base href> in report rejected (JS-off protection)', ['unsupported-base'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, reportHeadExtra: '<noscript><base href="https://evil.example/"></noscript>' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N6c: <noscript><base href> in child interactive diagram rejected', ['unsupported-base'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childHeadExtra: '<noscript><base href="./other/"></noscript>' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N7: Child diagram loads external CDN script', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childHeadExtra: '<script src="https://cdn.example.com/lib.js"></script>' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8: Child diagram loads package-local external CSS', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childHeadExtra: '<link rel="stylesheet" href="shared.css">' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8b: Child diagram CSS url() with quoted filename containing whitespace rejected', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childCssExtra: ' body { background-image: url("local asset.png"); }' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8c: CSS comment markers inside quoted string literals do not swallow real url() declaration', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childCssExtra: ' .legend::before { content: "/*" } body { background-image: url("local asset.png"); } .legend::after { content: "*/" }',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8d: Unquoted data: url containing /* does not swallow subsequent external url()', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childCssExtra: ' :root { --icon: url(data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3Ctext%3E/*%3C/text%3E%3C/svg%3E); } body { background-image: url("local asset.png"); }',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8e: Real CSS comment containing url( does not swallow subsequent external url()', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childCssExtra: ' /* url( */ body { background-image: url("local asset.png"); }',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N8f: Unquoted data: url with escaped ) and /* does not swallow subsequent external url()', ['interactive-diagram-not-self-contained'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childCssExtra: ' :root { --icon: url(data:image/svg+xml,/*\\)x); } body { background-image: url("local asset.png"); }',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N9: Child citation has wrong commit SHA', ['citation-binding'], async () => {
    const badCite = `<a href="https://example.com/org/demo/blob/${'a'.repeat(40)}/src/app.ts#L1-L3" data-source-id="demo" data-path="src/app.ts" data-start="1" data-end="3" data-revision="${'a'.repeat(40)}" class="cite"><span class="cite-id">demo</span><span class="cite-rest"> src/app.ts L1-L3</span></a>`;
    const f = buildFixture({ withArchify: false, withInteractive: true, overrideNode1Cite: badCite });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N10: Child citation line range out of bounds', ['source-range'], async () => {
    const oobCite = citation(gitSource, 'src/app.ts', 1, 999, workRoot, workRoot).html;
    const f = buildFixture({ withArchify: false, withInteractive: true, overrideNode1Cite: oobCite });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N11: Child diagram removes all citations', ['citation-missing'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, overrideNode1Cite: '', overrideNode2Cite: '' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N12: Child diagram contains unmarked path:line text', ['citation-unmarked'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, childBodyExtra: '<p>See src/app.ts:L1-L5</p>' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N13: Child citation missing class="cite"', ['interactive-diagram-cite-class'], async () => {
    const noClassCite = citation(gitSource, 'src/app.ts', 1, 3, workRoot, workRoot).html.replace(' class="cite"', '');
    const f = buildFixture({ withArchify: false, withInteractive: true, overrideNode1Cite: noClassCite });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N14: Orphan source-index entry referencing non-existent canvas node', ['interactive-diagram-node-binding'], async () => {
    const c = citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html;
    const f = buildFixture({ withArchify: false, withInteractive: true, extraIndexEntry: `<article data-node-id="ghost">${c}</article>` });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N15: Active canvas node has 0 valid citations', ['interactive-diagram-node-binding'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      extraCanvasNode: '<g class="node" data-node-id="n3"><rect/></g>',
      extraIndexEntry: '<article data-node-id="n3"><p>No cite</p></article>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N16: Hardcoded source URL literal inside <script>', ['interactive-diagram-script-source-url'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      childScript: `const u = "https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L2";`,
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N17: Child diagram outside report directory rejected', ['interactive-diagram-path'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true, outsidePackageChild: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N18a: Duplicate ID between diagrams and interactiveDiagrams', ['interactive-diagram-ambiguous'], async () => {
    const f = buildFixture({ withArchify: true, withInteractive: true, archifyId: 'dup', interactiveId: 'dup' });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir), await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N18b: expectedIdentity missing interactiveDiagrams when interactiveDiagrams present', ['incremental-identity'], async () => {
    const f = buildFixture({ withArchify: true, withInteractive: true, withLegacyExpectedIdentity: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N18c: expectedIdentity interactiveDiagrams mismatch', ['incremental-identity'], async () => {
    const f = buildFixture({ withArchify: true, withInteractive: true, withLegacyExpectedIdentity: true, withWrongExpectedInteractive: true });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N19: Plain HTML <fieldset><button data-node-id> list outside <svg> rejected', ['interactive-diagram-canvas'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const html = readFileSync(f.interactivePath, 'utf8').replace(
      /<svg[\s\S]*?<\/svg>/i,
      '<fieldset><legend>List</legend><button type="button" data-node-id="n1">N1</button><button type="button" data-node-id="n2">N2</button></fieldset>',
    );
    writeFileSync(f.interactivePath, html, 'utf8');
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  // Black-box live-diagram CLI flow guard tests (N20a/N20b/N23a-d)
  cases.add("flow-cli-negatives", async (results, workRoot) => {
    for (const [label, badSpec, expectedMsg] of [
      [
        'N20a: live-diagram CLI rejects 1D vertical single-column list',
        {
          diagramId: 'bad-1d', citationMode: 'v3-strict', title: 'Bad', views: [{
            id: 'v1', tabLabel: 'V1', width: 800, height: 600,
            nodes: [0, 1, 2, 3].map(i => ({ id: `n${i}`, title: `N${i}`, tone: i % 2 ? 'blue' : 'green', x: 60, y: 40 + i * 110, w: 300, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] })),
            edges: [],
          }],
        },
        '1D single-column vertical list',
      ],
      [
        'N20b: live-diagram CLI rejects monochrome >=4-node diagram',
        {
          diagramId: 'bad-mono', citationMode: 'v3-strict', title: 'Bad', views: [{
            id: 'v1', tabLabel: 'V1', width: 900, height: 400,
            nodes: [0, 1, 2, 3].map(i => ({ id: `n${i}`, title: `N${i}`, tone: 'blue', x: 40 + i * 210, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] })),
            edges: [],
          }],
        },
        'only 1 color tone',
      ],
      [
        'N23a: live-diagram CLI rejects invalid edge certainty value',
        {
          diagramId: 'bad-cert', citationMode: 'v3-strict', title: 'Bad', views: [{
            id: 'v1', tabLabel: 'V1', width: 800, height: 360,
            nodes: [
              { id: 'n1', title: 'N1', tone: 'blue', x: 40, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] },
              { id: 'n2', title: 'N2', tone: 'green', x: 340, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', certainty: 'maybe', points: [[220, 100], [340, 100]] }],
          }],
        },
        'invalid certainty',
      ],
      [
        'N23b: live-diagram CLI rejects unverified edge without visible label',
        {
          diagramId: 'bad-unv-lbl', citationMode: 'v3-strict', title: 'Bad', views: [{
            id: 'v1', tabLabel: 'V1', width: 800, height: 360,
            nodes: [
              { id: 'n1', title: 'N1', tone: 'blue', x: 40, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] },
              { id: 'n2', title: 'N2', tone: 'green', x: 340, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', certainty: 'unverified', points: [[220, 100], [340, 100]], labelPos: [280, 100] }],
          }],
        },
        'unverified edge requires non-empty visible label',
      ],
      [
        'N23c: live-diagram CLI rejects unverified edge without finite labelPos',
        {
          diagramId: 'bad-unv-pos', citationMode: 'v3-strict', title: 'Bad', views: [{
            id: 'v1', tabLabel: 'V1', width: 800, height: 360,
            nodes: [
              { id: 'n1', title: 'N1', tone: 'blue', x: 40, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] },
              { id: 'n2', title: 'N2', tone: 'green', x: 340, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', certainty: 'unverified', label: '候选消费', points: [[220, 100], [340, 100]] }],
          }],
        },
        'unverified edge requires finite [x, y] labelPos',
      ],
      [
        'N23d: live-diagram CLI rejects duplicate business view.id',
        {
          diagramId: 'bad-dup-view', citationMode: 'v3-strict', title: 'Bad', views: [
            {
              id: 'same', tabLabel: 'V1', width: 800, height: 360,
              nodes: [
                { id: 'n1', title: 'N1', tone: 'blue', x: 40, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] },
                { id: 'n2', title: 'N2', tone: 'green', x: 340, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html] },
              ],
              edges: [],
            },
            {
              id: 'same', tabLabel: 'V2', width: 800, height: 360,
              nodes: [
                { id: 'n1', title: 'N1', tone: 'blue', x: 40, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 1, 2, workRoot, workRoot).html] },
                { id: 'n2', title: 'N2', tone: 'green', x: 340, y: 60, w: 180, h: 80, citations: [citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html] },
              ],
              edges: [],
            },
          ],
        },
        'Duplicate view id',
      ],
    ]) {
      const outPath = resolve(workRoot, `${badSpec.diagramId}.html`);
      const r = await renderViaLiveDiagram('flow', badSpec, outPath, workRoot);
      const combined = `${r.stderr}\n${r.stdout}`;
      results.push({ name: label, expected: expectedMsg, passed: r.status === 1 && combined.includes(expectedMsg), detail: { exit: r.status, output: combined.trim() } });
    }
  });

  // === ACTIVE-ID FLAG, CLI ENTRY, WORKSPACE DIAGNOSTICS & UNVERIFIED EDGE TESTS ===
  expectPass('P11: --check-active-ids ignores duplicate IDs inside inert HTML <template> and <noscript> subtrees', async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      reportBodyExtra: '<section id="sec-1"><p>active</p></section><template id="tpl-shell"><div id="sec-1">inert</div></template><noscript id="ns-shell"><div id="sec-1">inert</div></noscript>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids'])];
  });

  expectFail('N21c: --check-active-ids catches duplicate ID on <template> and <noscript> active outer shells', ['anchor-duplicate'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      reportBodyExtra: '<template id="same-shell"><p>a</p></template><noscript id="same-shell"><p>b</p></noscript>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids'])];
  });

  expectFail('N21d: --check-active-ids catches duplicate ID inside foreign SVG <template> (namespace-aware)', ['anchor-duplicate'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      reportBodyExtra: '<div id="svg-dup"></div><svg><template><g id="svg-dup"></g></template></svg>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids'])];
  });

  expectFail('N21e: --check-active-ids catches duplicate ID inside foreign SVG <noscript> (namespace-aware)', ['anchor-duplicate'], async () => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      reportBodyExtra: '<div id="svg-ns-dup"></div><svg><noscript><g id="svg-ns-dup"></g></noscript></svg>',
    });
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids'])];
  });

  cases.add("P12", async (results) => {
    const f = buildFixture({
      withArchify: false, withInteractive: true,
      reportBodyExtra: '<section id="dup-sec">A</section><section id="dup-sec">B</section>',
    });
    const withFlag = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
    const withoutFlag = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir);
    const hasDup = (withFlag.json?.failures ?? []).some(x => x.category === 'anchor-duplicate' && x.detail.includes('dup-sec'));
    results.push({
      name: 'N21a: Same active duplicate ID fails with --check-active-ids (anchor-duplicate) and preserves PASS without flag',
      kind: 'negative',
      passed: withFlag.status === 1 && hasDup && withoutFlag.status === 0 && withoutFlag.json?.status === 'PASS',
      detail: { withFlagStatus: withFlag.status, withFlagFailures: withFlag.json?.failures, withoutFlagStatus: withoutFlag.status },
    });
  });

  cases.add("P13", async (results) => {
    const fV2 = buildFixture({ withArchify: true, withInteractive: false });
    const cfgV2 = JSON.parse(readFileSync(fV2.cfgPath, 'utf8'));
    cfgV2.contractVersion = 2;
    cfgV2.evidence = [{ sourceId: 'demo', href: `https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3`, path: 'src/app.ts', start: 1, end: 3 }];
    writeFileSync(fV2.cfgPath, JSON.stringify(cfgV2, null, 2), 'utf8');
    const rV2 = await runScriptAsync(checkReportScript, fV2.cfgPath, fV2.caseDir, ['--check-active-ids']);
    const fV3 = buildFixture({ withArchify: false, withInteractive: true });
    const rUnknown = await runScriptAsync(checkReportScript, fV3.cfgPath, fV3.caseDir, ['--bogus-flag']);
    results.push({
      name: 'N21b: check-report.mjs rejects --check-active-ids on v2 and unknown flag on v3 with exit 2',
      kind: 'negative',
      passed: rV2.status === 2 && rUnknown.status === 2,
      detail: { v2Status: rV2.status, v2Stderr: rV2.stderr.trim(), unknownStatus: rUnknown.status, unknownStderr: rUnknown.stderr.trim() },
    });
  });

  cases.add("interactive-citations", async (results) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const matPath = resolve(f.caseDir, 'design.md');
    writeFileSync(matPath, '# design v1\n', 'utf8');
    const actualSha = sha256File(matPath);
    const staleSha = 'a'.repeat(64);
    const dirPath = resolve(f.caseDir, 'mat-dir');
    mkdirSync(dirPath, { recursive: true });
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.workspaceMaterials = [
      { path: resolve(f.caseDir, 'missing.md'), sha256: 'b'.repeat(64) },
      { path: matPath, sha256: staleSha },
      { path: dirPath, sha256: 'c'.repeat(64) },
    ];
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const r = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
    const wsFails = (r.json?.failures ?? []).filter(x => x.category === 'workspace-identity').map(x => x.detail);
    const hasMissing = wsFails.some(d => d.includes('file missing'));
    const hasMismatch = wsFails.some(d => d.includes('sha256 mismatch') && d.includes(staleSha) && d.includes(actualSha) && d.includes('rebuild check.json'));
    const hasDir = wsFails.some(d => d.includes('not a regular file'));
    results.push({
      name: 'N22: workspace-identity distinguishes missing file, sha256 mismatch (expected+actual+hint), and directory path without EISDIR crash',
      kind: 'negative',
      passed: r.status === 1 && hasMissing && hasMismatch && hasDir,
      detail: wsFails,
    });
  });

  // P12 (report half): Collision-prone special-char IDs + unverified edge rendered via external live-diagram CLI
  // pass check-report --check-active-ids & check-package (engine DOM ID uniqueness & computed styles covered in live-diagram)
  cases.add("embedded-routes", async (results, workRoot) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const c2 = citation(gitSource, 'src/app.ts', 4, 5, dirname(f.interactivePath), workRoot).html;
    const rRender = await renderViaLiveDiagram('flow', {
      diagramId: 'core-flow',
      citationMode: 'v3-strict',
      title: 'Collision & Unverified Test',
      subtitle: 'Verify collision-free DOM IDs and unverified edge styling',
      views: [
        {
          id: 'view.a', tabLabel: 'View A', width: 960, height: 380,
          zones: [{ label: 'Core Zone', tone: 'blue', x: 20, y: 24, w: 920, h: 320 }],
          nodes: [
            { id: 'n.1', title: 'Ingress', code: 'start()', summary: 'Accept call', tone: 'blue', shape: 'double', x: 60, y: 80, w: 200, h: 88, citations: [c1] },
            { id: 'n_1', title: 'Worker', code: 'runStep()', summary: 'Run step', tone: 'green', shape: 'card', x: 560, y: 80, w: 200, h: 88, citations: [c2] },
          ],
          edges: [
            { id: 'e.1', from: 'n.1', to: 'n_1', tone: 'blue', points: [[264, 108], [560, 108]], label: '已证派发', labelPos: [412, 108] },
            { id: 'e_1', from: 'n.1', to: 'n_1', tone: 'amber', certainty: 'unverified', points: [[264, 152], [560, 152]], label: '候选回写', labelPos: [412, 152] },
          ],
        },
        {
          id: 'view_a', tabLabel: 'View B', width: 960, height: 380,
          nodes: [
            { id: 'n.1', title: 'Ingress', code: 'start()', summary: 'Accept call', tone: 'blue', shape: 'card', x: 60, y: 80, w: 200, h: 88, citations: [c1] },
            { id: 'n_gate', title: 'Gate', code: 'check()', tone: 'amber', shape: 'diamond', x: 460, y: 66, w: 200, h: 116, citations: [c2] },
          ],
          edges: [
            { id: 'e.1', from: 'n.1', to: 'n_gate', tone: 'blue', points: [[260, 124], [460, 124]], label: '校验', labelPos: [360, 124] },
          ],
        },
      ],
    }, f.interactivePath, f.caseDir);
    const rCheck = rRender.status === 0 ? (await runLiveDiagramCli(['check', 'flow', f.interactivePath], f.caseDir)) : { status: 9, json: null };
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const rRep = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
    const rPkg = await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir);
    results.push({
      name: 'P12-report: Collision-prone IDs & unverified edge via external live-diagram CLI pass check flow, check-report --check-active-ids & check-package',
      kind: 'positive',
      passed: rRender.status === 0 && rCheck.status === 0 && rCheck.json?.status === 'PASS' && rRep.status === 0 && rPkg.status === 0,
      detail: { render: rRender.status, check: rCheck.status, rep: rRep.status, pkg: rPkg.status, repFailures: rRep.json?.failures },
    });
  });

  // === v10.x Report Integration & Contract Tests (deep geometry/CDP/DOM engine regressions live in skills/live-diagram) ===

    // P14 (report half): Multi-view deep-link (#view-resume) rendered via external live-diagram CLI passes cross-file anchor check
    cases.add("P14", async (results, workRoot) => {
      const f = buildFixture({
        withArchify: false,
        withInteractive: true,
        reportBodyExtra: '<p><a href="diagrams/core-flow.html#view-resume">直达恢复视角</a></p>',
      });
      const c1d = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
      const c2d = citation(gitSource, 'src/app.ts', 4, 5, dirname(f.interactivePath), workRoot).html;
      const rRender = await renderViaLiveDiagram('flow', {
        diagramId: 'core-flow',
        citationMode: 'v3-strict',
        title: 'Deep Link Test',
        subtitle: 'Initial main subtitle',
        views: [
          {
            id: 'main', tabLabel: '主链', title: '主链视角', subtitle: '主链副标题', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1d] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2d] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]] }],
          },
          {
            id: 'resume', tabLabel: '恢复', title: '恢复视角', subtitle: '恢复副标题', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1d] },
              { id: 'n3', title: 'C', code: 'c()', tone: 'purple', x: 520, y: 80, w: 180, h: 88, citations: [c2d] },
            ],
            edges: [{ id: 'e2', from: 'n1', to: 'n3', tone: 'purple', points: [[220, 124], [520, 124]] }],
          },
        ],
      }, f.interactivePath, f.caseDir);
      const rCheck = rRender.status === 0 ? (await runLiveDiagramCli(['check', 'flow', f.interactivePath], f.caseDir)) : { status: 9, json: null };
      const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
      cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
      writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
      const rRep = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
      const rPkg = await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir);

      results.push({
        name: 'P14-report: Multi-view #view-resume deep-link via external live-diagram CLI passes cross-file anchor check-report --check-active-ids & check-package',
        kind: 'positive',
        passed: rRender.status === 0 && rCheck.status === 0 && rCheck.json?.status === 'PASS' && rRep.status === 0 && rPkg.status === 0,
        detail: { render: rRender.status, check: rCheck.status, repStatus: rRep.status, pkgStatus: rPkg.status,
          repFailures: rRep.json?.failures, ...((!rCheck.json || rCheck.status !== 0) && {
            checkReceipt: rCheck.json, checkStderr: rCheck.stderr,
          }) },
      });
    });

    // P15: v3 config omitting evidence PASS, while v2 config omitting evidence FAILS schema
    cases.add("P15", async (results) => {
      const fV3 = buildFixture({ withArchify: false, withInteractive: true });
      const cfgV3 = JSON.parse(readFileSync(fV3.cfgPath, 'utf8'));
      delete cfgV3.evidence;
      writeFileSync(fV3.cfgPath, JSON.stringify(cfgV3, null, 2), 'utf8');
      const rV3Rep = await runScriptAsync(checkReportScript, fV3.cfgPath, fV3.caseDir, ['--check-active-ids']);
      const rV3Pkg = await runScriptAsync(checkPackageScript, fV3.cfgPath, fV3.caseDir);

      const fV2 = buildFixture({ withArchify: true, withInteractive: false });
      const cfgV2 = JSON.parse(readFileSync(fV2.cfgPath, 'utf8'));
      cfgV2.contractVersion = 2;
      delete cfgV2.evidence;
      writeFileSync(fV2.cfgPath, JSON.stringify(cfgV2, null, 2), 'utf8');
      const rV2Rep = await runScriptAsync(checkReportScript, fV2.cfgPath, fV2.caseDir);

      results.push({
        name: 'P15: v3 check.json omitting evidence passes check-report & check-package; v2 omitting evidence fails schema',
        kind: 'positive',
        passed: rV3Rep.status === 0 && rV3Pkg.status === 0 && rV2Rep.status === 2 && (rV2Rep.json?.failures ?? []).some(x => x.category === 'schema-input'),
        detail: { rV3Rep: rV3Rep.status, rV3Pkg: rV3Pkg.status, rV2Rep: rV2Rep.status },
      });
    });

    // P16: build-check-config.mjs builds LF-only v3 config passing check-report & check-package
    cases.add("P16", async (results) => {
      const f = buildFixture({ withArchify: false, withInteractive: true });
      const designFile = resolve(f.caseDir, 'design.md');
      writeFileSync(designFile, '# Design\n', 'utf8');
      const cfgIn = resolve(f.caseDir, 'manifest-input.json');
      const cfgOut = resolve(f.caseDir, 'built-check.json');
      writeFileSync(cfgIn, JSON.stringify({
        report: 'pkg/report.html',
        sources: [gitSource],
        diagrams: [],
        interactiveDiagrams: [{ id: 'core-flow', html: 'pkg/diagrams/core-flow.html' }],
        workspaceMaterials: ['design.md'],
        includeExpectedIdentity: true,
      }, null, 2), 'utf8');
      const rBuild = await runProcessAsync(process.execPath, [buildCfgScript, cfgIn, cfgOut], { cwd: f.caseDir, encoding: 'utf8' });
      const rawOut = rBuild.status === 0 ? readFileSync(cfgOut, 'utf8') : '';
      const lfOnly = rawOut.length > 0 && !rawOut.includes('\r\n') && rawOut.endsWith('\n');
      const rRep = rBuild.status === 0 ? (await runScriptAsync(checkReportScript, cfgOut, f.caseDir, ['--check-active-ids'])) : { status: 9 };
      const rPkg = rBuild.status === 0 ? (await runScriptAsync(checkPackageScript, cfgOut, f.caseDir)) : { status: 9 };

      results.push({
        name: 'P16: build-check-config.mjs outputs UTF-8 LF v3 check.json (without redundant evidence) passing check-report & check-package',
        kind: 'positive',
        passed: rBuild.status === 0 && lfOnly && rRep.status === 0 && rPkg.status === 0 && !JSON.parse(rawOut).evidence,
        detail: { buildExit: rBuild.status, lfOnly, repStatus: rRep.status, pkgStatus: rPkg.status, stderr: rBuild.stderr },
      });
    });

    // P16b (H3): build-check-config.mjs preserves cross-repo Archify supplement inside expectedIdentity.diagrams
    cases.add("P16b", async (results, workRoot) => {
      const gitRoot2 = resolve(workRoot, 'repo-git-2');
      mkdirSync(resolve(gitRoot2, 'lib'), { recursive: true });
      writeFileSync(resolve(gitRoot2, 'lib/peer.ts'), 'export const peer = 1;\nexport const peer2 = 2;\n', 'utf8');
      for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'init2']]) {
        const r = await runProcessAsync('git', ['-C', gitRoot2, ...args], { env: gitEnv, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git2 ${args.join(' ')} failed: ${r.stderr}`);
      }
      const gitRev2 = (await runProcessAsync('git', ['-C', gitRoot2, 'rev-parse', 'HEAD'], { encoding: 'utf8' })).stdout.trim();
      const gitSource2 = { id: 'peer', kind: 'git', root: gitRoot2, revision: gitRev2, origin: 'https://example.com/org/peer.git', repoWeb: 'https://example.com/org/peer' };

      const f = buildFixture({ withArchify: true, withInteractive: false });
      const origCfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
      const d0 = origCfg.diagrams[0];
      const suppPath = resolve(f.caseDir, 'a1.supplement.json');
      writeFileSync(suppPath, JSON.stringify({
        diagramId: d0.id,
        specSha256: sha256File(d0.spec),
        entries: [
          { elementId: 'c1', sourceId: 'demo', revision: gitSource.revision, path: 'src/app.ts', line: 1, end_line: 2 },
          { elementId: 'c1', sourceId: 'peer', revision: gitSource2.revision, path: 'lib/peer.ts', line: 1, end_line: 1 },
        ],
      }, null, 2), 'utf8');
      const cfgIn = resolve(f.caseDir, 'supp-input.json');
      const cfgOut = resolve(f.caseDir, 'supp-check.json');
      writeFileSync(cfgIn, JSON.stringify({
        report: origCfg.report,
        sources: [gitSource, gitSource2],
        diagrams: [{
          ...d0,
          supplement: {
            path: suppPath,
            bindings: [
              { elementId: 'c1', sourceId: 'demo' },
              { elementId: 'c1', sourceId: 'peer' },
            ],
          },
        }],
        workspaceMaterials: [],
        includeExpectedIdentity: true,
      }, null, 2), 'utf8');
      const rBuild = await runProcessAsync(process.execPath, [buildCfgScript, cfgIn, cfgOut], { cwd: f.caseDir, encoding: 'utf8' });
      const built = rBuild.status === 0 ? JSON.parse(readFileSync(cfgOut, 'utf8')) : null;
      const rRep = rBuild.status === 0 ? (await runScriptAsync(checkReportScript, cfgOut, f.caseDir, ['--check-active-ids'])) : { status: 9 };
      const rPkg = rBuild.status === 0 ? (await runScriptAsync(checkPackageScript, cfgOut, f.caseDir)) : { status: 9 };
      results.push({
        name: 'P16b: build-check-config.mjs syncs Archify cross-repo supplement into expectedIdentity.diagrams and passes check-report & check-package',
        kind: 'positive',
        passed: rBuild.status === 0
          && Boolean(built?.expectedIdentity?.diagrams?.[0]?.supplement?.sha256)
          && rRep.status === 0
          && rPkg.status === 0,
        detail: { buildExit: rBuild.status, expSupp: built?.expectedIdentity?.diagrams?.[0]?.supplement, repFailures: rRep.json?.failures, pkgFailures: rPkg.json?.failures },
      });
    });

    // P19 (H1): Compact zero-diagram step-based HTML report with allowNoDiagrams: true passes build-check-config, check-report, check-package & delivery-audit
    cases.add("P19", async (results) => {
      const f = buildFixture({ withArchify: false, withInteractive: false });
      const cfgIn = resolve(f.caseDir, 'compact-input.json');
      const cfgOut = resolve(f.caseDir, 'compact-check.json');
      writeFileSync(cfgIn, JSON.stringify({
        report: 'pkg/report.html',
        allowNoDiagrams: true,
        sources: [gitSource],
        diagrams: [],
        workspaceMaterials: [],
        includeExpectedIdentity: true,
      }, null, 2), 'utf8');
      const rBuild = await runProcessAsync(process.execPath, [buildCfgScript, cfgIn, cfgOut], { cwd: f.caseDir, encoding: 'utf8' });
      const rRep = rBuild.status === 0 ? (await runScriptAsync(checkReportScript, cfgOut, f.caseDir, ['--check-active-ids'])) : { status: 9 };
      const rPkg = rBuild.status === 0 ? (await runScriptAsync(checkPackageScript, cfgOut, f.caseDir)) : { status: 9 };
      const rAudit = await runProcessAsync('python', [deliveryAuditScript, resolve(f.caseDir, 'pkg/report.html'), '--json'], { encoding: 'utf8' });
      let auditJson = null;
      try { auditJson = JSON.parse(rAudit.stdout); } catch {}
      results.push({
        name: 'P19: Compact diagram-free step HTML report with allowNoDiagrams:true passes build-check-config, check-report, check-package & delivery-audit (while default N1a/N1b remain fail-closed)',
        kind: 'positive',
        passed: rBuild.status === 0 && rRep.status === 0 && rPkg.status === 0 && rAudit.status === 0 && auditJson?.status === 'PASS',
        detail: { buildExit: rBuild.status, repStatus: rRep.status, repFailures: rRep.json?.failures, pkgStatus: rPkg.status, pkgFailures: rPkg.json?.failures, auditStatus: auditJson?.status },
      });
    });

    // P17 (report half): Native Windows Junction / POSIX directory symlink CLI invocation (isMainModule fix)
    // for remaining report scripts (citation-v3.mjs, build-check-config.mjs); diagram engine half lives in live-diagram
    cases.add("P17", async (results, workRoot) => {
      const junctionDir = resolve(workRoot, 'skill-junction');
      let linked = false;
      try {
        symlinkSync(skillRoot, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        linked = false;
      }
      if (!linked) {
        results.push({ name: 'P17-report: Junction CLI entry check', kind: 'positive', passed: false, detail: 'failed to create test junction' });
      } else {
        try {
          const jCite = await runProcessAsync(process.execPath, [resolve(junctionDir, 'scripts', 'citation-v3.mjs')], { encoding: 'utf8' });
          const jBuild = await runProcessAsync(process.execPath, [resolve(junctionDir, 'scripts', 'build-check-config.mjs')], { encoding: 'utf8' });
          results.push({
            name: 'P17-report: Report CLI entries (citation-v3.mjs & build-check-config.mjs) invoked via Windows Junction/symlink exit 2 on missing args',
            kind: 'positive',
            passed: jCite.status === 2 && jBuild.status === 2,
            detail: { citeExit: jCite.status, buildExit: jBuild.status },
          });
        } finally {
          try { unlinkSync(junctionDir); } catch {
            try { rmdirSync(junctionDir); } catch {}
          }
        }
      }
    });

    // N29 (M2/R2#3): Unified v3 same-file/cross-file encoded & literal anchors, child <template> inertness, diagram-free local <base>, and v2 literal anchor preservation
    cases.add("N29", async (results) => {
      const f = buildFixture({
        withArchify: false,
        withInteractive: true,
        reportBodyExtra: '<p><a href="#ns-fallback">ok</a><a href="#tpl-only">bad1</a><a href="other.html#other-tpl">bad2</a></p><noscript><p id="ns-fallback">fallback</p></noscript><template><div id="tpl-only">inert</div></template>',
      });
      writeFileSync(resolve(f.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><template><div id="other-tpl">inert</div></template><div id="live">ok</div></body></html>', 'utf8');
      const rBad = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
      const missingDetails = (rBad.json?.failures ?? []).filter(x => x.category === 'anchor-missing').map(x => x.detail);

      const fGood = buildFixture({
        withArchify: false,
        withInteractive: true,
        reportBodyExtra: '<p id="流">中文锚</p><p><a href="#%E6%B5%81">enc-same</a><a href="#ns-fallback">ok</a><a href="other.html#live">ok2</a><a href="other.html#%E6%B5%81">lit-pct</a></p><noscript><p id="ns-fallback">fallback</p></noscript><template><a href="#ignored-in-tpl">x</a><img src="ignored.png"><style>.ignored-tpl{background:url(missing-in-tpl.png)}</style></template>',
        childBodyExtra: '<template><style>.child-tpl{background:url(missing-in-child-diagram-tpl.png)}</style></template>',
      });
      writeFileSync(resolve(fGood.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><template><img src="unused-in-child-tpl.png"><style>.other-tpl{background:url(missing-in-other-tpl.png)}</style></template><div id="live">ok</div><div id="%E6%B5%81">literal-pct</div></body></html>', 'utf8');
      const rGood = await runScriptAsync(checkReportScript, fGood.cfgPath, fGood.caseDir, ['--check-active-ids']);

      // Diagram-free v3 report with local <base href="other.html"> aligns check-report & delivery-audit,
      // supports query+fragment (?mode=read#right), and audits local assets inside other.html (R3#1)
      const fBaseOk = buildFixture({
        withArchify: false,
        withInteractive: false,
        reportHeadExtra: '<base href="other.html">',
        reportBodyExtra: '<p><a href="#right">go</a><a href="?mode=read#right">go-q</a></p>',
      });
      writeFileSync(resolve(fBaseOk.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><div id="right">ok</div></body></html>', 'utf8');
      const cfgBaseOk = JSON.parse(readFileSync(fBaseOk.cfgPath, 'utf8'));
      cfgBaseOk.allowNoDiagrams = true;
      writeFileSync(fBaseOk.cfgPath, JSON.stringify(cfgBaseOk, null, 2), 'utf8');
      const rBaseOk = await runScriptAsync(checkReportScript, fBaseOk.cfgPath, fBaseOk.caseDir, ['--check-active-ids']);

      const fBaseMissingAsset = buildFixture({
        withArchify: false,
        withInteractive: false,
        reportHeadExtra: '<base href="other.html">',
        reportBodyExtra: '<p><a href="#right">go</a></p>',
      });
      writeFileSync(resolve(fBaseMissingAsset.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><div id="right"><img src="missing.png" alt="x"></div></body></html>', 'utf8');
      const cfgBaseMissingAsset = JSON.parse(readFileSync(fBaseMissingAsset.cfgPath, 'utf8'));
      cfgBaseMissingAsset.allowNoDiagrams = true;
      writeFileSync(fBaseMissingAsset.cfgPath, JSON.stringify(cfgBaseMissingAsset, null, 2), 'utf8');
      const rBaseMissingAsset = await runScriptAsync(checkReportScript, fBaseMissingAsset.cfgPath, fBaseMissingAsset.caseDir, ['--check-active-ids']);

      const fBaseBad = buildFixture({
        withArchify: false,
        withInteractive: false,
        reportHeadExtra: '<base href="other.html">',
        reportBodyExtra: '<p id="right">local only</p><p><a href="#right">go</a></p>',
      });
      writeFileSync(resolve(fBaseBad.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><div id="other">x</div></body></html>', 'utf8');
      const cfgBaseBad = JSON.parse(readFileSync(fBaseBad.cfgPath, 'utf8'));
      cfgBaseBad.allowNoDiagrams = true;
      writeFileSync(fBaseBad.cfgPath, JSON.stringify(cfgBaseBad, null, 2), 'utf8');
      const rBaseBad = await runScriptAsync(checkReportScript, fBaseBad.cfgPath, fBaseBad.caseDir, ['--check-active-ids']);

      // Historical v2 literal percent-encoded cross-file anchor & <base href="missing.html"> scan preserved
      const fV2Lit = buildFixture({
        withArchify: true,
        withInteractive: false,
        reportBodyExtra: '<p><a href="other.html#%E6%B5%81">v2-lit</a></p>',
      });
      writeFileSync(resolve(fV2Lit.caseDir, 'pkg', 'other.html'), '<!doctype html><html><body><div id="%E6%B5%81">lit</div></body></html>', 'utf8');
      const cfgV2Lit = JSON.parse(readFileSync(fV2Lit.cfgPath, 'utf8'));
      cfgV2Lit.contractVersion = 2;
      cfgV2Lit.evidence = [{ sourceId: 'demo', href: `https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3`, path: 'src/app.ts', start: 1, end: 3 }];
      writeFileSync(fV2Lit.cfgPath, JSON.stringify(cfgV2Lit, null, 2), 'utf8');
      const rV2Lit = await runScriptAsync(checkReportScript, fV2Lit.cfgPath, fV2Lit.caseDir);

      const fV2BaseMiss = buildFixture({
        withArchify: true,
        withInteractive: false,
        reportHeadExtra: '<base href="missing-v2-base.html">',
      });
      const cfgV2BaseMiss = JSON.parse(readFileSync(fV2BaseMiss.cfgPath, 'utf8'));
      cfgV2BaseMiss.contractVersion = 2;
      cfgV2BaseMiss.evidence = [{ sourceId: 'demo', href: `https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3`, path: 'src/app.ts', start: 1, end: 3 }];
      writeFileSync(fV2BaseMiss.cfgPath, JSON.stringify(cfgV2BaseMiss, null, 2), 'utf8');
      const rV2BaseMiss = await runScriptAsync(checkReportScript, fV2BaseMiss.cfgPath, fV2BaseMiss.caseDir);

      results.push({
        name: 'N29: v3 unified anchor/template(<style>)/local-base(asset+query) parity & v2 preservation (M2/R2#3/R3#1-2)',
        kind: 'negative',
        passed: rBad.status === 1
          && missingDetails.includes('#tpl-only')
          && missingDetails.includes('other.html#other-tpl')
          && !missingDetails.includes('#ns-fallback')
          && rGood.status === 0
          && rBaseOk.status === 0
          && rBaseMissingAsset.status === 1 && (rBaseMissingAsset.json?.failures ?? []).some(x => x.category === 'asset-missing' && String(x.detail).includes('missing.png'))
          && rBaseBad.status === 1 && (rBaseBad.json?.failures ?? []).some(x => x.category === 'anchor-missing')
          && rV2Lit.status === 0
          && rV2BaseMiss.status === 1 && (rV2BaseMiss.json?.failures ?? []).some(x => x.category === 'asset-missing'),
        detail: {
          badStatus: rBad.status,
          missingDetails,
          goodFailures: rGood.json?.failures,
          baseOk: rBaseOk.status,
          baseMissingAsset: rBaseMissingAsset.json?.failures,
          baseBad: rBaseBad.status,
          v2Lit: rV2Lit.status,
          v2BaseMiss: rV2BaseMiss.json?.failures,
        },
      });
    });

    // N28: Self-containment rejects empty string & #fragment on HTML runtime resource attrs while allowing CSS url(#filter)
    cases.add("N28", async (results) => {
      const badSnippets = [
        ['empty script src', '<script src=""></script>'],
        ['empty img src', '<img src="">'],
        ['hash iframe src', '<iframe src="#x"></iframe>'],
        ['empty link href', '<link rel="stylesheet" href="">'],
        ['empty object data', '<object data=""></object>'],
      ];
      const badChecks = await mapSeries(badSnippets, async ([lbl, snippet]) => {
        const f = buildFixture({ withArchify: false, withInteractive: true, childBodyExtra: snippet });
        const r = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir);
        const hit = r.status === 1 && (r.json?.failures ?? []).some(x => x.category === 'interactive-diagram-not-self-contained');
        return { lbl, status: r.status, hit };
      });
      const fSvgCss = buildFixture({ withArchify: false, withInteractive: true, childCssExtra: ' .card-bg { filter: url(#card-shadow-v0); }' });
      const rSvgCss = await runScriptAsync(checkReportScript, fSvgCss.cfgPath, fSvgCss.caseDir);

      results.push({
        name: 'N28: Self-containment rejects empty/#fragment HTML resource attrs while keeping inline CSS url(#...) valid',
        kind: 'negative',
        passed: badChecks.every(x => x.hit) && rSvgCss.status === 0,
        detail: { badChecks, svgCssStatus: rSvgCss.status },
      });
    });

    // P18: Bundled assets/report-shell.html browser check (1440px & 390px, wide preview constrained, view/theme/drawer/WCAG tooltip, delivery-audit PASS)
    cases.add("P18", async (results, workRoot) => {
      const shellDir = resolve(workRoot, 'shell-browser-test');
      mkdirSync(shellDir, { recursive: true });
      writeFileSync(resolve(shellDir, 'wide-light.png'), makePng(1440, 900));
      writeFileSync(resolve(shellDir, 'wide-dark.png'), makePng(1440, 900));
      const shellCiteA = citation(gitSource, 'src/app.ts', 1, 3, shellDir, workRoot).html;
      const shellCiteB = citation(gitSource, 'src/app.ts', 4, 5, shellDir, workRoot).html;
      let shellHtml = readFileSync(reportShellPath, 'utf8');
      const rawNoJsSafe = !/<html[^>]*data-js=/i.test(shellHtml) && !/<html[^>]*data-view=/i.test(shellHtml);
      // Verify pristine assets/report-shell.html itself passes delivery-audit.py
      const auditBase = await runProcessAsync('python', [deliveryAuditScript, reportShellPath, '--json'], { encoding: 'utf8' });
      let auditBaseJson = null;
      try { auditBaseJson = JSON.parse(auditBase.stdout); } catch {}

      shellHtml = shellHtml.replace(
        '</section>',
        `<p>源码验证句 A ${shellCiteA}<button type="button" id="adj-btn" style="margin-left:4px;font-size:12px;">邻近按钮</button> 与 B ${shellCiteB}</p><figure id="fig-wide"><img id="img-wide" src="wide-light.png" data-light="wide-light.png" data-dark="wide-dark.png" width="1440" height="900" alt="Wide Preview"><figcaption>宽预览测试</figcaption></figure><figure class="interactive-diagram-figure" data-diagram-id="core-flow"><iframe id="mock-frame" data-diagram-id="core-flow" src="about:blank" title="mock" height="300"></iframe></figure></section>`,
      );
      const shellFile = resolve(shellDir, 'report.html');
      writeFileSync(shellFile, shellHtml, 'utf8');

      const probeExpr = `(async () => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const figW = document.getElementById('fig-wide').getBoundingClientRect().width;
        const imgW = document.getElementById('img-wide').getBoundingClientRect().width;
        const barVisible = getComputedStyle(document.querySelector('.util-bar')).display !== 'none';
        const drawer = document.querySelector('details.drawer');
        const viewBtn = document.getElementById('toggle-view');
        const drawersBtn = document.getElementById('toggle-drawers');
        const themeBtn = document.getElementById('toggle-theme');
        const [citeA, citeB] = [...document.querySelectorAll('a.cite')];
        const tip = document.getElementById('cite-tooltip');

        // 1. Focus citation A -> tooltip opens, aria-describedby set, focus stays; Escape closes
        citeA.focus();
        const tipOpenOnFocus = !tip.hidden && citeA.getAttribute('aria-describedby') === 'cite-tooltip' && document.activeElement === citeA;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const tipClosedOnEsc = tip.hidden;
        citeA.blur();

        // 2. M3: Interleaved dual-citation focus A -> hover B -> blur A -> leave B closes cleanly
        citeA.focus();
        citeB.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        citeA.blur();
        citeB.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
        await wait(280);
        const dualCiteCleared = tip.hidden;

        // 3. M3: WCAG 1.4.13 hoverable bridge (pointer moves onto tooltip and stays open, then leaves and closes)
        citeA.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        tip.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        citeA.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
        await wait(280);
        const hoverBridgeStaysOpen = !tip.hidden;
        tip.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
        await wait(280);
        const hoverBridgeClosesAfterLeave = tip.hidden;

        // 4. M3: Entering audit view immediately closes any open tooltip & never auto-opens drawer
        citeA.focus();
        viewBtn.click();
        const auditModeOk = document.documentElement.dataset.view === 'audit' && !drawer.open && tip.hidden;
        viewBtn.click();
        citeA.blur();

        // 5. Verify the bulk button and native summary update the same count.
        const drawerCount = drawersBtn.querySelector('.drawer-count');
        const drawerSummary = drawer.querySelector('summary');
        const drawerContent = drawer.querySelector('p');
        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const changeDrawer = async control => {
          const toggled = new Promise(resolve => drawer.addEventListener('toggle', resolve, { once: true }));
          control.click();
          await toggled;
          return drawerCount?.textContent.trim();
        };
        const closedHeight = drawer.getBoundingClientRect().height;
        const countStates = [drawerCount?.textContent.trim()];
        countStates.push(await changeDrawer(drawersBtn));
        const drawersOpenOk = drawer.open && drawersBtn.getAttribute('aria-expanded') === 'true';
        const openRect = drawer.getBoundingClientRect();
        const contentRect = drawerContent.getBoundingClientRect();
        const reducedOpeningOk = reducedMotion && openRect.height > closedHeight
          && contentRect.height > 0 && contentRect.bottom <= openRect.bottom + 1
          && getComputedStyle(drawer, '::details-content').transitionDuration === '0s';
        countStates.push(await changeDrawer(drawersBtn));
        const drawersClosedOk = !drawer.open && drawersBtn.getAttribute('aria-expanded') === 'false';
        const reducedLayoutOk = reducedOpeningOk
          && Math.abs(drawer.getBoundingClientRect().height - closedHeight) <= 1;
        countStates.push(await changeDrawer(drawerSummary));
        const singleOpenOk = drawer.open && drawersBtn.getAttribute('aria-expanded') === 'false';
        countStates.push(await changeDrawer(drawerSummary));
        const singleClosedOk = !drawer.open && drawersBtn.getAttribute('aria-expanded') === 'false';
        const drawerCountOk = countStates.join(' ') === '(正文 0/1) (正文 1/1) (正文 0/1) (正文 1/1) (正文 0/1)'
          && drawersClosedOk && singleOpenOk && singleClosedOk;

        // 6. M4: Blocked localStorage + theme toggle + rpr-diagram-ready handshake preserves activeOverride
        const origGet = Storage.prototype.getItem;
        const origSet = Storage.prototype.setItem;
        const origRem = Storage.prototype.removeItem;
        Storage.prototype.getItem = () => { throw new DOMException('blocked', 'SecurityError'); };
        Storage.prototype.setItem = () => { throw new DOMException('blocked', 'SecurityError'); };
        Storage.prototype.removeItem = () => { throw new DOMException('blocked', 'SecurityError'); };
        const srcBefore = document.getElementById('img-wide').getAttribute('src');
        themeBtn.click();
        const srcAfter = document.getElementById('img-wide').getAttribute('src');
        const expectedScheme = document.querySelector('meta[name="color-scheme"]').content;
        const frame = document.getElementById('mock-frame');
        const sentMsgs = [];
        const origPost = frame.contentWindow.postMessage.bind(frame.contentWindow);
        frame.contentWindow.postMessage = m => sentMsgs.push(m);
        window.dispatchEvent(new MessageEvent('message', {
          source: frame.contentWindow,
          data: { type: 'rpr-diagram-ready', diagramId: 'core-flow' },
        }));
        frame.contentWindow.postMessage = origPost;
        Storage.prototype.getItem = origGet;
        Storage.prototype.setItem = origSet;
        Storage.prototype.removeItem = origRem;
        const readyTheme = sentMsgs.find(m => m?.type === 'rpr-theme-change')?.theme;
        const blockedStorageReadyOk = (expectedScheme === 'light' || expectedScheme === 'dark') && readyTheme === expectedScheme;

        return {
          overflow,
          imgFits: imgW <= figW + 1,
          barVisible,
          tipOpenOnFocus,
          tipClosedOnEsc,
          dualCiteCleared,
          hoverBridgeStaysOpen,
          hoverBridgeClosesAfterLeave,
          auditModeOk,
          drawersOpenOk,
          drawerCountOk,
          countStates,
          reducedLayoutOk,
          themeSwapped: srcBefore !== srcAfter,
          blockedStorageReadyOk,
        };
      })()`;

      const desktopProbe = await evalInBrowser(shellFile, probeExpr, { viewport: { width: 1440, height: 900 } });
      const mobileProbe = await evalInBrowser(shellFile, probeExpr, {
        viewport: { width: 390, height: 844 },
        beforeNavigate: (session, sessionId) => session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        }, sessionId),
      });
      const nativeMouseBridgeProbe = await evalInBrowser(shellFile, '', {
          viewport: { width: 1440, height: 900 },
          run: async (session, sessionId) => {
            const delay = ms => new Promise(r => setTimeout(r, ms));
            const testPlacement = async (scrollExpr, expectedPlacement) => {
              const geom = await session.eval(`(() => {
                ${scrollExpr}
                const a = document.querySelector('a.cite');
                const b = document.getElementById('adj-btn');
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return {
                  ax: ra.left + ra.width / 2,
                  ay: ra.top + ra.height / 2,
                  aTop: ra.top,
                  aBottom: ra.bottom,
                  bx: rb.left + rb.width / 2,
                  by: rb.top + rb.height / 2,
                  bTop: rb.top,
                  bBottom: rb.bottom,
                };
              })()`, sessionId);
              // Move real mouse onto citation anchor
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geom.ax, y: geom.ay }, sessionId);
              await delay(40);
              const tipRect = await session.eval(`(() => {
                const t = document.getElementById('cite-tooltip');
                const r = t.getBoundingClientRect();
                return { hidden: t.hidden, x: r.left + Math.min(r.width / 2, 40), top: r.top, bottom: r.bottom, placement: t.dataset.placement };
              })()`, sessionId);
              // Verify transparent hit-bridge does NOT cover citation inner 2px edge or adjacent button (R3#3)
              const innerCiteY = tipRect.placement === 'top' ? geom.aTop + 2 : geom.aBottom - 2;
              const hitCheck = await session.eval(`(() => {
                const a = document.querySelector('a.cite');
                const b = document.getElementById('adj-btn');
                let adjClicked = 0;
                const onClick = () => { adjClicked += 1; };
                b.addEventListener('click', onClick, { once: true });
                const elCite = document.elementFromPoint(${geom.ax}, ${innerCiteY});
                const elAdj = document.elementFromPoint(${geom.bx}, ${geom.by});
                return {
                  citeInnerHitsAnchor: Boolean(elCite && (elCite === a || a.contains(elCite))),
                  adjHitsButton: elAdj === b,
                  elCiteTag: elCite?.id || elCite?.tagName,
                  elAdjTag: elAdj?.id || elAdj?.tagName,
                };
              })()`, sessionId);
              // Real CDP click on adjacent button while tooltip is open must deliver to #adj-btn
              const adjClickDelivered = await session.eval(`(() => {
                window.__adjClicks = 0;
                document.getElementById('adj-btn').onclick = () => { window.__adjClicks += 1; };
                return true;
              })()`, sessionId);
              await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: geom.bx, y: geom.by }, sessionId);
              await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: geom.bx, y: geom.by }, sessionId);
              const adjClicks = await session.eval(`window.__adjClicks`, sessionId);
              // Re-hover citation anchor, pause 320ms inside the gap (> 220ms hide timer), then move into tooltip
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geom.ax, y: geom.ay }, sessionId);
              await delay(40);
              const gapY = tipRect.placement === 'top'
                ? (tipRect.bottom + geom.aTop) / 2
                : (geom.aBottom + tipRect.top) / 2;
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geom.ax, y: gapY }, sessionId);
              await delay(320);
              const stillOpenInGap = await session.eval(`!document.getElementById('cite-tooltip').hidden`, sessionId);
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tipRect.x, y: (tipRect.top + tipRect.bottom) / 2 }, sessionId);
              await delay(60);
              const stillOpenInTip = await session.eval(`!document.getElementById('cite-tooltip').hidden`, sessionId);
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }, sessionId);
              await delay(320);
              const closedAfterExit = await session.eval(`document.getElementById('cite-tooltip').hidden`, sessionId);
              return {
                expectedPlacement,
                placement: tipRect.placement,
                opened: !tipRect.hidden,
                citeInnerHitsAnchor: hitCheck.citeInnerHitsAnchor,
                adjHitsButton: hitCheck.adjHitsButton && adjClickDelivered && adjClicks === 1,
                stillOpenInGap,
                stillOpenInTip,
                closedAfterExit,
                hitCheck,
              };
            };
            const topCase = await testPlacement(`document.querySelector('a.cite').scrollIntoView({ behavior: 'instant', block: 'center' });`, 'top');
            const bottomCase = await testPlacement(`{ const el = document.querySelector('a.cite'); const y = el.getBoundingClientRect().top + window.scrollY - 12; window.scrollTo({ top: y, behavior: 'instant' }); }`, 'bottom');
            return { topCase, bottomCase };
          },
      });

      const checkProbe = p => Boolean(
        p && !p.overflow && p.imgFits && p.barVisible && p.tipOpenOnFocus && p.tipClosedOnEsc
        && p.dualCiteCleared && p.hoverBridgeStaysOpen && p.hoverBridgeClosesAfterLeave
        && p.auditModeOk && p.drawersOpenOk && p.drawerCountOk && p.themeSwapped && p.blockedStorageReadyOk,
      );
      const checkBridgeCase = c => Boolean(
        c && c.placement === c.expectedPlacement && c.opened && c.citeInnerHitsAnchor && c.adjHitsButton
        && c.stillOpenInGap && c.stillOpenInTip && c.closedAfterExit,
      );
      const nativeBridgeOk = checkBridgeCase(nativeMouseBridgeProbe?.topCase) && checkBridgeCase(nativeMouseBridgeProbe?.bottomCase);
      results.push({
        name: 'P18: assets/report-shell.html passes delivery-audit.py, 1440px/390px browser checks & top/bottom CDP tooltip bridge without blocking clicks (M3/M4/R2#4/R3#3)',
        kind: 'positive',
        passed: rawNoJsSafe && auditBase.status === 0 && auditBaseJson?.status === 'PASS'
          && checkProbe(desktopProbe) && checkProbe(mobileProbe) && mobileProbe.reducedLayoutOk && nativeBridgeOk,
        detail: { rawNoJsSafe, auditBaseStatus: auditBaseJson?.status, desktopProbe, mobileProbe, nativeMouseBridgeProbe },
      });
    });


  // P21: citation-v3.mjs textPattern symmetric body & unmarked-link regression (single-char, CJK-adjacent, Unicode suffix, Latin non-word-break, href#L)
  cases.add("report-theme", async (results, workRoot) => {
    const validCite = citation(gitSource, 'src/app.ts', 1, 3, workRoot).html;
    const checkCite = bodyHtml => inspectCitations(
      `<!doctype html><html><body>${bodyHtml}<p>${validCite}</p></body></html>`,
      [gitSource],
      workRoot,
    );
    const escHtml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const allowItems = [
      '传输层直接返回 attempts: 0，不再调用 tools.run。',
      '默认端口 port: 8080，或使用 http://host:8080 与 https://example.com/a/b:8080/x 访问。',
      '字段 foo.bar: 1、版本 v1.2.3: 4、缓存层级 Cache L2、标识 myDockerfile:10 与 éDockerfile:10 均属普通文本。',
    ];
    const blockItems = [
      'src/app.ts:12',
      'src/app.ts L10-L20',
      'a/b:10',
      'a/b.ts:10',
      'a\\b:10',
      'A/B l2',
      'app.ts:12',
      'a.c:10',
      'README.md L1-L5',
      '见Dockerfile:10',
      '见MAKEFILE L1-L5',
      '见src/app.ts:12',
      '见app.ts:12',
      '目录/说明.md:10',
      'Dockerfile:10',
      'Makefile L1-L5',
      'Dockerfile.prod:12',
      'Dockerfile.生产 L1-L5',
      'README.中文:10',
      '.env.local:3',
      '.env.生产:3',
      'CODEOWNERS:5',
      'example.sh:443',
      'linux/amd64: 2',
    ];
    const allowResults = [];
    for (const sample of allowItems) {
      for (const [mode, html] of [
        ['body', `<p>${escHtml(sample)}</p>`],
        ['link', `<p><a href="https://example.com/docs">${escHtml(sample)}</a></p>`],
      ]) {
        const r = checkCite(html);
        const unmarked = r.failures.filter(f => f.category === 'citation-unmarked');
        allowResults.push({ label: `${mode}: ${sample.slice(0, 60)}`, ok: unmarked.length === 0, unmarked });
      }
    }
    // 10k whitespace non-matching probe (no quadratic backtracking)
    {
      const wsRes = checkCite(`<p>app.ts${' '.repeat(10000)}plainword</p>`);
      const unmarked = wsRes.failures.filter(f => f.category === 'citation-unmarked');
      allowResults.push({ label: 'body: app.ts + 10k spaces + plainword', ok: unmarked.length === 0, unmarked });
    }
    const blockResults = [];
    for (const sample of blockItems) {
      for (const [mode, html] of [
        ['body', `<p>参考 ${escHtml(sample)} 说明</p>`],
        ['link', `<p><a href="https://example.com/ref">${escHtml(sample)}</a></p>`],
      ]) {
        const r = checkCite(html);
        const unmarked = r.failures.filter(f => f.category === 'citation-unmarked');
        blockResults.push({ label: `${mode}: ${sample}`, ok: unmarked.length > 0, unmarked });
      }
    }
    {
      const hrefRes = checkCite('<p><a href="https://example.com/repo/blob/abc/src/app.ts#L10">查看代码</a></p>');
      const unmarked = hrefRes.failures.filter(f => f.category === 'citation-unmarked');
      blockResults.push({ label: 'link: href#L10', ok: unmarked.length > 0, unmarked });
    }
    const allAllowed = allowResults.every(x => x.ok);
    const allBlocked = blockResults.every(x => x.ok);
    results.push({
      name: 'P21: citation-v3.mjs symmetric body & unmarked-link regression (allows non-path prose/URLs/éDockerfile:10; blocks single-char, CJK-adjacent, Unicode suffix, extensionless & href#L) (v10.1)',
      kind: 'positive',
      passed: allAllowed && allBlocked,
      detail: {
        allowChecks: allowResults.length,
        blockChecks: blockResults.length,
        failedAllow: allowResults.filter(x => !x.ok),
        failedBlock: blockResults.filter(x => !x.ok),
      },
    });
  });

  // === v10.3 Interactive Entity Class Diagram & Consumer Strict-Mode Guard Tests (via external live-diagram CLI) ===
  cases.add("class-structure", async (results, workRoot) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const rRender = await renderViaLiveDiagram('class', {
      diagramId: 'core-flow',
      citationMode: 'v3-strict',
      title: 'Demo Interactive Entity Class Diagram',
      subtitle: 'Hover or click cards and fields',
      columns: 2,
      types: [
        {
          id: 'policy',
          label: 'RunPolicy',
          zhName: '执行策略',
          kind: 'record',
          tone: 'purple',
          row: 0,
          col: 0,
          summary: '运行前冻结的配置契约',
          explanation: '决定运行边界。',
          citations: [c1],
          attributes: [
            {
              name: 'mode',
              type: 'Mode',
              zhLabel: '模式',
              explanation: '支持多种枚举值。',
              enumValues: [
                { value: 'strict<1>', zh: '严格模式 & 必须停等' },
                { value: 'auto', zh: '自动放行' },
              ],
              citations: [c1],
            },
            {
              name: 'fallbackMode',
              type: 'Fallback',
              zhLabel: '降级模式',
              explanation: '无独立引用的成员也应保留在无 JS 索引中。',
              enumValues: [{ value: 'deny', zh: '默认拒绝' }],
            },
          ],
          methods: [{ name: 'check', signature: '(input)', zhLabel: '校验', explanation: '前置校验。' }],
        },
        {
          id: 'policy-a0',
          label: 'Operation',
          zhName: '运行记录',
          kind: 'class',
          tone: 'blue',
          row: 0,
          col: 1,
          summary: '故意与 policy 第 0 属性名相近以验证无文章 ID 冲突',
          explanation: '驱动步进执行。',
          citations: [{ source: gitSource, path: 'src/app.ts', start: 4, end: 5 }],
          attributes: [{ name: 'id', type: 'string', zhLabel: '运行号', explanation: '全局唯一编号。' }],
          methods: [{ name: 'start', signature: '()', zhLabel: '启动', explanation: '启动运行。', citations: [c1] }],
        },
      ],
      relationships: [
        { id: 'r1', from: 'policy', to: 'policy-a0', kind: 'dependency', label: '约束运行', explanation: '策略约束运行。' },
      ],
    }, f.interactivePath, f.caseDir);
    const rCheck = rRender.status === 0 ? (await runLiveDiagramCli(['check', 'class', f.interactivePath], f.caseDir)) : { status: 9, json: null };
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].kind = 'class';
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const cr = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
    const cp = await runScriptAsync(checkPackageScript, f.cfgPath, f.caseDir);

    results.push({
      name: 'P22-report: external live-diagram CLI (class v3-strict, string + structured cite) render + check class pass check-report --check-active-ids & check-package',
      kind: 'positive',
      passed: rRender.status === 0 && rCheck.status === 0 && rCheck.json?.status === 'PASS' && cr.status === 0 && cp.status === 0,
      detail: {
        render: { status: rRender.status, stderr: rRender.stderr },
        checkClass: { status: rCheck.status, receiptStatus: rCheck.json?.status, violations: rCheck.json?.violations },
        checkReport: { status: cr.status, failures: cr.json?.failures },
        checkPackage: { status: cp.status, failures: cp.json?.failures },
      },
    });
  });

  expectFail('N22a: interactive-class (kind:"class") without <svg class="rel-layer"> inside stage rejected even if legend SVG exists', ['interactive-diagram-canvas'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const html = `<!doctype html><html><body><div data-diagram-kind="interactive-class"><section class="entity-card" data-entity-id="t1" data-node-id="t1">Card</section></div><footer><svg width="10" height="10"></svg></footer><details id="diagram-source-index"><article data-node-id="t1">${c1}</article></details></body></html>`;
    writeFileSync(f.interactivePath, html, 'utf8');
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].kind = 'class';
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N22b: default Flow diagram (no kind:"class") cannot bypass SVG check by adding data-diagram-kind="interactive-class"', ['interactive-diagram-canvas'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const html = `<!doctype html><html><body><div data-diagram-kind="interactive-class"><svg class="rel-layer"></svg><section class="entity-card" data-entity-id="t1" data-node-id="t1">Card</section></div><details id="diagram-source-index"><article data-node-id="t1">${c1}</article></details></body></html>`;
    writeFileSync(f.interactivePath, html, 'utf8');
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  expectFail('N22c: interactive-class missing data-entity-id card and duplicate canvas data-node-id rejected', ['interactive-diagram-canvas', 'interactive-diagram-node-binding'], async () => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const html = `<!doctype html><html><body><div data-diagram-kind="interactive-class"><svg class="rel-layer"></svg><section class="entity-card" data-entity-id="t1" data-node-id="t1"></section><section class="entity-card" data-entity-id="t1b" data-node-id="t1"></section><div class="entity-card"><div class="member-row" data-node-id="bad_card_member">x</div></div></div><details id="diagram-source-index"><article data-node-id="t1">${c1}</article><article data-node-id="bad_card_member">${c1}</article></details></body></html>`;
    writeFileSync(f.interactivePath, html, 'utf8');
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].kind = 'class';
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return [await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir)];
  });

  // N22d: isolated negative test ensuring inert <template>/<noscript> shells inside an otherwise valid entity card are never counted as active nodes
  cases.add("class-cli-negatives", async (results, workRoot) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const c1 = citation(gitSource, 'src/app.ts', 1, 3, dirname(f.interactivePath), workRoot).html;
    const html = `<!doctype html><html><body><div data-diagram-kind="interactive-class"><svg class="rel-layer"></svg><section class="entity-card" data-entity-id="t1" data-node-id="t1"><template class="member-row" data-node-id="tpl_node"></template><noscript class="member-row" data-node-id="nos_node"></noscript></section></div><details id="diagram-source-index"><article data-node-id="t1">${c1}</article><article data-node-id="tpl_node">${c1}</article><article data-node-id="nos_node">${c1}</article></details></body></html>`;
    writeFileSync(f.interactivePath, html, 'utf8');
    const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
    cfg.interactiveDiagrams[0].kind = 'class';
    cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
    writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const r = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir);
    const failures = r.json?.failures ?? [];
    const hasTplOrphan = failures.some(x => x.category === 'interactive-diagram-node-binding' && String(x.detail).includes('orphan source-index entry tpl_node'));
    const hasNosOrphan = failures.some(x => x.category === 'interactive-diagram-node-binding' && String(x.detail).includes('orphan source-index entry nos_node'));
    results.push({
      name: 'N22d: isolated inert <template>/<noscript> shells inside valid entity card reported specifically as orphan source-index entries (v10.2)',
      kind: 'negative',
      passed: r.status !== 0 && r.json?.status === 'FAIL' && hasTplOrphan && hasNosOrphan,
      detail: { status: r.status, hasTplOrphan, hasNosOrphan, failures },
    });
  });

  // N23: Consumer fail-closed guard when omitting citationMode (defaults to optional no-cite in live-diagram)
  cases.add("class-report", async (results) => {
    // Flow omitting citationMode -> live-diagram render & check PASS, but check-report.mjs MUST fail closed
    const fFlow = buildFixture({ withArchify: false, withInteractive: true });
    const rFlowRender = await renderViaLiveDiagram('flow', {
      diagramId: 'core-flow',
      title: 'Optional Flow Missing Strict Mode',
      views: [{
        id: 'main', tabLabel: 'Main', width: 900, height: 340,
        nodes: [
          { id: 'n1', title: 'Ingress', code: 'start()', tone: 'blue', x: 50, y: 80, w: 200, h: 88 },
          { id: 'n2', title: 'Worker', code: 'run()', tone: 'green', x: 380, y: 80, w: 200, h: 88 },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[250, 124], [380, 124]], label: 'go', labelPos: [315, 124] }],
      }],
    }, fFlow.interactivePath, fFlow.caseDir);
    const rFlowCheck = rFlowRender.status === 0 ? (await runLiveDiagramCli(['check', 'flow', fFlow.interactivePath], fFlow.caseDir)) : { status: 9, json: null };
    const cfgFlow = JSON.parse(readFileSync(fFlow.cfgPath, 'utf8'));
    cfgFlow.interactiveDiagrams[0].sha256 = sha256File(fFlow.interactivePath);
    writeFileSync(fFlow.cfgPath, JSON.stringify(cfgFlow, null, 2), 'utf8');
    const rFlowRep = await runScriptAsync(checkReportScript, fFlow.cfgPath, fFlow.caseDir, ['--check-active-ids']);
    const flowCats = new Set((rFlowRep.json?.failures ?? []).map(x => x.category));

    // Class omitting citationMode -> live-diagram render & check PASS, but check-report.mjs MUST fail closed
    const fClass = buildFixture({ withArchify: false, withInteractive: true });
    const rClassRender = await renderViaLiveDiagram('class', {
      diagramId: 'core-flow',
      title: 'Optional Class Missing Strict Mode',
      columns: 2,
      types: [
        { id: 't1', label: 'Policy', zhName: '策略', kind: 'record', tone: 'purple', row: 0, col: 0, summary: '配置' },
        { id: 't2', label: 'Runner', zhName: '执行器', kind: 'class', tone: 'blue', row: 0, col: 1, summary: '执行' },
      ],
      relationships: [{ id: 'r1', from: 't1', to: 't2', kind: 'dependency', label: '约束' }],
    }, fClass.interactivePath, fClass.caseDir);
    const rClassCheck = rClassRender.status === 0 ? (await runLiveDiagramCli(['check', 'class', fClass.interactivePath], fClass.caseDir)) : { status: 9, json: null };
    const cfgClass = JSON.parse(readFileSync(fClass.cfgPath, 'utf8'));
    cfgClass.interactiveDiagrams[0].kind = 'class';
    cfgClass.interactiveDiagrams[0].sha256 = sha256File(fClass.interactivePath);
    writeFileSync(fClass.cfgPath, JSON.stringify(cfgClass, null, 2), 'utf8');
    const rClassRep = await runScriptAsync(checkReportScript, fClass.cfgPath, fClass.caseDir, ['--check-active-ids']);
    const classCats = new Set((rClassRep.json?.failures ?? []).map(x => x.category));

    results.push({
      name: 'N23: Omitting citationMode (optional zero-cite flow & class) passes live-diagram render/check but fails closed in check-report.mjs (citation-missing + interactive-diagram-node-binding)',
      kind: 'negative',
      passed: rFlowRender.status === 0 && rFlowCheck.status === 0 && rFlowCheck.json?.status === 'PASS'
        && rFlowRep.status === 1 && flowCats.has('citation-missing') && flowCats.has('interactive-diagram-node-binding')
        && rClassRender.status === 0 && rClassCheck.status === 0 && rClassCheck.json?.status === 'PASS'
        && rClassRep.status === 1 && classCats.has('citation-missing') && classCats.has('interactive-diagram-node-binding'),
      detail: {
        flow: { render: rFlowRender.status, check: rFlowCheck.status, repStatus: rFlowRep.status, cats: [...flowCats] },
        class: { render: rClassRender.status, check: rClassCheck.status, repStatus: rClassRep.status, cats: [...classCats] },
      },
    });
  });

  // =========================================================================
  // v10.5 (iteration-17): lifecycle + sequence integration & check-report-browser.mjs offload suite
  // =========================================================================
  function makeLifecycleSpec(cMode = 'v3-strict', includeInvalidUnverified = false) {
    const c1 = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const c2 = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    return {
      diagramId: 'core-flow',
      title: '任务状态守卫生命周期',
      subtitle: '显式状态角色与双挂源码浮窗',
      citationMode: cMode,
      views: [
        {
          id: 'main',
          tabLabel: '主生命周期',
          width: 980,
          height: 360,
          states: [
            { id: 'queued', title: '排队中', role: 'initial', tone: 'blue', x: 50, y: 150, w: 180, h: 86, citations: [c1] },
            { id: 'running', title: '执行中', role: 'regular', tone: 'amber', x: 390, y: 150, w: 180, h: 86, citations: [c2] },
            { id: 'done', title: '已完成', role: 'terminal', tone: 'green', x: 750, y: 150, w: 180, h: 86, citations: [c1] },
          ],
          transitions: [
            { id: 't_start', from: 'queued', to: 'running', label: '派发执行', trigger: 'dispatch()', labelPos: [310, 178], points: [[230, 193], [390, 193]], citations: [c1] },
            {
              id: 't_finish',
              from: 'running',
              to: 'done',
              label: '待证实收束',
              trigger: 'finish()',
              certainty: 'unverified',
              labelPos: [658, 178],
              points: [[570, 193], [746, 193]],
              ...(includeInvalidUnverified ? { citations: [c2] } : {}),
            },
          ],
        },
      ],
    };
  }

  function makeSequenceSpec(cMode = 'v3-strict', withTabs = true) {
    const c1 = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const c2 = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    const parts = [
      { id: 'cli', title: 'Caller', role: '调用方', kind: 'actor', tone: 'blue', citations: [c1] },
      { id: 'srv', title: 'Engine', role: '调度引擎', kind: 'service', tone: 'green', citations: [c2] },
      { id: 'obs', title: 'Observer', role: '旁路观察', kind: 'external', tone: 'amber', citations: [c1] },
    ];
    const msgsV0 = [
      { id: 'm1', seqLabel: '1', from: 'cli', to: 'srv', kind: 'sync', label: 'startRun()', activate: 'to', note: '提交运行请求', citations: [c1] },
      { id: 'm2', seqLabel: '2', from: 'srv', to: 'obs', kind: 'async', label: 'emitStart()', certainty: 'unverified', note: '待源码证实旁路推送' },
      { id: 'm3', seqLabel: '3', from: 'srv', to: 'cli', kind: 'reply', label: '200 queued', deactivate: 'from', note: '返回排队句柄', citations: [c2] },
    ];
    const fragsV0 = [
      { id: 'f1', kind: 'alt', operands: [{ guard: 'verified path', messageIds: ['m1', 'm2'] }, { guard: 'reply', messageIds: ['m3'] }], summary: '核心分派片段', citations: [c1] },
    ];
    const views = [
      { id: 'normal', tabLabel: '主路径', participants: parts, messages: msgsV0, fragments: fragsV0 },
    ];
    if (withTabs) {
      views.push({
        id: 'compact',
        tabLabel: '精简视角',
        participants: parts.slice(0, 2),
        messages: [
          { id: 'm1', seqLabel: '1', from: 'cli', to: 'srv', kind: 'sync', label: 'startRun()', activate: 'to', note: '提交运行请求', citations: [c1] },
          { id: 'm3', seqLabel: '3', from: 'srv', to: 'cli', kind: 'reply', label: '200 queued', deactivate: 'from', note: '返回排队句柄', citations: [c2] },
        ],
      });
    }
    return {
      diagramId: 'core-flow',
      title: '启动与回执严格时序',
      subtitle: 'Git 固定版本引用＋未证实消息 0 引用豁免',
      citationMode: cMode,
      views,
    };
  }

  // P23: real live-diagram CLI lifecycle v3-strict + build-check-config expectedIdentity.kind + check-report + check-package
  let p23Fixture = null;
  cases.add("P23", async (results) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const rRender = await renderViaLiveDiagram('lifecycle', makeLifecycleSpec('v3-strict'), f.interactivePath, f.caseDir);
    const rCheck = rRender.status === 0 ? (await runLiveDiagramCli(['check', 'lifecycle', f.interactivePath], f.caseDir)) : { status: 9, json: null };

    const buildInPath = resolve(f.caseDir, 'build-in.json');
    const builtCfgPath = resolve(f.caseDir, 'built-check.json');
    writeFileSync(buildInPath, JSON.stringify({
      report: relative(f.caseDir, f.reportPath).split('\\').join('/'),
      sources: [{ ...gitSource, root: relative(f.caseDir, gitRoot).split('\\').join('/') }],
      diagrams: [],
      interactiveDiagrams: [{ id: 'core-flow', html: relative(f.caseDir, f.interactivePath).split('\\').join('/'), kind: 'lifecycle' }],
      workspaceMaterials: [],
      includeExpectedIdentity: true,
    }, null, 2), 'utf8');
    const rBuild = await runProcessAsync(process.execPath, [buildCfgScript, buildInPath, builtCfgPath, '--skill-root', skillRoot], { cwd: f.caseDir, encoding: 'utf8' });
    const builtCfg = existsSync(builtCfgPath) ? JSON.parse(readFileSync(builtCfgPath, 'utf8')) : null;
    const cr = rBuild.status === 0 ? (await runScriptAsync(checkReportScript, builtCfgPath, f.caseDir, ['--check-active-ids'])) : { status: 9, json: null };
    const cp = rBuild.status === 0 ? (await runScriptAsync(checkPackageScript, builtCfgPath, f.caseDir)) : { status: 9, json: null };
    if (rBuild.status === 0 && cr.status === 0 && cp.status === 0) p23Fixture = { ...f, builtCfgPath };

    results.push({
      name: 'P23: external live-diagram CLI lifecycle (v3-strict, unverified transition 0-cite allowed, expectedIdentity.kind="lifecycle") passes check-report & check-package',
      kind: 'positive',
      passed: rRender.status === 0 && rCheck.status === 0 && rCheck.json?.status === 'PASS'
        && rBuild.status === 0 && builtCfg?.expectedIdentity?.interactiveDiagrams?.[0]?.kind === 'lifecycle'
        && cr.status === 0 && cp.status === 0,
      detail: {
        render: rRender.status,
        checkLifecycle: rCheck.status,
        build: rBuild.status,
        expKind: builtCfg?.expectedIdentity?.interactiveDiagrams?.[0]?.kind ?? null,
        checkReport: { status: cr.status, failures: cr.json?.failures },
        checkPackage: { status: cp.status, failures: cp.json?.failures },
      },
    });
  }, { serial: true });

  // P24: real live-diagram CLI sequence (Git SHA + #sequence-meta expectedLinks narrow exemption + tabs + unverified msg)
  let p24Fixture = null;
  cases.add("P24", async (results) => {
    const f = buildFixture({ withArchify: false, withInteractive: true });
    const rRender = await renderViaLiveDiagram('sequence', makeSequenceSpec('v3-strict', true), f.interactivePath, f.caseDir);
    const rCheck = rRender.status === 0 ? (await runLiveDiagramCli(['check', 'sequence', f.interactivePath], f.caseDir)) : { status: 9, json: null };

    const buildInPath = resolve(f.caseDir, 'build-in.json');
    const builtCfgPath = resolve(f.caseDir, 'built-check.json');
    writeFileSync(buildInPath, JSON.stringify({
      report: relative(f.caseDir, f.reportPath).split('\\').join('/'),
      sources: [{ ...gitSource, root: relative(f.caseDir, gitRoot).split('\\').join('/') }],
      diagrams: [],
      interactiveDiagrams: [{ id: 'core-flow', html: relative(f.caseDir, f.interactivePath).split('\\').join('/'), kind: 'sequence' }],
      workspaceMaterials: [],
      includeExpectedIdentity: true,
    }, null, 2), 'utf8');
    const rBuild = await runProcessAsync(process.execPath, [buildCfgScript, buildInPath, builtCfgPath, '--skill-root', skillRoot], { cwd: f.caseDir, encoding: 'utf8' });
    const builtCfg = existsSync(builtCfgPath) ? JSON.parse(readFileSync(builtCfgPath, 'utf8')) : null;
    const cr = rBuild.status === 0 ? (await runScriptAsync(checkReportScript, builtCfgPath, f.caseDir, ['--check-active-ids'])) : { status: 9, json: null };
    const cp = rBuild.status === 0 ? (await runScriptAsync(checkPackageScript, builtCfgPath, f.caseDir)) : { status: 9, json: null };
    if (rBuild.status === 0 && cr.status === 0 && cp.status === 0) p24Fixture = { ...f, builtCfgPath };

    results.push({
      name: 'P24: external live-diagram CLI sequence (v3-strict, Git SHA, #sequence-meta expectedLinks narrow pass, tabs, unverified msg 0-cite) passes check-report & check-package',
      kind: 'positive',
      passed: rRender.status === 0 && rCheck.status === 0 && rCheck.json?.status === 'PASS'
        && rBuild.status === 0 && builtCfg?.expectedIdentity?.interactiveDiagrams?.[0]?.kind === 'sequence'
        && cr.status === 0 && cp.status === 0,
      detail: {
        render: rRender.status,
        checkSequence: rCheck.status,
        build: rBuild.status,
        expKind: builtCfg?.expectedIdentity?.interactiveDiagrams?.[0]?.kind ?? null,
        checkReport: { status: cr.status, failures: cr.json?.failures },
        checkPackage: { status: cp.status, failures: cp.json?.failures },
      },
    });
  }, { serial: true });

  // Helper to clone a clean P23/P24 fixture directory, verify HTML/cfg mutation hit, and assert check-report failure
  async function cloneAndCheckMutation(results, srcFixture, expectedCategories, name, mutateFn) {
    caseCounter += 1;
    const caseDir = resolve(workRoot, `case-clone-${caseCounter}`);
    cpSync(srcFixture.caseDir, caseDir, { recursive: true });
    const pkgDir = resolve(caseDir, 'pkg');
    const interactivePath = resolve(pkgDir, 'diagrams', 'core-flow.html');
    const cfgPath = resolve(caseDir, 'built-check.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const htmlBefore = readFileSync(interactivePath, 'utf8');
    const mutated = mutateFn({ html: htmlBefore, cfg, caseDir, pkgDir, interactivePath });
    if (!mutated.hit) {
      results.push({ name, kind: 'negative', passed: false, reason: 'mutation-miss', detail: mutated });
      return;
    }
    writeFileSync(interactivePath, mutated.html, 'utf8');
    cfg.interactiveDiagrams[0].sha256 = sha256File(interactivePath);
    if (cfg.expectedIdentity?.interactiveDiagrams?.[0]) {
      cfg.expectedIdentity.interactiveDiagrams[0].html = cfg.interactiveDiagrams[0].sha256;
    }
    if (typeof mutated.patchCfg === 'function') mutated.patchCfg(cfg);
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const r = await runScriptAsync(checkReportScript, cfgPath, caseDir, ['--check-active-ids']);
    const cats = new Set((r.json?.failures ?? []).map(x => x.category));
    const ok = r.status === 1 && r.json?.status === 'FAIL' && expectedCategories.every(c => cats.has(c));
    results.push({ name, kind: 'negative', passed: ok, expected: expectedCategories, observed: [...cats] });
  }

  cases.add("P24-static-negatives", async (results) => {
    if (p24Fixture) {
      // N24a: #sequence-meta unverified URL + executable <script> source URL
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-script-source-url'], 'N24a-1: #sequence-meta expectedLinks containing unverified Git URL rejected', ({ html }) => {
        const target = '"expectedLinks":';
        const idx = html.indexOf(target);
        if (idx === -1) return { hit: false, html };
        const patched = html.replace(
          '"msg:id:m2":[]',
          `"msg:id:m2":[{"kind":"cite","href":"https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3","label":"demo src/app.ts L1-L3"}]`,
        );
        return { hit: patched !== html, html: patched };
      });
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-script-source-url'], 'N24a-2: executable <script> inside sequence containing Git blob URL rejected', ({ html }) => {
        const marker = '</body>';
        const injected = `<script>window.__leak = "https://example.com/org/demo/blob/${gitRev}/src/app.ts#L1-L3";</script></body>`;
        return { hit: html.includes(marker), html: html.replace(marker, injected) };
      });

      // N24b: optional lifecycle & sequence (with full valid citations!) rejected by check-report.mjs
      for (const [knd, specObj] of [['lifecycle', makeLifecycleSpec('optional')], ['sequence', makeSequenceSpec('optional', false)]]) {
        const f = buildFixture({ withArchify: false, withInteractive: true });
        const rr = await renderViaLiveDiagram(knd, specObj, f.interactivePath, f.caseDir);
        const rc = rr.status === 0 ? (await runLiveDiagramCli(['check', knd, f.interactivePath], f.caseDir)) : { status: 9 };
        const cfg = JSON.parse(readFileSync(f.cfgPath, 'utf8'));
        cfg.interactiveDiagrams[0].kind = knd;
        cfg.interactiveDiagrams[0].sha256 = sha256File(f.interactivePath);
        writeFileSync(f.cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        const rep = await runScriptAsync(checkReportScript, f.cfgPath, f.caseDir, ['--check-active-ids']);
        const cats = new Set((rep.json?.failures ?? []).map(x => x.category));
        results.push({
          name: `N24b (${knd}): optional citationMode with valid citations passes live-diagram check but fails closed in check-report.mjs`,
          kind: 'negative',
          passed: rr.status === 0 && rc.status === 0 && rep.status === 1 && cats.has('interactive-diagram-canvas'),
          expected: ['interactive-diagram-canvas'],
          observed: [...cats],
        });
      }

      // N24c: source-index alias + plain ref-link inside article rejected
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-node-binding'], 'N24c-1: data-diagram-source-index alias cannot substitute #diagram-source-index', ({ html }) => {
        const patched = html.replace('id="diagram-source-index"', 'data-diagram-source-index="1"');
        return { hit: patched !== html, html: patched };
      });
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-cite-class'], 'N24c-2: plain ref-link inside #diagram-source-index article (even on unverified msg) rejected', ({ html }) => {
        const marker = '<article class="idx-item" data-item-id="msg:id:m2" data-msg-id="m2" data-certainty="unverified">';
        const idx = html.indexOf(marker);
        if (idx === -1) return { hit: false, html };
        const artEnd = html.indexOf('</article>', idx);
        if (artEnd === -1) return { hit: false, html };
        const patched = html.slice(0, artEnd) + '<a class="ref-link" href="https://example.com/docs">docs</a>' + html.slice(artEnd);
        return { hit: true, html: patched };
      });

      // N24d: forged unverified mismatch & missing .is-unverified class
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-canvas', 'interactive-diagram-node-binding'], 'N24d-1: sequence msg missing .is-unverified or mismatching <article> data-certainty rejected when skipping cites', ({ html }) => {
        const p1 = html.replaceAll('msg-label-trigger is-unverified', 'msg-label-trigger');
        const p2 = p1.replace('<article class="idx-item" data-item-id="msg:id:m2" data-msg-id="m2" data-certainty="unverified">', '<article class="idx-item" data-item-id="msg:id:m2" data-msg-id="m2" data-certainty="verified">');
        return { hit: p1 !== html && p2 !== p1, html: p2 };
      });

      // N24e: flow spoofing interactive-sequence & cross-panel certainty inconsistency
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-canvas'], 'N24e: flow config cannot pass with data-diagram-kind="interactive-sequence"', ({ html }) => ({
        hit: true,
        html,
        patchCfg: (c) => {
          delete c.interactiveDiagrams[0].kind;
          c.expectedIdentity.interactiveDiagrams[0] = { id: c.interactiveDiagrams[0].id, html: c.interactiveDiagrams[0].sha256 };
        },
      }));
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-node-binding'], 'N24f: sequence tabs cross-panel certainty conflict on shared msg:id:m1 rejected', ({ html }) => {
        const first = html.indexOf('data-item-id="msg:id:m1"');
        const second = first !== -1 ? html.indexOf('data-item-id="msg:id:m1"', first + 10) : -1;
        if (second === -1) return { hit: false, html };
        const snipEnd = html.indexOf('>', second);
        const oldTag = html.slice(html.lastIndexOf('<g ', second), snipEnd + 1);
        const newTag = oldTag.replace('msg-label-trigger', 'msg-label-trigger is-unverified').replace('data-certainty="verified"', 'data-certainty="unverified"');
        const patched = html.slice(0, html.lastIndexOf('<g ', second)) + newTag + html.slice(snipEnd + 1);
        return { hit: patched !== html, html: patched };
      });

      // N24g: build-check-config rejects kind:"erd" and expectedIdentity detects sequence->lifecycle kind tampering
      {
        const badIn = resolve(p24Fixture.caseDir, 'bad-kind-in.json');
        writeFileSync(badIn, JSON.stringify({
          report: 'pkg/report.html',
          sources: [{ ...gitSource, root: relative(p24Fixture.caseDir, gitRoot).split('\\').join('/') }],
          diagrams: [],
          interactiveDiagrams: [{ id: 'core-flow', html: 'pkg/diagrams/core-flow.html', kind: 'erd' }],
          workspaceMaterials: [],
        }), 'utf8');
        const rBad = await runProcessAsync(process.execPath, [buildCfgScript, badIn, resolve(p24Fixture.caseDir, 'bad-out.json')], { cwd: p24Fixture.caseDir, encoding: 'utf8' });
        results.push({
          name: 'N24g-1: build-check-config rejects invalid kind="erd"',
          kind: 'negative',
          passed: rBad.status === 2 && rBad.stderr.includes('kind must be'),
          detail: { status: rBad.status, stderr: rBad.stderr.trim() },
        });
      }
      await cloneAndCheckMutation(results, p24Fixture, ['incremental-identity', 'interactive-diagram-canvas'], 'N24g-2: tampering kind in expectedIdentity.interactiveDiagrams triggers incremental-identity failure', ({ html }) => ({
        hit: true,
        html,
        patchCfg: (c) => {
          c.interactiveDiagrams[0].kind = 'lifecycle';
        },
      }));
    }
  }, { serial: true, after: ['P24'] });

  cases.add("P24-browser-negatives", async (results) => {
    if (p24Fixture) {
      await cloneAndCheckMutation(results, p24Fixture, ['interactive-diagram-script-source-url'], 'N24h-2: extra blob URL field inside verified #sequence-meta expectedLinks entry rejected', ({ html }) => {
        const m = /<script id="sequence-meta" type="application\/json">([\s\S]*?)<\/script>/i.exec(html);
        if (!m) return { hit: false, html };
        const meta = JSON.parse(m[1]);
        const key = Object.keys(meta.expectedLinks || {})[0];
        if (!key || !Array.isArray(meta.expectedLinks[key]) || !meta.expectedLinks[key][0]) return { hit: false, html };
        meta.expectedLinks[key][0].extra = `https://example.com/demo/repo/blob/${gitSource.revision}/src/secret.ts#L9`;
        const patched = html.replace(m[0], `<script id="sequence-meta" type="application/json">${JSON.stringify(meta)}</script>`);
        return { hit: patched !== html, html: patched };
      });
    }
  }, { serial: true, after: ['P24'] });

  cases.add("P23-browser-negatives", async (results) => {
    if (p23Fixture) {
      await cloneAndCheckMutation(results, p23Fixture, ['interactive-diagram-canvas'], 'N24d-2: lifecycle unverified tr-trigger missing .edge-unverified rejected', ({ html }) => {
        const patched = html.replace('class="edge-label-group edge-unverified tr-trigger"', 'class="edge-label-group edge-blue tr-trigger"');
        return { hit: patched !== html, html: patched };
      });
      await cloneAndCheckMutation(results, p23Fixture, ['interactive-diagram-node-binding'], 'N24h-1: replacing <details id="diagram-source-index"> with <div id="diagram-source-index"> rejected', ({ html }) => {
        const m = /<details\b[^>]*id="diagram-source-index"[^>]*>/.exec(html);
        if (!m) return { hit: false, html };
        const idx = m.index;
        const endTag = html.indexOf('</details>', idx);
        if (endTag === -1) return { hit: false, html };
        const patched = html.slice(0, idx) + '<div id="diagram-source-index">' + html.slice(idx + m[0].length, endTag) + '</div>' + html.slice(endTag + '</details>'.length);
        return { hit: true, html: patched };
      });
    }
  }, { serial: true, after: ['P23'] });

  // P25: Full 4-diagram F-03 offload drill (flow tabs + class + lifecycle + sequence + real valid PNG static previews + build-check-config + check-report-browser)
  let p25Drill = null;
  cases.add("P25", async (results) => {
    caseCounter += 1;
    const drillDir = resolve(workRoot, `case-drill-${caseCounter}`);
    const pkgDir = resolve(drillDir, 'pkg');
    const diagDir = resolve(pkgDir, 'diagrams');
    const recDir = resolve(drillDir, 'receipts');
    mkdirSync(diagDir, { recursive: true });
    mkdirSync(recDir, { recursive: true });

    const c1 = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const c2 = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    const dSpecs = [
      {
        id: 'd-flow', kind: 'flow', path: resolve(diagDir, 'd-flow.html'),
        spec: {
          diagramId: 'd-flow', title: '多视角流程图', citationMode: 'v3-strict',
          views: [
            {
              id: 'overview', tabLabel: '总览视角', width: 920, height: 340,
              nodes: [
                { id: 'fn1', title: 'Entry', code: 'start()', tone: 'blue', x: 60, y: 110, w: 200, h: 88, citations: [c1] },
                { id: 'fn2', title: 'Worker', code: 'runStep()', tone: 'green', x: 400, y: 110, w: 200, h: 88, citations: [c2] },
              ],
              edges: [{ id: 'fe1', from: 'fn1', to: 'fn2', tone: 'blue', points: [[260, 154], [400, 154]], label: 'dispatch', labelPos: [330, 134] }],
            },
            {
              id: 'compact', tabLabel: '次视角', width: 760, height: 260,
              nodes: [
                { id: 'fn1', title: 'Entry', code: 'start()', tone: 'blue', x: 60, y: 70, w: 200, h: 88, citations: [c1] },
                { id: 'fn2', title: 'Worker', code: 'runStep()', tone: 'green', x: 360, y: 70, w: 200, h: 88, citations: [c2] },
              ],
              edges: [{ id: 'fe2', from: 'fn1', to: 'fn2', tone: 'green', points: [[260, 114], [360, 114]], label: 'done', labelPos: [310, 96] }],
            },
          ],
        },
      },
      {
        id: 'd-class', kind: 'class', path: resolve(diagDir, 'd-class.html'),
        spec: {
          diagramId: 'd-class', title: '核心实体类图', citationMode: 'v3-strict', columns: 2,
          types: [
            { id: 'ct1', label: 'TaskPolicy', zhName: '策略', kind: 'record', tone: 'purple', row: 0, col: 0, summary: '策略配置', citations: [c1], attributes: [{ name: 'mode', type: 'Mode', zhLabel: '模式', explanation: '运行模式配置', citations: [c1], enumValues: [{ value: 'auto', zh: '自动' }] }] },
            { id: 'ct2', label: 'Runner', zhName: '执行器', kind: 'class', tone: 'blue', row: 0, col: 1, summary: '运行入口', citations: [c2] },
          ],
          relationships: [{ id: 'cr1', from: 'ct1', to: 'ct2', kind: 'dependency', label: '约束', explanation: '策略驱动运行' }],
        },
      },
      {
        id: 'd-lifecycle', kind: 'lifecycle', path: resolve(diagDir, 'd-lifecycle.html'),
        spec: { ...makeLifecycleSpec('v3-strict'), diagramId: 'd-lifecycle' },
      },
      {
        id: 'd-sequence', kind: 'sequence', path: resolve(diagDir, 'd-sequence.html'),
        spec: { ...makeSequenceSpec('v3-strict', true), diagramId: 'd-sequence' },
      },
    ];

    let allRendered = true;
    const diagramFailures = [];
    for (const ds of dSpecs) {
      const rr = await renderViaLiveDiagram(ds.kind, ds.spec, ds.path, drillDir);
      const rc = rr.status === 0 ? (await runLiveDiagramCli(['check', ds.kind, ds.path], drillDir)) : { status: 9 };
      if (rr.status !== 0 || rc.status !== 0) {
        allRendered = false;
        diagramFailures.push({ diagram: ds.id, render: rr.status, renderStderr: rr.stderr,
          check: rc.status, receipt: rc.json, checkStderr: rc.stderr });
      }
    }

    // Valid static Archify artifact & dual-theme real PNG previews
    const aSpec = resolve(diagDir, 'arch-1.json');
    const aHtml = resolve(diagDir, 'arch-1.html');
    const pLightPkg = resolve(diagDir, 'arch-1-light.png');
    const pDarkPkg = resolve(diagDir, 'arch-1-dark.png');
    const pLightRaw = resolve(recDir, 'arch-1-1440-light.png');
    const pDarkRaw = resolve(recDir, 'arch-1-1440-dark.png');
    const pLight2048 = resolve(recDir, 'arch-1-2048-light.png');
    const pDark2048 = resolve(recDir, 'arch-1-2048-dark.png');
    writeFileSync(aSpec, JSON.stringify({
      diagram_type: 'architecture',
      meta: { quality_profile: 'showcase', repository: { url: gitSource.origin, revision: gitSource.revision } },
      components: [{ id: 'comp1', label: 'Core', sources: [{ path: 'src/app.ts', line: 1, end_line: 3 }] }],
    }, null, 2), 'utf8');
    writeFileSync(aHtml, '<!doctype html><html><body><h1>Static Archify</h1></body></html>', 'utf8');
    const pngLightBuf = makeValidPng(1440, 900, [240, 245, 255]);
    const pngDarkBuf = makeValidPng(1440, 900, [15, 23, 42]);
    const png2048L = makeValidPng(2048, 1320, [240, 245, 255]);
    const png2048D = makeValidPng(2048, 1320, [15, 23, 42]);
    writeFileSync(pLightRaw, pngLightBuf);
    writeFileSync(pDarkRaw, pngDarkBuf);
    writeFileSync(pLight2048, png2048L);
    writeFileSync(pDark2048, png2048D);
    writeFileSync(pLightPkg, pngLightBuf);
    writeFileSync(pDarkPkg, pngDarkBuf);
    const aSpecSha = sha256File(aSpec);
    const aHtmlSha = sha256File(aHtml);
    const aDel = resolve(recDir, 'arch-1.delivery.json');
    const aFin = resolve(recDir, 'arch-1.finalize.json');
    const aBc = resolve(recDir, 'arch-1.browser.json');
    const aVc = resolve(recDir, 'arch-1.visual.json');
    writeFileSync(aDel, JSON.stringify({ status: 'pass', ok: true, receiptId: 'rcpt-drill', specification: { sha256: aSpecSha }, artifact: { sha256: aHtmlSha } }), 'utf8');
    writeFileSync(aFin, JSON.stringify({
      command: 'finalize', status: 'pass', ok: true, specification: { sha256: aSpecSha }, artifact: { sha256: aHtmlSha },
      stages: {
        validate: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
        deliver: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
        check: { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
        'browser-check': { status: 'pass', exitCode: 0, ok: true, receipt: { ok: true } },
      },
    }), 'utf8');
    writeFileSync(aBc, JSON.stringify({ status: 'pass', ok: true, provenance: 'current', deliveryReceiptId: 'rcpt-drill', artifact: { sha256: aHtmlSha } }), 'utf8');
    writeFileSync(aVc, JSON.stringify({
      status: 'pass', ok: true, provenance: 'current', deliveryReceiptId: 'rcpt-drill', artifact: { sha256: aHtmlSha },
      captures: {
        screenshots: [
          { width: 1440, height: 900, theme: 'light', file: 'arch-1-1440-light.png' },
          { width: 1440, height: 900, theme: 'dark', file: 'arch-1-1440-dark.png' },
          { width: 2048, height: 1320, theme: 'light', file: 'arch-1-2048-light.png' },
          { width: 2048, height: 1320, theme: 'dark', file: 'arch-1-2048-dark.png' },
        ],
      },
      sidecars: {
        files: [
          { file: 'arch-1-1440-light.png', sha256: sha256Buf(pngLightBuf) },
          { file: 'arch-1-1440-dark.png', sha256: sha256Buf(pngDarkBuf) },
          { file: 'arch-1-2048-light.png', sha256: sha256Buf(png2048L) },
          { file: 'arch-1-2048-dark.png', sha256: sha256Buf(png2048D) },
        ],
      },
    }), 'utf8');

    const reportPath = resolve(pkgDir, 'report.html');
    const cMain = citation(gitSource, 'src/app.ts', 1, 3, pkgDir, drillDir).html;
    const cDrawer = citation(gitSource, 'src/app.ts', 4, 6, pkgDir, drillDir).html;
    let repHtml = readFileSync(reportShellPath, 'utf8');
    const embedBlocks = [
      `<p>主路径见核心源码 ${cMain}</p>`,
      `<details class="drawer"><summary>次级例外</summary><p>次级详情 ${cDrawer}</p></details>`,
      `<figure><img src="diagrams/arch-1-light.png" data-light="diagrams/arch-1-light.png" data-dark="diagrams/arch-1-dark.png" width="1440" height="900" alt="Arch preview"><figcaption><a href="diagrams/arch-1.html">只看图</a> <a href="diagrams/arch-1.json">图源</a></figcaption></figure>`,
      ...dSpecs.map(ds =>
        `<figure class="interactive-diagram-figure" data-diagram-id="${ds.id}"><iframe src="diagrams/${ds.id}.html" data-diagram-id="${ds.id}" title="${ds.id}" height="420"></iframe><figcaption class="diagram-bar"><span>${ds.id}</span><span class="diagram-actions"><a href="diagrams/${ds.id}.html">独立打开</a></span></figcaption></figure>`,
      ),
    ].join('\n');
    repHtml = repHtml.replace('</section>', `${embedBlocks}\n</section>`);
    writeFileSync(reportPath, repHtml, 'utf8');

    const buildIn = resolve(drillDir, 'drill-build.json');
    const cfgPath = resolve(drillDir, 'check.json');
    writeFileSync(buildIn, JSON.stringify({
      report: relative(drillDir, reportPath).split('\\').join('/'),
      sources: [{ ...gitSource, root: relative(drillDir, gitRoot).split('\\').join('/') }],
      diagrams: [{
        id: 'arch-1',
        spec: 'pkg/diagrams/arch-1.json',
        html: 'pkg/diagrams/arch-1.html',
        delivery: 'receipts/arch-1.delivery.json',
        finalize: 'receipts/arch-1.finalize.json',
        browser: 'receipts/arch-1.browser.json',
        visual: 'receipts/arch-1.visual.json',
        sourceId: 'demo',
        previews: { light: 'pkg/diagrams/arch-1-light.png', dark: 'pkg/diagrams/arch-1-dark.png' },
      }],
      interactiveDiagrams: dSpecs.map(ds => ({ id: ds.id, html: `pkg/diagrams/${ds.id}.html`, kind: ds.kind })),
      workspaceMaterials: [],
      includeExpectedIdentity: true,
    }, null, 2), 'utf8');
    const rb = await runProcessAsync(process.execPath, [buildCfgScript, buildIn, cfgPath, '--skill-root', skillRoot], { cwd: drillDir, encoding: 'utf8' });
    const cr = rb.status === 0 ? (await runScriptAsync(checkReportScript, cfgPath, drillDir, ['--check-active-ids'])) : { status: 9 };
    const cp = rb.status === 0 ? (await runScriptAsync(checkPackageScript, cfgPath, drillDir)) : { status: 9 };
    const da = await runProcessAsync('python', [deliveryAuditScript, reportPath, '--json'], { cwd: drillDir, encoding: 'utf8' });
    const browserOut = resolve(recDir, 'report-browser.json');
    const br = rb.status === 0 ? (await runBrowserCheck(reportPath, ['--config', cfgPath, '--out', browserOut], drillDir)) : { status: 9 };

    const drillPassed = allRendered && rb.status === 0 && cr.status === 0 && cp.status === 0 && da.status === 0
      && br.status === 0 && br.json?.status === 'PASS'
      && (br.json?.interactiveIframesChecked?.length === 4)
      && (br.json?.imagesChecked?.length === 2)
      && br.json?.applicability?.drawersApplicable === true
      && br.json?.applicability?.citeTooltipApplicable === true;
    if (drillPassed) p25Drill = { drillDir, reportPath, cfgPath, pkgDir, recDir };

    results.push({
      name: 'P25 (F-03 drill): 4 live-diagram types (flow+class+lifecycle+sequence) + dual-theme static previews pass check-report-browser.mjs --config in single run',
      kind: 'positive',
      passed: drillPassed,
      detail: {
        elapsedMs: br.elapsedMs ?? null,
        ...(br.diag && { diag: br.diag }),
        build: rb.status,
        ...(diagramFailures.length && { diagramFailures }),
        checkReport: cr.status,
        ...(cr.status !== 0 && { reportFailures: cr.json?.failures, reportStderr: cr.stderr }),
        checkPackage: cp.status,
        deliveryAudit: da.status,
        browserStatus: br.status,
        receiptStatus: br.json?.status ?? null,
        iframes: br.json?.interactiveIframesChecked?.length ?? 0,
        images: br.json?.imagesChecked?.length ?? 0,
        applicability: br.json?.applicability ?? null,
        violations: br.json?.violations ?? null,
      },
    });
  }, { serial: true });

  // P26: Minimal report whose only a.cite sits inside collapsed <details.drawer> -> citeTooltipApplicable:false & PASS/0
  cases.add("P26", async (results, workRoot) => {
    caseCounter += 1;
    const cDir = resolve(workRoot, `case-hidden-cite-${caseCounter}`);
    const pDir = resolve(cDir, 'pkg');
    mkdirSync(pDir, { recursive: true });
    const rPath = resolve(pDir, 'report.html');
    const cHidden = citation(gitSource, 'src/app.ts', 1, 3, pDir, cDir).html;
    let h = readFileSync(reportShellPath, 'utf8');
    h = h.replace('</section>', `<p>不含可见引用的导读段</p><details class="drawer"><summary>折叠引用</summary><p>详情 ${cHidden}</p></details></section>`);
    writeFileSync(rPath, h, 'utf8');
    const br = await runBrowserCheck(rPath, [], cDir);
    results.push({
      name: 'P26: report with citations solely inside collapsed <details.drawer> returns citeTooltipApplicable:false and PASS/0',
      kind: 'positive',
      passed: br.status === 0 && br.json?.status === 'PASS' && br.json?.applicability?.citeTooltipApplicable === false,
      detail: { status: br.status, applicability: br.json?.applicability, violations: br.json?.violations, ...(br.diag && { diag: br.diag }) },
    });
  });

  // N25 cases clone the finished P25 drill before writing any mutation.
  // Alias and browser-discovery probes additionally take exclusive slots.
  async function runBrowserMutationNeg(results, expectedCheck, expectedStatus, name, mutateFn) {
    if (!p25Drill) {
      results.push({ name, kind: 'negative', passed: false, reason: 'missing P25 baseline' });
      return;
    }
    caseCounter += 1;
    const cDir = resolve(workRoot, `case-bneg-${caseCounter}`);
    cpSync(p25Drill.drillDir, cDir, { recursive: true });
    const pkgDir = resolve(cDir, 'pkg');
    const rPath = resolve(pkgDir, 'report.html');
    const cfgPath = resolve(cDir, 'check.json');
    const mut = mutateFn({ cDir, pkgDir, rPath, cfgPath });
    if (!mut.hit) {
      results.push({ name, kind: 'negative', passed: false, reason: 'mutation-miss', detail: mut });
      return;
    }
    const br = await runBrowserCheck(rPath, mut.skipConfig ? (mut.extraArgs ?? []) : ['--config', cfgPath, ...(mut.extraArgs ?? [])], cDir);
    const checks = new Set((br.json?.violations ?? []).map(v => v.check));
    const ok = br.status === expectedStatus && (expectedStatus === 2 ? br.json?.status === 'UNVERIFIED' : br.json?.status === 'FAIL')
      && (!expectedCheck || checks.has(expectedCheck))
      && (!mut.extraAssert || mut.extraAssert(br));
    results.push({ name, kind: 'negative', passed: ok, expectedCheck, expectedStatus,
      observedStatus: br.status, observedChecks: [...checks], reason: br.json?.reason,
      detail: br.diag ? { detail: br.json?.detail, diag: br.diag } : br.json?.detail,
      violations: br.json?.violations });
  }

  cases.add("N25a", async (results) => {
    await runBrowserMutationNeg(results, 'interactive-iframe-handshake', 1, 'N25a: broken iframe rpr-diagram-ready/resize handshake fails browser check', ({ pkgDir }) => {
      const fPath = resolve(pkgDir, 'diagrams', 'd-sequence.html');
      const s = readFileSync(fPath, 'utf8');
      const patched = s.replace("type: 'rpr-diagram-ready'", "type: 'broken-ready'").replace("type: 'rpr-diagram-resize'", "type: 'broken-resize'");
      if (patched === s) return { hit: false };
      writeFileSync(fPath, patched, 'utf8');
      return { hit: true, skipConfig: true };
    });
  }, { after: ['P25'], shardCost: 100 });

  cases.add("N25b", async (results) => {
    await runBrowserMutationNeg(results, 'preview-image-identity', 1, 'N25b: mismatched dark static preview image fails dual-chain --config check', ({ pkgDir }) => {
      const darkPng = resolve(pkgDir, 'diagrams', 'arch-1-dark.png');
      writeFileSync(darkPng, makeValidPng(1440, 900, [220, 38, 38]));
      return { hit: true };
    });
  }, { after: ['P25'] });

  cases.add("N25c", async (results) => {
    await runBrowserMutationNeg(results, 'external-network-attempt', 1, 'N25c: isolated Worker subtarget startup http:// & ws:// attempts caught by autoAttach hooks', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const workerSnippet = `<script>const wBlob = new Blob(["try{fetch('http://127.0.0.1:9/sub');}catch{}try{new WebSocket('ws://127.0.0.1:9/ws');}catch{}"], {type:'application/javascript'}); new Worker(URL.createObjectURL(wBlob));</script></body>`;
      const patched = s.replace('</body>', workerSnippet);
      if (patched === s) return { hit: false };
      writeFileSync(rPath, patched, 'utf8');
      return {
        hit: true,
        skipConfig: true,
        extraAssert: (br) => {
          const vs = (br.json?.violations ?? []).filter(v => v.check === 'external-network-attempt');
          const hasHttp = vs.some(v => v.detail.includes('http://127.0.0.1:9/sub') && v.targetType === 'worker');
          const hasWs = vs.some(v => v.detail.includes('ws://127.0.0.1:9/ws') && v.targetType === 'worker');
          const hasWorkerTarget = (br.json?.observedTargets ?? []).some(t => t.targetType === 'worker');
          return hasHttp && hasWs && hasWorkerTarget;
        },
      };
    });
  }, { after: ['P25'] });

  cases.add("N25d", async (results) => {
    await runBrowserMutationNeg(results, 'report-horizontal-overflow', 1, 'N25d: 390px horizontal overflow fails browser check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace('</section>', '<div style="width:900px;height:20px;">overflow</div></section>');
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25e", async (results) => {
    await runBrowserMutationNeg(results, 'interactive-iframe-height-mismatch', 1, 'N25e: short diagram stuck at 2400px iframe height fails natural height upper bound', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace('const clamped = Math.max(260, Math.min(2400, Math.ceil(msg.height)));', 'const clamped = 2400;');
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'], shardCost: 130 });

  cases.add("N25f", async (results) => {
    await runBrowserMutationNeg(results, 'theme-sync-mismatch', 1, 'N25f: breaking parent-to-iframe rpr-theme-change sync fails browser check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace("type: 'rpr-theme-change'", "type: 'rpr-theme-noop'");
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25g", async (results) => {
    await runBrowserMutationNeg(results, 'cite-tooltip-hover-bridge', 1, 'N25g: visible a.cite tooltip hover bridge failure fails browser check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace(
        /tooltip\.addEventListener\('pointerenter',\s*\(\)\s*=>\s*\{[\s\S]*?\}\);/,
        "tooltip.addEventListener('pointerenter', () => {});",
      );
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25h", async (results) => {
    await runBrowserMutationNeg(results, 'interactive-iframe-missing', 1, 'N25h: removing active iframe declared in check.json fails browser check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const targetRe = /<figure class="interactive-diagram-figure" data-diagram-id="d-lifecycle">[\s\S]*?<\/figure>/;
      const patched = s.replace(targetRe, '');
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s };
    });
  }, { after: ['P25'] });

  cases.add("N25i-1", async (results, workRoot) => {
    await runBrowserMutationNeg(results, null, 2, 'N25i-1: nonexistent --browser returns UNVERIFIED (exit 2)', () => ({
      hit: true,
      skipConfig: true,
      extraArgs: ['--browser', resolve(workRoot, 'no-such-chrome.exe')],
    }));
  }, { serial: true, after: ['P25'] });

  cases.add("N25i-2", async (results) => {
    await runBrowserMutationNeg(results, null, 2, 'N25i-2: --out aliasing report HTML returns UNVERIFIED (exit 2)', ({ rPath }) => ({
      hit: true,
      extraArgs: ['--out', rPath],
    }));
  }, { serial: true, after: ['P25'] });

  cases.add("N25i-3", async (results) => {
    await runBrowserMutationNeg(results, null, 2, 'N25i-3: --out aliasing declared interactive diagram returns UNVERIFIED (exit 2)', ({ pkgDir }) => ({
      hit: true,
      extraArgs: ['--out', resolve(pkgDir, 'diagrams', 'd-sequence.html')],
    }));
  }, { serial: true, after: ['P25'] });

  cases.add("N25j", async (results) => {
    await runBrowserMutationNeg(results, 'preview-image-identity', 1, 'N25j: swapping data-light and data-dark preview paths fails theme-bound check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace(
        'src="diagrams/arch-1-light.png" data-light="diagrams/arch-1-light.png" data-dark="diagrams/arch-1-dark.png"',
        'src="diagrams/arch-1-dark.png" data-light="diagrams/arch-1-dark.png" data-dark="diagrams/arch-1-light.png"',
      );
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s };
    });
  }, { after: ['P25'] });

  cases.add("N25l", async (results) => {
    await runBrowserMutationNeg(results, 'drawers-toggle-failed', 1, 'N25l: disconnected #toggle-drawers button fails drawer expansion verification', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace(
        "drawersBtn.addEventListener('click', () => {",
        "if (false) drawersBtn.addEventListener('click', () => {",
      );
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25m", async (results) => {
    await runBrowserMutationNeg(results, 'cite-tooltip-keyboard', 1, 'N25m: removed window scroll reposition listener fails cite tooltip scroll check', ({ rPath }) => {
      const s = readFileSync(rPath, 'utf8');
      const patched = s.replace(
        "window.addEventListener('scroll', () => { if (activeCite && !tooltip.hidden) positionTooltip(activeCite); }, { passive: true });",
        "/* scroll reposition disabled */",
      );
      writeFileSync(rPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25n", async (results) => {
    await runBrowserMutationNeg(results, 'standalone-nojs-views', 1, 'N25n: hiding .nojs-view-title and SVG content inside .view-panel fails standalone No-JS check', ({ pkgDir }) => {
      const fPath = resolve(pkgDir, 'diagrams', 'd-sequence.html');
      const s = readFileSync(fPath, 'utf8');
      const patched = s.replace('</style>', '.view-panel .nojs-view-title, .view-panel svg { display: none !important; }\n.view-panel { min-height: 40px; }\n</style>');
      writeFileSync(fPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  // Early-exit output guards do not need the P25 browser drill or its artifacts.
  cases.add("N25k", async (results) => {
    const { caseDir: kDir, reportPath: kReport, cfgPath: kCfg } =
      buildFixture({ withArchify: false, withInteractive: false });
    const repBefore = readFileSync(kReport);
    const cfgBefore = readFileSync(kCfg);

    const r1 = await runBrowserCheck(kReport, ['--live-diagram', resolve(kDir, 'missing-ld'), '--out', kReport], kDir, null);
    const j1 = r1.json;
    results.push({
      name: 'N25k-1: missing --live-diagram with --out aliasing report preserves report bytes and returns UNVERIFIED (exit 2)',
      kind: 'negative',
      passed: r1.status === 2 && j1?.status === 'UNVERIFIED' && j1?.reason === 'output-aliases-input' && readFileSync(kReport).equals(repBefore),
      detail: { status: r1.status, reason: j1?.reason, bytesPreserved: readFileSync(kReport).equals(repBefore), ...(r1.diag && { diag: r1.diag }) },
    });

    const r2 = await runBrowserCheck(resolve(kDir, 'missing-report.html'), ['--config', kCfg, '--live-diagram', liveDiagramCli, '--out', kCfg], kDir, null);
    const j2 = r2.json;
    results.push({
      name: 'N25k-2: missing report with --out aliasing --config preserves config bytes and returns UNVERIFIED (exit 2)',
      kind: 'negative',
      passed: r2.status === 2 && j2?.status === 'UNVERIFIED' && j2?.reason === 'output-aliases-input' && readFileSync(kCfg).equals(cfgBefore),
      detail: { status: r2.status, reason: j2?.reason, bytesPreserved: readFileSync(kCfg).equals(cfgBefore), ...(r2.diag && { diag: r2.diag }) },
    });

    const nullCfg = resolve(kDir, 'null-config.json');
    writeFileSync(nullCfg, 'null', 'utf8');
    const r3 = await runBrowserCheck(kReport, ['--config', nullCfg, '--live-diagram', liveDiagramCli], kDir, null);
    const j3 = r3.json;
    results.push({
      name: 'N25k-3: JSON null --config returns structured UNVERIFIED (exit 2, invalid-config-json) instead of uncaught TypeError',
      kind: 'negative',
      passed: r3.status === 2 && j3?.status === 'UNVERIFIED' && j3?.reason === 'invalid-config-json',
      detail: { status: r3.status, reason: j3?.reason, stderr: r3.stderr?.trim(), ...(r3.diag && { diag: r3.diag }) },
    });

    const hardlinkOut = resolve(kDir, 'report-hardlink.html');
    let linkCreated = false;
    try { linkSync(kReport, hardlinkOut); linkCreated = true; } catch {}
    if (linkCreated) {
      const r4 = await runBrowserCheck(kReport, ['--live-diagram', resolve(kDir, 'missing-ld'), '--out', hardlinkOut], kDir, null);
      const j4 = r4.json;
      results.push({
        name: 'N25k-4: missing --live-diagram with --out hardlink aliasing report preserves report bytes and returns UNVERIFIED (exit 2)',
        kind: 'negative',
        passed: r4.status === 2 && j4?.status === 'UNVERIFIED' && j4?.reason === 'output-aliases-input' && readFileSync(kReport).equals(repBefore),
        detail: { status: r4.status, reason: j4?.reason, bytesPreserved: readFileSync(kReport).equals(repBefore), ...(r4.diag && { diag: r4.diag }) },
      });
    }
  }, { serial: true });

  cases.add("N25o-1", async (results) => {
    await runBrowserMutationNeg(results, 'standalone-nojs-views', 1, 'N25o-1: removing all .nojs-view-title headings in multi-view tabs fails standalone No-JS check', ({ pkgDir }) => {
      const fPath = resolve(pkgDir, 'diagrams', 'd-sequence.html');
      const s = readFileSync(fPath, 'utf8');
      const patched = s.replace(/<h2 class="nojs-view-title">[\s\S]*?<\/h2>/g, '');
      writeFileSync(fPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  cases.add("N25o-2", async (results) => {
    await runBrowserMutationNeg(results, 'standalone-nojs-index', 1, 'N25o-2: hiding all #diagram-source-index <article> entries fails standalone No-JS index check', ({ pkgDir }) => {
      const fPath = resolve(pkgDir, 'diagrams', 'd-sequence.html');
      const s = readFileSync(fPath, 'utf8');
      const patched = s.replace('</style>', '#diagram-source-index article { display: none !important; }\n</style>');
      writeFileSync(fPath, patched, 'utf8');
      return { hit: patched !== s, skipConfig: true };
    });
  }, { after: ['P25'] });

  // P27: responsive layoutMode sequence passes dual-viewport standalone No-JS checks in check-report-browser.mjs
  // + N25p: responsive layoutMode stuck showing compact on both 1440px and 390px fails breakpoint check
  cases.add("P27", async (results, workRoot) => {
    caseCounter += 1;
    const rpDir = resolve(workRoot, `case-resp-${caseCounter}`);
    const rPkgDir = resolve(rpDir, 'pkg');
    const rDiagDir = resolve(rPkgDir, 'diagrams');
    mkdirSync(rDiagDir, { recursive: true });
    const c1 = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const c2 = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    const parts = [
      { id: 'cli', title: 'Caller', role: '调用方', kind: 'actor', tone: 'blue', citations: [c1] },
      { id: 'srv', title: 'Engine', role: '调度引擎', kind: 'service', tone: 'green', citations: [c2] },
    ];
    const msgs = [
      { id: 'm1', seqLabel: '1', from: 'cli', to: 'srv', kind: 'sync', label: 'startRun()', activate: 'to', note: '提交运行请求', citations: [c1] },
      { id: 'm2', seqLabel: '2', from: 'srv', to: 'cli', kind: 'reply', label: '200 queued', deactivate: 'from', note: '返回排队句柄', citations: [c2] },
    ];
    const respSpec = {
      diagramId: 'd-seq-resp',
      title: '响应式双视角时序图',
      citationMode: 'v3-strict',
      layoutMode: 'responsive',
      views: [
        { id: 'compact', minWidth: 0, participants: parts, messages: msgs },
        { id: 'wide', minWidth: 720, participants: parts, messages: msgs },
      ],
    };
    const seqHtml = resolve(rDiagDir, 'd-seq-resp.html');
    const rr = await renderViaLiveDiagram('sequence', respSpec, seqHtml, rpDir);
    const rc = rr.status === 0 ? (await runLiveDiagramCli(['check', 'sequence', seqHtml], rpDir)) : { status: 9 };
    const rRep = resolve(rPkgDir, 'report.html');
    let rh = readFileSync(reportShellPath, 'utf8');
    rh = rh.replace('</section>', `<figure class="interactive-diagram-figure" data-diagram-id="d-seq-resp"><iframe src="diagrams/d-seq-resp.html" data-diagram-id="d-seq-resp" title="responsive sequence" height="420"></iframe><figcaption class="diagram-bar"><span>responsive sequence</span><span class="diagram-actions"><a href="diagrams/d-seq-resp.html">独立打开</a></span></figcaption></figure></section>`);
    writeFileSync(rRep, rh, 'utf8');
    const br = (rr.status === 0 && rc.status === 0) ? (await runBrowserCheck(rRep, [], rpDir)) : { status: 9 };
    results.push({
      name: 'P27: responsive live-diagram sequence passes dual-viewport (1440x900 + 390x844) standalone No-JS checks in check-report-browser.mjs',
      kind: 'positive',
      passed: rr.status === 0 && rc.status === 0 && br.status === 0 && br.json?.status === 'PASS',
      detail: { render: rr.status, liveCheck: rc.status, browserStatus: br.status, violations: br.json?.violations ?? null, ...(br.diag && { diag: br.diag }) },
    });

    if (rr.status === 0) {
      const stuckHtml = readFileSync(seqHtml, 'utf8').replace(
        '</style>',
        'html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width="0"] { display: block !important; }\nhtml:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width="720"] { display: none !important; }\n</style>',
      );
      writeFileSync(seqHtml, stuckHtml, 'utf8');
      const brStuck = await runBrowserCheck(rRep, [], rpDir);
      const checksStuck = new Set((brStuck.json?.violations ?? []).map(v => v.check));
      results.push({
        name: 'N25p: responsive layoutMode stuck on compact panel across 1440px and 390px fails standalone-nojs-views',
        kind: 'negative',
        passed: brStuck.status === 1 && checksStuck.has('standalone-nojs-views'),
        detail: { status: brStuck.status, checks: [...checksStuck], ...(brStuck.diag && { diag: brStuck.diag }) },
      });
    }
  }, { serial: true });

  // P28 + N25q: tall (> 2400px) interactive diagram wheel-scrollability across desktop + mobile 390x844
  cases.add("P28", async (results, workRoot) => {
    caseCounter += 1;
    const tDir = resolve(workRoot, `case-tall-${caseCounter}`);
    const tPkgDir = resolve(tDir, 'pkg');
    const tDiagDir = resolve(tPkgDir, 'diagrams');
    mkdirSync(tDiagDir, { recursive: true });
    const c1 = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const c2 = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    const tallParts = [
      { id: 'cli', title: 'Caller', role: '调用方', kind: 'actor', tone: 'blue', citations: [c1] },
      { id: 'srv', title: 'Engine', role: '调度引擎', kind: 'service', tone: 'green', citations: [c2] },
    ];
    const tallMsgs = Array.from({ length: 68 }, (_, idx) => ({
      id: `m${idx + 1}`,
      seqLabel: String(idx + 1),
      from: idx % 2 === 0 ? 'cli' : 'srv',
      to: idx % 2 === 0 ? 'srv' : 'cli',
      kind: idx % 2 === 0 ? 'sync' : 'reply',
      label: `step_${idx + 1}()`,
      certainty: idx % 2 === 0 ? 'verified' : 'unverified',
      note: `步骤 ${idx + 1}`,
      ...(idx % 2 === 0 ? { citations: [c1] } : {}),
    }));
    const tallSpec = {
      diagramId: 'd-seq-tall',
      title: '超长时序滚底验证图',
      citationMode: 'v3-strict',
      views: [{ id: 'main', tabLabel: '完整长链路', participants: tallParts, messages: tallMsgs }],
    };
    const tallHtml = resolve(tDiagDir, 'd-seq-tall.html');
    const rr = await renderViaLiveDiagram('sequence', tallSpec, tallHtml, tDir);
    const tRep = resolve(tPkgDir, 'report.html');
    let th = readFileSync(reportShellPath, 'utf8');
    th = th.replace('</section>', `<figure class="interactive-diagram-figure" data-diagram-id="d-seq-tall"><iframe src="diagrams/d-seq-tall.html" data-diagram-id="d-seq-tall" title="tall sequence" height="420"></iframe><figcaption class="diagram-bar"><span>tall sequence</span><span class="diagram-actions"><a href="diagrams/d-seq-tall.html">独立打开</a></span></figcaption></figure></section>`);
    writeFileSync(tRep, th, 'utf8');
    const br = rr.status === 0 ? (await runBrowserCheck(tRep, [], tDir)) : { status: 9 };
    const tallPassed = rr.status === 0 && br.status === 0 && br.json?.status === 'PASS';
    results.push({
      name: 'P28: tall (>2400px) interactive sequence passes real CDP wheel scrollability on both desktop and 390px mobile',
      kind: 'positive',
      passed: tallPassed,
      detail: { render: rr.status, browserStatus: br.status, violations: br.json?.violations ?? null, ...(br.diag && { diag: br.diag }) },
    });

    if (tallPassed) {
      const noWheelHtml = readFileSync(tallHtml, 'utf8').replace(
        '</style>',
        '@media (max-width: 480px) { html, body { overflow-y: hidden !important; } }\n</style>',
      );
      writeFileSync(tallHtml, noWheelHtml, 'utf8');
      const brBlocked = await runBrowserCheck(tRep, [], tDir);
      const tallNegHits = (brBlocked.json?.violations ?? []).filter(v => v.viewport === 'mobile-390x844' && v.check === 'interactive-iframe-tall-scroll');
      results.push({
        name: 'N25q: tall (>2400px) diagram with overflow-y:hidden at 390px fails interactive-iframe-tall-scroll on mobile-390x844',
        kind: 'negative',
        passed: brBlocked.status === 1 && tallNegHits.length > 0,
        detail: { status: brBlocked.status, mobileTallHits: tallNegHits.length, checks: (brBlocked.json?.violations ?? []).map(v => `${v.viewport}:${v.check}`), ...(brBlocked.diag && { diag: brBlocked.diag }) },
      });
    }
  });

  // v10.6 (iteration-18): real scenario producer, strict report consumer, and offline browser.
  function makeScenarioSpec(citationMode = 'v3-strict') {
    const entry = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const request = { source: gitSource, path: 'src/app.ts', start: 4, end: 6 };
    const ack = { source: archSource, path: 'pkg/worker.js', start: 1, end: 2 };
    const archived = { source: archSource, path: 'pkg/worker.js', start: 3, end: 4 };
    return {
      diagramId: 'core-flow',
      title: '后台任务异步取消推演',
      citationMode,
      entryStepId: 'idle',
      columns: [{ id: 'control', title: '控制端' }, { id: 'backend', title: '后台' }],
      nodes: [
        {
          id: 'parent', columnId: 'control', title: '控制会话', tone: 'blue', citations: [entry],
          headBadge: { key: 'status' },
          blocks: [{ id: 'actions', kind: 'slots', items: [
            { id: 'display', title: '等待任务输入' },
            { id: 'cancel', title: '请求取消', mechanismId: 'cancel-request' },
          ] }],
        },
        {
          id: 'worker', columnId: 'backend', title: '后台执行器', tone: 'green', citations: [archived],
          headBadge: { key: 'status' },
          blocks: [{ id: 'history', kind: 'track', heading: '上下文记录', slotCount: 2 }],
        },
      ],
      edges: [
        { id: 'send', from: 'parent', to: 'worker', action: '派发任务' },
        { id: 'signal', from: 'parent', to: 'worker', fromSlot: 'cancel', action: '投递取消信号' },
        { id: 'ack', from: 'worker', to: 'parent', action: '回写确认', citations: [ack] },
      ],
      mechanisms: [
        { id: 'shared', title: '读取任务状态', citations: [entry] },
        { id: 'cancel-request', title: '投递取消请求', stage: 'request', stageGroup: 'cancel-flow', citations: [request] },
        { id: 'cancel-ack', title: '确认停止并回写', stage: 'acknowledge', stageGroup: 'cancel-flow', citations: [archived] },
        { id: 'index-only', title: '后台清理约束', citations: [request] },
      ],
      initialFields: { status: { text: 'idle', tone: 'slate' } },
      steps: [
        { id: 'idle', title: '等待派发', tone: 'slate', caption: '尚无后台任务，等待控制端首次发出指令。', mechanismIds: ['shared'], hops: [] },
        {
          id: 'run', title: '派发工作', tone: 'green', caption: '控制端启动后台任务，执行器写入第一轮上下文。',
          mechanismIds: ['shared'],
          hops: [{ id: 'dispatch', edgeId: 'send', capsule: '派发任务' }],
          fieldDeltas: [{ key: 'status', text: 'running', tone: 'green' }],
          trackUpdates: [{ nodeId: 'worker', blockId: 'history', slots: [
            { kind: 'active', tag: '第 1 轮', text: '生成结果' }, { kind: 'empty', tag: '第 2 轮', text: '待命' },
          ] }],
        },
        {
          id: 'request', title: '请求取消', tone: 'red', caption: '控制端投递取消信号，后台处于取消中并继续等待安全检查点。',
          mechanismIds: ['cancel-request', 'shared'], highlightSlots: ['cancel'],
          hops: [{ id: 'cancel-hop', edgeId: 'signal', mechanismId: 'cancel-request', capsule: '投递取消信号' }],
          fieldDeltas: [{ key: 'status', text: 'cancelling', tone: 'amber' }],
        },
        {
          id: 'acknowledge', title: '后台确认', tone: 'blue', caption: '执行器抵达检查点并归档上下文，向控制端回写已取消。',
          mechanismIds: ['cancel-ack'],
          hops: [{ id: 'ack-hop', edgeId: 'ack', capsule: '回写已取消' }],
          fieldDeltas: [{ key: 'status', text: 'cancelled', tone: 'red' }],
        },
      ],
    };
  }

  function scenarioReplace(text, target, update) {
    const matches = typeof target === 'string'
      ? text.split(target).length - 1
      : [...text.matchAll(new RegExp(target.source, `${target.flags.replace('g', '')}g`))].length;
    if (matches !== 1) throw new Error(`mutation expected one match for ${target}, found ${matches}`);
    const patched = text.replace(target, typeof update === 'string' ? () => update : update);
    if (patched === text) throw new Error(`mutation left ${target} unchanged`);
    return patched;
  }

  function scenarioRequire(condition, message) {
    if (!condition) throw new Error(message);
  }

  function scenarioJson(html, id, update) {
    const tag = new RegExp(`(<script id="${id}" type="application/json">)([\\s\\S]*?)(</script>)`);
    return scenarioReplace(html, tag, (_, open, json, close) => {
      const value = JSON.parse(json);
      const before = JSON.stringify(value);
      update(value);
      const after = JSON.stringify(value);
      scenarioRequire(after !== before, `JSON mutation left #${id} unchanged`);
      return `${open}${after}${close}`;
    });
  }

  function scenarioArticle(html, owner, update) {
    const re = new RegExp(`<article\\b[^>]* data-item-id="${owner}"[^>]*>[\\s\\S]*?</article>`);
    return scenarioReplace(html, re, update);
  }

  let scenarioFixture, scenarioBuildIn, scenarioBuiltCfg, scenarioManifest;
  if (!options.shardPlan) {
    scenarioFixture = buildFixture({ withArchify: false, withInteractive: true, useArchiveInChild: true });
    scenarioBuildIn = resolve(scenarioFixture.caseDir, 'scenario-build.json');
    scenarioBuiltCfg = resolve(scenarioFixture.caseDir, 'scenario-check.json');
    scenarioManifest = {
      report: 'pkg/report.html',
      sources: [gitSource, archSource],
      diagrams: [],
      interactiveDiagrams: [{ id: 'core-flow', html: 'pkg/diagrams/core-flow.html', kind: 'scenario' }],
      workspaceMaterials: [],
      includeExpectedIdentity: true,
    };
  }

  async function buildScenarioConfig(input, output, cwd) {
    return await runProcessAsync(process.execPath, [buildCfgScript, input, output, '--skill-root', skillRoot], { cwd, encoding: 'utf8' });
  }

  let scenarioBaseline = null;
  cases.add("scenario-static-baseline", async (results) => {
    const { caseDir, interactivePath } = scenarioFixture;
    const spec = makeScenarioSpec();
    const render = await renderViaLiveDiagram('scenario', spec, interactivePath, caseDir);
    const liveCheck = render.status === 0 ? (await runLiveDiagramCli(['check', 'scenario', interactivePath], caseDir)) : null;
    writeFileSync(scenarioBuildIn, JSON.stringify(scenarioManifest), 'utf8');
    const build = await buildScenarioConfig(scenarioBuildIn, scenarioBuiltCfg, caseDir);
    const cfg = build.status === 0 ? JSON.parse(readFileSync(scenarioBuiltCfg, 'utf8')) : null;
    const cr = cfg ? (await runScriptAsync(checkReportScript, scenarioBuiltCfg, caseDir, ['--check-active-ids'])) : null;
    const cp = cfg ? (await runScriptAsync(checkPackageScript, scenarioBuiltCfg, caseDir)) : null;
    let coverage = null;
    if (render.status === 0) {
      const html = readFileSync(interactivePath, 'utf8');
      const { tags, anchors } = inspectCitations(html, scenarioManifest.sources, dirname(interactivePath), caseDir);
      const runtime = JSON.parse(tags.find(t => t.attrs.id === 'scenario-runtime').scriptBody);
      const { steps } = runtime;
      const citedSources = new Set(anchors.filter(a => a.inSourceArticle).map(a => a.attrs['data-source-id']));
      coverage = {
        dualSources: citedSources.has('demo') && citedSources.has('arch'),
        unboundSlot: tags.some(t => t.attrs['data-slot-id'] === 'display' && !Object.hasOwn(t.attrs, 'data-owner-id')),
        explicitEdge: steps[3].hops.some(h => h.ownerId === 'edge:ack'),
        borrowedEdge: steps[1].hops.some(h => h.ownerId === 'mech:shared'),
        emptyStep: steps[0].hops.length === 0,
        blankInactiveCapsule: tags.some(t => t.attrs.class === 'msg-capsule' && t.attrs['data-edge-id'] === 'send' && t.attrs['data-owner-id'] === ''),
        sharedMechanism: steps.slice(0, 3).every(step => step.mechanismIds.includes('shared')),
        indexOnlyMechanism: tags.some(t => t.isSourceArticle && t.articleItemId === 'mech:index-only')
          && steps.every(step => !step.mechanismIds.includes('index-only')),
        asyncReverseAck: steps[2].fields.status.text === 'cancelling' && steps[3].fields.status.text === 'cancelled'
          && spec.edges.some(e => e.id === 'ack' && e.from === 'worker' && e.to === 'parent'),
      };
      if (cfg) scenarioBaseline = { html, cfg };
    }
    results.push({
      name: 'P29: scenario CLI with dual sources, empty entry, shared/index-only mechanisms and async reverse acknowledgement passes full static chain',
      kind: 'positive',
      passed: render.status === 0 && liveCheck?.status === 0 && liveCheck?.json?.status === 'PASS'
        && build.status === 0 && cfg?.expectedIdentity?.interactiveDiagrams?.[0]?.kind === 'scenario'
        && cr?.status === 0 && cr.json?.status === 'PASS' && cp?.status === 0 && cp.json?.status === 'PASS'
        && coverage && Object.values(coverage).every(Boolean),
      detail: {
        render: render.status, renderError: render.status !== 0 ? render.stderr : undefined, coverage,
        liveCheck: liveCheck?.status, liveFailures: liveCheck?.status !== 0 ? (liveCheck?.json?.violations ?? liveCheck?.stderr) : undefined,
        build: build.status, buildError: build.status !== 0 ? build.stderr : undefined,
        checkReport: cr?.status, reportFailures: cr?.json?.failures, checkPackage: cp?.status, packageFailures: cp?.json?.failures,
      },
    });
  }, { serial: true });

  function cloneScenarioFixture() {
    // Preserve the relative paths from the cloned package to the suite archive.
    const caseDir = mkdtempSync(join(dirname(scenarioFixture.caseDir), 'scenario-mutation-'));
    cpSync(scenarioFixture.caseDir, caseDir, { recursive: true });
    return {
      caseDir,
      interactivePath: resolve(caseDir, relative(scenarioFixture.caseDir, scenarioFixture.interactivePath)),
      configPath: resolve(caseDir, basename(scenarioBuiltCfg)),
    };
  }

  async function scenarioStaticNeg(results, label, category, mutate, code = 1) {
    const name = `N26: scenario ${label}`;
    if (!scenarioBaseline) {
      results.push({ name, kind: 'negative', passed: false, reason: 'missing scenario baseline' });
      return;
    }
    const { html, cfg: original } = scenarioBaseline;
    const cfg = structuredClone(original);
    const { caseDir, interactivePath, configPath } = cloneScenarioFixture();
    try {
      const patched = (await mutate(html, cfg)) ?? html;
      scenarioRequire(patched !== html || JSON.stringify(cfg) !== JSON.stringify(original), 'mutation made no change');
      writeFileSync(interactivePath, patched, 'utf8');
      cfg.interactiveDiagrams[0].sha256 = sha256File(interactivePath);
      cfg.expectedIdentity.interactiveDiagrams[0].html = cfg.interactiveDiagrams[0].sha256;
      writeFileSync(configPath, JSON.stringify(cfg), 'utf8');
      const run = await runScriptAsync(checkReportScript, configPath, caseDir, ['--check-active-ids']);
      const observed = [...new Set((run.json?.failures ?? []).map(f => f.category))];
      results.push({
        name, kind: 'negative',
        passed: run.status === code && run.json?.status === 'FAIL' && observed.includes(category),
        detail: { status: run.status, expected: category, observed, failures: observed.includes(category) ? undefined : run.json?.failures },
      });
    } catch (error) {
      results.push({ name, kind: 'negative', passed: false, reason: error.message });
    }
  }

  const scCanvas = 'interactive-diagram-canvas';
  const scOwner = 'interactive-diagram-node-binding';
  const scReader = 'interactive-diagram-reader-step';
  const scRuntime = 'interactive-diagram-scenario-runtime';
  const scScript = 'interactive-diagram-script-source-url';

  cases.add("scenario-static-negatives", async (results) => {
    await scenarioStaticNeg(results, 'optional renderer output with full valid citations', scCanvas, async () => {
      const { caseDir, interactivePath } = scenarioFixture;
      const rr = await renderViaLiveDiagram('scenario', makeScenarioSpec('optional'), interactivePath, caseDir);
      scenarioRequire(rr.status === 0, `optional render failed: ${rr.stderr}`);
      const html = readFileSync(interactivePath, 'utf8');
      const { tags, anchors, failures } = inspectCitations(html, scenarioManifest.sources, dirname(interactivePath), caseDir);
      scenarioRequire(tags.some(t => t.diagramKindAttr === 'interactive-scenario' && t.attrs['data-citation-mode'] === 'optional')
        && failures.length === 0 && tags.filter(t => t.isSourceArticle).every(t =>
          anchors.some(a => a.articleItemId === t.articleItemId && a.attrs.class === 'cite')), 'optional fixture did not retain valid citations on every owner');
      return html;
    });
    await scenarioStaticNeg(results, 'unknown declared kind', 'schema-input', (_, cfg) => {
      cfg.interactiveDiagrams[0].kind = 'scenraio';
    }, 2);
    await scenarioStaticNeg(results, 'missing declared kind', scCanvas, (_, cfg) => { delete cfg.interactiveDiagrams[0].kind; });
    for (const kind of ['flow', 'class', 'lifecycle', 'sequence']) {
      await scenarioStaticNeg(results, `cross-type declaration ${kind}`, scCanvas, (_, cfg) => {
        cfg.interactiveDiagrams[0].kind = kind;
      });
    }
    await scenarioStaticNeg(results, 'expectedIdentity kind tampering', 'incremental-identity', (_, cfg) => {
      cfg.expectedIdentity.interactiveDiagrams[0].kind = 'sequence';
    });
    {
      const name = 'N26: scenario build-check-config rejects misspelled manifest kind';
      const input = resolve(scenarioFixture.caseDir, 'scenario-invalid-build.json');
      const output = resolve(scenarioFixture.caseDir, 'scenario-invalid-out.json');
      const manifest = structuredClone(scenarioManifest);
      manifest.interactiveDiagrams[0].kind = 'scenraio';
      writeFileSync(input, JSON.stringify(manifest), 'utf8');
      scenarioRequire(JSON.parse(readFileSync(input, 'utf8')).interactiveDiagrams[0].kind === 'scenraio', 'manifest kind mutation missed');
      const r = await buildScenarioConfig(input, output, scenarioFixture.caseDir);
      results.push({
        name, kind: 'negative',
        passed: r.status === 2 && /interactiveDiagrams\[0\]\.kind must be .*"scenario"/.test(r.stderr) && !existsSync(output),
        detail: { status: r.status, stderr: r.stderr.trim() },
      });
    }

    for (const [label, category, from, to] of [
      ['missing stage kind', scCanvas, 'data-diagram-kind="interactive-scenario"', 'data-removed-kind="interactive-scenario"'],
      ['padded stage kind', scCanvas, 'data-diagram-kind="interactive-scenario"', 'data-diagram-kind=" interactive-scenario "'],
      ['duplicate stage', scCanvas, '<section class="stage-panel" id="stage-panel">', '<section class="stage-panel" id="stage-panel" data-diagram-kind="interactive-scenario">'],
      ['mismatched diagram id', scCanvas, 'data-diagram-id="core-flow" data-diagram-kind=', 'data-diagram-id="other-id" data-diagram-kind='],
      ['mismatched geometry contract', scCanvas, 'data-geometry-contract="1"', 'data-geometry-contract="0"'],
      ['missing architecture SVG', scCanvas, '<svg class="arch-svg"', '<svg class="removed-arch-svg"'],
      ['missing exact index', scOwner, '<details id="diagram-source-index" open>', '<details id="alt-index" open>'],
      ['duplicate exact index', scOwner, '</body>', '<details id="diagram-source-index"></details></body>'],
      ['same-type node-head owner swap', scOwner, 'class="node-head-trigger" data-owner-id="node:parent"', 'class="node-head-trigger" data-owner-id="node:worker"'],
      ['wrong active mechanism type', scOwner, 'id="active-mech-btn" data-popover-ref="mech:shared"', 'id="active-mech-btn" data-popover-ref="node:parent"'],
      ['wrong message capsule owner type', scOwner, 'class="msg-capsule" data-edge-id="ack" data-owner-id="edge:ack"', 'class="msg-capsule" data-edge-id="ack" data-owner-id="node:parent"'],
    ]) {
      await scenarioStaticNeg(results, label, category, html => scenarioReplace(html, from, to));
    }
    await scenarioStaticNeg(results, 'wrong slot mechanism type', scOwner, html => scenarioReplace(html,
      /(<g class="slot-item[^"]*" data-slot-id="cancel"[^>]*data-owner-id=")mech:cancel-request"/, (_, prefix) => `${prefix}node:parent"`));

    await scenarioStaticNeg(results, 'orphan node article owner', scOwner, html => scenarioArticle(html, 'node:parent', article =>
      scenarioReplace(article, 'data-item-id="node:parent"', 'data-item-id="node:unmounted"')));
    await scenarioStaticNeg(results, 'orphan edge article owner', scOwner, html => scenarioArticle(html, 'edge:ack', article =>
      scenarioReplace(article, 'data-item-id="edge:ack"', 'data-item-id="edge:unmounted"')));
    await scenarioStaticNeg(results, 'duplicate owner', scOwner, html => scenarioArticle(html, 'node:worker', article =>
      scenarioReplace(article, 'data-item-id="node:worker"', 'data-item-id="node:parent"')));
    await scenarioStaticNeg(results, 'duplicate article fragment id', scOwner, html => scenarioArticle(html, 'node:worker', article =>
      scenarioReplace(article, 'id="idx-node_worker"', 'id="idx-node_parent"')));
    await scenarioStaticNeg(results, 'unverified owner without citation', scOwner, html => scenarioArticle(html, 'mech:index-only', article =>
      scenarioReplace(
        scenarioReplace(article, '<article class="idx-item"', '<article data-certainty="unverified" class="idx-item"'),
        /<a [^>]* class="cite">[\s\S]*?<\/a>/, '',
      )));
    await scenarioStaticNeg(results, 'index owner kind/prefix mismatch', scOwner, html => scenarioArticle(html, 'edge:ack', article =>
      scenarioReplace(article, 'data-owner-kind="edge"', 'data-owner-kind="mechanism"')));
    await scenarioStaticNeg(results, 'stray item-id', scCanvas, html => scenarioReplace(html, '<div class="step-strip">', '<div class="step-strip" data-item-id="node:parent">'));
    await scenarioStaticNeg(results, 'article ref-link', 'interactive-diagram-cite-class', html => scenarioArticle(html, 'mech:index-only', article =>
      scenarioReplace(article, '</article>', '<a class="ref-link" href="#idx-node_parent">see parent</a></article>')));
    await scenarioStaticNeg(results, 'article plain anchor', 'interactive-diagram-cite-class', html => scenarioArticle(html, 'mech:index-only', article =>
      scenarioReplace(article, '</article>', '<a href="#idx-node_parent">see parent</a></article>')));
    await scenarioStaticNeg(results, 'non-reader anchor outside articles within index', scOwner, html =>
      scenarioReplace(html, '<ol class="reader-steps">', '<a href="#idx-node_parent">see parent</a><ol class="reader-steps">'));

    const archiveHref = citation(archSource, 'pkg/worker.js', 1, 2, dirname(scenarioFixture.interactivePath)).attrs.href;
    const gitHref = citation(gitSource, 'src/app.ts', 1, 3, dirname(scenarioFixture.interactivePath)).attrs.href;
    await scenarioStaticNeg(results, 'archive citation digest mismatch', 'citation-binding', html => scenarioArticle(html, 'edge:ack', article =>
      scenarioReplace(article, `data-digest="${archSource.sha256}"`, `data-digest="${'0'.repeat(64)}"`)));
    await scenarioStaticNeg(results, 'archive file digest mismatch', 'archive-identity', (_, cfg) => {
      cfg.sources.find(s => s.id === 'arch').sha256 = '0'.repeat(64);
    });
    await scenarioStaticNeg(results, 'archive range exceeds source', 'source-range', html => scenarioArticle(html, 'edge:ack', article => {
      const outOfRange = citation(archSource, 'pkg/worker.js', 1, 8, dirname(scenarioFixture.interactivePath));
      return scenarioReplace(article, /<a [^>]* class="cite">[\s\S]*?<\/a>/, outOfRange.html);
    }));

    const inReaderCard = (html, stepId, update) => scenarioReplace(html,
      new RegExp(`<li class="reader-step" data-reader-step-id="${stepId}">[\\s\\S]*?(?=\\n  <(?:ul class="reader-hops"|p class="reader-empty"))`), update);
    for (const [label, dest] of [
      ['node target', '#idx-node_parent'], ['edge target', '#idx-edge_ack'],
      ['missing target', '#idx-mech_missing'], ['outgoing URL', 'https://example.com/docs'],
      ['same-type wrong step mechanism', '#idx-mech_cancel-ack'],
    ]) {
      await scenarioStaticNeg(results, `reader link ${label}`, scReader, html => inReaderCard(html, 'request', card =>
        scenarioReplace(card, 'href="#idx-mech_cancel-request"', `href="${dest}"`)));
    }
    await scenarioStaticNeg(results, 'reader adds another step’s valid mechanism', scReader, html => inReaderCard(html, 'request', card =>
      scenarioReplace(card, /(<p class="reader-mechs">[^\n]+)<\/p>/, (_, head) =>
        `${head} · <a class="reader-mech-link" href="#idx-mech_cancel-ack">确认退出</a></p>`)));
    await scenarioStaticNeg(results, 'reader link moved outside the index', scReader, html => {
      const target = /<a class="reader-mech-link" href="#idx-mech_cancel-ack">[^<]+<\/a>/;
      const link = html.match(target)?.[0];
      scenarioRequire(Boolean(link), 'acknowledgement reader link missing');
      return scenarioReplace(scenarioReplace(html, target, ''), '</body>', `${link}</body>`);
    });
    await scenarioStaticNeg(results, 'reader link follows an implicit list-item close', scReader, html => inReaderCard(html, 'idle', card =>
      scenarioReplace(card, '<p class="reader-mechs">', '<li class="not-a-reader-step"><p class="reader-mechs">')));
    await scenarioStaticNeg(results, 'reader link carries citation markers', scReader, html => inReaderCard(html, 'request', card =>
      scenarioReplace(card, '<a class="reader-mech-link" href="#idx-mech_cancel-request">', '<a class="reader-mech-link" data-source-id="demo" href="#idx-mech_cancel-request">')));
    await scenarioStaticNeg(results, 'ordinary external navigation outside index', scOwner, html =>
      scenarioReplace(html, '</body>', '<a href="https://example.com/docs">external navigation</a></body>'));
    await scenarioStaticNeg(results, 'schemeless-slash https: external navigation outside index', scOwner, html =>
      scenarioReplace(html, '</body>', '<a href="https:example.com/docs">external navigation</a></body>'));

    for (const [label, mutate] of [
      ['broken mechanism reference', m => { m.steps[1].mechanismIds[0] = 'missing'; }],
      ['broken hop edge reference', m => { m.steps[1].hops[0].edgeId = 'missing'; }],
      ['hop mechanism exists but belongs to a different step', m => { m.steps[1].hops[0].mechanismId = 'cancel-ack'; }],
      ['hop ignores edge-owned citation', m => { m.steps[3].hops[0].ownerId = 'mech:cancel-ack'; }],
      ['borrowed edge cites a different mechanism', m => { m.steps[1].hops[0].ownerId = 'mech:cancel-request'; }],
    ]) {
      await scenarioStaticNeg(results, `runtime ${label}`, scRuntime, html => scenarioJson(html, 'scenario-runtime', mutate));
    }
    await scenarioStaticNeg(results, 'runtime script missing', scRuntime, html =>
      scenarioReplace(html, /<script id="scenario-runtime" type="application\/json">[\s\S]*?<\/script>/, ''));

    await scenarioStaticNeg(results, 'meta takes another owner’s verified href', scScript, html => scenarioJson(html, 'scenario-meta', meta => {
      scenarioRequire(!meta.expectedLinksByOwner['node:parent'].some(link => link.href === archiveHref), 'cross-owner href already belongs to parent');
      meta.expectedLinksByOwner['node:parent'][0].href = archiveHref;
    }));
    await scenarioStaticNeg(results, 'meta duplicates expected owner', scScript, html => scenarioJson(html, 'scenario-meta', meta => {
      meta.expectedOwnerIds[1] = meta.expectedOwnerIds[0];
    }));
    await scenarioStaticNeg(results, 'meta drops an expected link map owner', scScript, html => scenarioJson(html, 'scenario-meta', meta => {
      delete meta.expectedLinksByOwner['edge:ack'];
    }));
    await scenarioStaticNeg(results, 'meta empty list for a valid owner', scScript, html => scenarioJson(html, 'scenario-meta', meta => {
      meta.expectedLinksByOwner['edge:ack'] = [];
    }));
    await scenarioStaticNeg(results, 'meta citation must have cite kind', scScript, html => scenarioJson(html, 'scenario-meta', meta => {
      meta.expectedLinksByOwner['edge:ack'][0].kind = 'ref';
    }));
    await scenarioStaticNeg(results, 'meta duplicate script ID', scScript, html =>
      scenarioReplace(html, '</body>', '<script id="scenario-meta" type="application/json">{}</script></body>'));
    await scenarioStaticNeg(results, 'meta executable same-name script', scScript, html =>
      scenarioReplace(html, '<script id="scenario-meta" type="application/json">', '<script id="scenario-meta">'));
    await scenarioStaticNeg(results, 'meta duplicate JSON key conceals archive source URL', scScript, html =>
      scenarioReplace(html, /(<script id="scenario-meta" type="application\/json">\s*\{)/, (_, open) =>
        `${open}"note":${JSON.stringify(archiveHref)},"note":"ordinary text",`));
    await scenarioStaticNeg(results, 'unclosed meta at EOF with duplicate JSON key conceals Git source URL', scScript, html => {
      const metaRe = /<script id="scenario-meta" type="application\/json">([\s\S]*?)<\/script>/;
      const match = html.match(metaRe);
      scenarioRequire(Boolean(match), 'scenario-meta script missing');
      const patchedBody = scenarioReplace(match[1], /^\s*\{/,
        `{"evil":${JSON.stringify(gitHref)},"evil":"ok",`);
      return `${scenarioReplace(html, metaRe, '')}\n<script id="scenario-meta" type="application/json">${patchedBody}`;
    });
    await scenarioStaticNeg(results, 'meta bad JSON', scScript, html =>
      scenarioReplace(html, /(<script id="scenario-meta" type="application\/json">)[\s\S]*?(<\/script>)/, (_, open, close) => `${open}{bad${close}`));
    for (const [sourceName, href, owner] of [['Git', gitHref, 'node:parent'], ['archive', archiveHref, 'edge:ack']]) {
      await scenarioStaticNeg(results, `meta link label hides a ${sourceName} source URL`, scScript, html => scenarioJson(html, 'scenario-meta', meta => {
        scenarioRequire(meta.expectedLinksByOwner[owner][0].href === href, 'expected a verified link with exactly the same href');
        meta.expectedLinksByOwner[owner][0].label = href;
      }));
      await scenarioStaticNeg(results, `meta other field hides a ${sourceName} source URL`, scScript, html => scenarioJson(html, 'scenario-meta', meta => {
        meta.expectedLinksByOwner[owner][0].extra = href;
      }));
      await scenarioStaticNeg(results, `runtime field hides a ${sourceName} source URL`, scScript, html => scenarioJson(html, 'scenario-runtime', runtime => {
        runtime.steps[0].caption = href;
      }));
      await scenarioStaticNeg(results, `executable script hides a ${sourceName} source URL`, scScript, html =>
        scenarioReplace(html, '</body>', `<script>void ${JSON.stringify(href)};</script></body>`));
    }

    {
      const name = 'P29b: scenario natural-language token with #L1 (no path separator or extension) does not false-positive';
      if (!scenarioBaseline) {
        results.push({ name, kind: 'positive', passed: false, reason: 'missing P29 baseline' });
      } else {
        const { caseDir, interactivePath, configPath } = cloneScenarioFixture();
        const { html: origHtml, cfg: origCfg } = scenarioBaseline;
        const cfg = structuredClone(origCfg);
        try {
          let html = scenarioJson(origHtml, 'scenario-meta', m => {
            m.expectedLinksByOwner['node:parent'][0].label = '说明一 队列#L1 演示';
          });
          html = scenarioJson(html, 'scenario-runtime', rt => {
            rt.steps[0].caption = '说明一 队列#L1 演示';
          });
          writeFileSync(interactivePath, html, 'utf8');
          const digest = sha256File(interactivePath);
          cfg.interactiveDiagrams[0].sha256 = digest;
          cfg.expectedIdentity.interactiveDiagrams[0].html = digest;
          writeFileSync(configPath, JSON.stringify(cfg), 'utf8');
          const cr = await runScriptAsync(checkReportScript, configPath, caseDir, ['--check-active-ids']);
          results.push({
            name, kind: 'positive',
            passed: cr.status === 0 && cr.json?.status === 'PASS',
            detail: { status: cr.status, failures: cr.json?.failures },
          });
        } catch (error) {
          results.push({ name, kind: 'positive', passed: false, reason: error.message });
        }
      }
    }
  }, { after: ['scenario-static-baseline'], shardCost: 110 });

  let scenarioDrill = null;
  cases.add("scenario-browser-baseline", async (results) => {
    const name = 'P30: five live-diagram types plus two static preview themes pass in a single shell browser run';
    if (!p25Drill || !scenarioBaseline) {
      results.push({ name, kind: 'positive', passed: false, reason: 'missing P25 or P29 fixture' });
    } else {
      const cwd = resolve(workRoot, 'scenario-five-diagram-drill');
      cpSync(p25Drill.drillDir, cwd, { recursive: true });
      const reportPath = resolve(cwd, 'pkg/report.html');
      const childPath = resolve(cwd, 'pkg/diagrams/core-flow.html');
      writeFileSync(childPath, scenarioBaseline.html, 'utf8');
      const relChild = 'diagrams/core-flow.html';
      const frame = `<figure class="interactive-diagram-figure" data-diagram-id="core-flow"><iframe src="${relChild}" data-diagram-id="core-flow" title="场景推演" height="420"></iframe><figcaption class="diagram-bar"><span>场景推演</span><a href="${relChild}">独立打开</a></figcaption></figure>`;
      const shell = readFileSync(reportPath, 'utf8');
      const sectionEnd = shell.indexOf('</section>');
      scenarioRequire(sectionEnd >= 0 && !shell.includes(relChild), 'could not place scenario iframe in P25 shell');
      writeFileSync(reportPath, shell.slice(0, sectionEnd) + frame + shell.slice(sectionEnd), 'utf8');

      const input = resolve(cwd, 'drill-build.json');
      const cfgPath = resolve(cwd, 'check.json');
      const manifest = JSON.parse(readFileSync(input, 'utf8'));
      manifest.sources.push(archSource);
      manifest.interactiveDiagrams.push(...scenarioManifest.interactiveDiagrams);
      writeFileSync(input, JSON.stringify(manifest), 'utf8');
      const build = await buildScenarioConfig(input, cfgPath, cwd);
      const cr = build.status === 0 ? (await runScriptAsync(checkReportScript, cfgPath, cwd, ['--check-active-ids'])) : null;
      const cp = build.status === 0 ? (await runScriptAsync(checkPackageScript, cfgPath, cwd)) : null;
      const receiptPath = resolve(cwd, 'receipts/scenario-browser.json');
      const browser = build.status === 0 ? (await runBrowserCheck(reportPath, ['--config', cfgPath, '--out', receiptPath], cwd)) : null;
      const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null;
      const frames = receipt?.interactiveIframesChecked ?? [];
      const expectedFrames = manifest.interactiveDiagrams;
      const assetsMatch = frames.length === expectedFrames.length && expectedFrames.every(d => {
        const frame = frames.find(f => f.id === d.id);
        const file = resolve(cwd, d.html);
        return frame && frame.sha256 === sha256File(file)
          && resolve(fileURLToPath(frame.loadedUrl)) === file && sha256File(frame.path) === frame.sha256;
      });
      const images = receipt?.imagesChecked ?? [];
      const previewsMatch = images.length === 2 && ['light', 'dark'].every(theme =>
        images.some(img => img.theme === theme && img.observedTheme === theme
          && resolve(fileURLToPath(img.currentSrc)) === resolve(cwd, manifest.diagrams[0].previews[theme])
          && img.actualSha === sha256File(resolve(cwd, manifest.diagrams[0].previews[theme]))));
      const scenarios = receipt?.scenarioChecks;
      const step = scenarios?.embedded.find(x => x.id === 'core-flow' && x.action === 'step');
      const idx = scenarios?.embedded.find(x => x.id === 'core-flow' && x.action === 'index');
      const noJs = scenarios?.standaloneNoJs ?? [];
      const bothReaderViewports = noJs.length === 2 && ['1440x900', '390x844'].every(viewport =>
        noJs.some(x => x.viewport === viewport && x.idxVisible && x.viewsReadable && !x.rootOv
          && x.toolbarHidden && x.stepsReadable && x.stepIds.join(',') === 'idle,run,request,acknowledge'));
      const playback = scenarios?.playback ?? [];
      const stayedPaused = playback.length === 4 && ['theme-toggled', 'theme-restored', 'audit', 'read'].every(phase =>
        playback.some(s => s.id === 'core-flow' && s.phase === phase && s.playing === '0'));
      const passed = build.status === 0 && cr?.status === 0 && cp?.status === 0
        && browser?.status === 0 && browser.json?.status === 'PASS' && receipt?.status === 'PASS'
        && assetsMatch && previewsMatch && step?.ok && !step.peerDrift && step.initialStep === 'idle'
        && step.switchedStep === 'run' && step.restoredStep === 'idle' && idx?.ok && !idx.peerDrift
        && bothReaderViewports && stayedPaused;
      if (build.status === 0) scenarioDrill = { cwd };
      results.push({
        name, kind: 'positive', passed,
        detail: { build: build.status, checkReport: cr?.status, reportFailures: cr?.json?.failures, checkPackage: cp?.status,
          browser: browser?.status, receipt: receipt?.status, assetsMatch, previewsMatch, bothReaderViewports, stayedPaused,
          step, index: idx, violations: receipt?.violations, reason: receipt?.reason, elapsedMs: browser?.elapsedMs, ...(browser?.diag && { diag: browser.diag }) },
      });
    }
  }, { serial: true, after: ['P25', 'scenario-static-baseline'] });

  async function scenarioBrowserNeg(results, name, expected, mutate, extraArgs = [], assertReceipt = () => true) {
    name = `N27: scenario ${name}`;
    if (!scenarioDrill) {
      results.push({ name, kind: 'negative', passed: false, reason: 'missing five-diagram fixture' });
      return;
    }
    caseCounter += 1;
    const cwd = resolve(workRoot, `scenario-browser-neg-${caseCounter}`);
    cpSync(scenarioDrill.cwd, cwd, { recursive: true });
    const child = resolve(cwd, 'pkg/diagrams/core-flow.html');
    const cfgPath = resolve(cwd, 'check.json');
    const receiptPath = resolve(cwd, 'receipts/scenario-negative.json');
    try {
      const html = readFileSync(child, 'utf8');
      const patched = mutate(html);
      scenarioRequire(patched !== html, 'browser mutation made no change');
      writeFileSync(child, patched, 'utf8');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      cfg.interactiveDiagrams.find(d => d.id === 'core-flow').sha256 = sha256File(child);
      writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
      const br = await runBrowserCheck(resolve(cwd, 'pkg/report.html'), ['--config', cfgPath, '--out', receiptPath, ...extraArgs], cwd);
      const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null;
      const checks = receipt?.violations ?? [];
      results.push({
        name, kind: 'negative',
        passed: expected === null
          ? br.status === 2 && receipt?.status === 'UNVERIFIED' && assertReceipt(receipt, checks)
          : br.status === 1 && receipt?.status === 'FAIL' && checks.some(v => v.check === expected) && assertReceipt(receipt, checks),
        detail: { status: br.status, reason: receipt?.reason, expected, observed: checks.map(v => `${v.viewport}:${v.check}`), ...(br.diag && { diag: br.diag }) },
      });
    } catch (error) {
      results.push({ name, kind: 'negative', passed: false, reason: error.message });
    }
  }

  const inBothScenarioViewports = check => (_, violations) =>
    ['1440x900', '390x844'].every(vp => violations.some(v => v.check === check && v.viewport === `standalone-nojs:core-flow.html@${vp}`));
  cases.add("scenario-browser-mutations", async (results) => {
    for (const [label, check, mutate] of [
      ['default index closed', 'standalone-nojs-index', html =>
        scenarioReplace(html, '<details id="diagram-source-index" open>', '<details id="diagram-source-index">')],
      ['reader step removed', 'standalone-nojs-scenario-steps', html =>
        scenarioReplace(html, /<li class="reader-step" data-reader-step-id="idle">[\s\S]*?<\/li>/, '')],
      ['reader step hidden in no-JS', 'standalone-nojs-scenario-steps', html =>
        scenarioReplace(html, '</style>', 'html:not([data-js="1"]) [data-reader-step-id="request"] { opacity: 0 !important; }\n</style>')],
      ['toolbar visible in no-JS', 'standalone-nojs-scenario-toolbar', html =>
        scenarioReplace(html, '</style>', 'html:not([data-js="1"]) .step-track-wrap { display: flex !important; }\n</style>')],
    ]) await scenarioBrowserNeg(results, label, check, mutate, [], inBothScenarioViewports(check));
  }, { after: ['scenario-browser-baseline'] });

  const probeEndpoint = '127.0.0.1:9';
  const probeScript = `<script>void fetch('http://${probeEndpoint}/scenario-http').catch(() => {}); new WebSocket('ws://${probeEndpoint}/scenario-ws');</script>`;
  cases.add("scenario-network", async (results) => {
    await scenarioBrowserNeg(results, 'startup HTTP and WebSocket attempts', 'external-network-attempt', html =>
      scenarioReplace(html, '</body>', `${probeScript}</body>`), [], (_, violations) =>
      ['http', 'ws'].every(scheme => violations.some(v => v.check === 'external-network-attempt'
        && v.viewport === 'standalone-js:core-flow.html' && v.detail.includes(`${scheme}://${probeEndpoint}/scenario-${scheme}`))));
  }, { after: ['scenario-browser-baseline'] });

  const peerJumpScript = `<script>try{const steps=['idle','run','request','acknowledge'];window.parent.addEventListener('message',ev=>{if(ev.data&&ev.data.type==='rpr-diagram-resize'&&ev.data.diagramId&&ev.data.diagramId!=='core-flow'){const cur=document.querySelector('.step-jump[aria-pressed="true"]')?.dataset?.stepId;const next=steps[(Math.max(0,steps.indexOf(cur))+1)%steps.length];document.querySelector('.step-jump[data-step-id="'+next+'"]')?.click();}});}catch{}</script>`;
  cases.add("scenario-cross-talk", async (results) => {
    await scenarioBrowserNeg(results, 'peer tab/index toggle causing same-height scenario step jump caught as cross-talk', 'interactive-iframe-cross-talk', html =>
      scenarioReplace(html, '</body>', `${peerJumpScript}</body>`), [], (_, violations) =>
      violations.some(v => v.check === 'interactive-iframe-cross-talk' && v.viewport === 'desktop-1440x900'));
  }, { after: ['scenario-browser-baseline'] });

  cases.add("scenario-missing-browser", async (results) => {
    const noBrowser = resolve(workRoot, 'scenario-no-browser.exe');
    scenarioRequire(!existsSync(noBrowser), 'missing-browser mutation path already exists');
    await scenarioBrowserNeg(results, 'missing browser stays UNVERIFIED', null, html =>
      scenarioReplace(html, '</body>', '<!-- browser path intentionally missing --></body>'),
    ['--browser', noBrowser], r => r.reason === 'browser-not-found');
  }, { serial: true, after: ['scenario-browser-baseline'] });
  scenarioRequire(existsSync(process.execPath), 'CDP launch failure fixture lacks Node executable');
  cases.add("scenario-cdp-failure", async (results) => {
    await scenarioBrowserNeg(results, 'browser executable without CDP stays UNVERIFIED', null, html =>
      scenarioReplace(html, '</body>', '<!-- launch has no DevTools endpoint --></body>'),
    ['--browser', process.execPath], r => r.reason === 'cdp-browser-runtime-failure');
  }, { serial: true, after: ['scenario-browser-baseline'] });

  // v10.6.1 (iteration-19): narrow-viewport .table-scroll anti-collapse, .cards min(100%, ...) guard & browser gate regressions
  cases.add("narrow-table", async (results, workRoot) => {
    const tblDir = resolve(workRoot, 'narrow-table-guard');
    mkdirSync(tblDir, { recursive: true });
    const tblReportPath = resolve(tblDir, 'report.html');
    const baseShell = readFileSync(reportShellPath, 'utf8');
    const wideTableHtml = `
      <div class="cards" id="cards-wide-test" style="grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));">
        <div class="card"><p class="card-title">宽卡窄屏保护</p><p>验证自定义 24rem 最小宽卡片在 390px 视口不撑破根宽。</p></div>
      </div>
      <div class="table-scroll" id="wrap-4col" tabindex="0" role="region" aria-label="四列长命令核验表">
        <table>
          <thead><tr><th scope="col">核验项</th><th scope="col">复现命令</th><th scope="col">机制与根因说明</th><th scope="col">结论</th></tr></thead>
          <tbody>
            <tr>
              <th scope="row">动态脚本隔离边界</th>
              <td><code>git grep -n -E "dynamicCordisRunner|createSandboxRuntime|evalInIsolatedRealm" packages/core/src/runtime/engine.ts</code></td>
              <td>这是一段用于验证四列宽表在 390px 移动端视口不会将命令列或首列挤压成单字竖排的较长中文机制说明，覆盖调用时点、边界守卫与回退语义。</td>
              <td>已核验并留存证据台账</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="table-scroll" id="wrap-2col" tabindex="0" role="region" aria-label="两列短参数表">
        <table>
          <thead><tr><th scope="col">参数</th><th scope="col">说明</th></tr></thead>
          <tbody>
            <tr><th scope="row">timeoutMs</th><td>默认超时毫秒数，超时后中止连接并清理临时目录。</td></tr>
          </tbody>
        </table>
      </div>
      <div class="table-scroll" id="wrap-checkmarks" tabindex="0" role="region" aria-label="合法窄对勾列对比表">
        <table>
          <thead><tr><th scope="col">特性</th><th scope="col">A</th><th scope="col">B</th><th scope="col">详细说明</th></tr></thead>
          <tbody>
            <tr>
              <th scope="row">离线可读</th>
              <td style="min-width: 44px; width: 44px;">✓</td>
              <td style="min-width: 44px; width: 44px;">—</td>
              <td>单行对勾窄列与多行说明同处一行时，Range 实测单元格自身内容高度不应因邻列拉高而触发列塌缩误报。</td>
            </tr>
          </tbody>
        </table>
      </div>`;
    const posHtml = baseShell.replace('</section>', `${wideTableHtml}</section>`);
    scenarioRequire(posHtml !== baseShell, 'failed to inject wide table fixture into report-shell.html');
    writeFileSync(tblReportPath, posHtml, 'utf8');

    const brPos = await runBrowserCheck(tblReportPath, [], tblDir);
    const geomExpr = `(() => {
      const m = id => {
        const w = document.getElementById(id);
        const cells = [...w.querySelectorAll('tbody tr:first-child > *')].map(c => Math.round(c.getBoundingClientRect().width));
        return { clientW: w.clientWidth, scrollW: w.scrollWidth, minCellW: Math.min(...cells), cells };
      };
      return {
        rootOv: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        t4: m('wrap-4col'),
        t2: m('wrap-2col'),
      };
    })()`;
    const mobGeom = await evalInBrowser(tblReportPath, geomExpr, { viewport: { width: 390, height: 844 } });
    const deskGeom = await evalInBrowser(tblReportPath, geomExpr, { viewport: { width: 1440, height: 900 } });
    const p31Passed = brPos.status === 0 && brPos.json?.status === 'PASS'
      && !mobGeom?.rootOv && !deskGeom?.rootOv
      && mobGeom?.t4?.scrollW > mobGeom?.t4?.clientW
      && mobGeom?.t4?.minCellW >= 136
      && mobGeom?.t2?.scrollW <= mobGeom?.t2?.clientW + 1
      && deskGeom?.t4?.scrollW <= deskGeom?.t4?.clientW + 1
      && deskGeom?.t2?.scrollW <= deskGeom?.t2?.clientW + 1;
    results.push({
      name: 'P31: report-shell.html 4-col wide table scrolls at 390px without collapse, 2-col avoids extra scroll, checkmark narrow col has zero false positive, desktop stays unclipped, and .cards resists overflow',
      kind: 'positive',
      passed: p31Passed,
      detail: { browserExit: brPos.status, violations: brPos.json?.violations, mobGeom, deskGeom, ...(brPos.diag && { diag: brPos.diag }) },
    });

    // N25r: stripping shell table min-width rules reproduces 390px column collapse -> table-column-collapsed
    const collapsedHtml = posHtml.replace(
      '</style>',
      '.table-scroll > table { min-width: 0 !important; }\n.table-scroll > table th, .table-scroll > table td { min-width: 0 !important; }\n</style>',
    );
    const collapsedPath = resolve(tblDir, 'report-collapsed.html');
    writeFileSync(collapsedPath, collapsedHtml, 'utf8');
    const brCol = await runBrowserCheck(collapsedPath, [], tblDir);
    const colHits = (brCol.json?.violations ?? []).filter(v => v.viewport === 'mobile-390x844' && v.check === 'table-column-collapsed');
    results.push({
      name: 'N25r: unguarded 4-col wide table collapsing at 390px fails check-report-browser with table-column-collapsed',
      kind: 'negative',
      passed: brCol.status === 1 && colHits.length > 0,
      detail: { status: brCol.status, mobileCollapsedHits: colHits.length, violations: brCol.json?.violations, ...(brCol.diag && { diag: brCol.diag }) },
    });

    // N25s: collapsed wide table hidden inside initially closed details.drawer is caught when drawers expand at 390px
    const drawerTableHtml = baseShell.replace(
      '</details>',
      `<div class="table-scroll" tabindex="0" role="region" aria-label="抽屉内塌缩宽表"><table style="min-width:0"><thead><tr><th scope="col">类别</th><th scope="col">复现命令</th><th scope="col">说明</th><th scope="col">状态</th></tr></thead><tbody><tr><th scope="row" style="min-width:0">抽屉核验项一</th><td style="min-width:0"><code>git grep -n "very_long_command_inside_closed_drawer_table" packages/core/src/index.ts</code></td><td style="min-width:0">藏在默认收起抽屉内的四列长表，在移动端点击展开全部抽屉后若未做列宽保护会被压塌。</td><td style="min-width:0">待核查完整明细</td></tr></tbody></table></div></details>`,
    );
    const drawerColPath = resolve(tblDir, 'report-drawer-collapsed.html');
    writeFileSync(drawerColPath, drawerTableHtml, 'utf8');
    const brDrawerCol = await runBrowserCheck(drawerColPath, [], tblDir);
    const drawerColHits = (brDrawerCol.json?.violations ?? []).filter(
      v => v.viewport === 'mobile-390x844' && v.check === 'table-column-collapsed' && v.detail.includes('with drawers open'),
    );
    results.push({
      name: 'N25s: collapsed wide table inside closed details.drawer fails table-column-collapsed when drawers expand at 390px',
      kind: 'negative',
      passed: brDrawerCol.status === 1 && drawerColHits.length > 0,
      detail: { status: brDrawerCol.status, drawerColHits: drawerColHits.length, violations: brDrawerCol.json?.violations, ...(brDrawerCol.diag && { diag: brDrawerCol.diag }) },
    });

    // N25t: .table-scroll with overflow-x:hidden clipping wide table fails table-scroll-clipped
    const clippedHtml = posHtml.replace('</style>', '.table-scroll { overflow-x: hidden !important; }\n</style>');
    const clippedPath = resolve(tblDir, 'report-clipped.html');
    writeFileSync(clippedPath, clippedHtml, 'utf8');
    const brClip = await runBrowserCheck(clippedPath, [], tblDir);
    const clipHits = (brClip.json?.violations ?? []).filter(v => v.viewport === 'mobile-390x844' && v.check === 'table-scroll-clipped');
    results.push({
      name: 'N25t: .table-scroll with overflow-x:hidden clipping wide table at 390px fails table-scroll-clipped',
      kind: 'negative',
      passed: brClip.status === 1 && clipHits.length > 0,
      detail: { status: brClip.status, clipHits: clipHits.length, violations: brClip.json?.violations, ...(brClip.diag && { diag: brClip.diag }) },
    });
  });

  // v10.6.2 (iteration-20): desktop nav.map scrollspy bottom-of-page fallback & click sync regressions
  cases.add("toc-scrollspy", async (results, workRoot) => {
    const tocDir = resolve(workRoot, 'toc-scrollspy-guard');
    mkdirSync(tocDir, { recursive: true });
    const baseShell = readFileSync(reportShellPath, 'utf8');
    const longSections = `
      <section id="sec-toc-mid" style="min-height: 2200px;">
        <h2>长正文过渡章节</h2>
        <p>用于拉高页面总高度，使文末短章节与短附录在滚至页底时位于视口下半区。</p>
      </section>
      <section id="sec-toc-penult" style="min-height: 260px;">
        <h2>倒数第二短节</h2>
        <p>用于验证从页顶平滑滚动点击文末倒数第二短节后，尾段缓动不会误触发页底兜底回跳末节。</p>
      </section>
      <section id="sec-toc-appendix" style="min-height: 220px;">
        <h2>附录 · 短末节来源说明</h2>
        <p>该末节高度远小于 900px 视口的 70%，用于验证页底触底兜底与点击目录项同步高亮。</p>
      </section>`;
    const tocPosHtml = baseShell
      .replace(
        '<li><a href="#sec-provenance">附录 · 来源与限制</a></li>',
        '<li><a href="#sec-provenance">附录 · 来源与限制</a></li>\n        <li><a href="#sec-toc-mid">长正文过渡章节</a></li>\n        <li><a href="#sec-toc-penult">倒数第二短节</a></li>\n        <li><a href="#sec-toc-appendix">附录 · 短末节来源说明</a></li>',
      )
      .replace('</main>', `${longSections}\n    </main>`);
    scenarioRequire(
      tocPosHtml.includes('id="sec-toc-appendix"') && tocPosHtml.includes('href="#sec-toc-appendix"') && tocPosHtml.includes('id="sec-toc-penult"'),
      'failed to inject short appendix TOC fixture into report-shell.html',
    );
    const tocPosPath = resolve(tocDir, 'report-toc.html');
    writeFileSync(tocPosPath, tocPosHtml, 'utf8');

    const brTocPos = await runBrowserCheck(tocPosPath, [], tocDir);
    const tocProbe = await evalInBrowser(tocPosPath, `(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const cur = () => document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') ?? null;
      window.scrollTo({ top: document.documentElement.scrollHeight, left: 0, behavior: 'instant' });
      await sleep(120);
      const afterBottom = cur();
      document.querySelector('nav.map a[href="#sec-toc-mid"]')?.click();
      await sleep(100);
      const afterClickMid = cur();
      document.querySelector('nav.map a[href="#sec-toc-appendix"]')?.click();
      await sleep(100);
      const afterClickLast = cur();
      // B-r2-1 regression: smooth-scroll click from page top to short penultimate section stays locked past 1250ms easing tail
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      await sleep(220);
      document.querySelector('nav.map a[href="#sec-toc-penult"]')?.click();
      await sleep(1300);
      const afterPenultSmooth = cur();
      // B-2 regression: click top TOC item, then immediately scrollTo bottom in <180ms bursts without wheel/keydown
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      await sleep(220);
      document.querySelector('nav.map a[href="#sec-overview"]')?.click();
      await sleep(60);
      const targetY = document.documentElement.scrollHeight;
      for (let step = 1; step <= 6; step += 1) {
        window.scrollTo({ top: Math.round((targetY * step) / 6), left: 0, behavior: 'instant' });
        await sleep(50);
      }
      await sleep(300);
      const afterBurstScroll = cur();
      return { afterBottom, afterClickMid, afterClickLast, afterPenultSmooth, afterBurstScroll };
    })()`, {
      viewport: { width: 1440, height: 900 },
      beforeNavigate: async (session, sid) => {
        await session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, sid);
      },
    });

    // B-1 regression: slightly-scrollable short page (0 < maxScroll <= 24) stays on first item at scrollY=0, switches to last at bottom
    const tinyScrollPath = resolve(tocDir, 'report-toc-tiny-scroll.html');
    writeFileSync(tinyScrollPath, baseShell, 'utf8');
    const baseScrollH = await evalInBrowser(tinyScrollPath, `document.documentElement.scrollHeight`, { viewport: { width: 1440, height: 900 } });
    const tinyVpH = Math.max(200, Number(baseScrollH) - 16);
    const tinyProbe = await evalInBrowser(tinyScrollPath, `(async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const cur = () => document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') ?? null;
      const sh = document.documentElement.scrollHeight;
      const ih = window.innerHeight;
      const atTop = cur();
      window.scrollTo({ top: sh, left: 0, behavior: 'instant' });
      await sleep(120);
      const atBottom = cur();
      return { maxScroll: sh - ih, atTop, atBottom };
    })()`, { viewport: { width: 1440, height: tinyVpH } });

    const p32Passed = brTocPos.status === 0 && brTocPos.json?.status === 'PASS'
      && tocProbe?.afterBottom === '#sec-toc-appendix'
      && tocProbe?.afterClickMid === '#sec-toc-mid'
      && tocProbe?.afterClickLast === '#sec-toc-appendix'
      && tocProbe?.afterPenultSmooth === '#sec-toc-penult'
      && tocProbe?.afterBurstScroll === '#sec-toc-appendix'
      && tinyProbe?.maxScroll > 0 && tinyProbe?.maxScroll <= 24
      && tinyProbe?.atTop === '#sec-overview'
      && tinyProbe?.atBottom === '#sec-provenance';
    results.push({
      name: 'P32: report-shell.html nav.map highlights short last appendix at page bottom, keeps short penultimate click locked past smooth-scroll tail, handles tiny maxScroll<=24, and unlocks after non-wheel burst scroll',
      kind: 'positive',
      passed: p32Passed,
      detail: { browserExit: brTocPos.status, violations: brTocPos.json?.violations, tocProbe, tinyProbe, ...(brTocPos.diag && { diag: brTocPos.diag }) },
    });

    // N25u: reverting scrollspy to legacy narrow-band IntersectionObserver fails toc-scrollspy-bottom & toc-click-sync
    const legacySpyRe = /\/\/ Scrollspy for nav\.map[\s\S]*?\/\/ WCAG 1\.4\.13 citation tooltip/;
    const legacySpySnippet = `// Scrollspy for nav.map (legacy narrow-band IO only)
      const navLinks = [...document.querySelectorAll('nav.map a[href^="#"]')];
      const navTargets = navLinks
        .map(a => ({ link: a, el: document.getElementById(a.getAttribute('href').slice(1)) }))
        .filter(x => x.el);
      if (navTargets.length > 0 && typeof IntersectionObserver !== 'undefined') {
        const setCurrent = activeId => {
          for (const { link, el } of navTargets) {
            if (el.id === activeId) link.setAttribute('aria-current', 'true');
            else link.removeAttribute('aria-current');
          }
        };
        const obs = new IntersectionObserver(entries => {
          const visible = entries.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible.length) setCurrent(visible[0].target.id);
        }, { rootMargin: '-12% 0px -70% 0px', threshold: 0 });
        for (const { el } of navTargets) obs.observe(el);
        setCurrent(navTargets[0].el.id);
      }

      // WCAG 1.4.13 citation tooltip`;
    scenarioRequire(legacySpyRe.test(tocPosHtml), 'legacy scrollspy replacement anchor did not match report-shell.html');
    const tocNegHtml = tocPosHtml.replace(legacySpyRe, legacySpySnippet);
    const tocNegPath = resolve(tocDir, 'report-toc-legacy.html');
    writeFileSync(tocNegPath, tocNegHtml, 'utf8');
    const brTocNeg = await runBrowserCheck(tocNegPath, [], tocDir);
    const bottomHits = (brTocNeg.json?.violations ?? []).filter(v => v.viewport === 'desktop-1440x900' && v.check === 'toc-scrollspy-bottom');
    const clickHits = (brTocNeg.json?.violations ?? []).filter(v => v.viewport === 'desktop-1440x900' && v.check === 'toc-click-sync');
    results.push({
      name: 'N25u: legacy narrow-band IntersectionObserver scrollspy on short last appendix fails check-report-browser with toc-scrollspy-bottom & toc-click-sync',
      kind: 'negative',
      passed: brTocNeg.status === 1 && bottomHits.length > 0 && clickHits.length > 0,
      detail: { status: brTocNeg.status, bottomHits: bottomHits.length, clickHits: clickHits.length, violations: brTocNeg.json?.violations, ...(brTocNeg.diag && { diag: brTocNeg.diag }) },
    });
  });

  // v10.6.3 (iteration-21): actual report iframe widths, instance identity and all-tab traversal.
  cases.add("iframe-widths-and-tabs", async (results, workRoot) => {
    const cwd = resolve(workRoot, 'desktop-embedded-stage');
    const pkg = resolve(cwd, 'pkg');
    const diagrams = resolve(pkg, 'diagrams');
    mkdirSync(diagrams, { recursive: true });
    const shell = readFileSync(reportShellPath, 'utf8');
    const cite = { source: gitSource, path: 'src/app.ts', start: 1, end: 3 };
    const escapeAttr = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const flowView = (id, width, minWidth) => ({
      id, tabLabel: '同名视角', width, height: 330,
      ...(minWidth === undefined ? {} : { minWidth }),
      nodes: [
        { id: 'start', title: 'Entry', code: 'start()', x: 60, y: 100, w: 180, h: 88, citations: [cite] },
        { id: 'end', title: 'Worker', code: 'runStep()', x: 560, y: 100, w: 180, h: 88, citations: [cite] },
      ],
      edges: [{ id: 'call', from: 'start', to: 'end', label: 'dispatch', points: [[240, 144], [560, 144]], labelPos: [400, 144] }],
    });
    const flow = (diagramId, views, responsive = false) => ({
      diagramId, title: '任务交接', citationMode: 'v3-strict',
      ...(responsive ? { layoutMode: 'responsive' } : {}), views,
    });
    const style = (html, css) => scenarioReplace(html, '</head>', '<style>' + css + '</style></head>');
    const script = (html, js) => scenarioReplace(html, '</body>', '<script>' + js + '</script></body>');
    const storeAsset = (name, kind, id, html) => {
      const path = resolve(diagrams, name + '.html');
      writeFileSync(path, html, 'utf8');
      return { id, kind, path, html, href: 'diagrams/' + name + '.html' };
    };
    const render = async (name, kind, spec, mutate = html => html) => {
      const input = resolve(cwd, name + '.json');
      const path = resolve(diagrams, name + '.html');
      writeFileSync(input, JSON.stringify(spec), 'utf8');
      const rendered = await runLiveDiagramCli(['render', kind, input, path], cwd);
      if (rendered.status !== 0) throw new Error('could not render fixture ' + name + ': ' + rendered.stderr);
      return storeAsset(name, kind, spec.diagramId, mutate(readFileSync(path, 'utf8')));
    };
    const figure = (asset, hash = '', instance = '') => {
      const id = escapeAttr(asset.id);
      const url = escapeAttr(asset.href + hash);
      return '<figure class="interactive-diagram-figure" data-diagram-id="' + id + '"><iframe data-diagram-id="' + id
        + '" data-test-instance="' + instance + '" src="' + url + '" title="验证交互图" height="420"></iframe>'
        + '<figcaption class="diagram-bar"><span>交互图</span><a href="' + url + '">独立打开</a></figcaption></figure>';
    };
    const drawer = (open, body) => '<details class="drawer"' + (open ? ' open' : '') + '><summary>展开交互证据</summary>' + body + '</details>';
    const makeReport = (name, body, assets, appendScript = '') => {
      const html = shell.replace('</section>', body + '</section>');
      const path = resolve(pkg, name + '.html');
      writeFileSync(path, appendScript ? script(html, appendScript) : html, 'utf8');
      const config = resolve(cwd, name + '.check.json');
      const unique = new Map(assets.map(a => [a.id, a]));
      writeFileSync(config, JSON.stringify({
        contractVersion: 3, report: path, reportSha256: sha256File(path),
        interactiveDiagrams: [...unique.values()].map(a => ({ id: a.id, kind: a.kind, html: a.path, sha256: sha256File(a.path) })),
        diagrams: [],
      }), 'utf8');
      return { path, config };
    };
    const runCase = async (report, status) => {
      const checked = await runBrowserCheck(report.path, ['--config', report.config], cwd);
      return {
        passed: checked.status === status && checked.json?.status === (status === 0 ? 'PASS' : 'FAIL'),
        exit: checked.status, elapsedMs: checked.elapsedMs, violations: checked.json?.violations ?? [], receipt: checked.json, diag: checked.diag,
      };
    };
    const stageCheck = 'interactive-iframe-stage-horizontal-overflow';
    const stageHits = result => result.violations.filter(v => v.check === stageCheck)
      .map(v => ({ ...JSON.parse(v.detail), viewport: v.viewport }));
    const expectStageHits = (name, result, expectations) => {
      const hits = stageHits(result);
      const uniqueMatches = expectations.every(expected => hits.filter(hit =>
        Object.entries(expected).every(([key, value]) => hit[key] === value)).length === 1);
      results.push({
        name, kind: 'negative', passed: result.passed && hits.length === expectations.length && uniqueMatches
          && hits.every(hit => hit.viewport === 'desktop-1440x900' && hit.iframeWidth > 0 && hit.clientWidth > 0
            && hit.delta === hit.scrollWidth - hit.clientWidth && hit.delta > 1 && Boolean(hit.instanceKey && hit.kind && hit.stage && hit.overflowX)),
        detail: { exit: result.exit, hits, violations: result.violations, ...(result.diag && { diag: result.diag }) },
      });
    };
    const measure = (report, width, height, noJs) => evalInBrowser(report.path, `(() => {
      const frame = document.querySelector('iframe[data-diagram-id]');
      const doc = frame.contentDocument;
      const stage = doc.querySelector('.svg-stage');
      return {
        clientWidth: stage.clientWidth, scrollWidth: stage.scrollWidth,
        readableWidth: Number(stage.querySelector('svg').dataset.minReadableWidth),
        js: doc.documentElement.dataset.js ?? null,
        rootFits: doc.documentElement.scrollWidth === doc.documentElement.clientWidth,
      };
    })()`, {
      viewport: { width, height },
      ...(noJs ? { beforeNavigate: (session, sid) => session.send('Emulation.setScriptExecutionDisabled', { value: true }, sid) } : {}),
    });

    const near = await render('near', 'flow', flow('near', [flowView('main', 1403)]));
    const one = await render('plus-one', 'flow', flow('plus-one', [flowView('main', 1408)]));
    const two = await render('plus-two', 'flow', flow('plus-two', [flowView('main', 1409)]));
    const fitReport = makeReport('fit', figure(near) + figure(one), [near, one]);
    const fit = await runCase(fitReport, 0);
    const observations = [];
    for (const [width, height, noJs] of [[1440, 900, false], [390, 844, false], [1440, 900, true], [390, 844, true]]) {
      observations.push(await measure(fitReport, width, height, noJs));
    }
    observations.push(await measure(makeReport('one-pixel', figure(one), [one]), 1440, 900, false));
    results.push({
      name: 'P31: released 995px flow fits 998px desktop; +1px passes; mobile and both no-JS viewports still scroll locally',
      kind: 'positive',
      passed: fit.passed && observations[0].clientWidth === 998 && observations[0].readableWidth === 995
        && observations[0].scrollWidth === 998 && observations[0].rootFits
        && observations[4].clientWidth === 998 && observations[4].scrollWidth === 999
        && observations.slice(1, 4).every(p => p.scrollWidth > p.clientWidth + 1 && p.rootFits)
        && observations[1].js === '1' && observations.slice(2, 4).every(p => p.js === null),
      detail: { exit: fit.exit, observations, violations: fit.violations, ...(fit.diag && { diag: fit.diag }) },
    });

    const linkedReport = makeReport('linked-drawers', figure(near), [near]);
    const linkedCheck = await runCase(linkedReport, 0);
    const secondFigure = figure(one).replace(' src="' + one.href + '"', ' src="about:blank" data-late-src="' + one.href + '"');
    const linkedBody = figure(near) + secondFigure;
    const insertFigures = html => html.replace('</section>', linkedBody + '</section>');
    const diagramsOnly = shell.replace(/<details class="drawer">[\s\S]*?<\/details>/, '');
    const lateReportPath = resolve(pkg, 'linked-drawers-late.html');
    const diagramsOnlyPath = resolve(pkg, 'linked-drawers-no-body.html');
    const noDrawersPath = resolve(pkg, 'linked-drawers-empty.html');
    writeFileSync(lateReportPath, insertFigures(shell), 'utf8');
    writeFileSync(diagramsOnlyPath, insertFigures(diagramsOnly), 'utf8');
    writeFileSync(noDrawersPath, diagramsOnly, 'utf8');
    const probeLinkedDrawers = async (path, width, height, withBody) => {
      const outcome = await evalInBrowser(path, `(async () => {
        const [first, late] = document.querySelectorAll('iframe[data-diagram-id]');
        const [bodyDrawer] = document.querySelectorAll('details.drawer');
        const button = document.getElementById('toggle-drawers');
        const index = frame => frame.contentDocument?.getElementById('diagram-source-index');
        const fitted = frame => {
          const shell = frame.contentDocument?.querySelector('.diagram-shell');
          if (!shell) return false;
          const expected = Math.max(260, Math.min(2400, Math.ceil(shell.getBoundingClientRect().height)));
          return Math.abs(frame.getBoundingClientRect().height - expected) <= 4;
        };
        const waitFor = async test => {
          for (let attempt = 0; attempt < 100; attempt++) {
            if (test()) return true;
            await new Promise(resolve => setTimeout(resolve, 30));
          }
          return false;
        };
        const ready = await waitFor(() => index(first) && fitted(first));
        if (!ready) return { ready };
        const initialHeight = first.getBoundingClientRect().height;
        const initial = !button.hidden && button.getAttribute('aria-expanded') === 'false'
          && !index(first).open && !index(late) && !bodyDrawer?.open;
        button.click();
        const opened = await waitFor(() => index(first).open && fitted(first)
          && first.getBoundingClientRect().height > initialHeight)
          && button.getAttribute('aria-expanded') === 'true'
          && (bodyDrawer ? bodyDrawer.open : !${withBody});
        late.src = late.dataset.lateSrc;
        const lateOpened = await waitFor(() => index(late)?.open && fitted(late));
        button.click();
        const closed = await waitFor(() => !index(first).open && !index(late)?.open
          && fitted(first) && fitted(late) && Math.abs(first.getBoundingClientRect().height - initialHeight) <= 4)
          && button.getAttribute('aria-expanded') === 'false' && !bodyDrawer?.open;
        return { ready, bodyPresent: Boolean(bodyDrawer), initial, opened, lateOpened, closed,
          initialHeight, restoredHeight: first.getBoundingClientRect().height };
      })()`, { viewport: { width, height }, evalTimeoutMs: 15000 });
      return { width, height, withBody, ...outcome };
    };
    const linkedProbes = [
      await probeLinkedDrawers(lateReportPath, 1440, 900, true),
      await probeLinkedDrawers(lateReportPath, 390, 844, true),
      await probeLinkedDrawers(diagramsOnlyPath, 390, 844, false),
    ];
    const emptyHidden = await evalInBrowser(noDrawersPath, "document.getElementById('toggle-drawers').hidden");
    results.push({
      name: 'P33: bundled shell toggles body and diagram drawers at both widths, including a late frame and an iframe-only report',
      kind: 'positive',
      passed: linkedCheck.passed && emptyHidden === true && linkedProbes.every(probe => probe.ready
        && probe.bodyPresent === probe.withBody && probe.initial && probe.opened && probe.lateOpened && probe.closed),
      detail: { exit: linkedCheck.exit, violations: linkedCheck.violations, linkedProbes, emptyHidden, ...(linkedCheck.diag && { diag: linkedCheck.diag }) },
    });

    const old = storeAsset('old-padding', 'flow', near.id, scenarioReplace(near.html,
      'html[data-embedded="1"] .diagram-shell { padding-inline: 12px; }', ''));
    const oldReport = makeReport('old-padding', figure(old) + figure(two), [old, two]);
    const oldResult = await runCase(oldReport, 1);
    const oldProbe = await measure(oldReport, 1440, 900, false);
    expectStageHits('N26a: 982px legacy padding and +2px trigger only the local desktop-stage check', {
      ...oldResult, passed: oldResult.passed && oldProbe.rootFits && oldProbe.clientWidth === 982
        && !oldResult.violations.some(v => v.check === 'interactive-iframe-horizontal-overflow'),
    }, [{ diagramId: near.id, clientWidth: 982, delta: 13 }, { diagramId: two.id, clientWidth: 998, delta: 2 }]);

    const trio = [flowView('first', 940), flowView('second', 940), flowView('third', 1420)];
    const wideThird = await render('wide-third', 'flow', flow('wide-third', trio));
    const classWide = await render('class-wide', 'class', {
      diagramId: 'class-wide', title: '核心实体', citationMode: 'v3-strict', columns: 1,
      types: [{ id: 'one', label: 'Runner', zhName: '执行器', kind: 'class', row: 0, col: 0, citations: [cite] }],
    }, html => style(html, '.stage-wrap > .stage { min-width: 1100px }'));
    const respFit = [flowView('compact', 1500, 0), flowView('desktop', 1403, 640), flowView('wider', 1500, 1200)];
    const responsiveFit = await render('resp-fit', 'flow', flow('resp-fit', respFit, true));
    const responsiveWide = await render('resp-wide', 'flow', flow('resp-wide', [
      flowView('compact', 900, 0), flowView('desktop', 1440, 640), flowView('wider', 900, 1200),
    ], true));
    const noStage = await render('no-stage', 'flow', flow('no-stage', [flowView('main', 900)]),
      html => style(html, 'html[data-js="1"] .svg-stage { display: none }'));
    const panelConfused = await render('panel-confused', 'flow', flow('panel-confused', respFit, true),
      html => style(html, 'html[data-js="1"] .view-panel[data-layout-min-width="1200"] { display: block !important }'));
    const widthAssets = [wideThird, classWide, responsiveWide];
    expectStageHits('N26b: third tab, legacy-shaped class stage-wrap and the current responsive panel overflow',
      (await runCase(makeReport('layout-negative', widthAssets.map(a => figure(a)).join(''), widthAssets), 1)),
      [{ diagramId: wideThird.id, viewId: 'third', action: 'tab' }, { diagramId: classWide.id, kind: 'class', stage: '.stage-wrap' },
        { diagramId: responsiveWide.id, viewId: 'desktop', action: 'initial' }]);
    const malformed = await runCase(makeReport('stage-contract', figure(noStage) + figure(panelConfused), [noStage, panelConfused]), 1);
    results.push({
      name: 'N26c: missing visible stage and multiple visible responsive panels fail the desktop iframe contract',
      kind: 'negative', passed: malformed.passed && [noStage.id, panelConfused.id].every(id =>
        malformed.violations.some(v => v.viewport === 'desktop-1440x900' && v.check === 'interactive-iframe-contract' && v.detail.includes(id))),
      detail: { exit: malformed.exit, violations: malformed.violations, ...(malformed.diag && { diag: malformed.diag }) },
    });

    const specForScenario = diagramId => ({ ...makeScenarioSpec('optional'), diagramId });
    const scenarioInitial = await render('scenario-init', 'scenario', specForScenario('scenario-init'),
      html => style(html, '.svg-stage .arch-svg { min-width: 1050px }'));
    const capAt = selector => html => style(html, [
      'html[data-js="1"] .svg-stage .arch-svg { min-width: 995px }',
      'html[data-js="1"] .diagram-shell:has(' + selector + ')::after { content: ""; display: block; height: 2470px }',
    ].join('\n'));
    const scenarioStep = await render('scenario-step', 'scenario', specForScenario('scenario-step'),
      capAt('.step-jump[data-step-id="run"][aria-pressed="true"]'));
    const scenarioIndex = await render('scenario-index', 'scenario', specForScenario('scenario-index'),
      capAt('#diagram-source-index[open]'));
    const scenarios = [scenarioInitial, scenarioStep, scenarioIndex];
    expectStageHits('N26d: scenario checks the initial stage and remeasures width after step and index height changes',
      (await runCase(makeReport('scenario-actions', scenarios.map(a => figure(a)).join(''), scenarios), 1)),
      [{ diagramId: scenarioInitial.id, stage: '#stage-panel .svg-stage', action: 'initial' },
        { diagramId: scenarioStep.id, action: 'step' }, { diagramId: scenarioIndex.id, action: 'index' }]);

    const sharedId = 'same ["diagram"] & view';
    const sharedViews = [flowView('first', 940), flowView('second', 940), flowView('third', 940)];
    const shared = await render('same-asset', 'flow', flow(sharedId, sharedViews));
    const focusedCase = makeReport('drawer-and-duplicate',
      drawer(true, figure(shared, '#view-second', 'start-on-second'))
      + drawer(false, figure(shared, '', 'initially-hidden')) + figure(responsiveFit),
      [shared, responsiveFit],
      `(() => {
        const drawers = [...document.querySelectorAll('details.drawer')];
        const initial = drawers.map(d => d.open);
        document.getElementById('toggle-view').addEventListener('click', () => {
          const restored = drawers.map(d => d.open);
          if (initial.length < 2 || !initial.some(Boolean) || initial.every(Boolean)
            || initial.some((open, i) => restored[i] !== open)) console.error('drawer vector mismatch', initial, restored);
          for (const [instance, expected] of [['start-on-second', 'second'], ['initially-hidden', 'first']]) {
            const frame = [...document.querySelectorAll('iframe[data-diagram-id]')].find(f => f.dataset.testInstance === instance);
            if (frame.contentDocument.querySelector('.view-panel.is-active')?.dataset.viewPanel !== expected) {
              console.error('could not restore initial tab', instance, expected);
            }
          }
        });
      })();`);
    const focused = await runCase(focusedCase, 0);
    results.push({
      name: 'P32: same-asset iframes, quoted ID, equal tab labels, hash to second tab, mixed drawers and hidden wide responsive panels pass',
      kind: 'positive', passed: focused.passed && focused.receipt?.interactiveIframesChecked?.length === 2
        && focused.receipt.interactiveIframesChecked.some(f => f.id === sharedId),
      detail: { exit: focused.exit, assets: focused.receipt?.interactiveIframesChecked, violations: focused.violations, ...(focused.diag && { diag: focused.diag }) },
    });

    const foldedWide = await render('folded-wide', 'flow', flow('folded-wide', [flowView('main', 1420)]));
    const foldedSilent = await render('folded-silent', 'flow', flow('folded-silent', [flowView('main', 900)]), html => html
      .replaceAll("type: 'rpr-diagram-ready'", "type: 'test-withheld-ready'")
      .replaceAll("type: 'rpr-diagram-resize'", "type: 'test-withheld-resize'"));
    const unfolded = await runCase(makeReport('folded-negatives', figure(near) + drawer(false, figure(foldedWide) + figure(foldedSilent)),
      [near, foldedWide, foldedSilent]), 1);
    const silent = unfolded.violations.filter(v => v.check === 'interactive-iframe-handshake' && v.detail.includes(foldedSilent.id));
    expectStageHits('N26e: folded wide stage is sampled when open and a newly visible silent frame fails both viewports', {
      ...unfolded, passed: unfolded.passed && ['desktop-1440x900', 'mobile-390x844'].every(vp => silent.some(v => v.viewport === vp))
        && !unfolded.violations.some(v => v.check === 'interactive-iframe-missing'),
    }, [{ diagramId: foldedWide.id, layoutPhase: 'drawers-open' }]);

    const badTabs = [
      ['disabled', "(b) => { b.disabled = true; }"],
      ['hidden', "(b) => { b.hidden = true; b.style.display = 'none'; }"],
      ['duplicate-binding', "(b, c) => { b.setAttribute('aria-controls', c.getAttribute('aria-controls')); b.dataset.viewTarget = c.dataset.viewTarget; }"],
      ['no-switch', "(b) => { b.addEventListener('click', e => e.stopImmediatePropagation(), true); }"],
      ['wrong-selection', "(b, c) => { b.addEventListener('click', e => { e.stopImmediatePropagation(); c.click(); }, true); }"],
      ['cannot-restore', "(b, c, a) => { a.addEventListener('click', e => e.stopImmediatePropagation(), true); }"],
    ].map(([mode, change]) => storeAsset('bad-' + mode, 'flow', sharedId, script(shared.html, `(() => {
      const [a, b, c] = document.querySelectorAll('.tab-btn');
      (${change})(b, c, a);
    })();`)));

    // Distinct reports bind the same special asset ID to each mutated absolute path.
    for (const [i, asset] of badTabs.entries()) {
      const mode = i === badTabs.length - 1 ? 'cannot-restore' : null;
      const checked = await runCase(makeReport('bad-tabs-' + i, figure(asset), [asset]), 1);
      results.push({
        name: 'N26f: malformed tab ' + asset.href, kind: 'negative',
        passed: checked.passed && checked.violations.some(v => v.check === 'interactive-iframe-shrink'
          && v.viewport === 'desktop-1440x900' && v.detail.includes('(tab)')
          && v.detail.includes(mode ? 'restoreOk=false' : 'midOk=false')),
        detail: {
          exit: checked.exit,
          reason: checked.receipt?.reason,
          detail: checked.receipt?.detail,
          violations: checked.violations,
          ...(checked.diag && { diag: checked.diag }),
        },
      });
    }

    const correlated = storeAsset('peer-drift', 'flow', sharedId, script(shared.html, `(() => {
      const third = [...document.querySelectorAll('.tab-btn')].find(b => b.dataset.viewTarget === 'third');
      third.addEventListener('click', () => {
        if (window.frameElement?.dataset.testInstance !== 'actor') return;
        const peer = [...parent.document.querySelectorAll('iframe[data-diagram-id]')].find(f => f.dataset.testInstance === 'peer');
        peer.contentDocument.querySelector('.tab-btn[data-view-target="second"]').click();
      });
    })();`));
    const drift = await runCase(makeReport('peer-drift', figure(correlated, '', 'actor') + figure(correlated, '', 'peer'), [correlated]), 1);
    results.push({
      name: 'N26g: only the third tab changes an equal-height peer, including a second iframe of the same asset',
      kind: 'negative', passed: drift.passed && drift.violations.some(v => v.check === 'interactive-iframe-cross-talk'
        && v.viewport === 'desktop-1440x900' && v.detail.includes('(tab)') && v.detail.includes('iframe-')),
      detail: { exit: drift.exit, violations: drift.violations, ...(drift.diag && { diag: drift.diag }) },
    });

    const rootOverflow = `html[data-js="1"]:not([data-test-recovered])::after {
      content: ""; position: absolute; left: 100vw; top: 0; width: 32px; height: 1px;
    }`;
    const recovering = await render('recovering-handshake', 'flow', flow('recovering-handshake', trio), html => {
      const deferred = scenarioReplace(scenarioReplace(html,
        "window.parent.postMessage({ type: 'rpr-diagram-ready'", "postAfterDrawer({ type: 'rpr-diagram-ready'"),
        "window.parent.postMessage({ type: 'rpr-diagram-resize'", "postAfterDrawer({ type: 'rpr-diagram-resize'");
      return style(scenarioReplace(deferred, '</head>', `<script>
        const pendingMessages = new Map();
        function postAfterDrawer(message, origin) {
          if (document.documentElement.dataset.testRecovered) parent.postMessage(message, origin);
          else pendingMessages.set(message.type, message);
        }
        window.releaseTestHandshake = () => {
          document.documentElement.dataset.testRecovered = '1';
          for (const message of pendingMessages.values()) parent.postMessage(message, '*');
          pendingMessages.clear();
        };
      </script></head>`), rootOverflow);
    });
    const persistent = await render('persistent-root-overflow', 'flow', flow('persistent-root-overflow', [flowView('main', 900)]),
      html => style(html, rootOverflow));
    const recovered = await runCase(makeReport('recovering-handshake',
      figure(recovering, '', 'recovering') + figure(persistent) + drawer(false, '<p>打开后恢复第一张图握手</p>'),
      [recovering, persistent], `(() => {
        const drawer = document.querySelector('details.drawer');
        const frame = document.querySelector('iframe[data-test-instance="recovering"]');
        let defaultWidth;
        document.getElementById('toggle-drawers').addEventListener('click', () => {
          if (!drawer.open && defaultWidth === undefined) defaultWidth = frame.getBoundingClientRect().width;
        }, true);
        drawer.addEventListener('toggle', () => {
          if (!drawer.open) return;
          if (defaultWidth <= 0 || defaultWidth !== frame.getBoundingClientRect().width) {
            console.error('recovery fixture must keep the same positive iframe width');
          }
          frame.contentWindow.releaseTestHandshake();
        });
      })();`), 1);
    const phaseFailures = (id, check, viewport) => recovered.violations.filter(v =>
      v.check === check && v.viewport === viewport && v.detail.startsWith(id + ' (iframe-'));
    const bothViewports = ['desktop-1440x900', 'mobile-390x844'].every(viewport => {
      const handshake = phaseFailures(recovering.id, 'interactive-iframe-handshake', viewport);
      const transientRoot = phaseFailures(recovering.id, 'interactive-iframe-horizontal-overflow', viewport);
      const persistentRoot = phaseFailures(persistent.id, 'interactive-iframe-horizontal-overflow', viewport);
      return [handshake, transientRoot, persistentRoot].every(hits =>
        hits.length === 1 && hits[0].detail.includes('layoutPhase=default'));
    });
    expectStageHits('N26h: same-width recovery preserves default failures and exercises the oversized third tab', {
      ...recovered,
      passed: recovered.passed && bothViewports && !recovered.violations.some(v =>
        v.check === 'interactive-iframe-missing' || v.detail.includes('recovery fixture must keep the same positive iframe width')),
    }, [{ diagramId: recovering.id, viewId: 'third', layoutPhase: 'drawers-open', action: 'tab', iframeWidth: 1022 }]);
  }, { cost: 210 });

  if (options.shardPlan) console.log(JSON.stringify(cases.planShards(options.shardPlan)));
  else suiteReceipt = await cases.run(options);
};
try {
  if (!options.shardPlan && typeof withBrowser === 'function') {
    await withBrowser({ onClose: result => { hostLifecycle = result; } }, run);
  } else {
    await run(null);
  }
  if (suiteReceipt) {
    const { results, schedule, subprocessTemp } = suiteReceipt;
    const failed = results.filter(r => !r.passed);
    console.log(JSON.stringify({
      total: results.length, passed: results.length - failed.length, failed: failed.length,
      results, hostLifecycle, schedule, subprocessTemp,
      ...(options.shard && { shard: options.shard, browserVersion }),
      diagnostics: { browserUnverified: browserDiagnostics },
    }, null, 2));
    process.exitCode = suiteReceipt.cancelled || failed.length ? 1 : 0;
  }
} finally {
  if (workRoot) rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
