#!/usr/bin/env node
/**
 * Standalone headless-Chromium verifier for assembled repo-product-research
 * v3 HTML reading packages. Offloads mechanical multi-viewport, offline network,
 * iframe handshake/clamping, theme/audit sync, WCAG 1.4.13 citation tooltip, and
 * JS-off checks from manual reader review while binding verified assets to the
 * frozen report & check.json hashes.
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL (verifiable report/browser/network/contract violation)
 *   2 = UNVERIFIED (missing Node >= 22.4 WebSocket, missing cdp-browser/Chrome,
 *       incompatible live-diagram contract, invalid args, unreadable file,
 *       --out alias, or incomplete subtarget hooks)
 */
import { readFileSync, existsSync, statSync, realpathSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = 'usage: node check-report-browser.mjs <report.html> [--config <check.json>] [--browser <exe>] [--out <receipt.json>] [--live-diagram <path>]';

function parseCliArgs(argv) {
  let reportArg = null;
  let configArg = null;
  let browserArg = null;
  let outArg = null;
  let liveDiagramArg = null;
  const takeVal = (idx, flag) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith('-')) return { error: `option ${flag} requires a non-empty path argument` };
    return { val };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--config') {
      if (configArg !== null) return { error: 'duplicate option: --config' };
      const r = takeVal(i, a); if (r.error) return r;
      configArg = r.val; i += 1;
    } else if (a === '--browser') {
      if (browserArg !== null) return { error: 'duplicate option: --browser' };
      const r = takeVal(i, a); if (r.error) return r;
      browserArg = r.val; i += 1;
    } else if (a === '--out') {
      if (outArg !== null) return { error: 'duplicate option: --out' };
      const r = takeVal(i, a); if (r.error) return r;
      outArg = r.val; i += 1;
    } else if (a === '--live-diagram') {
      if (liveDiagramArg !== null) return { error: 'duplicate option: --live-diagram' };
      const r = takeVal(i, a); if (r.error) return r;
      liveDiagramArg = r.val; i += 1;
    } else if (a.startsWith('-')) {
      return { error: `unknown option: ${a}` };
    } else if (!reportArg) {
      reportArg = a;
    } else {
      return { error: `unexpected argument: ${a}` };
    }
  }
  if (!reportArg) return { error: USAGE };
  return {
    reportPath: resolve(reportArg),
    configPath: configArg ? resolve(configArg) : null,
    browserPath: browserArg,
    outPath: outArg ? resolve(outArg) : null,
    liveDiagramPath: liveDiagramArg,
  };
}

function normalizeLiveDiagramDir(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const p = resolve(raw);
    if (!existsSync(p)) return null;
    const st = statSync(p);
    if (st.isDirectory()) {
      const cli = resolve(p, 'scripts', 'cli.mjs');
      const cdp = resolve(p, 'scripts', 'lib', 'cdp-browser.mjs');
      return existsSync(cli) && existsSync(cdp) ? p : null;
    }
    if (st.isFile() && basename(p) === 'cli.mjs') {
      const root = resolve(dirname(p), '..');
      const cdp = resolve(root, 'scripts', 'lib', 'cdp-browser.mjs');
      return existsSync(cdp) ? root : null;
    }
  } catch {}
  return null;
}

function resolveLiveDiagramRoot(overrideArg, scriptDir) {
  const candidates = [];
  if (overrideArg) {
    const r = normalizeLiveDiagramDir(overrideArg);
    return r ? { root: r, candidates: [overrideArg] } : { root: null, candidates: [overrideArg] };
  }
  if (process.env.LIVE_DIAGRAM_CLI) candidates.push(process.env.LIVE_DIAGRAM_CLI);
  if (process.env.LIVE_DIAGRAM_ROOT) candidates.push(process.env.LIVE_DIAGRAM_ROOT);
  candidates.push(resolve(scriptDir, '..', '..', 'live-diagram'));
  candidates.push(resolve(homedir(), '.agents', 'skills', 'live-diagram'));
  for (const c of candidates) {
    const r = normalizeLiveDiagramDir(c);
    if (r) return { root: r, candidates };
  }
  return { root: null, candidates };
}

function checkLiveDiagramContract(root) {
  const version = spawnSync(process.execPath, [resolve(root, 'scripts', 'cli.mjs'), '--version'], {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  if (version.error) {
    return version.error.code === 'ETIMEDOUT'
      ? 'live-diagram --version timed out after 5000 ms'
      : `Could not run live-diagram --version: ${version.error.message}`;
  }
  if (version.signal) return `live-diagram --version terminated by ${version.signal}`;
  if (version.status !== 0) return `live-diagram --version exited with code ${version.status}`;

  let reply;
  try {
    reply = JSON.parse(version.stdout);
  } catch {
    return 'live-diagram --version did not return valid JSON';
  }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    return 'live-diagram --version must return a JSON object';
  }
  if (reply.status !== 'OK' || reply.skill !== 'live-diagram') {
    return 'live-diagram --version must report status "OK" and skill "live-diagram"';
  }

  // SemVer 2.0.0 §§2, 9, 10: only numeric pre-release identifiers forbid leading zeroes.
  const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
  const match = typeof reply.contractVersion === 'string' ? semver.exec(reply.contractVersion) : null;
  if (!match || match[4]?.split('.').some(identifier => /^0\d+$/.test(identifier))) {
    return 'live-diagram contractVersion must be a valid SemVer 2.0.0 string';
  }
  const [, major, minor, patch, prerelease] = match;
  // Within major 1, only a pre-release of 1.0.0 falls below 1.0.0.
  if (major !== '1' || (minor === '0' && patch === '0' && prerelease)) {
    return 'live-diagram contractVersion must have major 1 and precedence at least 1.0.0';
  }
  return null;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function canonicalPath(file) {
  const real = realpathSync(file);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function canonicalPathOrResolve(file) {
  const abs = resolve(file);
  try {
    if (existsSync(abs)) return canonicalPath(abs);
  } catch {}
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isSameFileIdentityLocal(inputPath, outPath) {
  if (!inputPath || !outPath) return false;
  if (canonicalPathOrResolve(inputPath) === canonicalPathOrResolve(outPath)) return true;
  try {
    const realIn = realpathSync(inputPath);
    if (existsSync(outPath)) {
      const realOut = realpathSync(outPath);
      if (canonicalPathOrResolve(realIn) === canonicalPathOrResolve(realOut)) return true;
      const stIn = statSync(realIn, { bigint: true });
      const stOut = statSync(realOut, { bigint: true });
      if (stIn.ino !== 0n && stOut.ino !== 0n && stIn.dev === stOut.dev && stIn.ino === stOut.ino) {
        return true;
      }
    } else {
      const parentDir = dirname(resolve(outPath));
      if (existsSync(parentDir)) {
        const cand = resolve(realpathSync(parentDir), basename(outPath));
        if (canonicalPathOrResolve(realIn) === canonicalPathOrResolve(cand)) return true;
      }
    }
  } catch {}
  return false;
}

function pathsConflict(a, b, isSameFileIdentityFn) {
  if (!a || !b) return false;
  if (canonicalPathOrResolve(a) === canonicalPathOrResolve(b)) return true;
  if (isSameFileIdentityLocal(a, b)) return true;
  if (typeof isSameFileIdentityFn === 'function' && existsSync(a) && existsSync(b)) {
    try {
      return Boolean(isSameFileIdentityFn(a, b));
    } catch {}
  }
  return false;
}

function fileUrlToCanonicalPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('file://')) return null;
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    u.search = '';
    const p = fileURLToPath(u);
    return existsSync(p) ? canonicalPath(p) : null;
  } catch {
    return null;
  }
}

function isAllowedOfflineUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return true;
  return /^(?:file|data|blob|about):/i.test(rawUrl.trim());
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Poll in the page so a short condition does not need repeated CDP round trips.
async function pollPageCondition(test, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (test()) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(12, remaining)));
  }
}

// A condition timeout is an observation, not a browser failure. The next
// DOM sample still goes through the caller's original assertions.
function waitForPageCondition(session, sessionId, expression, timeoutMs) {
  return session.eval('(' + pollPageCondition.toString() + ')(() => (' + expression + '), ' + timeoutMs + ')', sessionId);
}

function emitReceiptAndExit(receipt, code, outPath, guardPaths, writeReceiptSafe, isSameFileIdentityFn) {
  if (outPath) {
    for (const gp of guardPaths) {
      if (pathsConflict(gp, outPath, isSameFileIdentityFn)) {
        const errReceipt = {
          status: 'UNVERIFIED',
          reason: 'output-aliases-input',
          detail: `--out resolves to the same file identity as ${gp}`,
          receiptPath: outPath,
          violations: [],
        };
        console.log(JSON.stringify(errReceipt, null, 2));
        process.exit(2);
      }
    }
    if (typeof writeReceiptSafe === 'function') {
      const w = writeReceiptSafe(receipt, outPath, guardPaths[0] ?? null);
      if (!w.ok) {
        const errReceipt = { ...w.receipt, receiptPath: outPath };
        console.log(JSON.stringify(errReceipt, null, 2));
        process.exit(2);
      }
    } else {
      try {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, JSON.stringify(receipt, null, 2), 'utf8');
      } catch (e) {
        const errReceipt = { status: 'UNVERIFIED', reason: 'output-write-failed', detail: e.message, violations: [] };
        console.log(JSON.stringify(errReceipt, null, 2));
        process.exit(2);
      }
    }
  }
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(code);
}

const here = dirname(fileURLToPath(import.meta.url));
const args = parseCliArgs(process.argv.slice(2));
if (args.error) {
  const r = { status: 'UNVERIFIED', reason: 'invalid-cli-args', detail: args.error, violations: [] };
  console.log(JSON.stringify(r, null, 2));
  process.exit(2);
}

const guardPaths = [args.reportPath];
if (args.configPath) guardPaths.push(args.configPath);

const { root: liveDiagramRoot, candidates: liveCandidates } = resolveLiveDiagramRoot(args.liveDiagramPath, here);
let cdpMod = null;
if (liveDiagramRoot) {
  try {
    cdpMod = await import(pathToFileURL(resolve(liveDiagramRoot, 'scripts', 'lib', 'cdp-browser.mjs')).href);
  } catch {}
}
const isSameFileIdentity = cdpMod?.isSameFileIdentity ?? isSameFileIdentityLocal;
const writeReceiptSafe = cdpMod?.writeReceiptSafe ?? null;

// Pre-check --out alias against CLI inputs (plus any declared config paths when valid) BEFORE any early error write
if (args.outPath) {
  if (args.configPath && existsSync(args.configPath) && statSync(args.configPath).isFile()) {
    try {
      const preCfg = JSON.parse(readFileSync(args.configPath, 'utf8'));
      if (preCfg && typeof preCfg === 'object' && !Array.isArray(preCfg)) {
        for (const d of preCfg.interactiveDiagrams ?? []) {
          if (d?.html) guardPaths.push(resolve(process.cwd(), d.html));
        }
        for (const d of preCfg.diagrams ?? []) {
          for (const k of ['spec', 'html', 'delivery', 'finalize', 'browser', 'visual']) {
            if (d?.[k]) guardPaths.push(resolve(process.cwd(), d[k]));
          }
          for (const t of ['light', 'dark']) {
            if (d?.previews?.[t]) guardPaths.push(resolve(process.cwd(), d.previews[t]));
          }
        }
      }
    } catch {}
  }
  for (const gp of guardPaths) {
    if (pathsConflict(gp, args.outPath, isSameFileIdentity)) {
      console.log(JSON.stringify({
        status: 'UNVERIFIED',
        reason: 'output-aliases-input',
        detail: `--out resolves to the same file identity as ${gp}`,
        violations: [],
      }, null, 2));
      process.exit(2);
    }
  }
}

if (typeof globalThis.WebSocket !== 'function') {
  emitReceiptAndExit({
    status: 'UNVERIFIED',
    reason: 'node-websocket-unavailable',
    detail: 'Node.js >= 22.4 global WebSocket is required',
    violations: [],
  }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

if (!liveDiagramRoot || !cdpMod) {
  emitReceiptAndExit({
    status: 'UNVERIFIED',
    reason: 'live-diagram-cdp-missing',
    detail: `Could not locate live-diagram CDP driver. Checked: ${liveCandidates.join(', ')}. Install both skills via "npx skills add rpchen/repo-lens" or pass --live-diagram <path> / set LIVE_DIAGRAM_ROOT.`,
    violations: [],
  }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

const contractError = checkLiveDiagramContract(liveDiagramRoot);
if (contractError) {
  emitReceiptAndExit({
    status: 'UNVERIFIED',
    reason: 'live-diagram-contract-incompatible',
    detail: `${contractError}. Upgrade both skills via "npx skills add rpchen/repo-lens".`,
    violations: [],
  }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

const {
  discoverBrowser,
  launchBrowser,
  CdpSession,
  terminateBrowserAndCleanProfile,
} = cdpMod;

if (!existsSync(args.reportPath) || !statSync(args.reportPath).isFile()) {
  emitReceiptAndExit({
    status: 'UNVERIFIED',
    reason: 'report-not-found',
    detail: `Report HTML not found: ${args.reportPath}`,
    violations: [],
  }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

const base = process.cwd();
let cfg = null;
let configSha256 = null;
const expectedInteractiveById = new Map();
const expectedPreviewDecls = [];
const expectedPreviewByCanonTheme = new Map();
const expectedPreviewAnyByCanon = new Map();
const expectedVisualAllowedByCanon = new Map();

if (args.configPath) {
  if (!existsSync(args.configPath) || !statSync(args.configPath).isFile()) {
    emitReceiptAndExit({
      status: 'UNVERIFIED',
      reason: 'config-not-found',
      detail: `Config JSON not found: ${args.configPath}`,
      violations: [],
    }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
  }
  try {
    cfg = JSON.parse(readFileSync(args.configPath, 'utf8'));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error('Config JSON root must be a plain object');
    }
    configSha256 = sha256(args.configPath);
  } catch (e) {
    emitReceiptAndExit({
      status: 'UNVERIFIED',
      reason: 'invalid-config-json',
      detail: e.message,
      violations: [],
    }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
  }
}

const browserExe = discoverBrowser(args.browserPath ?? null);
if (!browserExe) {
  emitReceiptAndExit({
    status: 'UNVERIFIED',
    reason: 'browser-not-found',
    detail: 'No Chromium/Chrome/Edge executable found (pass --browser or set LIVE_DIAGRAM_BROWSER_PATH)',
    violations: [],
  }, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

const reportSha256 = sha256(args.reportPath);
const liveDiagramCliPath = resolve(liveDiagramRoot, 'scripts', 'cli.mjs');
const liveDiagramCliSha256 = sha256(liveDiagramCliPath);
const violations = [];
const addViolation = (check, detail, viewport = '*') => {
  violations.push({ viewport, check, detail });
};

if (cfg) {
  const cfgReportAbs = cfg.report ? resolve(base, cfg.report) : null;
  if (!cfgReportAbs || !existsSync(cfgReportAbs) || canonicalPath(cfgReportAbs) !== canonicalPath(args.reportPath)) {
    addViolation('config-report-mismatch', `config.report (${cfg.report ?? 'missing'}) does not match ${args.reportPath}`, '*');
  }
  if (cfg.reportSha256 && cfg.reportSha256 !== reportSha256) {
    addViolation('config-report-mismatch', `config.reportSha256 (${cfg.reportSha256}) !== actual ${reportSha256}`, '*');
  }
  for (const d of cfg.interactiveDiagrams ?? []) {
    const abs = resolve(base, d.html);
    if (!existsSync(abs)) {
      addViolation('config-asset-missing', `${d.id}: missing declared interactive diagram ${d.html}`, '*');
      continue;
    }
    expectedInteractiveById.set(d.id, {
      id: d.id,
      relPath: d.html,
      absPath: abs,
      canon: canonicalPath(abs),
      expectedSha256: d.sha256,
      actualSha256: sha256(abs),
      kind: d.kind ?? 'flow',
    });
  }
  for (const d of cfg.diagrams ?? []) {
    let visualAllowed = { light: new Set(), dark: new Set() };
    if (d.visual && existsSync(resolve(base, d.visual))) {
      try {
        const vc = JSON.parse(readFileSync(resolve(base, d.visual), 'utf8'));
        for (const theme of ['light', 'dark']) {
          for (const s of (vc.captures?.screenshots ?? []).filter(x => x.theme === theme)) {
            const side = vc.sidecars?.files?.find(f => f.file === s.file);
            if (side?.sha256) visualAllowed[theme].add(side.sha256);
          }
        }
      } catch {}
    }
    for (const theme of ['light', 'dark']) {
      const rel = d.previews?.[theme];
      if (!rel) continue;
      const abs = resolve(base, rel);
      if (!existsSync(abs)) {
        addViolation('config-asset-missing', `${d.id}: missing declared ${theme} preview ${rel}`, '*');
        continue;
      }
      const canon = canonicalPath(abs);
      const entry = {
        diagramId: d.id,
        theme,
        relPath: rel,
        absPath: abs,
        canon,
        sha256: sha256(abs),
      };
      expectedPreviewDecls.push(entry);
      expectedPreviewByCanonTheme.set(`${canon}\0${theme}`, entry);
      if (!expectedPreviewAnyByCanon.has(canon)) expectedPreviewAnyByCanon.set(canon, entry);
      expectedVisualAllowedByCanon.set(`${canon}\0${theme}`, visualAllowed[theme]);
    }
  }
}

// These probes run inside the report tab. Element identity survives DOM reordering
// and does not conflate two iframes that point at the same diagram asset.
function installFrameObserver() {
  const keys = new WeakMap();
  let nextKey = 0;
  const list = () => [...document.querySelectorAll('iframe[data-diagram-id]')];
  const keyOf = frame => {
    if (!keys.has(frame)) keys.set(frame, 'iframe-' + (++nextKey));
    return keys.get(frame);
  };
  const find = key => list().find(frame => keyOf(frame) === key);
  const visible = el => {
    if (!el || el.closest('details:not([open])')) return false;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const { width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && style.visibility === 'visible' && style.display !== 'none'
      && (typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  };
  const messages = [];
  window.__rprObs = { messages, list, keyOf, find, visible };
  window.addEventListener('message', ev => {
    const d = ev.data;
    if (d?.type !== 'rpr-diagram-ready' && d?.type !== 'rpr-diagram-resize') return;
    const frame = list().find(f => f.contentWindow === ev.source);
    if (frame && d.diagramId === frame.dataset.diagramId) {
      messages.push({ type: d.type, id: d.diagramId, instanceKey: keyOf(frame) });
    }
  });
}

/** Open an isolated CDP tab, wire full main+subtarget network/runtime hooks, navigate, and run checks. */
async function runInIsolatedTab(session, opts, fn) {
  const timeoutMs = 15000;
  let browserContextId;
  try {
    const ctx = await session.send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, 5000);
    browserContextId = ctx?.browserContextId;
  } catch {}
  const targetParams = { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) };
  const { targetId } = await session.send('Target.createTarget', targetParams, undefined, timeoutMs);
  const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: true }, undefined, timeoutMs);

  let active = true;
  const monitoredSessions = new Set([sessionId]);
  const failedTargetAttachments = [];
  const attachTasks = [];
  const externalAttempts = [];
  const runtimeErrors = [];
  const targetBySession = new Map([
    [sessionId, { sessionId, targetId, targetType: 'page', targetUrl: pathToFileURL(resolve(opts.urlPath)).href }],
  ]);
  const attachedTargets = [targetBySession.get(sessionId)];

  const handleAttached = (params) => {
    if (!active) return;
    const childSid = params?.sessionId;
    if (!childSid) return;
    const tgtMeta = {
      sessionId: childSid,
      targetId: params?.targetInfo?.targetId ?? null,
      targetType: params?.targetInfo?.type ?? null,
      targetUrl: params?.targetInfo?.url ?? null,
    };
    targetBySession.set(childSid, tgtMeta);
    attachedTargets.push(tgtMeta);
    const t = (async () => {
      try {
        await session.send('Network.enable', {}, childSid, 5000);
        await session.send('Runtime.enable', {}, childSid, 5000);
        await session.send('Log.enable', {}, childSid, 5000);
        monitoredSessions.add(childSid);
      } catch (err) {
        failedTargetAttachments.push({
          sessionId: childSid,
          targetId: params?.targetInfo?.targetId ?? null,
          targetType: params?.targetInfo?.type ?? null,
          url: params?.targetInfo?.url ?? null,
          error: err?.message || String(err),
        });
      } finally {
        if (params?.waitingForDebugger) {
          await session.send('Runtime.runIfWaitingForDebugger', {}, childSid, 5000).catch(() => null);
        }
      }
    })();
    attachTasks.push(t);
  };
  session.onEvent('Target.attachedToTarget', handleAttached);
  session.onEvent('Network.requestWillBeSent', (params, evSid) => {
    if (!active) return;
    const url = params?.request?.url;
    if (!isAllowedOfflineUrl(url)) {
      const sidKey = evSid ?? sessionId;
      const meta = targetBySession.get(sidKey) ?? { sessionId: sidKey, targetId: null, targetType: null, targetUrl: null };
      externalAttempts.push({
        kind: 'http',
        url,
        sessionId: sidKey,
        targetId: meta.targetId,
        targetType: meta.targetType,
        targetUrl: meta.targetUrl,
        frameId: params?.frameId ?? null,
      });
    }
  });
  session.onEvent('Network.webSocketCreated', (params, evSid) => {
    if (!active) return;
    const url = params?.url;
    if (!isAllowedOfflineUrl(url)) {
      const sidKey = evSid ?? sessionId;
      const meta = targetBySession.get(sidKey) ?? { sessionId: sidKey, targetId: null, targetType: null, targetUrl: null };
      externalAttempts.push({
        kind: 'ws',
        url,
        sessionId: sidKey,
        targetId: meta.targetId,
        targetType: meta.targetType,
        targetUrl: meta.targetUrl,
        frameId: null,
        requestId: params?.requestId ?? null,
      });
    }
  });
  session.onEvent('Runtime.exceptionThrown', (params, evSid) => {
    if (!active) return;
    const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Uncaught JS exception';
    runtimeErrors.push({ kind: 'exception', detail: desc, sessionId: evSid ?? sessionId });
  });
  session.onEvent('Runtime.consoleAPICalled', (params, evSid) => {
    if (!active) return;
    if (params?.type === 'error') {
      const txt = (params.args ?? []).map(a => a.value ?? a.description ?? '').join(' ').trim() || 'console.error';
      runtimeErrors.push({ kind: 'console.error', detail: txt, sessionId: evSid ?? sessionId });
    }
  });
  session.onEvent('Log.entryAdded', (params, evSid) => {
    if (!active) return;
    if (params?.entry?.level === 'error') {
      runtimeErrors.push({ kind: 'log.error', detail: params.entry.text || 'Log error', sessionId: evSid ?? sessionId });
    }
  });

  try {
    await session.send('Page.enable', {}, sessionId, timeoutMs);
    await session.send('Runtime.enable', {}, sessionId, timeoutMs);
    await session.send('Network.enable', {}, sessionId, timeoutMs);
    await session.send('Log.enable', {}, sessionId, timeoutMs);
    await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId, timeoutMs);

    if (opts.viewport) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: opts.viewport.width,
        height: opts.viewport.height,
        deviceScaleFactor: 1,
        mobile: opts.viewport.width <= 480,
      }, sessionId, timeoutMs);
    }
    if (opts.noJs) {
      await session.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId, timeoutMs);
    } else if (opts.observePostMessage) {
      await session.send('Page.addScriptToEvaluateOnNewDocument', {
        source: '(' + installFrameObserver.toString() + ')()',
      }, sessionId, timeoutMs);
    }

    const navUrl = pathToFileURL(resolve(opts.urlPath)).href;
    const loaded = session.waitForEvent('Page.loadEventFired', timeoutMs);
    await Promise.all([loaded, session.send('Page.navigate', { url: navUrl }, sessionId, timeoutMs)]);
    // The load event follows resuming paused child targets. Drain attachments,
    // including children discovered while their parent is being instrumented.
    let drained = 0;
    while (drained < attachTasks.length) {
      const batch = attachTasks.slice(drained);
      drained += batch.length;
      await Promise.allSettled(batch);
    }
    const out = await fn(session, sessionId);
    await Promise.allSettled(attachTasks);
    return {
      out,
      telemetry: {
        monitoredSessionIds: [...monitoredSessions],
        attachedTargets,
        failedTargetAttachments,
        externalAttempts,
        runtimeErrors,
      },
    };
  } finally {
    active = false;
    await session.send('Target.closeTarget', { targetId }, undefined, 3000).catch(() => null);
    if (browserContextId) {
      await session.send('Target.disposeBrowserContext', { browserContextId }, undefined, 3000).catch(() => null);
    }
  }
}

let lastFlushError = null;

async function flushCompositor(session, sessionId) {
  const capture = process.env.LIVE_DIAGRAM_FLUSH_MODE === 'clip-jpeg'
    ? { format: 'jpeg', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }
    : { format: 'png' };
  await session.send('Page.captureScreenshot', capture, sessionId, 6000).catch(err => {
    lastFlushError = { message: err?.message || String(err), at: Date.now() };
    return null;
  });
}

function inspectFrameStates(measureStage) {
  const { list, keyOf, visible, messages } = window.__rprObs;
  return list().map(frame => {
    const id = frame.dataset.diagramId;
    const instanceKey = keyOf(frame);
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    const root = doc?.documentElement;
    const shell = doc?.querySelector('.diagram-shell');
    const measurable = visible(frame);
    const rect = frame.getBoundingClientRect();
    const panels = [...(shell?.querySelectorAll('.view-panel') ?? [])];
    const activePanels = panels.filter(panel => panel.classList.contains('is-active'));
    const visiblePanels = measurable ? panels.filter(visible) : [];
    const panel = activePanels.length === 1 ? activePanels[0] : null;
    const stepButtons = [...(shell?.querySelectorAll('.step-jump[data-step-id]') ?? [])];
    const selectedSteps = stepButtons.filter(button => button.getAttribute('aria-pressed') === 'true');
    const selectedStep = selectedSteps.length === 1 ? selectedSteps[0].dataset.stepId : null;
    const index = doc?.getElementById('diagram-source-index');
    const diagramKind = shell?.dataset.diagramKind ?? null;
    const isScenario = diagramKind === 'interactive-scenario';

    const tabs = [...(shell?.querySelectorAll('.tab-btn') ?? [])].map((button, ordinal) => {
      const controls = button.getAttribute('aria-controls');
      const target = button.getAttribute('data-view-target');
      const byId = controls === null ? null : panels.filter(p => controls && p.id === controls);
      const byView = target === null ? null : panels.filter(p => target && p.dataset.viewPanel === target);
      const mapped = byId?.[0] ?? byView?.[0];
      const unambiguous = Boolean(mapped && (!byId || byId.length === 1) && (!byView || byView.length === 1)
        && (!byId || !byView || byId[0] === byView[0]));
      const selected = button.classList.contains('is-selected');
      const ariaSelected = button.getAttribute('aria-selected');
      return {
        ordinal, controls, target, selected, ariaSelected,
        visible: measurable && visible(button),
        disabled: button.matches(':disabled, [aria-disabled="true"]'),
        panel: unambiguous ? panels.indexOf(mapped) : null,
      };
    });
    const selectedTabs = tabs.filter(tab => tab.selected || tab.ariaSelected === 'true').map(tab => tab.ordinal);

    let naturalH = null;
    if (measurable && root && shell) {
      const prevStyle = root.style.cssText;
      try {
        root.style.overflow = 'hidden';
        naturalH = Math.ceil(shell.getBoundingClientRect().height);
      } finally {
        root.style.cssText = prevStyle;
      }
    }

    // Read the actual scroll container after restoring the root's overflow.
    let stage = null;
    let stageError = null;
    // Flow's published shell uses its geometry contract and expected view count without a kind attribute.
    const isFlowShell = shell?.matches('[data-geometry-contract="1"][data-expected-views]');
    const kind = (diagramKind ?? doc?.querySelector('.stage[data-diagram-kind]')?.dataset.diagramKind
      ?? (doc?.querySelector('.stage-wrap') ? 'interactive-class' : null)
      ?? (isFlowShell ? 'interactive-flow' : '')).replace(/^interactive-/, '');
    if (measureStage && measurable && shell) {
      let containers = [];
      let selector;
      if (['flow', 'lifecycle', 'sequence'].includes(kind)) {
        selector = '.svg-stage';
        if (!panel || visiblePanels.length !== 1 || visiblePanels[0] !== panel) {
          stageError = 'expected exactly one visible active panel';
        } else {
          containers = [...panel.querySelectorAll(selector)];
        }
      } else if (kind === 'scenario') {
        selector = '#stage-panel .svg-stage';
        containers = [...shell.querySelectorAll(selector)];
      } else if (kind === 'class') {
        selector = '.stage-wrap';
        containers = [...shell.querySelectorAll(selector)].filter(el => el.querySelector('.stage'));
      } else {
        stageError = 'unrecognized interactive diagram kind';
      }
      if (!stageError) {
        const [container] = containers;
        if (containers.length !== 1 || !visible(container) || container.clientWidth <= 0) {
          stageError = 'expected one visible ' + selector + ' with positive clientWidth';
        } else {
          const { clientWidth, scrollWidth } = container;
          stage = {
            kind, viewId: panel?.dataset.viewPanel ?? null, panelId: panel?.id || container.closest('#stage-panel')?.id || null,
            stage: selector, clientWidth, scrollWidth, delta: scrollWidth - clientWidth,
            overflowX: win.getComputedStyle(container).overflowX,
          };
        }
      }
    }
    const observed = messages.filter(m => m.instanceKey === instanceKey && m.id === id);
    return {
      id, instanceKey, visible: measurable,
      srcAttr: frame.getAttribute('src') ?? '', hasSrcdoc: frame.hasAttribute('srcdoc'),
      iframeWidth: rect.width, clientH: Math.round(rect.height),
      readyState: doc?.readyState ?? null, childUrl: doc?.location?.href ?? null,
      theme: root?.dataset.theme ?? null, view: root?.dataset.view ?? null,
      hasShell: Boolean(shell), diagramKind, kind, naturalH,
      childOverflow: root ? root.scrollWidth > root.clientWidth : false,
      gutter: root ? win.innerWidth - root.clientWidth : 0,
      childScrollH: root?.scrollHeight ?? 0,
      readyCount: observed.filter(m => m.type === 'rpr-diagram-ready').length,
      resizeCount: observed.filter(m => m.type === 'rpr-diagram-resize').length,
      tabs, selectedTabs, activePanel: panel ? panels.indexOf(panel) : null,
      activeViewId: panel?.dataset.viewPanel ?? null, activePanelId: panel?.id ?? null,
      activePanelVisible: Boolean(panel && visiblePanels.includes(panel)),
      visiblePanels: visiblePanels.length,
      indexOpen: Boolean(index?.open), hasIndex: Boolean(index),
      isScenario, selectedStep, alternateStep: stepButtons.find(b => b.dataset.stepId !== selectedStep)?.dataset.stepId ?? null,
      playing: isScenario ? root.dataset.playing ?? null : null,
      stage, stageError,
    };
  });
}

const expectedFrameHeight = natural => Math.max(260, Math.min(2400, natural));
const fittedFrame = f => f?.naturalH > 0 && Math.abs(f.clientH - expectedFrameHeight(f.naturalH)) <= 4;

function waitForReportTheme(s, sid, theme, timeoutMs) {
  return waitForPageCondition(s, sid, `(() => {
    const theme = ${JSON.stringify(theme)};
    const scheme = document.querySelector('meta[name="color-scheme"]')?.content;
    const effective = scheme === 'dark' || scheme === 'light' ? scheme : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    return effective === theme
      && [...document.querySelectorAll('img[data-light][data-dark]')].every(img => img.complete && img.naturalWidth > 0
        && img.getAttribute('src') === img.getAttribute('data-' + theme))
      && [...document.querySelectorAll('iframe[data-diagram-id]')].every(frame => {
        const root = frame.contentDocument?.documentElement;
        if (!root) return false;
        const childTheme = root.dataset.theme
          || (frame.contentWindow.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
        return childTheme === theme;
      });
  })()`, timeoutMs);
}

function waitForReportView(s, sid, view, initialDrawers, timeoutMs) {
  return waitForPageCondition(s, sid, `(() => {
    const view = ${JSON.stringify(view)};
    const drawers = [...document.querySelectorAll('details.drawer')].map(d => d.open);
    return document.documentElement.dataset.view === view
      && JSON.stringify(drawers) === JSON.stringify(${JSON.stringify(initialDrawers)})
      && [...document.querySelectorAll('iframe[data-diagram-id]')].every(frame =>
        frame.contentDocument?.documentElement?.dataset.view === view);
  })()`, timeoutMs);
}

// The geometry probe temporarily changes overflow. Observe without doing
// that during the wait, so polling does not generate more resize messages.
function frameReadinessSignal() {
  const obs = window.__rprObs;
  return JSON.stringify([obs.messages.length, obs.list().map(frame => {
    const rect = frame.getBoundingClientRect();
    const doc = frame.contentDocument;
    return [obs.visible(frame), rect.width, rect.height, doc?.readyState,
      doc?.querySelector('.diagram-shell')?.offsetHeight, doc?.getElementById('diagram-source-index')?.open];
  })]);
}

/** Retain all mounted instances, but wait for geometry only on currently visible frames. */
async function waitAllIframesSettled(session, sessionId, maxWaitMs = 5000, measureStage = false, accept = () => true) {
  const deadline = Date.now() + maxWaitMs;
  const signal = '(' + frameReadinessSignal.toString() + ')()';
  let snap = [];
  let shouldFlush = true;
  let lastFlushAt = 0;
  do {
    if (shouldFlush) {
      await flushCompositor(session, sessionId);
      lastFlushAt = Date.now();
    }
    const sample = await session.eval('({ signal: ' + signal + ', frames: (' + inspectFrameStates.toString() + ')(' + measureStage + ') })', sessionId, 6000);
    snap = sample.frames;
    const settled = snap.every(f => !f.visible || f.hasSrcdoc || !f.srcAttr
      || (f.readyState === 'complete' && f.hasShell && f.readyCount > 0 && f.resizeCount > 0 && fittedFrame(f)));
    if (settled && accept(snap)) return snap;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    // Wake on frame-state changes and refresh static frames periodically.
    const waitMs = Math.min(remaining, shouldFlush ? 120 : 500);
    const changed = await waitForPageCondition(session, sessionId, signal + ' !== ' + JSON.stringify(sample.signal), waitMs);
    const now = Date.now();
    shouldFlush = Boolean(changed) || now - lastFlushAt >= 1000 || deadline - now <= 250;
  } while (Date.now() < deadline);
  return snap;
}

function verifyTelemetry(telemetry, viewportLabel, telemetrySummary) {
  telemetrySummary.push({ viewport: viewportLabel, ...telemetry });
  if (telemetry.failedTargetAttachments.length > 0) {
    return { reason: 'subtarget-instrumentation-incomplete', detail: JSON.stringify(telemetry.failedTargetAttachments) };
  }
  for (const net of telemetry.externalAttempts) {
    violations.push({
      viewport: viewportLabel,
      check: 'external-network-attempt',
      detail: `${net.kind} external attempt blocked/detected: ${net.url} (session=${net.sessionId}, targetType=${net.targetType ?? 'unknown'}, targetUrl=${net.targetUrl ?? 'unknown'}${net.frameId ? `, frameId=${net.frameId}` : ''})`,
      sessionId: net.sessionId,
      targetId: net.targetId ?? null,
      targetType: net.targetType ?? null,
      targetUrl: net.targetUrl ?? null,
      frameId: net.frameId ?? null,
    });
  }
  for (const err of telemetry.runtimeErrors) {
    addViolation('runtime-error', `${err.kind}: ${err.detail} (session=${err.sessionId})`, viewportLabel);
  }
  return null;
}

function checkStaticImagesAgainstConfig(images, activeTheme, phaseLabel, viewportLabel, seenPreviewsByKey, imgPreviewBindings) {
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    const imgIdx = img.index ?? i;
    if (!img.complete || img.naturalWidth <= 0) {
      addViolation('preview-image-broken', `${phaseLabel}: image failed to load (${img.srcAttr})`, viewportLabel);
    }
    if (img.inFigure && img.width > img.figureWidth + 1) {
      addViolation('preview-image-overflow', `${phaseLabel}: <img> width ${img.width} > <figure> width ${img.figureWidth}`, viewportLabel);
    }
    const canon = fileUrlToCanonicalPath(img.currentSrc);
    if (img.hasThemeAttrs && expectedPreviewDecls.length > 0) {
      const decl = canon ? expectedPreviewByCanonTheme.get(`${canon}\0${activeTheme}`) : null;
      if (!decl) {
        const wrongThemeDecl = canon ? expectedPreviewAnyByCanon.get(canon) : null;
        if (wrongThemeDecl) {
          addViolation('preview-image-identity', `${phaseLabel}: img#${imgIdx} loaded "${wrongThemeDecl.theme}" preview (${wrongThemeDecl.relPath}) while active theme is "${activeTheme}"`, viewportLabel);
        } else {
          addViolation('preview-image-identity', `${phaseLabel}: loaded preview ${img.currentSrc} is not registered in config diagrams[].previews`, viewportLabel);
        }
      } else {
        const actualSha = sha256(decl.absPath);
        const allowedSet = expectedVisualAllowedByCanon.get(`${canon}\0${activeTheme}`);
        if (actualSha !== decl.sha256 || (allowedSet && allowedSet.size > 0 && !allowedSet.has(actualSha))) {
          addViolation('preview-image-identity', `${phaseLabel}: ${decl.diagramId} (${decl.theme}) preview sha256 mismatch`, viewportLabel);
        }
        const prevDiagramId = imgPreviewBindings.get(imgIdx);
        if (prevDiagramId && prevDiagramId !== decl.diagramId) {
          addViolation('preview-image-identity', `${phaseLabel}: img#${imgIdx} switched diagramId from "${prevDiagramId}" to "${decl.diagramId}"`, viewportLabel);
        } else {
          imgPreviewBindings.set(imgIdx, decl.diagramId);
        }
        seenPreviewsByKey.set(`${decl.diagramId}\0${decl.theme}\0${imgIdx}`, {
          imgIndex: imgIdx,
          ...decl,
          observedTheme: activeTheme,
          actualSha,
          currentSrc: img.currentSrc,
        });
      }
    }
  }
}

function verifyIframesState(frameSamples, viewportLabel, { isDesktop, seenInteractiveIds }) {
  const seenInViewport = new Set();
  const reported = new Set();
  for (const f of frameSamples) {
    const label = f.id + ' (' + f.instanceKey + ')';
    seenInViewport.add(f.id);
    const report = (check, detail) => {
      const key = JSON.stringify([check, detail]);
      if (reported.has(key)) return;
      reported.add(key);
      addViolation(check, detail + ' (layoutPhase=' + f.layoutPhase + ')', viewportLabel);
    };
    if (f.hasSrcdoc || !f.srcAttr) {
      report('interactive-iframe-contract', `${label}: active iframe missing src or uses forbidden srcdoc`);
      continue;
    }
    if (f.readyState !== 'complete' || !f.hasShell) {
      report('interactive-iframe-load', `${label}: iframe did not load a valid .diagram-shell`);
      continue;
    }
    if (f.readyCount < 1 || f.resizeCount < 1) {
      report('interactive-iframe-handshake', `${label}: missing rpr-diagram-ready (${f.readyCount}) or rpr-diagram-resize (${f.resizeCount})`);
    }
    const resolvedCanon = fileUrlToCanonicalPath(f.childUrl);
    if (!resolvedCanon) {
      report('interactive-iframe-identity', `${label}: iframe loaded non-local or missing URL ${f.childUrl}`);
    } else {
      const actualSha = sha256(resolvedCanon);
      const entry = { id: f.id, loadedUrl: f.childUrl, path: resolvedCanon, sha256: actualSha };
      seenInteractiveIds.set(f.id, entry);
      if (expectedInteractiveById.has(f.id)) {
        const exp = expectedInteractiveById.get(f.id);
        if (exp.kind === 'scenario' && f.diagramKind !== 'interactive-scenario') {
          report('interactive-iframe-contract', `${label}: scenario frame has unexpected stage kind ${f.diagramKind}`);
        }
        if (resolvedCanon !== exp.canon) {
          report('interactive-iframe-identity', `${label}: loaded path ${resolvedCanon} !== config path ${exp.canon}`);
        }
        if (actualSha !== exp.expectedSha256) {
          report('interactive-iframe-identity', `${label}: loaded sha256 ${actualSha} !== config sha256 ${exp.expectedSha256}`);
        }
      } else if (cfg) {
        report('interactive-iframe-undeclared', `${label}: live iframe is not declared in config.interactiveDiagrams[]`);
      }
    }

    if (f.clientH < 260 || f.clientH > 2400) {
      report('interactive-iframe-height', `${label}: iframe height ${f.clientH} outside 260..2400px`);
    }
    if (f.childOverflow) {
      report('interactive-iframe-horizontal-overflow', `${label}: child html root scrollWidth > clientWidth`);
    }
    if (f.naturalH <= 2400) {
      const expected = Math.max(260, f.naturalH);
      if (Math.abs(f.clientH - expected) > 4) {
        report('interactive-iframe-height-mismatch', `${label}: naturalH=${f.naturalH} expected height=${expected}, observed=${f.clientH}`);
      }
      if (isDesktop && f.gutter !== 0) {
        report('interactive-iframe-scrollbar-gutter', `${label}: residual scrollbar gutter=${f.gutter}px`);
      }
    } else {
      if (Math.abs(f.clientH - 2400) > 2) {
        report('interactive-iframe-cap-mismatch', `${label}: naturalH=${f.naturalH} > 2400 expected cap=2400, observed=${f.clientH}`);
      }
      if (f.childScrollH <= 2400) {
        report('interactive-iframe-scroll-mismatch', `${label}: naturalH=${f.naturalH} > 2400 but scrollHeight=${f.childScrollH}`);
      }
    }
  }
  if (cfg) {
    for (const [expId] of expectedInteractiveById.entries()) {
      if (!seenInViewport.has(expId)) {
        addViolation('interactive-iframe-missing', `config declares interactiveDiagrams[${expId}] but no active iframe rendered`, viewportLabel);
      }
    }
  }
}

const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { mkdtempSync } = await import('node:fs');

async function verifyTallScrollInTab(s, sid, frames) {
  const tallResults = [];
  for (const f of frames.filter(x => x.naturalH > 2400)) {
    const pt = await s.eval(`(() => {
      const fr = window.__rprObs.find(${JSON.stringify(f.instanceKey)});
      const doc = fr?.contentDocument;
      if (!fr || !doc) return null;
      fr.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      const sc = doc.scrollingElement || doc.documentElement;
      sc.scrollTop = 0;
      const r = fr.getBoundingClientRect();
      const vx0 = Math.max(0, r.left);
      const vx1 = Math.min(window.innerWidth, r.right);
      const vy0 = Math.max(0, r.top);
      const vy1 = Math.min(window.innerHeight, r.bottom);
      if (vx1 <= vx0 || vy1 <= vy0) return null;
      return { x: Math.round((vx0 + vx1) / 2), y: Math.round((vy0 + vy1) / 2) };
    })()`, sid);
    let wheelMoved = false;
    if (pt) {
      await s.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pt.x, y: pt.y, deltaX: 0, deltaY: 600 }, sid);
      await waitForPageCondition(s, sid, `(() => {
        const doc = window.__rprObs.find(${JSON.stringify(f.instanceKey)})?.contentDocument;
        return (doc?.scrollingElement || doc?.documentElement)?.scrollTop > 0;
      })()`, 1000);
      wheelMoved = await s.eval(`(() => {
        const fr = window.__rprObs.find(${JSON.stringify(f.instanceKey)});
        const doc = fr?.contentDocument;
        const sc = doc?.scrollingElement || doc?.documentElement;
        return Boolean(sc && sc.scrollTop > 0);
      })()`, sid);
    }
    const scrollOk = await s.eval(`(() => {
      const fr = window.__rprObs.find(${JSON.stringify(f.instanceKey)});
      const doc = fr?.contentDocument;
      if (!doc) return false;
      const ovHtml = getComputedStyle(doc.documentElement).overflowY;
      const ovBody = doc.body ? getComputedStyle(doc.body).overflowY : 'visible';
      if (ovHtml === 'hidden' || ovHtml === 'clip' || ovBody === 'hidden' || ovBody === 'clip') return false;
      const sc = doc.scrollingElement || doc.documentElement;
      sc.scrollTop = sc.scrollHeight;
      return sc.scrollTop > 0 && Math.abs((sc.scrollTop + sc.clientHeight) - sc.scrollHeight) <= 4;
    })()`, sid);
    await s.eval(`(() => {
      const doc = window.__rprObs.find(${JSON.stringify(f.instanceKey)})?.contentDocument;
      if (doc?.scrollingElement) doc.scrollingElement.scrollTop = 0;
    })()`, sid);
    tallResults.push({ id: f.id, instanceKey: f.instanceKey, scrollOk: Boolean(wheelMoved && scrollOk), wheelMoved });
  }
  return tallResults;
}

const INSPECT_TABLES_FN_SRC = `(() => {
  const collapsed = [];
  const clipped = [];
  const tables = [...document.querySelectorAll('table')];
  for (let ti = 0; ti < tables.length; ti += 1) {
    const tbl = tables[ti];
    if (tbl.closest('details:not([open])')) continue;
    const tcs = getComputedStyle(tbl);
    if (tcs.display === 'none' || tcs.visibility === 'hidden') continue;
    const trRect = tbl.getBoundingClientRect();
    if (trRect.width <= 0 || trRect.height <= 0) continue;
    const wrap = tbl.closest('.table-scroll');
    const label = (wrap?.getAttribute('aria-label') || tbl.querySelector('caption')?.textContent || '').trim() || ('table#' + ti);
    if (wrap) {
      const wcs = getComputedStyle(wrap);
      if (wrap.scrollWidth > wrap.clientWidth + 1 && (wcs.overflowX === 'hidden' || wcs.overflowX === 'clip')) {
        clipped.push({ tableIndex: ti, label, scrollW: wrap.scrollWidth, clientW: wrap.clientWidth, overflowX: wcs.overflowX });
      }
    }
    const rows = [...tbl.querySelectorAll('tr')];
    let maxCols = 0;
    let worstCell = null;
    for (let ri = 0; ri < rows.length; ri += 1) {
      const cells = [...rows[ri].children].filter(c => c.tagName === 'TH' || c.tagName === 'TD');
      if (cells.length > maxCols) maxCols = cells.length;
      if (cells.length < 2) continue;
      for (let ci = 0; ci < cells.length; ci += 1) {
        const cell = cells[ci];
        if ((cell.colSpan || 1) > 1) continue;
        const r = cell.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cs = getComputedStyle(cell);
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        const innerW = r.width - padL - padR;
        if (innerW >= 56) continue;
        const txt = (cell.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt.length < 4) continue;
        const fontSize = parseFloat(cs.fontSize) || 14.8;
        const lineH = parseFloat(cs.lineHeight) || (fontSize * 1.5);
        let textH = 0;
        try {
          const range = document.createRange();
          range.selectNodeContents(cell);
          textH = range.getBoundingClientRect().height;
        } catch {}
        if (!(textH > 0)) continue;
        const estLines = textH / lineH;
        if (estLines >= 2.5) {
          if (!worstCell || innerW < worstCell.innerW || estLines > worstCell.estLines) {
            worstCell = {
              ri,
              ci,
              outerW: Math.round(r.width),
              innerW: Math.round(innerW),
              textH: Math.round(textH),
              estLines: Number(estLines.toFixed(1)),
              sample: txt.slice(0, 28),
            };
          }
        }
      }
    }
    if (worstCell) {
      collapsed.push({ tableIndex: ti, label, cols: maxCols, tblH: Math.round(trRect.height), ...worstCell });
    }
  }
  return { tableCount: tables.length, collapsed, clipped };
})()`;

function verifyTablesState(initialTables, expandedTables, viewportLabel) {
  const seenCollapsed = new Set();
  const seenClipped = new Set();
  const reportBatch = (batch, prefix) => {
    if (!batch) return;
    for (const c of batch.collapsed ?? []) {
      if (seenCollapsed.has(c.tableIndex)) continue;
      seenCollapsed.add(c.tableIndex);
      addViolation(
        'table-column-collapsed',
        `${prefix}${c.label} (${c.cols} cols): cell[${c.ri},${c.ci}] collapsed to outer=${c.outerW}px/inner=${c.innerW}px (${c.estLines} lines, "${c.sample}")`,
        viewportLabel,
      );
    }
    for (const cl of batch.clipped ?? []) {
      if (seenClipped.has(cl.tableIndex)) continue;
      seenClipped.add(cl.tableIndex);
      addViolation(
        'table-scroll-clipped',
        `${prefix}${cl.label}: .table-scroll clips wide table (scrollW=${cl.scrollW} > clientW=${cl.clientW}, overflowX=${cl.overflowX})`,
        viewportLabel,
      );
    }
  };
  reportBatch(initialTables, '');
  reportBatch(expandedTables, 'with drawers open: ');
}

async function exerciseDrawersToggle(s, sid, drawerInitial, framesInitial, onExpanded) {
  const linked = framesInitial.length > 0
    && await s.eval("Boolean(document.querySelector('#toggle-drawers[data-diagram-drawers]'))", sid);
  if (drawerInitial.length === 0 && !linked) return { toggledOk: true, rootOvExpanded: false, tablesExpanded: null };
  const allInitiallyOpen = linked
    ? await s.eval("document.querySelector('#toggle-drawers').getAttribute('aria-expanded') === 'true'", sid)
    : drawerInitial.every(Boolean);
  const initialIndexes = framesInitial.filter(frame => frame.hasIndex);
  const readFrames = accept => waitAllIframesSettled(s, sid, 5000, false, accept);
  const snapshot = () => s.eval(`(() => ({
    opens: [...document.querySelectorAll('details.drawer')].map(d => d.open),
    rootOv: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    tables: ${INSPECT_TABLES_FN_SRC},
  }))()`, sid);
  const click = async open => {
    await s.eval("document.getElementById('toggle-drawers')?.click()", sid);
    await waitForPageCondition(s, sid, `(() => {
      const drawers = [...document.querySelectorAll('details.drawer')];
      return drawers.length === ${drawerInitial.length} && drawers.every(d => d.open === ${open});
    })()`, 1000);
    if (!linked) return true;
    const matches = frames => frames.every(frame => !frame.hasIndex || (open && !frame.visible)
      || (frame.indexOpen === open && (!frame.visible || fittedFrame(frame))));
    return matches(await readFrames(matches));
  };
  const opensAs = (state, shouldOpen) => state.opens.length === drawerInitial.length && state.opens.every(open => open === shouldOpen);
  let first, second, restoreOk, firstIndexesOk, secondIndexesOk;
  try {
    firstIndexesOk = await click(!allInitiallyOpen);
    first = await snapshot();
    if (drawerInitial.length && !allInitiallyOpen && opensAs(first, true)) await onExpanded();
    secondIndexesOk = await click(allInitiallyOpen);
    second = await snapshot();
    if (drawerInitial.length && allInitiallyOpen && opensAs(second, true)) await onExpanded();
  } finally {
    restoreOk = await s.eval(`(() => {
      const initial = ${JSON.stringify(drawerInitial)};
      const drawers = [...document.querySelectorAll('details.drawer')];
      drawers.forEach((d, i) => { if (i < initial.length) d.open = initial[i]; });
      for (const { instanceKey, indexOpen } of ${JSON.stringify(linked ? initialIndexes : [])}) {
        const index = window.__rprObs.find(instanceKey)?.contentDocument?.getElementById('diagram-source-index');
        if (index) index.open = indexOpen;
      }
      return drawers.length === initial.length && drawers.every((d, i) => d.open === initial[i]);
    })()`, sid);
    await waitForPageCondition(s, sid, `(() => {
      const drawers = [...document.querySelectorAll('details.drawer')];
      const initial = ${JSON.stringify(drawerInitial)};
      return drawers.length === initial.length && drawers.every((d, i) => d.open === initial[i])
        && ${JSON.stringify(linked ? initialIndexes : [])}.every(({ instanceKey, indexOpen }) =>
          window.__rprObs.find(instanceKey)?.contentDocument?.getElementById('diagram-source-index')?.open === indexOpen);
    })()`, 1000);
    if (linked) {
      const indexesRestored = frames => initialIndexes.every(initial => {
        const frame = frames.find(candidate => candidate.instanceKey === initial.instanceKey);
        return frame?.hasIndex && frame.indexOpen === initial.indexOpen
          && (!initial.visible || (frame.visible && Math.abs(frame.clientH - initial.clientH) <= 4));
      });
      restoreOk = restoreOk && indexesRestored(await readFrames(indexesRestored));
    }
  }
  const expanded = allInitiallyOpen ? second : first;
  return {
    toggledOk: restoreOk && firstIndexesOk && secondIndexesOk && opensAs(first, !allInitiallyOpen) && opensAs(second, allInitiallyOpen),
    rootOvExpanded: expanded.rootOv, tablesExpanded: expanded.tables, restoreOk,
  };
}

function recordStageMeasurement(findings, f, layoutPhase, action) {
  if (!f?.visible || (!f.stageError && !(f.stage?.delta > 1))) return;
  const panelKey = f.stage?.panelId ?? f.stage?.viewId ?? f.activePanelId ?? f.activeViewId ?? f.activePanel;
  const key = JSON.stringify([f.instanceKey, panelKey, f.stage?.stage ?? f.stageError]);
  const previous = findings.get(key);
  if (!previous || f.stage?.delta > previous.delta) {
    const context = { diagramId: f.id, instanceKey: f.instanceKey, layoutPhase, action, iframeWidth: f.iframeWidth };
    findings.set(key, f.stageError
      ? { ...context, kind: f.kind, viewId: f.activeViewId, panelId: f.activePanelId, error: f.stageError }
      : { ...context, ...f.stage });
  }
}

function peersChanged(baseline, current, targetKey, strictHeight = false) {
  const peers = new Map(current.filter(f => f.instanceKey !== targetKey).map(f => [f.instanceKey, f]));
  const before = [...baseline.values()].filter(f => f.instanceKey !== targetKey);
  return peers.size !== before.length || before.some(f => {
    const peer = peers.get(f.instanceKey);
    if (!peer || peer.id !== f.id || peer.visible !== f.visible) return true;
    if (f.visible && (Math.abs(f.clientH - peer.clientH) > (strictHeight ? 0 : 1)
      || (strictHeight && f.naturalH !== peer.naturalH))) return true;
    // A hidden lazy frame can finish loading without changing a previously sampled panel.
    return f.hasShell && (!peer.hasShell || f.theme !== peer.theme || f.view !== peer.view
      || f.activePanel !== peer.activePanel || f.activePanelId !== peer.activePanelId || f.activeViewId !== peer.activeViewId
      || f.activePanelVisible !== peer.activePanelVisible || f.visiblePanels !== peer.visiblePanels
      || f.indexOpen !== peer.indexOpen || f.selectedStep !== peer.selectedStep || f.playing !== peer.playing
      || JSON.stringify(f.selectedTabs) !== JSON.stringify(peer.selectedTabs));
  });
}

function atTab(frame, expected) {
  const tab = frame?.tabs[expected.ordinal];
  return Boolean(tab && frame.selectedTabs.length === 1 && frame.selectedTabs[0] === expected.ordinal
    && tab.selected && (tab.ariaSelected === null || tab.ariaSelected === 'true')
    && tab.panel === expected.panel && frame.activePanel === expected.panel
    && frame.activePanelVisible && frame.visiblePanels === 1);
}

const desktopHeightFits = frame => fittedFrame(frame) && (frame.naturalH > 2400
  ? Math.abs(frame.clientH - 2400) <= 2 && frame.childScrollH > 2400
  : frame.gutter === 0);

async function exerciseFrame(s, sid, target, layoutPhase, stageFindings, tabsOnly) {
  const { id, instanceKey } = target;
  const results = [];
  const snapshot = () => waitAllIframesSettled(s, sid, 3000, true);
  const targetOf = snap => snap.find(f => f.instanceKey === instanceKey);
  const run = (action, arg) => s.eval('(' + action.toString() + ')(window.__rprObs.find('
    + JSON.stringify(instanceKey) + '), ' + JSON.stringify(arg) + ')', sid);
  let before = await snapshot();
  let initial = targetOf(before);
  recordStageMeasurement(stageFindings, initial, layoutPhase, 'initial');
  if (!initial?.visible || !initial.hasShell || !initial.readyCount || !initial.resizeCount) return { results, completed: false };

  if (initial.tabs.length > 0) {
    const panelCounts = new Map();
    for (const tab of initial.tabs) {
      panelCounts.set(tab.panel, (panelCounts.get(tab.panel) ?? 0) + 1);
    }
    const usable = tab => tab.panel !== null && panelCounts.get(tab.panel) === 1 && tab.visible && !tab.disabled
      && (tab.ariaSelected === null || tab.ariaSelected === (tab.selected ? 'true' : 'false'));
    const startingTab = initial.selectedTabs.length === 1 ? initial.tabs[initial.selectedTabs[0]] : null;
    const baseline = new Map(before.map(f => [f.instanceKey, f]));
    const click = expected => run((frame, tab) => {
      const shell = frame?.contentDocument?.querySelector('.diagram-shell');
      const button = shell?.querySelectorAll('.tab-btn')[tab.ordinal];
      if (!window.__rprObs.visible(frame) || !window.__rprObs.visible(button) || button.matches(':disabled, [aria-disabled="true"]')
        || button.getAttribute('aria-controls') !== tab.controls || button.getAttribute('data-view-target') !== tab.target) return false;
      button.click();
      return true;
    }, expected);
    let midOk = Boolean(startingTab && usable(startingTab) && atTab(initial, startingTab));
    let restoreOk = false;
    let peerDrift = false;
    try {
      for (const tab of initial.tabs) {
        if (tab === startingTab) continue;
        if (!usable(tab)) {
          midOk = false;
          continue;
        }
        const clicked = await click(tab);
        const switched = await snapshot();
        const self = targetOf(switched);
        recordStageMeasurement(stageFindings, self, layoutPhase, 'tab');
        midOk = Boolean(clicked && atTab(self, tab) && desktopHeightFits(self)) && midOk;
        peerDrift ||= peersChanged(baseline, switched, instanceKey);
      }
    } finally {
      if (startingTab) {
        const restored = await click(startingTab);
        const after = await snapshot();
        const self = targetOf(after);
        recordStageMeasurement(stageFindings, self, layoutPhase, 'tab-restore');
        restoreOk = Boolean(restored && atTab(self, startingTab) && desktopHeightFits(self)
          && Math.abs(self.clientH - initial.clientH) <= 4);
        peerDrift ||= peersChanged(baseline, after, instanceKey);
        before = after;
      }
    }
    results.push({ id, instanceKey, action: 'tab', ok: midOk && restoreOk, midOk, restoreOk, peerDrift });
    if (!restoreOk) return { results, completed: false };
    initial = targetOf(before);
  }

  if (tabsOnly) return { results, completed: true };
  if (initial.isScenario) {
    const baseline = new Map(before.map(f => [f.instanceKey, f]));
    const clickStep = stepId => run((frame, id) => {
      const button = [...(frame?.contentDocument?.querySelectorAll('.step-jump[data-step-id]') ?? [])]
        .find(b => b.dataset.stepId === id);
      if (!window.__rprObs.visible(frame) || !window.__rprObs.visible(button) || button.disabled) return false;
      button.click();
      return true;
    }, stepId);
    let clicked = false, clickedBack = false, middle = [], restored = [];
    try {
      clicked = Boolean(initial.selectedStep && initial.alternateStep && await clickStep(initial.alternateStep));
      middle = await snapshot();
      recordStageMeasurement(stageFindings, targetOf(middle), layoutPhase, 'step');
    } finally {
      if (clicked) clickedBack = await clickStep(initial.selectedStep);
      restored = await snapshot();
      recordStageMeasurement(stageFindings, targetOf(restored), layoutPhase, 'step-restore');
    }
    const mid = targetOf(middle), after = targetOf(restored);
    const midOk = Boolean(clicked && fittedFrame(mid) && mid.selectedStep === initial.alternateStep && mid.playing === '0');
    const restoreOk = Boolean(clickedBack && fittedFrame(after) && after.selectedStep === initial.selectedStep && after.playing === '0'
      && Math.abs(after.clientH - initial.clientH) <= 4 && Math.abs(after.naturalH - initial.naturalH) <= 4);
    results.push({
      id, instanceKey, action: 'step', ok: midOk && restoreOk, midOk, restoreOk,
      initialStep: initial.selectedStep, switchedStep: mid?.selectedStep ?? null,
      restoredStep: after?.selectedStep ?? null, switchedFrameHeight: mid?.clientH ?? null, switchedNaturalHeight: mid?.naturalH ?? null,
      peerDrift: peersChanged(baseline, middle, instanceKey, true) || peersChanged(baseline, restored, instanceKey, true),
    });
    if (!restoreOk) return { results, completed: false };
    before = restored;
    initial = after;
  }

  if (initial.hasIndex) {
    const baseline = new Map(before.map(f => [f.instanceKey, f]));
    const setIndex = open => run((frame, value) => {
      const index = frame?.contentDocument?.getElementById('diagram-source-index');
      if (!window.__rprObs.visible(frame) || !index || typeof index.open !== 'boolean') return false;
      index.open = value;
      index.dispatchEvent(new Event('toggle'));
      return true;
    }, open);
    let changed = false, changedBack = false, middle = [], restored = [];
    try {
      changed = await setIndex(!initial.indexOpen);
      middle = await snapshot();
      recordStageMeasurement(stageFindings, targetOf(middle), layoutPhase, 'index');
    } finally {
      if (changed) changedBack = await setIndex(initial.indexOpen);
      restored = await snapshot();
      recordStageMeasurement(stageFindings, targetOf(restored), layoutPhase, 'index-restore');
    }
    const mid = targetOf(middle), after = targetOf(restored);
    const midOk = Boolean(changed && fittedFrame(mid) && mid.indexOpen !== initial.indexOpen);
    const restoreOk = Boolean(changedBack && after && Math.abs(after.clientH - initial.clientH) <= 4 && after.indexOpen === initial.indexOpen);
    results.push({ id, instanceKey, action: 'index', ok: midOk && restoreOk, midOk, restoreOk,
      peerDrift: peersChanged(baseline, middle, instanceKey) || peersChanged(baseline, restored, instanceKey) });
  }
  return { results, completed: true };
}

async function exerciseEmbeddedPhases(s, sid, drawerInitial, desktop) {
  const measured = new Map();
  const frameSamples = [];
  const exercisedWidths = new Map();
  const tallResults = [];
  const embedShrinkResults = [];
  const stageFindings = new Map();
  const inspect = async layoutPhase => {
    const previous = new Map(measured);
    const visible = (await waitAllIframesSettled(s, sid, 5000, desktop)).filter(f => f.visible);
    // Keep each phase for verification, even if a later sample of the same frame recovers.
    frameSamples.push(...visible.map(frame => ({ ...frame, layoutPhase })));
    for (const frame of visible) {
      const old = previous.get(frame.instanceKey);
      measured.set(frame.instanceKey, frame);
      if (desktop) recordStageMeasurement(stageFindings, frame, layoutPhase, 'initial');
      if (!old || (frame.naturalH > 2400 && old.naturalH <= 2400)) {
        tallResults.push(...await verifyTallScrollInTab(s, sid, [frame]));
      }
      if (desktop && exercisedWidths.get(frame.instanceKey) !== frame.iframeWidth) {
        const tabsOnly = exercisedWidths.has(frame.instanceKey);
        const { results, completed } = await exerciseFrame(s, sid, frame, layoutPhase, stageFindings, tabsOnly);
        embedShrinkResults.push(...results);
        if (completed) exercisedWidths.set(frame.instanceKey, frame.iframeWidth);
      }
    }
  };
  await inspect('default');
  const framesInitial = await s.eval('(' + inspectFrameStates.toString() + ')(false)', sid);
  const drawerCheck = await exerciseDrawersToggle(s, sid, drawerInitial, framesInitial, () => inspect('drawers-open'));
  return { frames: [...measured.values()], frameSamples, drawerCheck, tallResults, embedShrinkResults, stageFindings: [...stageFindings.values()] };
}

const profileDir = mkdtempSync(join(tmpdir(), 'rpr-browser-check-'));
let launched = null;
let child = null;
let session = null;
let exitBeforeTeardown = null;
let wsClose = null;
let teardownInfo;
const telemetrySummary = [];
const seenInteractiveIds = new Map();
const seenPreviewsByKey = new Map();
const imgPreviewBindings = new Map();
let drawersApplicable = false;
let citeTooltipApplicable = false;
let standaloneDiagrams = [];
const scenarioChecks = { embedded: [], standaloneNoJs: [], playback: [] };
let abortOutcome = null;

try {
  launched = await launchBrowser(browserExe, profileDir, 15000);
  child = launched.child;
  session = new CdpSession(launched.browserWsUrl);
  await session.connect(10000);

  runAll: {
    // 1. Desktop (1440x900, JS ON)
    const runDesktop = await runInIsolatedTab(session, {
      urlPath: args.reportPath,
      viewport: { width: 1440, height: 900 },
      observePostMessage: true,
    }, async (s, sid) => {
      const baseState = await s.eval(`(() => {
        const rootOv = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const innerW = window.innerWidth;
        const drawers = [...document.querySelectorAll('details.drawer')];
        const drawerInitial = drawers.map(d => d.open);
        const imgs = [...document.querySelectorAll('img')].map((img, index) => {
          const fig = img.closest('figure');
          return {
            index,
            srcAttr: img.getAttribute('src') ?? '',
            currentSrc: img.currentSrc || img.src || '',
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            width: img.getBoundingClientRect().width,
            inFigure: Boolean(fig),
            figureWidth: fig ? fig.getBoundingClientRect().width : 0,
            hasThemeAttrs: img.hasAttribute('data-light') && img.hasAttribute('data-dark'),
          };
        });
        const scheme = document.querySelector('meta[name="color-scheme"]')?.content || null;
        const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        const effectiveTheme = (scheme === 'light' || scheme === 'dark') ? scheme : (sysDark ? 'dark' : 'light');
        const tables = ${INSPECT_TABLES_FN_SRC};
        return { rootOv, innerW, drawerCount: drawers.length, drawerInitial, imgs, initialTheme: scheme, effectiveTheme, tables };
      })()`, sid);

      if (baseState.drawerCount > 0) drawersApplicable = true;
      const { frames, frameSamples, drawerCheck, tallResults, embedShrinkResults, stageFindings } =
        await exerciseEmbeddedPhases(s, sid, baseState.drawerInitial, true);

      const playback = [];
      const scenarioInstances = frames.filter(f => f.isScenario).map(({ id, instanceKey }) => ({ id, instanceKey }));
      const capturePlayback = async phase => {
        if (!scenarioInstances.length) return;
        const states = await s.eval(`${JSON.stringify(scenarioInstances)}.map(({ id, instanceKey }) => ({
          id, playing: window.__rprObs.find(instanceKey)?.contentDocument?.documentElement.dataset.playing ?? null,
        }))`, sid);
        playback.push(...states.map(state => ({ phase, ...state })));
      };

      // Theme toggle sync (#toggle-theme -> img & all iframes)
      let themeSync = { hasBtn: false };
      const hasThemeBtn = await s.eval(`Boolean(document.getElementById('toggle-theme'))`, sid);
      if (hasThemeBtn) {
        await s.eval(`document.getElementById('toggle-theme').click()`, sid);
        await waitForReportTheme(s, sid, baseState.effectiveTheme === 'dark' ? 'light' : 'dark', 1000);
        await flushCompositor(s, sid);
        await capturePlayback('theme-toggled');
        const toggled = await s.eval(`(() => {
          const scheme = document.querySelector('meta[name="color-scheme"]')?.content ?? null;
          const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
          const effective = (scheme === 'light' || scheme === 'dark') ? scheme : (sysDark ? 'dark' : 'light');
          const imgs = [...document.querySelectorAll('img')].map((img, index) => ({
            index,
            srcAttr: img.getAttribute('src') ?? '',
            currentSrc: img.currentSrc || img.src || '',
            complete: img.complete,
            naturalWidth: img.naturalWidth,
            width: img.getBoundingClientRect().width,
            inFigure: Boolean(img.closest('figure')),
            figureWidth: img.closest('figure') ? img.closest('figure').getBoundingClientRect().width : 0,
            hasThemeAttrs: img.hasAttribute('data-light') && img.hasAttribute('data-dark'),
          }));
          const frames = [...document.querySelectorAll('iframe[data-diagram-id]')].map(f => ({
            id: f.dataset.diagramId,
            theme: f.contentDocument?.documentElement?.dataset?.theme ?? null,
          }));
          return { scheme, effective, imgs, frames };
        })()`, sid);
        await s.eval(`document.getElementById('toggle-theme').click()`, sid);
        await waitForReportTheme(s, sid, baseState.effectiveTheme, 1000);
        await capturePlayback('theme-restored');
        themeSync = { hasBtn: true, ...toggled };
      }

      // Audit view toggle sync (#toggle-view -> preserves drawers, hides tooltip, syncs iframes)
      let viewSync = { hasBtn: false };
      const hasViewBtn = await s.eval(`Boolean(document.getElementById('toggle-view'))`, sid);
      if (hasViewBtn) {
        const beforeDrawers = await s.eval(`[...document.querySelectorAll('details.drawer')].map(d => d.open)`, sid);
        await s.eval(`document.getElementById('toggle-view').click()`, sid);
        await waitForReportView(s, sid, 'audit', beforeDrawers, 1000);
        await capturePlayback('audit');
        const auditSnap = await s.eval(`(() => ({
          view: document.documentElement.dataset.view ?? null,
          drawersAfter: [...document.querySelectorAll('details.drawer')].map(d => d.open),
          tooltipHidden: document.getElementById('cite-tooltip')?.hidden ?? true,
          frames: [...document.querySelectorAll('iframe[data-diagram-id]')].map(f => ({
            id: f.dataset.diagramId,
            view: f.contentDocument?.documentElement?.dataset?.view ?? null,
          })),
        }))()`, sid);
        await s.eval(`document.getElementById('toggle-view').click()`, sid);
        await waitForReportView(s, sid, 'read', beforeDrawers, 1000);
        const restored = await s.eval(`(() => ({
          view: document.documentElement.dataset.view ?? 'read',
          frames: [...document.querySelectorAll('iframe[data-diagram-id]')].map(f => ({
            id: f.dataset.diagramId,
            view: f.contentDocument?.documentElement?.dataset?.view ?? 'read',
          })),
        }))()`, sid);
        await capturePlayback('read');
        viewSync = { hasBtn: true, beforeDrawers, auditSnap, restored };
      }

      // WCAG 1.4.13 citation tooltip: keyboard+scroll -> explicit blur & pointer reset -> mouse hover bridge
      const citeRect = await s.eval(`(() => {
        const cites = [...document.querySelectorAll('a.cite')];
        for (let i = 0; i < cites.length; i += 1) {
          const el = cites[i];
          if (el.closest('details:not([open])')) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            el.setAttribute('data-rpr-probe-cite', '1');
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
            const r2 = el.getBoundingClientRect();
            return { index: i, cx: Math.round(r2.left + r2.width / 2), cy: Math.round(r2.top + r2.height / 2), top: r2.top };
          }
        }
        return null;
      })()`, sid);

      let tooltipCheck = { applicable: false };
      if (citeRect) {
        citeTooltipApplicable = true;
        // Phase A: Keyboard focus -> scroll reposition -> Escape
        const kbPhase = await s.eval(`(() => {
          const el = document.querySelector('a.cite[data-rpr-probe-cite="1"]');
          const tip = document.getElementById('cite-tooltip');
          if (!el || !tip) return { missingEl: true };
          el.focus();
          const openOnFocus = !tip.hidden && el.getAttribute('aria-describedby') === 'cite-tooltip';
          const tipRectBefore = tip.getBoundingClientRect().toJSON();
          const anchorRectBefore = el.getBoundingClientRect().toJSON();
          window.scrollBy({ top: 60, left: 0, behavior: 'instant' });
          window.dispatchEvent(new Event('scroll'));
          const openAfterScroll = !tip.hidden;
          const tipRectAfter = tip.getBoundingClientRect().toJSON();
          const anchorRectAfter = el.getBoundingClientRect().toJSON();
          const inViewportAfterScroll = tipRectAfter.left >= 0 && tipRectAfter.right <= window.innerWidth + 1 && tipRectAfter.top >= 0 && tipRectAfter.bottom <= window.innerHeight + 1;
          const anchorMovedY = Math.abs(anchorRectAfter.top - anchorRectBefore.top);
          const tipMovedY = Math.abs(tipRectAfter.top - tipRectBefore.top);
          const gapAfter = Math.max(0, tipRectAfter.top - anchorRectAfter.bottom, anchorRectAfter.top - tipRectAfter.bottom);
          const repositionedOnScroll = anchorMovedY < 5 || (tipMovedY >= 1 && gapAfter <= 16);
          return { openOnFocus, openAfterScroll, tipRectBefore, tipRectAfter, anchorRectBefore, anchorRectAfter, anchorMovedY, tipMovedY, gapAfter, repositionedOnScroll, inViewportAfterScroll };
        })()`, sid);
        await s.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sid);
        await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sid);
        await waitForPageCondition(s, sid, `Boolean(document.getElementById('cite-tooltip')?.hidden)`, 1000);
        const closedOnEsc = await s.eval(`Boolean(document.getElementById('cite-tooltip')?.hidden)`, sid);

        // Phase B: Neutral reset before mouse hover bridge (clears focusedCite & pointer suppression)
        await s.eval(`document.activeElement?.blur?.()`, sid);
        await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, sid);
        await waitForPageCondition(s, sid, `Boolean(document.getElementById('cite-tooltip')?.hidden) && !document.activeElement?.matches('a.cite, a.cite:hover') && !document.querySelector('a.cite:hover')`, 1000);
        const resetState = await s.eval(`({
          focusCleared: !document.activeElement || !document.activeElement.matches?.('a.cite'),
          tipHidden: Boolean(document.getElementById('cite-tooltip')?.hidden),
        })`, sid);

        // Phase C: Real mouse enter cite -> glide across hover bridge -> stay on tooltip -> leave
        const pt = await s.eval(`(() => {
          const el = document.querySelector('a.cite[data-rpr-probe-cite="1"]');
          el?.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), top: r.top, bottom: r.bottom };
        })()`, sid);
        await waitForPageCondition(s, sid, `(() => {
          const rect = document.querySelector('a.cite[data-rpr-probe-cite="1"]')?.getBoundingClientRect();
          return rect && rect.width > 0 && rect.top >= 0 && rect.bottom <= innerHeight
            && Math.abs(rect.top - ${pt.top}) < 1 && Math.abs(rect.bottom - ${pt.bottom}) < 1;
        })()`, 1000);
        await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.cx, y: pt.cy }, sid);
        await waitForPageCondition(s, sid, `(() => {
          const tip = document.querySelector('#cite-tooltip:not([hidden])');
          return tip?.getBoundingClientRect().width > 0 && Boolean(document.querySelector('a.cite[data-rpr-probe-cite="1"]:hover'));
        })()`, 1000);
        const tipBox = await s.eval(`(() => {
          const tip = document.getElementById('cite-tooltip');
          if (!tip || tip.hidden) return null;
          const r = tip.getBoundingClientRect();
          return { cx: Math.round(r.left + Math.min(r.width / 2, 40)), cy: Math.round(r.top + r.height / 2), top: r.top, bottom: r.bottom, placement: tip.dataset.placement || 'top' };
        })()`, sid);
        let bridgeStaysOpen = false;
        let bridgeClosesAfterLeave = false;
        const leavePoint = { x: 5, y: 5 };
        if (tipBox) {
          const gapY = Math.round(tipBox.placement === 'top' ? (tipBox.bottom + pt.top) / 2 : (pt.bottom + tipBox.top) / 2);
          await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.cx, y: gapY }, sid);
          await sleep(60);
          await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tipBox.cx, y: tipBox.cy }, sid);
          await sleep(280);
          bridgeStaysOpen = await s.eval(`!document.getElementById('cite-tooltip')?.hidden`, sid);
          await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...leavePoint }, sid);
          bridgeClosesAfterLeave = await waitForPageCondition(s, sid, "Boolean(document.getElementById('cite-tooltip')?.hidden)", 800);
        }
        const leaveDiagnostics = bridgeClosesAfterLeave ? undefined : await s.eval(`(() => {
          const tip = document.getElementById('cite-tooltip');
          const cite = document.querySelector('a.cite[data-rpr-probe-cite="1"]');
          const leavePoint = ${JSON.stringify(leavePoint)};
          const describe = el => el ? { tag: el.localName, id: el.id, class: el.getAttribute('class') } : null;
          return {
            tipHidden: tip?.hidden ?? null,
            tipHoverMatches: Boolean(tip?.matches(':hover')),
            citeHoverMatches: Boolean(cite?.matches(':hover')),
            activeElement: describe(document.activeElement),
            elementAtLeavePoint: describe(document.elementFromPoint(leavePoint.x, leavePoint.y)),
            tipRect: tip?.getBoundingClientRect().toJSON() ?? null,
            citeRect: cite?.getBoundingClientRect().toJSON() ?? null,
            leavePoint,
          };
        })()`, sid);
        tooltipCheck = { applicable: true, kbPhase, closedOnEsc, resetState, openOnHover: Boolean(tipBox),
          bridgeStaysOpen, bridgeClosesAfterLeave, leaveDiagnostics };
      }

      // Desktop TOC scrollspy check (nav.map bottom-of-page fallback & last-link click sync)
      let tocCheck = { applicable: false };
      const tocInfo = await s.eval(`(() => {
        const links = [...document.querySelectorAll('nav.map a[href^="#"]')]
          .map(a => ({ href: a.getAttribute('href'), id: a.getAttribute('href').slice(1) }))
          .filter(x => Boolean(document.getElementById(x.id)));
        const scrollable = document.documentElement.scrollHeight > window.innerHeight + 48;
        return { count: links.length, firstHref: links[0]?.href ?? null, lastHref: links[links.length - 1]?.href ?? null, scrollable };
      })()`, sid);
      if (tocInfo && tocInfo.count >= 2 && tocInfo.lastHref) {
        let bottomActive = null;
        if (tocInfo.scrollable) {
          await s.eval(`window.scrollTo({ top: 0, left: 0, behavior: 'instant' })`, sid);
          await waitForPageCondition(s, sid, `scrollY <= 1 && document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') === ${JSON.stringify(tocInfo.firstHref)}`, 1000);
          await s.eval(`window.scrollTo({ top: document.documentElement.scrollHeight, left: 0, behavior: 'instant' })`, sid);
          await waitForPageCondition(s, sid, `document.documentElement.scrollHeight - innerHeight - scrollY <= 2 && document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') === ${JSON.stringify(tocInfo.lastHref)}`, 1000);
          bottomActive = await s.eval(`document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') ?? null`, sid);
        }
        await s.eval(`window.scrollTo({ top: 0, left: 0, behavior: 'instant' })`, sid);
        await waitForPageCondition(s, sid, `scrollY <= 1 && document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') === ${JSON.stringify(tocInfo.firstHref)}`, 1000);
        await s.eval(`[...document.querySelectorAll('nav.map a[href^="#"]')].find(a => a.getAttribute('href') === ${JSON.stringify(tocInfo.lastHref)})?.click()`, sid);
        await waitForPageCondition(s, sid, `(() => {
          const href = ${JSON.stringify(tocInfo.lastHref)};
          if (document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') !== href) return false;
          return location.hash === href;
        })()`, 1000);
        const clickActive = await s.eval(`document.querySelector('nav.map a[aria-current="true"]')?.getAttribute('href') ?? null`, sid);
        await s.eval(`window.scrollTo({ top: 0, left: 0, behavior: 'instant' })`, sid);
        tocCheck = {
          applicable: true,
          scrollable: tocInfo.scrollable,
          expectedLastHref: tocInfo.lastHref,
          bottomActive,
          clickActive,
        };
      }

      return { frames, frameSamples, baseState, drawerCheck, tallResults, embedShrinkResults, stageFindings, playback, themeSync, viewSync, tooltipCheck, tocCheck };
    });

    const desktopAbort = verifyTelemetry(runDesktop.telemetry, 'desktop-1440x900', telemetrySummary);
    if (desktopAbort) {
      abortOutcome = { status: 'UNVERIFIED', ...desktopAbort, telemetrySummary, violations };
      break runAll;
    }
    {
      const d = runDesktop.out;
      if (d.baseState.rootOv) addViolation('report-horizontal-overflow', 'desktop report root scrollWidth > clientWidth', 'desktop-1440x900');
      if (!d.drawerCheck.toggledOk) addViolation('drawers-toggle-failed', '#toggle-drawers failed to toggle or restore report drawers and linked diagram indexes', 'desktop-1440x900');
      if (d.drawerCheck.rootOvExpanded) addViolation('report-horizontal-overflow', 'desktop report root scrollWidth > clientWidth with drawers open', 'desktop-1440x900');
      verifyTablesState(d.baseState.tables, d.drawerCheck.tablesExpanded, 'desktop-1440x900');
      checkStaticImagesAgainstConfig(d.baseState.imgs, d.baseState.effectiveTheme, 'initial', 'desktop-1440x900', seenPreviewsByKey, imgPreviewBindings);
      verifyIframesState(d.frameSamples, 'desktop-1440x900', { isDesktop: true, seenInteractiveIds });
      standaloneDiagrams = [...new Set(d.frames.map(f => fileUrlToCanonicalPath(f.childUrl)).filter(Boolean))];

      for (const tr of d.tallResults) {
        if (!tr.scrollOk) addViolation('interactive-iframe-tall-scroll', `${tr.id}: clipped iframe > 2400px failed to scroll to bottom`, 'desktop-1440x900');
      }
      for (const finding of d.stageFindings) {
        addViolation(finding.error ? 'interactive-iframe-contract' : 'interactive-iframe-stage-horizontal-overflow',
          JSON.stringify(finding), 'desktop-1440x900');
      }
      const scenarioKeys = new Set(d.embedShrinkResults.filter(es => es.action === 'step').map(es => es.instanceKey));
      scenarioChecks.embedded.push(...d.embedShrinkResults.filter(es => scenarioKeys.has(es.instanceKey))
        .map(({ instanceKey, ...entry }) => entry));
      scenarioChecks.playback.push(...d.playback);
      for (const state of d.playback) {
        if (state.playing !== '0') {
          addViolation('scenario-playback-sync', `${state.id}: data-playing=${state.playing} after ${state.phase}`, 'desktop-1440x900');
        }
      }
      for (const es of d.embedShrinkResults) {
        if (!es.ok) addViolation('interactive-iframe-shrink', `${es.id} (${es.action}) ${es.instanceKey}: embedded height/state failed resize or recovery (midOk=${es.midOk}, restoreOk=${es.restoreOk})`, 'desktop-1440x900');
        if (es.peerDrift) addViolation('interactive-iframe-cross-talk', `${es.id} (${es.action}) ${es.instanceKey}: toggling altered peer iframe state/height`, 'desktop-1440x900');
      }
      if (d.themeSync.hasBtn) {
        if (d.themeSync.effective === d.baseState.effectiveTheme) {
          addViolation('theme-sync-mismatch', `#toggle-theme did not flip effective theme (stayed "${d.themeSync.effective}")`, 'desktop-1440x900');
        }
        checkStaticImagesAgainstConfig(d.themeSync.imgs, d.themeSync.effective, `toggled-${d.themeSync.effective}`, 'desktop-1440x900', seenPreviewsByKey, imgPreviewBindings);
        for (const f of d.themeSync.frames) {
          if (f.theme !== d.themeSync.effective) {
            addViolation('theme-sync-mismatch', `${f.id}: child theme "${f.theme}" !== "${d.themeSync.effective}"`, 'desktop-1440x900');
          }
        }
      }
      if (d.viewSync.hasBtn) {
        const a = d.viewSync.auditSnap;
        if (a.view !== 'audit') addViolation('view-sync-mismatch', `report dataset.view="${a.view}" expected "audit"`, 'desktop-1440x900');
        if (!a.tooltipHidden) addViolation('view-sync-tooltip', 'cite tooltip remained open when entering audit view', 'desktop-1440x900');
        if (JSON.stringify(a.drawersAfter) !== JSON.stringify(d.viewSync.beforeDrawers)) {
          addViolation('view-sync-drawers', 'toggling audit view altered details.drawer open states', 'desktop-1440x900');
        }
        for (const f of a.frames) {
          if (f.view !== 'audit') addViolation('view-sync-mismatch', `${f.id}: child view "${f.view}" !== "audit"`, 'desktop-1440x900');
        }
        for (const f of d.viewSync.restored.frames) {
          if (f.view !== 'read') addViolation('view-sync-mismatch', `${f.id}: child view did not restore to "read"`, 'desktop-1440x900');
        }
      }
      if (d.tooltipCheck.applicable) {
        const t = d.tooltipCheck;
        if (!t.kbPhase?.openOnFocus || !t.kbPhase?.openAfterScroll || !t.kbPhase?.repositionedOnScroll || !t.kbPhase?.inViewportAfterScroll || !t.closedOnEsc) {
          addViolation('cite-tooltip-keyboard', `keyboard/scroll/Escape tooltip failure: ${JSON.stringify(t.kbPhase)} esc=${t.closedOnEsc}`, 'desktop-1440x900');
        }
        if (!t.resetState?.focusCleared || !t.resetState?.tipHidden) {
          addViolation('cite-tooltip-reset', 'tooltip/focus reset before mouse bridge failed', 'desktop-1440x900');
        }
        if (!t.openOnHover || !t.bridgeStaysOpen || !t.bridgeClosesAfterLeave) {
          const diagnosis = t.leaveDiagnostics ? ` (${JSON.stringify(t.leaveDiagnostics)})` : '';
          addViolation('cite-tooltip-hover-bridge', `hover bridge failure: open=${t.openOnHover} stay=${t.bridgeStaysOpen} leave=${t.bridgeClosesAfterLeave}${diagnosis}`, 'desktop-1440x900');
        }
      }
      if (d.tocCheck?.applicable) {
        if (d.tocCheck.scrollable && d.tocCheck.bottomActive !== d.tocCheck.expectedLastHref) {
          addViolation('toc-scrollspy-bottom', `scrolling to bottom highlighted "${d.tocCheck.bottomActive}" instead of last TOC item "${d.tocCheck.expectedLastHref}"`, 'desktop-1440x900');
        }
        if (d.tocCheck.clickActive !== d.tocCheck.expectedLastHref) {
          addViolation('toc-click-sync', `clicking last TOC item "${d.tocCheck.expectedLastHref}" highlighted "${d.tocCheck.clickActive}"`, 'desktop-1440x900');
        }
      }
    }

    // Validate both light and dark previews for every declared config diagram matched in its respective theme
    if (cfg && expectedPreviewDecls.length > 0) {
      const seenPairs = new Set([...seenPreviewsByKey.values()].map(v => `${v.diagramId}\0${v.theme}`));
      for (const decl of expectedPreviewDecls) {
        if (!seenPairs.has(`${decl.diagramId}\0${decl.theme}`)) {
          addViolation('preview-image-missing-in-browser', `${decl.diagramId}: declared ${decl.theme} preview (${decl.relPath}) never matched an active ${decl.theme} image load`, 'desktop-1440x900');
        }
      }
    }

    // 2. Mobile (390x844, JS ON)
    const runMobile = await runInIsolatedTab(session, {
      urlPath: args.reportPath,
      viewport: { width: 390, height: 844 },
      observePostMessage: true,
    }, async (s, sid) => {
      const state = await s.eval(`(() => {
        const scheme = document.querySelector('meta[name="color-scheme"]')?.content ?? null;
        const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        const effectiveTheme = (scheme === 'light' || scheme === 'dark') ? scheme : (sysDark ? 'dark' : 'light');
        const drawers = [...document.querySelectorAll('details.drawer')];
        return {
          innerW: window.innerWidth,
          effectiveTheme,
          rootOv: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          drawerCount: drawers.length,
          drawerInitial: drawers.map(d => d.open),
          imgs: [...document.querySelectorAll('img')].map((img, index) => {
            const fig = img.closest('figure');
            return {
              index,
              srcAttr: img.getAttribute('src') ?? '',
              currentSrc: img.currentSrc || img.src || '',
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              width: img.getBoundingClientRect().width,
              inFigure: Boolean(fig),
              figureWidth: fig ? fig.getBoundingClientRect().width : 0,
              hasThemeAttrs: img.hasAttribute('data-light') && img.hasAttribute('data-dark'),
            };
          }),
          tables: ${INSPECT_TABLES_FN_SRC},
        };
      })()`, sid);
      const { frameSamples, drawerCheck, tallResults } = await exerciseEmbeddedPhases(s, sid, state.drawerInitial, false);
      return { frameSamples, state, drawerCheck, tallResults };
    });
    const mobileAbort = verifyTelemetry(runMobile.telemetry, 'mobile-390x844', telemetrySummary);
    if (mobileAbort) {
      abortOutcome = { status: 'UNVERIFIED', ...mobileAbort, telemetrySummary, violations };
      break runAll;
    }
    {
      const m = runMobile.out;
      if (m.state.innerW !== 390) addViolation('mobile-viewport-mismatch', `expected window.innerWidth=390, got ${m.state.innerW}`, 'mobile-390x844');
      if (m.state.rootOv) addViolation('report-horizontal-overflow', 'mobile 390px report root scrollWidth > clientWidth', 'mobile-390x844');
      if (!m.drawerCheck.toggledOk) addViolation('drawers-toggle-failed', 'mobile 390px #toggle-drawers failed to toggle or restore report drawers and linked diagram indexes', 'mobile-390x844');
      if (m.drawerCheck.rootOvExpanded) addViolation('report-horizontal-overflow', 'mobile 390px report root overflow with drawers open', 'mobile-390x844');
      verifyTablesState(m.state.tables, m.drawerCheck.tablesExpanded, 'mobile-390x844');
      checkStaticImagesAgainstConfig(m.state.imgs, m.state.effectiveTheme, 'mobile', 'mobile-390x844', seenPreviewsByKey, imgPreviewBindings);
      verifyIframesState(m.frameSamples, 'mobile-390x844', { isDesktop: false, seenInteractiveIds });
      for (const tr of m.tallResults) {
        if (!tr.scrollOk) addViolation('interactive-iframe-tall-scroll', `${tr.id}: mobile clipped iframe > 2400px failed to scroll to bottom`, 'mobile-390x844');
      }
    }

    // 3. No-JS Cold Load on Main Report (1440x900 & 390x844)
    for (const vp of [{ label: 'nojs-1440x900', width: 1440, height: 900 }, { label: 'nojs-390x844', width: 390, height: 844 }]) {
      const runNoJs = await runInIsolatedTab(session, {
        urlPath: args.reportPath,
        viewport: { width: vp.width, height: vp.height },
        noJs: true,
      }, async (s, sid) => s.eval(`(() => {
        const hasDataJs = document.documentElement.hasAttribute('data-js');
        const bar = document.querySelector('.util-bar');
        const barHidden = !bar || getComputedStyle(bar).display === 'none';
        const rootOv = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const visibleCites = [...document.querySelectorAll('a.cite')].filter(a => !a.closest('details:not([open])'));
        const unreadableCites = visibleCites.filter(a => {
          const idEl = a.querySelector('.cite-id');
          const restEl = a.querySelector('.cite-rest');
          if (!idEl || !restEl) return a.getBoundingClientRect().width <= 0;
          const r1 = idEl.getBoundingClientRect();
          const r2 = restEl.getBoundingClientRect();
          return r1.width <= 0 || r1.height <= 0 || r2.width <= 0 || r2.height <= 0;
        }).length;
        const tables = ${INSPECT_TABLES_FN_SRC};
        return { hasDataJs, barHidden, rootOv, visibleCiteCount: visibleCites.length, unreadableCites, tables };
      })()`, sid));
      const noJsAbort = verifyTelemetry(runNoJs.telemetry, vp.label, telemetrySummary);
      if (noJsAbort) {
        abortOutcome = { status: 'UNVERIFIED', ...noJsAbort, telemetrySummary, violations };
        break runAll;
      }
      const nj = runNoJs.out;
      if (nj.hasDataJs) addViolation('nojs-script-leak', 'data-js present despite scripts disabled', vp.label);
      if (!nj.barHidden) addViolation('nojs-dead-controls', '.util-bar visible without JS', vp.label);
      if (nj.rootOv) addViolation('nojs-horizontal-overflow', `${vp.label}: root scrollWidth > clientWidth`, vp.label);
      if (nj.unreadableCites > 0) addViolation('nojs-citation-hidden', `${nj.unreadableCites} visible citations collapsed/unreadable without JS`, vp.label);
      verifyTablesState(nj.tables, null, vp.label);
    }

    // 4. Standalone Interactive Sub-Diagrams (JS-ON offline network + No-JS view & index readability)
    for (const subPath of standaloneDiagrams) {
      const runSubJs = await runInIsolatedTab(session, {
        urlPath: subPath,
        viewport: { width: 1440, height: 900 },
      }, async (s, sid) => s.eval(`(() => {
        const sh = document.querySelector('.diagram-shell');
        return {
          hasShell: Boolean(sh),
          isResp: sh?.dataset?.layoutMode === 'responsive',
          isScenario: sh?.dataset?.diagramKind === 'interactive-scenario',
        };
      })()`, sid));
      const subJsAbort = verifyTelemetry(runSubJs.telemetry, `standalone-js:${basename(subPath)}`, telemetrySummary);
      if (subJsAbort) {
        abortOutcome = { status: 'UNVERIFIED', ...subJsAbort, telemetrySummary, violations };
        break runAll;
      }
      if (!runSubJs.out?.hasShell) addViolation('standalone-diagram-shell-missing', `${subPath}: missing .diagram-shell`, `standalone-js:${basename(subPath)}`);

      const expectedScenario = runSubJs.out?.isScenario
        || [...expectedInteractiveById.values()].some(d => d.kind === 'scenario' && d.canon === subPath);
      const noJsViewports = runSubJs.out?.isResp || expectedScenario
        ? [{ label: '1440x900', width: 1440, height: 900 }, { label: '390x844', width: 390, height: 844 }]
        : [{ label: '390x844', width: 390, height: 844 }];

      for (const nvp of noJsViewports) {
        const vpTag = `standalone-nojs:${basename(subPath)}@${nvp.label}`;
        const runSubNoJs = await runInIsolatedTab(session, {
          urlPath: subPath,
          viewport: { width: nvp.width, height: nvp.height },
          noJs: true,
        }, async (s, sid) => s.eval(`(() => {
          const vpW = ${nvp.width};
          const isVis = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const checkPanelReadable = (p, { requirePanelHeading = false } = {}) => {
            if (!isVis(p)) return false;
            const svg = p.querySelector('svg');
            if (!svg || !isVis(svg)) return false;
            const sr = svg.getBoundingClientRect();
            if (sr.width < 20 || sr.height < 20) return false;
            const content = [...svg.querySelectorAll('g, path, rect, circle, text')].some(el => isVis(el));
            if (!content) return false;
            const titles = [...p.querySelectorAll('.nojs-view-title, h2, h3')];
            if (requirePanelHeading && titles.length === 0) return false;
            if (titles.length > 0 && !titles.every(t => isVis(t) && t.textContent.trim().length > 0)) return false;
            return true;
          };
          const rootOv = document.documentElement.scrollWidth > document.documentElement.clientWidth;
          const shell = document.querySelector('.diagram-shell');
          const isResp = shell?.dataset?.layoutMode === 'responsive';
          const idx = document.getElementById('diagram-source-index');
          const sum = idx?.querySelector('summary');
          if (shell?.dataset?.diagramKind === 'interactive-scenario') {
            const visible = el => isVis(el) && (typeof el.checkVisibility !== 'function'
              || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
            const hasText = el => visible(el) && el.textContent.trim().length > 0;
            const stage = shell.querySelector('#stage-panel');
            const strip = shell.querySelector('.step-strip');
            const toolbar = shell.querySelector('.step-track-wrap');
            const articles = [...(idx?.querySelectorAll('article') ?? [])];
            const steps = [...(idx?.querySelectorAll('ol.reader-steps > li.reader-step') ?? [])];
            const declared = [...shell.querySelectorAll('.step-jump[data-step-id]')].map(b => b.dataset.stepId);
            const stepIds = steps.map(el => el.dataset.readerStepId ?? null);
            const svg = stage?.querySelector('svg.arch-svg');
            const sr = svg?.getBoundingClientRect();
            const svgReadable = Boolean(svg && visible(svg) && sr.width >= 20 && sr.height >= 20
              && [...svg.querySelectorAll('g, path, rect, circle, text')].some(visible));
            const viewsReadable = visible(stage) && svgReadable
              && hasText(shell.querySelector('#hero-title')) && hasText(strip);
            const idxVisible = idx instanceof HTMLDetailsElement && idx.open === true && visible(idx) && visible(sum)
              && articles.length > 0 && articles.every(hasText);
            const stepsReadable = declared.length >= 2 && declared.every(Boolean)
              && new Set(declared).size === declared.length
              && String(declared.length) === shell.dataset.stepCount
              && steps.length === declared.length && stepIds.every((id, i) => id === declared[i])
              && steps.every(el => {
                const links = [...el.querySelectorAll('a.reader-mech-link')];
                return visible(el) && hasText(el.querySelector('.reader-step-head strong'))
                  && hasText(el.querySelector('.reader-caption')) && links.length > 0 && links.every(hasText);
              });
            return {
              rootOv, viewsReadable, idxVisible, stepIds, stepsReadable,
              toolbarHidden: Boolean(toolbar && getComputedStyle(toolbar).display === 'none'),
            };
          }
          let idxVisible = false;
          if (idx && isVis(idx) && (!sum || isVis(sum))) {
            const wasOpen = Boolean(idx.open);
            idx.open = true;
            const idxArticles = [...idx.querySelectorAll('article')];
            idxVisible = idxArticles.length > 0 && idxArticles.every(a => isVis(a) && a.textContent.trim().length > 0);
            idx.open = wasOpen;
          }
          const panels = [...document.querySelectorAll('.view-panel')];
          const stage = document.querySelector('.stage');
          let viewsReadable = false;
          if (panels.length > 0) {
            if (isResp) {
              const respPanels = panels.filter(p => p.hasAttribute('data-layout-min-width'));
              let expectedPanel = null;
              let bestMinW = -1;
              for (const p of respPanels) {
                const mw = Number(p.dataset.layoutMinWidth);
                if (Number.isFinite(mw) && mw <= vpW && mw >= bestMinW) {
                  bestMinW = mw;
                  expectedPanel = p;
                }
              }
              const activePanels = panels.filter(p => getComputedStyle(p).display !== 'none');
              viewsReadable = Boolean(expectedPanel)
                && activePanels.length === 1
                && activePanels[0] === expectedPanel
                && checkPanelReadable(expectedPanel, { requirePanelHeading: false });
            } else {
              const requirePanelHeading = panels.length > 1;
              const shellHeadingOk = panels.length > 1 || [...document.querySelectorAll('.hero-title, h1, h2')].some(t => isVis(t) && t.textContent.trim().length > 0);
              viewsReadable = shellHeadingOk && panels.every(p => checkPanelReadable(p, { requirePanelHeading }));
            }
          } else if (stage) {
            const cards = [...stage.querySelectorAll('.entity-card')];
            viewsReadable = isVis(stage) && cards.length > 0 && cards.every(c => isVis(c) && c.textContent.trim().length > 0);
          }
          return { rootOv, idxVisible, viewsReadable, panelCount: panels.length, isResp };
        })()`, sid));
        const subNoJsAbort = verifyTelemetry(runSubNoJs.telemetry, vpTag, telemetrySummary);
        if (subNoJsAbort) {
          abortOutcome = { status: 'UNVERIFIED', ...subNoJsAbort, telemetrySummary, violations };
          break runAll;
        }
        const snj = runSubNoJs.out;
        if (expectedScenario || snj.stepIds) {
          scenarioChecks.standaloneNoJs.push({ path: subPath, viewport: nvp.label, ...snj });
          if (!snj.stepsReadable) addViolation('standalone-nojs-scenario-steps', `${subPath}: scenario reader steps absent, hidden, or out of declaration order`, vpTag);
          if (!snj.toolbarHidden) addViolation('standalone-nojs-scenario-toolbar', `${subPath}: scenario step toolbar must have display:none without JS`, vpTag);
        }
        if (snj.rootOv) addViolation('standalone-nojs-overflow', `${subPath}: root scrollWidth > clientWidth without JS`, vpTag);
        if (!snj.idxVisible) addViolation('standalone-nojs-index', `${subPath}: #diagram-source-index hidden or empty without JS`, vpTag);
        if (!snj.viewsReadable) addViolation('standalone-nojs-views', `${subPath}: view panels/titles/SVG unreadable without JS`, vpTag);
      }
    }
  }
} catch (err) {
  if (!child && err?.child) child = err.child;
  exitBeforeTeardown = { code: child?.exitCode ?? null, signal: child?.signalCode ?? null };
  wsClose = session?.lastClose ?? null;
  abortOutcome = {
    status: 'UNVERIFIED',
    reason: 'cdp-browser-runtime-failure',
    detail: err?.message || String(err),
    telemetrySummary,
    violations,
  };
} finally {
  teardownInfo = await terminateBrowserAndCleanProfile(child, session, profileDir);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

if (abortOutcome) {
  if (abortOutcome.reason === 'cdp-browser-runtime-failure' && (launched || child)) {
    const { exitCode: code, signalCode: signal, exited, exitedBeforeKill, killUsed, taskkillUsed } = teardownInfo;
    const runtimeDiagnostics = {
      exitBeforeTeardown,
      teardownExit: {
        code,
        ...(code < 0 || code > 0xffff ? { codeHex: `0x${(code >>> 0).toString(16).padStart(8, '0')}` } : {}),
        signal,
        exited,
        exitedBeforeKill,
        killUsed,
        taskkillUsed,
      },
      wsClose,
      lastFlushError,
      browserStderrTail: launched?.getStderrTail?.().slice(-2000).trim() || null,
    };
    abortOutcome.detail += `\nRuntime diagnostics: ${JSON.stringify(runtimeDiagnostics)}`;
    abortOutcome.runtimeDiagnostics = runtimeDiagnostics;
  }
  emitReceiptAndExit(abortOutcome, 2, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
}

const observedTargets = [];
const seenTargetKeys = new Set();
for (const ts of telemetrySummary) {
  for (const tgt of ts.attachedTargets ?? []) {
    const key = `${tgt.sessionId}\0${tgt.targetId ?? ''}\0${tgt.targetType ?? ''}`;
    if (!seenTargetKeys.has(key)) {
      seenTargetKeys.add(key);
      observedTargets.push(tgt);
    }
  }
}

const finalReceipt = {
  status: violations.length === 0 ? 'PASS' : 'FAIL',
  reportPath: args.reportPath,
  reportSha256,
  configPath: args.configPath,
  configSha256,
  liveDiagramCliPath,
  liveDiagramCliSha256,
  browserExecutable: browserExe,
  testedViewports: ['1440x900', '390x844', 'nojs-1440x900', 'nojs-390x844'],
  applicability: { drawersApplicable, citeTooltipApplicable },
  interactiveIframesChecked: [...seenInteractiveIds.values()],
  imagesChecked: [...seenPreviewsByKey.values()],
  ...(scenarioChecks.embedded.length || scenarioChecks.standaloneNoJs.length ? { scenarioChecks } : {}),
  standaloneSubDiagramsChecked: standaloneDiagrams.map(p => ({ path: p, sha256: sha256(p) })),
  subtargetSessionsObserved: [...new Set(telemetrySummary.flatMap(t => t.monitoredSessionIds))],
  observedTargets,
  violations,
  scope: 'Automated headless-Chromium layout, table narrow-screen legibility, desktop TOC scrollspy/click sync, desktop JS-on embedded stage overflow and all-tab traversal across drawer states, iframe handshake, dual-chain asset binding, theme/view sync, WCAG citation tooltip, offline network/WebSocket isolation, and No-JS fallback verification.',
  limitations: [
    'Headless Chromium launched by cdp-browser.mjs uses --allow-file-access-from-files so same-origin file:// iframes can be directly inspected; real browser cross-file restrictions on standalone local HTML without that flag are checked via postMessage protocol + standalone opens.',
    'Does not replace manual author verification of cross-chapter #view-<id> deep links, OS prefers-reduced-motion behavior, class diagram enum table text readability, or blind-reader prose readability ("顺/深") and light/dark visual aesthetics.',
  ],
};

emitReceiptAndExit(finalReceipt, violations.length === 0 ? 0 : 1, args.outPath, guardPaths, writeReceiptSafe, isSameFileIdentity);
