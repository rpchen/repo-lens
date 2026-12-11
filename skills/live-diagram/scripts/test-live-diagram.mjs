#!/usr/bin/env node
/**
 * Comprehensive regression & consumer-contract test suite for live-diagram.
 * Zero external dependencies. Covers:
 *   1. Unified CLI (types / render / check) exit codes, JSON receipts, --out alias
 *      & IO-error protection, spaces in paths, and Windows NTFS Junction invocation
 *   2. Browser discovery priority chain & unavailable-browser UNVERIFIED (exit 2)
 *   3. Flow diagrams: optional (no-cite / plain ref / mixed ref+cite) & v3-strict,
 *      in-browser popover assertions per sample, #view-<id> deep links, 8-criterion
 *      geometry PASS/FAIL, docs §3.1 sample, and 0 leaked temp profiles
 *   4. Class diagrams: optional (no-cite / plain ref / mixed members & mixed item) &
 *      v3-strict (legacy 4-field Git + archive), dual-viewport 960/1360 layout & WCAG
 *      1.4.13 checks, XSS/malformed input rejections, docs §2.1 sample
 *   5. Consumer-side strict contract regression against repo-product-research
 *      (read-only): Git + archive subdir strict flow & class -> check-report +
 *      check-package PASS, source-binding mismatch with refreshed sha256 -> hits
 *      citation-binding, and headless Chromium dual-iframe ready/resize/theme/view +
 *      zero external network requests.
 *
 * Run: node scripts/test-live-diagram.mjs
 */
import {
  readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync,
  existsSync, readdirSync, linkSync, cpSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, resolve, join, parse, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { createCaseRegistry, mapSeries, parseSuiteArgs, regressionTempDirs, runProcessAsync, systemTempDirectory } from './lib/regression-suite.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { renderFlowDiagram } from './render-flow.mjs';
import { verifyFlowGeometry as origVerifyFlowGeometry } from './check-flow.mjs';
import { renderClassDiagram } from './render-class.mjs';
import { verifyClassDiagramLayout as origVerifyClassDiagramLayout } from './check-class.mjs';
import { renderLifecycleDiagram } from './render-lifecycle.mjs';
import { verifyLifecycleDiagram as origVerifyLifecycleDiagram } from './check-lifecycle.mjs';
import { verifySequenceDiagram as origVerifySequenceDiagram } from './check-sequence.mjs';
import { renderSequenceDiagram } from './render-sequence.mjs';
import { verifyScenarioDiagram as origVerifyScenarioDiagram } from './check-scenario.mjs';
import { renderScenarioDiagram } from './render-scenario.mjs';
import { runGeometryRegressions } from './test-geometry-regressions.mjs';
import { DIAGRAM_REGISTRY, buildMissingDiagramReceipt, executeBatchItems } from './cli.mjs';
import * as cdpBrowser from './lib/cdp-browser.mjs';
import { buildV3Citation } from './lib/citation.mjs';

const { evalInBrowser: originalEval, discoverBrowser, withBrowser } = cdpBrowser;
let suiteHost;
const evalInBrowser = (p, expr, o = {}) => originalEval(p, expr, { host: suiteHost, ...o });
const verifyFlowGeometry = (p, o = {}) => origVerifyFlowGeometry(p, { host: suiteHost, ...o });
const verifyClassDiagramLayout = (p, o = {}) => origVerifyClassDiagramLayout(p, { host: suiteHost, ...o });
const verifyLifecycleDiagram = (p, o = {}) => origVerifyLifecycleDiagram(p, { host: suiteHost, ...o });
const verifySequenceDiagram = (p, o = {}) => origVerifySequenceDiagram(p, { host: suiteHost, ...o });
const verifyScenarioDiagram = (p, o = {}) => origVerifyScenarioDiagram(p, { host: suiteHost, ...o });
let geometryResults;
let geometrySchedule;
let hostLifecycle;
const childBrowserCleanup = [];
const here = dirname(fileURLToPath(import.meta.url));
const skillRoot = resolve(here, '..');
const cliScript = resolve(here, 'cli.mjs');
const renderFlowScript = resolve(here, 'render-flow.mjs');
const renderClassScript = resolve(here, 'render-class.mjs');
const checkFlowScript = resolve(here, 'check-flow.mjs');
const checkClassScript = resolve(here, 'check-class.mjs');
const checkLifecycleScript = resolve(here, 'check-lifecycle.mjs');

const GIT_REV = '0123456789abcdef0123456789abcdef01234567';
const GIT_SOURCE = {
  id: 'demo',
  kind: 'git',
  revision: GIT_REV,
  repoWeb: 'https://example.com/org/demo',
};

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function sha256Text(t) {
  return createHash('sha256').update(t, 'utf8').digest('hex');
}

async function runNodeAsync(script, args, opts = {}) {
  let env = opts.env ?? process.env;
  const command = basename(script);
  const browserCheck = command === 'cli.mjs' ? ['check', 'check-batch'].includes(args[0])
    : /^check-(flow|class|lifecycle|sequence|scenario|report-browser)\.mjs$/.test(command);
  const usesSuiteTemp = ['TEMP', 'TMP', 'TMPDIR'].every(key => env[key] === process.env[key]);
  // Serial groups bypass the scheduler's shared subprocess TEMP. Give each
  // browser child a root the suite can reclaim after the child has exited.
  const temp = browserCheck && usesSuiteTemp ? mkdtempSync(join(tmpdir(), 'ld-regression-children-')) : null;
  if (temp) env = { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
  let res;
  try {
    res = await runProcessAsync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      cwd: opts.cwd ?? skillRoot,
      env,
      maxBuffer: 20 * 1024 * 1024,
    });
  } finally {
    if (temp) {
      const remainingBeforeCleanup = regressionTempDirs(temp);
      if (remainingBeforeCleanup.length) childBrowserCleanup.push({ command, args, remainingBeforeCleanup });
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {}
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function checkReceipt(json) {
  return { status: json.status === 'PASS' ? 0 : json.status === 'FAIL' ? 1 : 2, json };
}

function makeCleanFlowSpec(overrides = {}) {
  return {
    diagramId: 'demo-flow',
    title: 'Demo Flow',
    subtitle: '2D architecture test',
    views: [{
      id: 'main',
      tabLabel: '主链视角',
      title: '主链视角标题',
      subtitle: '主链副标题',
      width: 940,
      height: 320,
      zones: [
        { label: '入口域', tone: 'blue', x: 26, y: 28, w: 560, h: 250 },
        { label: '落库域', tone: 'green', x: 620, y: 28, w: 294, h: 250 },
      ],
      nodes: [
        {
          id: 'n1', title: '受理请求', code: 'ingress()', summary: '校验参数并入队',
          tone: 'blue', shape: 'double', x: 48, y: 72, w: 220, h: 88,
          popover: { body: '受理入口并执行幂等检查。' },
        },
        {
          id: 'n2', title: '规则判定', code: 'check()',
          tone: 'amber', shape: 'diamond', x: 380, y: 72, w: 170, h: 88,
          popover: { body: '根据风控阈值分流。' },
        },
        {
          id: 'n3', title: '提交落库', code: 'commit()', summary: '原子写入状态',
          tone: 'green', shape: 'card', x: 656, y: 72, w: 220, h: 88,
          popover: { body: '落库并发布下游事件。' },
        },
        {
          id: 'n4', title: '拒绝返回', code: 'reject()', summary: '记录拦截审计',
          tone: 'red', shape: 'card', x: 355, y: 196, w: 220, h: 72,
          popover: { body: '命中规则直接拒绝。' },
        },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[272, 116], [380, 116]], label: '检查', labelPos: [326, 116] },
        { id: 'e2', from: 'n2', to: 'n3', tone: 'green', points: [[550, 116], [656, 116]], label: '放行', labelPos: [603, 116] },
        { id: 'e3', from: 'n2', to: 'n4', tone: 'red', points: [[465, 160], [465, 196]], label: '拦截', labelPos: [465, 178] },
      ],
    }],
    ...overrides,
  };
}

function makeCleanClassSpec(overrides = {}) {
  return {
    diagramId: 'demo-class',
    title: 'Demo Entities',
    subtitle: 'Interactive class test',
    columns: 2,
    types: [
      {
        id: 'policy', label: 'ApprovalPolicy', zhName: '审批策略',
        kind: 'record', tone: 'purple', row: 0, col: 0,
        summary: '运行创建时冻结策略',
        explanation: '控制工具调用是否停等审批。',
        attributes: [
          {
            name: 'approvalMode', type: 'ApprovalMode', zhLabel: '审批模式',
            explanation: '决定敏感工具的默认处理策略。',
            enumValues: [
              { value: 'manual', zh: '人工确认' },
              { value: 'strict<1>', zh: '严格模式（含尖括号防 XSS）' },
            ],
          },
          {
            name: 'timeoutSec', type: 'number', zhLabel: '超时秒数',
            explanation: '审批等待的上限秒数。',
          },
        ],
        methods: [
          { name: 'shouldIntervene', signature: '(tool)', zhLabel: '判定停等', explanation: '按规则判断是否需人工批。' },
        ],
      },
      {
        id: 'op', label: 'AgentOperation', zhName: '运行记录',
        kind: 'class', tone: 'blue', row: 0, col: 1,
        summary: '驱动单次执行与收尾',
        explanation: '创建时绑定 ApprovalPolicy 快照。',
        attributes: [
          { name: 'operationId', type: 'string', zhLabel: '运行编号', explanation: '全链路关联键。' },
        ],
      },
    ],
    relationships: [
      { id: 'r1', from: 'policy', to: 'op', kind: 'dependency', label: '冻结策略', explanation: '创建时绑定快照。' },
    ],
    ...overrides,
  };
}

function findRprSkillRoot() {
  const candidates = [
    resolve(skillRoot, '..', 'repo-product-research'),
    resolve(skillRoot, '..', '..', '..', 'skills', 'repo-product-research'),
  ];
  for (const c of candidates) {
    if (existsSync(resolve(c, 'scripts', 'check-report.mjs')) && existsSync(resolve(c, 'assets', 'report-shell.html'))) {
      return c;
    }
  }
  return null;
}

function resultRecorder(results) {
  return function record(name, passed, detail = {}) {
    results.push({ name, passed: Boolean(passed), detail });
  };
}

async function recordEmbeddedDrawers(type, htmlPath, workRoot, record) {
  const hostPath = join(workRoot, 'drawers-' + type + '.html');
  writeFileSync(hostPath, `<!doctype html><title>Embedded drawers</title>
    <iframe id="diagram" style="width:960px;height:480px;border:0"></iframe>
    <iframe id="peer" srcdoc="<title>Peer</title>" hidden></iframe>
    <script>
      window.drawerHeights = [];
      const diagram = document.getElementById('diagram');
      window.addEventListener('message', event => {
        if (event.source === diagram.contentWindow && event.data?.type === 'rpr-diagram-resize') {
          window.drawerHeights.push(event.data.height);
          diagram.style.height = Math.max(260, Math.min(2400, event.data.height)) + 'px';
        }
      });
      diagram.src = ${JSON.stringify(pathToFileURL(htmlPath).href)};
    </script>`, 'utf8');
  const detail = await evalInBrowser(hostPath, `(async () => {
    const frame = document.getElementById('diagram');
    const lastHeight = () => window.drawerHeights.at(-1);
    const index = () => frame.contentDocument?.getElementById('diagram-source-index');
    const waitFor = async test => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (test()) return true;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return false;
    };
    const send = message => frame.contentWindow.postMessage(message, '*');
    const ready = await waitFor(() => index() && lastHeight() > 0);
    if (!ready) return { ready };
    const closedHeight = lastHeight();
    send({ type: 'rpr-view-change', view: 'audit' });
    const auditStayedClosed = await waitFor(() => frame.contentDocument.documentElement.dataset.view === 'audit') && !index().open;
    let drawerMessages = 0;
    frame.contentWindow.addEventListener('message', event => {
      if (event.data?.type === 'rpr-drawers-change') drawerMessages++;
    });
    document.getElementById('peer').contentWindow.eval(
      "parent.document.getElementById('diagram').contentWindow.postMessage({ type: 'rpr-drawers-change', open: true }, '*')"
    );
    const rejectsPeer = await waitFor(() => drawerMessages === 1) && !index().open;
    send({ type: 'rpr-drawers-change', open: 'true' });
    const rejectsNonBoolean = await waitFor(() => drawerMessages === 2) && !index().open;
    send({ type: 'rpr-drawers-change', open: true });
    const opened = await waitFor(() => index().open && lastHeight() > closedHeight);
    const openHeight = lastHeight();
    send({ type: 'rpr-drawers-change', open: false });
    const closed = await waitFor(() => !index().open && Math.abs(lastHeight() - closedHeight) <= 4);
    return { ready, auditStayedClosed, rejectsPeer, rejectsNonBoolean, opened, closed, closedHeight, openHeight, restoredHeight: lastHeight() };
  })()`, { viewport: { width: 1100, height: 900 } });
  record(type + ' embedded source index toggles only on valid parent messages and reports both heights',
    detail?.ready && detail.auditStayedClosed && detail.rejectsPeer && detail.rejectsNonBoolean && detail.opened && detail.closed,
    detail);
}

function readDiagramMotion(type) {
  const scenario = type === 'scenario';
  const root = document.documentElement;
  const svg = document.querySelector(scenario ? 'svg.arch-svg' : '.view-panel.is-active svg.arch-svg');
  const track = type === 'sequence'
    ? svg.querySelector('.msg-async .msg-line, .msg-reply .msg-line')
    : scenario
      ? svg.querySelector('.edge-group.is-active .edge-track') ?? svg.querySelector('.edge-track')
      : svg.querySelector('.edge-flow');
  const particle = type === 'sequence'
    ? svg.querySelector('.msg-particle')
    : scenario
      ? svg.querySelector('.edge-group.is-active .edge-particle') ?? svg.querySelector('.edge-particle')
      : svg.querySelector('.edge-particle');
  const particleStyle = getComputedStyle(particle);
  const trackStyle = getComputedStyle(track);
  const matrix = (particle.querySelector('circle') ?? particle).getCTM();
  return {
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    state: scenario ? root.dataset.playing : root.dataset.motion,
    ariaPressed: document.getElementById('toggle-motion').getAttribute('aria-pressed'),
    svgPaused: svg.animationsPaused(),
    particleVisible: particleStyle.display !== 'none' && particleStyle.opacity !== '0',
    particlePosition: matrix ? [matrix.e, matrix.f] : null,
    animationName: trackStyle.animationName,
    animationPlayState: trackStyle.animationPlayState,
    dashOffset: parseFloat(trackStyle.strokeDashoffset),
    step: document.querySelector('.step-jump[aria-current="step"]')?.dataset.stepIndex ?? null,
  };
}

async function recordReducedMotion(type, htmlPath, record) {
  const scenario = type === 'scenario';
  const emulateMotion = (session, sessionId, value) => session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  }, sessionId, 5000);
  const isPaused = state => state.reduced
    && state.state === (scenario ? '0' : 'paused')
    && state.ariaPressed === String(!scenario)
    && state.svgPaused && !state.particleVisible && state.animationName === 'none';
  const isPlaying = (state, reduced) => state.reduced === reduced
    && state.state === (scenario ? '1' : 'running')
    && state.ariaPressed === String(scenario)
    && !state.svgPaused && state.particleVisible
    && state.animationName !== 'none' && state.animationPlayState === 'running';
  const probe = await evalInBrowser(htmlPath, null, {
    viewport: { width: 1280, height: 900 },
    beforeNavigate: (session, sessionId) => emulateMotion(session, sessionId, 'reduce'),
    run: async (session, sessionId) => {
      const evalPage = expression => session.eval(expression, sessionId, 5000);
      const read = () => evalPage('(' + readDiagramMotion.toString() + ')(' + JSON.stringify(type) + ')');
      const frames = () => evalPage('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      const click = async id => {
        await evalPage('document.getElementById(' + JSON.stringify(id) + ').click()');
        await frames();
      };

      const initial = await read();
      if (scenario) await click('btn-next');
      await click('toggle-motion');
      const playing = await read();
      await evalPage('new Promise(resolve => setTimeout(() => resolve(true), 400))');
      const later = await read();

      let automaticStep = null;
      if (scenario) {
        automaticStep = await evalPage(`new Promise(resolve => {
          const step = () => document.querySelector('.step-jump[aria-current="step"]').dataset.stepIndex;
          const start = ${JSON.stringify(playing.step)};
          const playing = () => document.documentElement.dataset.playing;
          const until = performance.now() + 4000;
          const timer = setInterval(() => {
            if (step() !== start || playing() !== '1' || performance.now() > until) {
              clearInterval(timer);
              resolve({ step: step(), playing: playing() });
            }
          }, 50);
        })`);
      }

      await click('toggle-motion');
      const manualPause = await read();
      await emulateMotion(session, sessionId, 'no-preference');
      await frames();
      if ((await read()).svgPaused) await click('toggle-motion');
      const beforeMediaChange = await read();
      await emulateMotion(session, sessionId, 'reduce');
      await frames();
      const mediaPause = await read();
      return { initial, playing, later, manualPause, beforeMediaChange, mediaPause, automaticStep };
    },
  });
  const { initial, playing, later, manualPause, beforeMediaChange, mediaPause, automaticStep } = probe;
  const particleTravel = playing.particlePosition && later.particlePosition
    ? Math.hypot(
      later.particlePosition[0] - playing.particlePosition[0],
      later.particlePosition[1] - playing.particlePosition[1],
    )
    : 0;
  const dashTravel = Math.abs(later.dashOffset - playing.dashOffset);
  const advanced = !scenario || (automaticStep.playing === '1' && Number(automaticStep.step) === Number(playing.step) + 1);
  const passed = isPaused(initial) && isPlaying(playing, true) && isPlaying(later, true)
    && particleTravel > 1 && dashTravel > 0.1 && advanced
    && isPaused(manualPause) && isPlaying(beforeMediaChange, false) && isPaused(mediaPause);
  const detail = { ...probe, particleTravel, dashTravel };
  record(type + ' reduced motion: initial pause, explicit playback, and OS-driven pause', passed, detail);
  return { passed, ...detail };
}

const options = parseSuiteArgs(process.argv.slice(2));
const workRoot = mkdtempSync(join(tmpdir(), 'live-diagram-test-'));

let suiteReceipt;
let browserVersion;
const runSuite = async host => {
  const cases = createCaseRegistry(workRoot);
  suiteHost = host;
  browserVersion = host?.browserVersion;
  // === T1: Unified CLI types, prototype-safe lookup & error exit/JSON contracts ===
  cases.add("T1", async (results, workRoot) => {
    const record = resultRecorder(results);
    const t = await runNodeAsync(cliScript, ['types']);
    const badCmd = await runNodeAsync(cliScript, ['unknown']);
    const badType = await runNodeAsync(cliScript, ['render', 'erd', 'a.json', 'b.html']);
    const protoRender = await runNodeAsync(cliScript, ['render', 'toString', 'a.json', 'b.html']);
    const protoCheck = await runNodeAsync(cliScript, ['check', 'constructor', 'a.html']);
    const checkNoType = await runNodeAsync(cliScript, ['check']);
    const checkUnknownFlag = await runNodeAsync(cliScript, ['check', 'flow', 'a.html', '--bogus']);
    const directFlowBad = await runNodeAsync(checkFlowScript, ['--bogus']);
    const directClassBad = await runNodeAsync(checkClassScript, ['--bogus']);
    const missingSpec = await runNodeAsync(cliScript, ['render', 'flow', join(workRoot, 'nope.json'), join(workRoot, 'out.html')]);
    const badJsonPath = join(workRoot, 'bad.json');
    writeFileSync(badJsonPath, '{not valid json', 'utf8');
    const badJson = await runNodeAsync(cliScript, ['render', 'flow', badJsonPath, join(workRoot, 'out.html')]);
    const invalidSpecPath = join(workRoot, 'invalid-flow.json');
    writeFileSync(invalidSpecPath, JSON.stringify({ diagramId: 'x', title: 'X', views: [] }), 'utf8');
    const invalidSpec = await runNodeAsync(cliScript, ['render', 'flow', invalidSpecPath, join(workRoot, 'out.html')]);
    const hasTypes = t.status === 0 && t.json?.status === 'OK'
      && Array.isArray(t.json?.types)
      && t.json.types.some(x => x.type === 'flow')
      && t.json.types.some(x => x.type === 'class');
    const structuredCheckErrorsOk = protoCheck.status === 2 && protoCheck.json?.status === 'UNVERIFIED' && protoCheck.json?.reason === 'unknown-diagram-type'
      && checkNoType.status === 2 && checkNoType.json?.status === 'UNVERIFIED' && checkNoType.json?.reason === 'invalid-cli-args'
      && checkUnknownFlag.status === 2 && checkUnknownFlag.json?.status === 'UNVERIFIED' && checkUnknownFlag.json?.reason === 'invalid-cli-args'
      && directFlowBad.status === 2 && directFlowBad.json?.status === 'UNVERIFIED' && directFlowBad.json?.reason === 'invalid-cli-args'
      && directClassBad.status === 2 && directClassBad.json?.status === 'UNVERIFIED' && directClassBad.json?.reason === 'invalid-cli-args';
    record(
      'T1: cli.mjs types, prototype-safe lookup & exit/JSON error contracts (0/1/2)',
      hasTypes && badCmd.status === 2 && badType.status === 2 && protoRender.status === 2
        && structuredCheckErrorsOk && missingSpec.status === 2 && badJson.status === 2 && invalidSpec.status === 1,
      {
        types: t.json,
        badCmd: badCmd.status,
        badType: badType.status,
        protoRender: protoRender.status,
        protoCheck: protoCheck.json,
        checkUnknownFlag: checkUnknownFlag.json,
        missingSpec: missingSpec.status,
        badJson: badJson.status,
        invalidSpec: invalidSpec.status,
      },
    );
  });

  // === Version handshake & shared CDP exports ===
  cases.add("version", async (results) => {
    const record = resultRecorder(results);
    const expectedVersion = {
      status: 'OK',
      skill: 'live-diagram',
      version: '1.7.0',
      contractVersion: '1.0.0',
      types: Object.keys(DIAGRAM_REGISTRY),
    };
    for (const alias of ['--version', '-v', 'version']) {
      const version = await runNodeAsync(cliScript, [alias]);
      record(`CLI ${alias}: returns the version handshake`,
        version.status === 0 && isDeepStrictEqual(version.json, expectedVersion),
        { exit: version.status, json: version.json, stderr: version.stderr });

      const extra = await runNodeAsync(cliScript, [alias, 'extra']);
      record(`CLI ${alias}: rejects extra arguments on stderr`,
        extra.status === 2 && extra.stdout === '' && extra.stderr.includes('unexpected arguments'),
        { exit: extra.status, stdout: extra.stdout, stderr: extra.stderr });
    }

    const exportNames = [
      'discoverBrowser',
      'launchBrowser',
      'terminateBrowserAndCleanProfile',
      'isSameFileIdentity',
      'writeReceiptSafe',
      'evalInBrowser',
      'CdpSession',
    ];
    const exportTypes = Object.fromEntries(exportNames.map(name => [name, typeof cdpBrowser[name]]));
    record('CDP browser module provides all seven stable named exports',
      exportNames.every(name => Object.hasOwn(cdpBrowser, name) && exportTypes[name] === 'function'),
      { exportTypes });
  });

  // === T2: Browser env priority chain & unavailable browser UNVERIFIED (exit 2) ===
  cases.add("T2", async (results, workRoot) => {
    const record = resultRecorder(results);
    const fakeA = join(workRoot, 'fake-a.exe');
    const fakeB = join(workRoot, 'fake-b.exe');
    const fakeC = join(workRoot, 'fake-c.exe');
    writeFileSync(fakeA, 'a', 'utf8');
    writeFileSync(fakeB, 'b', 'utf8');
    writeFileSync(fakeC, 'c', 'utf8');
    const saved = {};
    for (const k of ['LIVE_DIAGRAM_BROWSER_PATH', 'CHROME_PATH', 'CHROMIUM_PATH', 'EDGE_PATH', 'RPR_BROWSER_PATH']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    try {
      process.env.RPR_BROWSER_PATH = fakeC;
      process.env.CHROME_PATH = fakeB;
      process.env.LIVE_DIAGRAM_BROWSER_PATH = fakeA;
      const p1 = discoverBrowser(fakeC) === fakeC;
      const p2 = discoverBrowser(null) === fakeA;
      delete process.env.LIVE_DIAGRAM_BROWSER_PATH;
      const p3 = discoverBrowser(null) === fakeB;
      delete process.env.CHROME_PATH;
      const p4 = discoverBrowser(null) === fakeC;

      const tmpFlow = join(workRoot, 'unavail-flow.html');
      writeFileSync(tmpFlow, renderFlowDiagram(makeCleanFlowSpec()), 'utf8');
      const tmpClass = join(workRoot, 'unavail-class.html');
      writeFileSync(tmpClass, renderClassDiagram(makeCleanClassSpec()), 'utf8');

      const missingExe = join(workRoot, 'no-such-browser.exe');
      const fRes = await runNodeAsync(cliScript, ['check', 'flow', tmpFlow, '--browser', missingExe]);
      const cRes = await runNodeAsync(cliScript, ['check', 'class', tmpClass, '--browser', missingExe]);
      record(
        'T2: browser discovery priority (--browser > LIVE_DIAGRAM > CHROME > RPR) & unavailable browser returns UNVERIFIED exit 2',
        p1 && p2 && p3 && p4 && fRes.status === 2 && fRes.json?.status === 'UNVERIFIED' && cRes.status === 2 && cRes.json?.status === 'UNVERIFIED',
        { p1, p2, p3, p4, flowUnavail: fRes.json?.reason, classUnavail: cRes.json?.reason },
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, { serial: true });

  // === T3: Flow tri-state citations (no-cite / plain ref / mixed ref+cite / v3-strict) + in-browser popover assertions + #view-<id> deep link + 0 leaked temp profiles ===
  cases.add("T3", async (results, workRoot) => {
    const record = resultRecorder(results);
    const c1 = buildV3Citation(GIT_SOURCE, 'src/ingress.ts', 1, 10).html;
    const c2 = buildV3Citation(GIT_SOURCE, 'src/risk.ts', 11, 20).html;

    // 3a. Multi-view optional flow with: n1=no citations, n2=plain ref link, n3=mixed plain ref + strict cite, n4=strict cite only
    const triFlowSpec = makeCleanFlowSpec({
      diagramId: 'tri-flow',
      citationMode: 'optional',
      views: [
        {
          ...makeCleanFlowSpec().views[0],
          id: 'overview',
          tabLabel: '总览主链',
          nodes: [
            { ...makeCleanFlowSpec().views[0].nodes[0] }, // omitted citations -> []
            {
              ...makeCleanFlowSpec().views[0].nodes[1],
              citations: [{ label: '风控规则手册', href: 'https://example.com/docs/risk' }],
            },
            {
              ...makeCleanFlowSpec().views[0].nodes[2],
              citations: [
                { label: '落库设计说明', href: 'docs/commit-design.md#tx' },
                c1,
              ],
            },
            {
              ...makeCleanFlowSpec().views[0].nodes[3],
              citations: [c2],
            },
          ],
        },
        {
          id: 'retry',
          tabLabel: '重试回放',
          title: '重试与回放视角',
          subtitle: '复用 n1 节点验证跨视图无引用语义对齐',
          width: 940,
          height: 280,
          zones: [{ label: '重试域', tone: 'purple', x: 26, y: 28, w: 620, h: 210 }],
          nodes: [
            { ...makeCleanFlowSpec().views[0].nodes[0], x: 48, y: 72 }, // same id n1, omitted citations
            {
              id: 'n5', title: '重放队列', code: 'replay()', summary: '按退避策略重试',
              tone: 'purple', shape: 'card', x: 380, y: 72, w: 220, h: 88,
              popover: { body: '超过重试上限转死信。' },
            },
          ],
          edges: [
            { id: 'er1', from: 'n1', to: 'n5', tone: 'purple', points: [[272, 116], [380, 116]], label: '重放', labelPos: [326, 116] },
          ],
        },
      ],
    });

    const triFlowSpecPath = join(workRoot, 'tri-flow.json');
    const triFlowHtmlPath = join(workRoot, 'tri-flow.html');
    writeFileSync(triFlowSpecPath, JSON.stringify(triFlowSpec, null, 2), 'utf8');
    const rTri = await runNodeAsync(cliScript, ['render', 'flow', triFlowSpecPath, triFlowHtmlPath]);
    await recordReducedMotion('flow', triFlowHtmlPath, record);
    await recordEmbeddedDrawers('flow', triFlowHtmlPath, workRoot, record);

    // Isolated TEMP for 0-leaked-profile verification
    const isoTemp = mkdtempSync(join(systemTempDirectory(), 'ld-iso-temp-'));
    const envIso = { ...process.env, LIVE_DIAGRAM_HOST: 'cold', TEMP: isoTemp, TMP: isoTemp, TMPDIR: isoTemp };
    const receiptPath = join(workRoot, 'tri-flow.geom.json');
    let cTri;
    let leakedProfiles;
    try {
      cTri = await runNodeAsync(cliScript, ['check', 'flow', triFlowHtmlPath, '--out', receiptPath], { env: envIso });
      leakedProfiles = readdirSync(isoTemp).filter(n => n.startsWith('live-diagram-'));
    } finally {
      // Await retryable cleanup while Windows releases Chromium's temporary handles.
      await rm(isoTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }

    // In-browser popover verification for every node (no-cite / plain ref / mixed / strict cite)
    const popInspect = await evalInBrowser(triFlowHtmlPath, `(async () => {
      const checkNode = (nodeId) => {
        const node = document.querySelector('.view-panel.is-active .node[data-node-id="' + nodeId + '"]');
        if (!node) return { ok: false, reason: 'missing node ' + nodeId };
        node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const pop = document.getElementById('node-popover');
        const sources = document.getElementById('pop-sources');
        const links = [...sources.querySelectorAll('a.pop-source-link')].map(a => ({
          cls: a.className,
          text: a.textContent.trim(),
          href: a.getAttribute('href'),
        }));
        const hiddenSources = sources.hidden || getComputedStyle(sources).display === 'none';
        const open = !pop.hidden;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { ok: open, hiddenSources, links };
      };
      return {
        citationMode: document.querySelector('.diagram-shell')?.dataset?.citationMode,
        n1: checkNode('n1'),
        n2: checkNode('n2'),
        n3: checkNode('n3'),
        n4: checkNode('n4'),
      };
    })()`);

    // Deep-link #view-retry verification
    const hashCheck = await evalInBrowser(triFlowHtmlPath, `(() => {
      const active = document.querySelector('.view-panel.is-active');
      const selTab = document.querySelector('.tab-btn.is-selected');
      return { activeId: active?.id, activeView: active?.dataset?.viewPanel, selTabTarget: selTab?.dataset?.viewTarget };
    })()`, { hash: '#view-retry' });

    const n1Ok = popInspect?.n1?.ok && popInspect.n1.hiddenSources === true && popInspect.n1.links.length === 0;
    const n2Ok = popInspect?.n2?.ok && popInspect.n2.hiddenSources === false
      && popInspect.n2.links.length === 1
      && popInspect.n2.links[0].text === '风控规则手册'
      && popInspect.n2.links[0].href === 'https://example.com/docs/risk';
    const n3Ok = popInspect?.n3?.ok && popInspect.n3.hiddenSources === false
      && popInspect.n3.links.length === 2
      && popInspect.n3.links[0].text === '落库设计说明'
      && popInspect.n3.links[0].href === 'docs/commit-design.md#tx'
      && popInspect.n3.links[1].text === '查看源码 ↗'
      && popInspect.n3.links[1].href === `https://example.com/org/demo/blob/${GIT_REV}/src/ingress.ts#L1-L10`;
    const n4Ok = popInspect?.n4?.ok && popInspect.n4.hiddenSources === false
      && popInspect.n4.links.length === 1
      && popInspect.n4.links[0].text === '查看源码 ↗';
    const hashOk = hashCheck?.activeId === 'view-retry' && hashCheck?.activeView === 'retry' && hashCheck?.selTabTarget === 'retry';

    record(
      'T3: flow tri-state + mixed node in-browser popover assertions, #view-<id> deep link, 8-criterion check PASS & 0 leaked temp profiles',
      rTri.status === 0 && cTri.status === 0 && cTri.json?.status === 'PASS'
        && existsSync(receiptPath) && leakedProfiles.length === 0
        && popInspect?.citationMode === 'optional' && n1Ok && n2Ok && n3Ok && n4Ok && hashOk,
      { rTri: rTri.status, cTri: cTri.json?.status, leakedProfiles, popInspect, hashCheck },
    );
  }, { serial: true });

  // === T4: Flow negative validations (geometry, citation security, v3-strict, archive reportDir mismatch) ===
  cases.add("T4", async (results, workRoot) => {
    const record = resultRecorder(results);
    const dig64 = 'a'.repeat(64);
    const archSrc = { id: 'arch', kind: 'archive', version: '1.0', sha256: dig64, root: 'vendor/arch' };
    const negSpecs = [
      ['v3-strict empty citations', makeCleanFlowSpec({ citationMode: 'v3-strict' })],
      ['v3-strict rejects plain ref', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'v3-strict' });
        s.views[0].nodes.forEach(n => { n.citations = [{ label: 'Doc', href: 'https://example.com/doc' }]; });
        return s;
      })()],
      ['optional rejects javascript: ref', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'optional' });
        s.views[0].nodes[0].citations = [{ label: 'Bad', href: 'javascript:alert(1)' }];
        return s;
      })()],
      ['optional rejects data: ref', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'optional' });
        s.views[0].nodes[0].citations = [{ label: 'Bad', href: 'data:text/html,<h1>x</h1>' }];
        return s;
      })()],
      ['optional rejects plain text string', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'optional' });
        s.views[0].nodes[0].citations = ['not an anchor'];
        return s;
      })()],
      ['optional rejects XSS onclick in cite string', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'optional' });
        s.views[0].nodes[0].citations = [`<a href="https://example.com/org/demo/blob/${GIT_REV}/src/a.ts#L1-L2" onclick="alert(1)" data-source-id="demo" data-path="src/a.ts" data-start="1" data-end="2" data-revision="${GIT_REV}" class="cite">demo src/a.ts L1-L2</a>`];
        return s;
      })()],
      ['archive explicit reportDir mismatch rejected under CLI outputDir', (() => {
        const s = makeCleanFlowSpec({ citationMode: 'v3-strict' });
        s.views[0].nodes.forEach(n => {
          n.citations = [{ source: archSrc, path: 'pkg/a.js', start: 1, end: 2, reportDir: join(workRoot, 'wrong-dir') }];
        });
        return s;
      })()],
      ['edge-crosses-node caught at render time', (() => {
        const s = makeCleanFlowSpec();
        s.views[0].edges.push({ id: 'ecross', from: 'n1', to: 'n3', tone: 'purple', points: [[272, 116], [656, 116]] });
        return s;
      })()],
      ['edge-collinear-overlap caught at render time', (() => {
        const s = makeCleanFlowSpec();
        s.views[0].edges.push({ id: 'ecoll', from: 'n1', to: 'n2', tone: 'purple', points: [[272, 116], [380, 116]] });
        return s;
      })()],
      ['1D single-column >=4 nodes rejected', (() => {
        const s = makeCleanFlowSpec();
        s.views[0].nodes.forEach((n, i) => { n.x = 60; n.y = 40 + i * 110; n.w = 200; n.h = 80; n.shape = 'card'; });
        s.views[0].height = 600;
        s.views[0].edges = [];
        return s;
      })()],
    ];
    const outcomes = negSpecs.map(([label, sp]) => {
      try {
        renderFlowDiagram(sp, { outputDir: join(workRoot, 'expected-dir') });
        return { label, threw: false };
      } catch (e) {
        return { label, threw: true, msg: e.message };
      }
    });
    // Also verify references/flow.md §3.1 doc sample renders & passes check flow
    const flowMd = readFileSync(resolve(skillRoot, 'references', 'flow.md'), 'utf8');
    const flowDocJson = [...flowMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]).find(b => b.includes('"order-pipeline"'));
    const docSpecPath = join(workRoot, 'doc-flow.json');
    const docHtmlPath = join(workRoot, 'doc-flow.html');
    writeFileSync(docSpecPath, flowDocJson, 'utf8');
    const docR = await runNodeAsync(cliScript, ['render', 'flow', docSpecPath, docHtmlPath]);
    const docC = await runNodeAsync(cliScript, ['check', 'flow', docHtmlPath]);

    record(
      'T4: flow negative rejections (v3-strict, XSS/URL, archive reportDir mismatch, geometry) & references/flow.md §3.1 sample PASS',
      outcomes.every(x => x.threw) && docR.status === 0 && docC.status === 0 && docC.json?.status === 'PASS',
      { rejectedCount: outcomes.filter(x => x.threw).length, total: outcomes.length, failures: outcomes.filter(x => !x.threw), docR: docR.status, docC: docC.json?.status },
    );
  });

  // === T5: Class optional (no-cite + mixed linked/unlinked members + mixed ref+cite item) + dual-viewport check PASS ===
  cases.add("T5", async (results, workRoot) => {
    const record = resultRecorder(results);
    // 5a. Pure zero-citation optional class diagram
    const noCiteClassSpec = makeCleanClassSpec({ diagramId: 'no-cite-class', citationMode: 'optional' });
    const noCiteSpecPath = join(workRoot, 'no-cite-class.json');
    const noCiteHtmlPath = join(workRoot, 'no-cite-class.html');
    writeFileSync(noCiteSpecPath, JSON.stringify(noCiteClassSpec, null, 2), 'utf8');
    const rNo = await runNodeAsync(cliScript, ['render', 'class', noCiteSpecPath, noCiteHtmlPath]);
    const cNo = await runNodeAsync(cliScript, ['check', 'class', noCiteHtmlPath]);

    // 5b. Mixed class diagram: policy type has plain ref, attr0 has mixed plain ref + strict cite, attr1 has no own cite (inherits type ref), op type & its attr have NO links at all
    const mixedClassSpec = makeCleanClassSpec({ diagramId: 'mixed-class', citationMode: 'optional' });
    mixedClassSpec.types[0].citations = [{ label: '策略设计文档', href: 'https://example.com/docs/policy' }];
    mixedClassSpec.types[0].attributes[0].citations = [
      { label: '枚举说明', href: 'docs/enums.md#approval' },
      { source: GIT_SOURCE, path: 'src/policy.ts', start: 3, end: 12 }, // legacy 4-field Git!
    ];
    const mixedSpecPath = join(workRoot, 'mixed-class.json');
    const mixedHtmlPath = join(workRoot, 'mixed-class.html');
    writeFileSync(mixedSpecPath, JSON.stringify(mixedClassSpec, null, 2), 'utf8');
    const rMix = await runNodeAsync(cliScript, ['render', 'class', mixedSpecPath, mixedHtmlPath]);
    const cMix = await runNodeAsync(cliScript, ['check', 'class', mixedHtmlPath]);
    await recordEmbeddedDrawers('class', mixedHtmlPath, workRoot, record);

    // Verify check-class tested multiple trigger categories (mixed + ref + none)
    const cats960 = new Set((cMix.json?.viewports?.[0]?.testedTriggers ?? []).map(t => t.category));

    // In-browser check of mixed member popover + enum XSS safety + unlinked member hidden sources
    const classDomCheck = await evalInBrowser(mixedHtmlPath, `(async () => {
      const clickItem = (key) => {
        const el = document.querySelector('[data-item-key="' + key + '"]');
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const pop = document.getElementById('class-popover');
        const src = document.getElementById('pop-sources');
        const openBeforeEsc = !pop.hidden;
        const links = [...src.querySelectorAll('a.pop-source-link')].map(a => ({
          cls: a.className, text: a.textContent.trim(), href: a.getAttribute('href'),
        }));
        const enums = [...document.querySelectorAll('#pop-enums .pop-enum-val')].map(e => e.textContent);
        const hiddenSources = src.hidden || getComputedStyle(src).display === 'none';
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { openBeforeEsc, closedAfterEsc: pop.hidden, hiddenSources, links, enums };
      };
      return {
        mixedAttr: clickItem('attr:policy:0'),
        inheritedRefAttr: clickItem('attr:policy:1'),
        unlinkedMember: clickItem('attr:op:0'),
      };
    })()`, { viewport: { width: 960, height: 840 } });

    // Also verify references/class.md §2.1 doc sample renders & passes check class
    const classMd = readFileSync(resolve(skillRoot, 'references', 'class.md'), 'utf8');
    const classDocJson = [...classMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]).find(b => b.includes('"approval-entities"'));
    const docClassSpecPath = join(workRoot, 'doc-class.json');
    const docClassHtmlPath = join(workRoot, 'doc-class.html');
    writeFileSync(docClassSpecPath, classDocJson, 'utf8');
    const docCR = await runNodeAsync(cliScript, ['render', 'class', docClassSpecPath, docClassHtmlPath]);
    const docCC = await runNodeAsync(cliScript, ['check', 'class', docClassHtmlPath]);

    const mixedAttrOk = classDomCheck?.mixedAttr?.openBeforeEsc && classDomCheck?.mixedAttr?.closedAfterEsc
      && classDomCheck?.mixedAttr?.links?.length === 2
      && classDomCheck.mixedAttr.links[0].text === '枚举说明'
      && classDomCheck.mixedAttr.links[0].href === 'docs/enums.md#approval'
      && classDomCheck.mixedAttr.links[1].text === '查看源码 ↗'
      && classDomCheck.mixedAttr.enums.includes('strict<1>');
    const inheritedRefOk = classDomCheck?.inheritedRefAttr?.openBeforeEsc && classDomCheck?.inheritedRefAttr?.closedAfterEsc
      && classDomCheck?.inheritedRefAttr?.links?.length === 1
      && classDomCheck.inheritedRefAttr.links[0].text === '策略设计文档';
    const unlinkedOk = classDomCheck?.unlinkedMember?.openBeforeEsc && classDomCheck?.unlinkedMember?.closedAfterEsc
      && classDomCheck?.unlinkedMember?.hiddenSources === true
      && classDomCheck.unlinkedMember.links.length === 0;

    record(
      'T5: class optional (no-cite + mixed linked/unlinked members + mixed ref/cite + enum XSS) dual-viewport check PASS & references/class.md §2.1 sample PASS',
      rNo.status === 0 && cNo.status === 0 && cNo.json?.status === 'PASS'
        && rMix.status === 0 && cMix.status === 0 && cMix.json?.status === 'PASS'
        && cats960.has('mixed') && cats960.has('ref') && cats960.has('none')
        && mixedAttrOk && inheritedRefOk && unlinkedOk
        && docCR.status === 0 && docCC.status === 0 && docCC.json?.status === 'PASS',
      {
        noCite: cNo.json?.status,
        mixed: cMix.json?.status,
        testedCategories: [...cats960],
        classDomCheck,
        docClass: docCC.json?.status,
      },
    );
  });

  // === T6: Class negative validations ===
  cases.add("T6", async (results, workRoot) => {
    const record = resultRecorder(results);
    const dig64 = 'b'.repeat(64);
    const archSrc = { id: 'arch', kind: 'archive', version: '1.0', sha256: dig64, root: 'vendor/arch' };
    const negClassCases = [
      ['v3-strict empty citations', makeCleanClassSpec({ citationMode: 'v3-strict' })],
      ['v3-strict rejects plain ref', (() => {
        const s = makeCleanClassSpec({ citationMode: 'v3-strict' });
        s.types.forEach(t => { t.citations = [{ label: 'Doc', href: 'https://example.com' }]; });
        return s;
      })()],
      ['optional rejects plain text citation', (() => {
        const s = makeCleanClassSpec();
        s.types[0].citations = ['plain text'];
        return s;
      })()],
      ['optional rejects javascript: ref', (() => {
        const s = makeCleanClassSpec();
        s.types[0].citations = [{ label: 'X', href: 'javascript:void(0)' }];
        return s;
      })()],
      ['optional rejects XSS onclick cite', (() => {
        const s = makeCleanClassSpec();
        s.types[0].citations = [`<a href="https://example.com/org/demo/blob/${GIT_REV}/src/a.ts#L1-L2" onclick="alert(1)" data-source-id="demo" data-path="src/a.ts" data-start="1" data-end="2" data-revision="${GIT_REV}" class="cite">demo src/a.ts L1-L2</a>`];
        return s;
      })()],
      ['optional rejects archive mailto', (() => {
        const s = makeCleanClassSpec();
        s.types[0].citations = [`<a href="mailto:u@example.com#L1-L2" data-source-id="arch" data-path="pkg/a.js" data-start="1" data-end="2" data-version="1.0" data-digest="${dig64}" class="cite">arch pkg/a.js L1-L2</a>`];
        return s;
      })()],
      ['archive reportDir mismatch rejected', (() => {
        const s = makeCleanClassSpec({ citationMode: 'v3-strict' });
        s.types.forEach(t => {
          t.citations = [{ source: archSrc, path: 'pkg/a.js', start: 1, end: 2, reportDir: join(workRoot, 'wrong-dir') }];
        });
        return s;
      })()],
      ['NaN col rejected', (() => {
        const s = makeCleanClassSpec();
        s.types[0].col = 'abc';
        return s;
      })()],
      ['boolean row rejected', (() => {
        const s = makeCleanClassSpec();
        s.types[0].row = true;
        return s;
      })()],
      ['derived cols > 6 rejected', (() => {
        const s = makeCleanClassSpec();
        delete s.columns;
        s.types[0].col = 6;
        return s;
      })()],
      ['duplicate rel id rejected', (() => {
        const s = makeCleanClassSpec();
        s.relationships.push({ id: 'r1', from: 'op', to: 'policy', kind: 'association', label: 'dup' });
        return s;
      })()],
    ];
    const rejected = negClassCases.map(([label, sp]) => {
      try {
        renderClassDiagram(sp, { outputDir: join(workRoot, 'expected-dir') });
        return { label, threw: false };
      } catch (e) {
        return { label, threw: true, msg: e.message };
      }
    });
    record(
      'T6: class negative input rejections (v3-strict, XSS/URL, archive reportDir mismatch, coords, dup rel)',
      rejected.every(x => x.threw),
      { rejectedCount: rejected.filter(x => x.threw).length, total: rejected.length, failures: rejected.filter(x => !x.threw) },
    );
  });

  // === T7: render & check same-file/hardlink alias protection, UNVERIFIED JSON errors, spaces-in-path, Windows Junction & archive reportDir depth safety ===
  cases.add("T7", async (results, workRoot) => {
    const record = resultRecorder(results);
    const spaceDir = join(workRoot, 'dir with spaces');
    mkdirSync(spaceDir, { recursive: true });
    const flowSpecSp = join(spaceDir, 'space flow.json');
    const flowHtmlSp = join(spaceDir, 'space flow.html');
    const classSpecSp = join(spaceDir, 'space class.json');
    const classHtmlSp = join(spaceDir, 'space class.html');
    writeFileSync(flowSpecSp, JSON.stringify(makeCleanFlowSpec()), 'utf8');
    writeFileSync(classSpecSp, JSON.stringify(makeCleanClassSpec()), 'utf8');
    const flowSpecShaBefore = sha256File(flowSpecSp);
    const classSpecShaBefore = sha256File(classSpecSp);

    // Render same-file & hardlink alias protection across cli.mjs, render-flow.mjs, and render-class.mjs
    const flowSpecHardlink = join(spaceDir, 'flow-spec-alias.html');
    const classSpecHardlink = join(spaceDir, 'class-spec-alias.html');
    linkSync(flowSpecSp, flowSpecHardlink);
    linkSync(classSpecSp, classSpecHardlink);
    const rCliFlowSame = await runNodeAsync(cliScript, ['render', 'flow', flowSpecSp, flowSpecSp]);
    const rCliFlowAlias = await runNodeAsync(cliScript, ['render', 'flow', flowSpecSp, flowSpecHardlink]);
    const rCliClassSame = await runNodeAsync(cliScript, ['render', 'class', classSpecSp, classSpecSp]);
    const rCliClassAlias = await runNodeAsync(cliScript, ['render', 'class', classSpecSp, classSpecHardlink]);
    const rDirectFlowAlias = await runNodeAsync(renderFlowScript, [flowSpecSp, flowSpecHardlink]);
    const rDirectClassAlias = await runNodeAsync(renderClassScript, [classSpecSp, classSpecHardlink]);
    const renderAliasGuardOk = rCliFlowSame.status === 2 && rCliFlowAlias.status === 2
      && rCliClassSame.status === 2 && rCliClassAlias.status === 2
      && rDirectFlowAlias.status === 2 && rDirectClassAlias.status === 2
      && sha256File(flowSpecSp) === flowSpecShaBefore
      && sha256File(classSpecSp) === classSpecShaBefore;

    const rFlowSp = await runNodeAsync(cliScript, ['render', 'flow', flowSpecSp, flowHtmlSp]);
    const rClassSp = await runNodeAsync(cliScript, ['render', 'class', classSpecSp, classHtmlSp]);
    const flowShaBefore = sha256File(flowHtmlSp);
    const classShaBefore = sha256File(classHtmlSp);

    // Literal same-file --out rejection MUST also emit structured UNVERIFIED JSON (reason: output-aliases-input)
    const flowSameOut = await runNodeAsync(cliScript, ['check', 'flow', flowHtmlSp, '--out', flowHtmlSp]);
    const classSameOut = await runNodeAsync(cliScript, ['check', 'class', classHtmlSp, '--out', classHtmlSp]);

    // Hardlink alias --out rejection (must NOT corrupt input bytes)
    const flowAlias = join(spaceDir, 'flow-hardlink.json');
    const classAlias = join(spaceDir, 'class-hardlink.json');
    linkSync(flowHtmlSp, flowAlias);
    linkSync(classHtmlSp, classAlias);
    const flowAliasRes = await runNodeAsync(cliScript, ['check', 'flow', flowHtmlSp, '--out', flowAlias]);
    const classAliasRes = await runNodeAsync(cliScript, ['check', 'class', classHtmlSp, '--out', classAlias]);

    // Duplicate flags & unwritable --out (existing directory path) -> structured UNVERIFIED JSON + exit 2
    const dupFlag = await runNodeAsync(cliScript, ['check', 'flow', flowHtmlSp, '--out', join(spaceDir, 'a.json'), '--out', join(spaceDir, 'b.json')]);
    const dirOutFail = await runNodeAsync(cliScript, ['check', 'flow', flowHtmlSp, '--out', spaceDir]);

    // Spaces-in-path real check PASS
    const spReceipt = join(spaceDir, 'receipt with space.json');
    const spFlowCheck = await runNodeAsync(cliScript, ['check', 'flow', flowHtmlSp, '--out', spReceipt]);

    // Windows NTFS Junction invocation + archive reportDir depth safety via Junction
    const junctionDir = join(workRoot, 'skill junction link');
    let junctionOk = false;
    let junctionArchiveDepthOk = false;
    if (process.platform === 'win32') {
      const mk = await runProcessAsync('cmd', ['/c', 'mklink', '/J', junctionDir, skillRoot], { encoding: 'utf8' });
      if (mk.status === 0) {
        const jCli = join(junctionDir, 'scripts', 'cli.mjs');
        const jOut = join(spaceDir, 'via-junction.html');
        const jR = await runNodeAsync(jCli, ['render', 'class', classSpecSp, jOut]);
        const jC = await runNodeAsync(jCli, ['check', 'class', jOut]);
        junctionOk = jR.status === 0 && jC.status === 0 && jC.json?.status === 'PASS';
        await runProcessAsync('cmd', ['/c', 'rmdir', junctionDir], { encoding: 'utf8' });
      }
      // Different-depth Junction for archive reportDir: junc-diag (depth 1) -> deep/nested/diagrams (depth 3)
      const depthCase = join(workRoot, 'junction-depth-case');
      const realDiagDir = join(depthCase, 'deep', 'nested', 'diagrams');
      const archSrcDir = join(depthCase, 'archive-root', 'pkg');
      mkdirSync(realDiagDir, { recursive: true });
      mkdirSync(archSrcDir, { recursive: true });
      writeFileSync(join(archSrcDir, 'mod.js'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
      const shallowJunc = join(depthCase, 'junc-diag');
      const mkD = await runProcessAsync('cmd', ['/c', 'mklink', '/J', shallowJunc, realDiagDir], { encoding: 'utf8' });
      if (mkD.status === 0) {
        const archSpec = makeCleanClassSpec({ diagramId: 'junc-arch', citationMode: 'v3-strict' });
        const archObj = { id: 'arch', kind: 'archive', version: '1.0', sha256: 'c'.repeat(64), root: 'archive-root' };
        archSpec.types[0].citations = [{ source: archObj, path: 'pkg/mod.js', start: 1, end: 2, reportDir: shallowJunc, base: depthCase }];
        archSpec.types[1].citations = [{ source: archObj, path: 'pkg/mod.js', start: 1, end: 2, reportDir: shallowJunc, base: depthCase }];
        const jSpecPath = join(depthCase, 'junc-arch.json');
        const jHtmlPath = join(realDiagDir, 'junc-arch.html');
        writeFileSync(jSpecPath, JSON.stringify(archSpec), 'utf8');
        const rJArch = await runNodeAsync(cliScript, ['render', 'class', jSpecPath, jHtmlPath], { cwd: depthCase });
        const renderedHtml = rJArch.status === 0 ? readFileSync(jHtmlPath, 'utf8') : '';
        junctionArchiveDepthOk = rJArch.status === 0 && renderedHtml.includes('href="../../../archive-root/pkg/mod.js#L1-L2"');
        await runProcessAsync('cmd', ['/c', 'rmdir', shallowJunc], { encoding: 'utf8' });
      }
    } else {
      junctionOk = true;
      junctionArchiveDepthOk = true;
    }

    const bytesIntact = sha256File(flowHtmlSp) === flowShaBefore && sha256File(classHtmlSp) === classShaBefore;
    record(
      'T7: render+check same-file/hardlink alias protection, UNVERIFIED JSON errors, spaces-in-path, Windows Junction & archive reportDir depth safety',
      renderAliasGuardOk && rFlowSp.status === 0 && rClassSp.status === 0
        && flowSameOut.status === 2 && flowSameOut.json?.status === 'UNVERIFIED' && flowSameOut.json?.reason === 'output-aliases-input'
        && classSameOut.status === 2 && classSameOut.json?.status === 'UNVERIFIED' && classSameOut.json?.reason === 'output-aliases-input'
        && flowAliasRes.status === 2 && flowAliasRes.json?.reason === 'output-aliases-input'
        && classAliasRes.status === 2 && classAliasRes.json?.reason === 'output-aliases-input'
        && dupFlag.status === 2 && dupFlag.json?.status === 'UNVERIFIED' && dupFlag.json?.reason === 'invalid-cli-args'
        && dirOutFail.status === 2 && dirOutFail.json?.reason === 'output-write-failed'
        && spFlowCheck.status === 0 && spFlowCheck.json?.status === 'PASS'
        && bytesIntact && junctionOk && junctionArchiveDepthOk,
      {
        renderAliasGuardOk,
        flowSameOut: flowSameOut.json,
        classSameOut: classSameOut.json,
        flowAlias: flowAliasRes.json?.reason,
        classAlias: classAliasRes.json?.reason,
        dupFlag: dupFlag.json?.reason,
        dirOutFail: dirOutFail.json?.reason,
        spFlowCheck: spFlowCheck.json?.status,
        bytesIntact,
        junctionOk,
        junctionArchiveDepthOk,
      },
    );
  }, { serial: true });

  // === T8: Consumer-side strict contract regression against repo-product-research (read-only) + dual-iframe headless test ===
  cases.add("T8", async (results, workRoot) => {
    const record = resultRecorder(results);
    const rprRoot = findRprSkillRoot();
    if (!rprRoot) {
      record('T8: consumer-side repo-product-research strict contract (skipped: rpr not found)', false, { reason: 'rpr-skill-root-not-found' });
    } else {
      const checkReportScript = resolve(rprRoot, 'scripts', 'check-report.mjs');
      const checkPackageScript = resolve(rprRoot, 'scripts', 'check-package.mjs');
      const buildCheckConfigScript = resolve(rprRoot, 'scripts', 'build-check-config.mjs');
      const reportShellPath = resolve(rprRoot, 'assets', 'report-shell.html');

      const caseDir = join(workRoot, 'rpr-consumer-case');
      const reportDir = join(caseDir, 'report');
      const diagDir = join(reportDir, 'diagrams');
      const archDir = join(reportDir, 'archive-src');
      const gitMirrorDir = join(caseDir, 'git-repo');
      mkdirSync(diagDir, { recursive: true });
      mkdirSync(join(archDir, 'pkg'), { recursive: true });
      mkdirSync(join(gitMirrorDir, 'src'), { recursive: true });

      // Create real local files for Git mirror (used by check-v2 source line checks) and Archive source
      const srcLines = Array.from({ length: 25 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
      writeFileSync(join(gitMirrorDir, 'src', 'app.ts'), srcLines, 'utf8');
      writeFileSync(join(gitMirrorDir, 'src', 'policy.ts'), srcLines, 'utf8');
      writeFileSync(join(archDir, 'pkg', 'worker.js'), srcLines, 'utf8');

      // Initialize real local git repo at a real commit SHA so check-report verifies git revision cleanly
      const gitInit = await runProcessAsync('git', ['init'], { cwd: gitMirrorDir, encoding: 'utf8' });
      await runProcessAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitMirrorDir, encoding: 'utf8' });
      await runProcessAsync('git', ['config', 'user.name', 'Test'], { cwd: gitMirrorDir, encoding: 'utf8' });
      await runProcessAsync('git', ['add', '.'], { cwd: gitMirrorDir, encoding: 'utf8' });
      await runProcessAsync('git', ['commit', '-m', 'init'], { cwd: gitMirrorDir, encoding: 'utf8' });
      const realGitRev = (await runProcessAsync('git', ['rev-parse', 'HEAD'], { cwd: gitMirrorDir, encoding: 'utf8' })).stdout.trim();
      const realGitSource = {
        id: 'demo',
        kind: 'git',
        revision: realGitRev,
        repoWeb: 'https://example.com/org/demo',
        localPath: gitMirrorDir,
      };
      const archBundlePath = join(caseDir, 'arch-1.0.0.zip');
      const mkZip = await runProcessAsync('python', [
        '-c',
        'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.write(sys.argv[2],"pkg/worker.js"); z.close()',
        archBundlePath,
        join(archDir, 'pkg', 'worker.js'),
      ], { encoding: 'utf8' });
      if (mkZip.status !== 0) throw new Error(`Failed to create archive zip fixture: ${mkZip.stderr}`);
      const archBundleSha = sha256File(archBundlePath);
      const archSource = {
        id: 'arch',
        kind: 'archive',
        archive: 'arch-1.0.0.zip',
        version: '1.0.0',
        sha256: archBundleSha,
        root: 'report/archive-src',
      };

      // Generate strict flow HTML via candidate cli.mjs:
      // - n1 uses legacy raw string a.cite (Git)
      // - n2 uses legacy { html } wrapper (Git)
      // - n3 & n4 use structured archive citation (omitting reportDir -> resolved against outputDir = report/diagrams!)
      const gitCiteStr = buildV3Citation(realGitSource, 'src/app.ts', 1, 5, diagDir, caseDir).html;
      const gitCiteObjHtml = { html: buildV3Citation(realGitSource, 'src/app.ts', 6, 10, diagDir, caseDir).html };
      const strictFlowSpec = makeCleanFlowSpec({
        diagramId: 'core-flow',
        citationMode: 'v3-strict',
      });
      strictFlowSpec.views[0].nodes[0].citations = [gitCiteStr];
      strictFlowSpec.views[0].nodes[1].citations = [gitCiteObjHtml];
      strictFlowSpec.views[0].nodes[2].citations = [{ source: archSource, path: 'pkg/worker.js', start: 1, end: 5 }];
      strictFlowSpec.views[0].nodes[3].citations = [{ source: archSource, path: 'pkg/worker.js', start: 6, end: 10 }];

      const strictFlowSpecPath = join(caseDir, 'strict-flow.json');
      const strictFlowHtmlPath = join(diagDir, 'core-flow.html');
      writeFileSync(strictFlowSpecPath, JSON.stringify(strictFlowSpec, null, 2), 'utf8');
      const rSF = await runNodeAsync(cliScript, ['render', 'flow', strictFlowSpecPath, strictFlowHtmlPath], { cwd: caseDir });

      // Generate strict class HTML via candidate cli.mjs:
      // - policy uses legacy 4-field Git structured citation (omits reportDir/base!)
      // - op uses archive structured citation (omits reportDir -> resolved against outputDir = report/diagrams!)
      const strictClassSpec = makeCleanClassSpec({
        diagramId: 'ch3-entities',
        citationMode: 'v3-strict',
      });
      strictClassSpec.types[0].citations = [{
        source: { id: 'demo', kind: 'git', revision: realGitRev, repoWeb: 'https://example.com/org/demo' },
        path: 'src/policy.ts',
        start: 1,
        end: 10,
      }];
      strictClassSpec.types[1].citations = [{
        source: archSource,
        path: 'pkg/worker.js',
        start: 11,
        end: 18,
      }];
      const strictClassSpecPath = join(caseDir, 'strict-class.json');
      const strictClassHtmlPath = join(diagDir, 'ch3-entities.html');
      writeFileSync(strictClassSpecPath, JSON.stringify(strictClassSpec, null, 2), 'utf8');
      const rSC = await runNodeAsync(cliScript, ['render', 'class', strictClassSpecPath, strictClassHtmlPath], { cwd: caseDir });

      // Generate strict responsive flow HTML (v3-strict, 2 breakpoints, 0 tabs) to verify RPR check-report --check-active-ids & check-package compatibility
      const strictRespSpec = {
        diagramId: 'core-responsive',
        citationMode: 'v3-strict',
        layoutMode: 'responsive',
        title: 'Strict Responsive Flow',
        subtitle: 'Same-content responsive diagram verified by RPR consumer',
        views: [
          {
            id: 'narrow', minWidth: 0, width: 380, height: 420,
            nodes: [
              { id: 'n1', title: 'Ingress', code: 'start()', tone: 'blue', shape: 'double', x: 80, y: 40, w: 220, h: 88, citations: [gitCiteStr] },
              { id: 'n2', title: 'Worker', code: 'run()', tone: 'green', shape: 'card', x: 80, y: 240, w: 220, h: 88, citations: [{ source: archSource, path: 'pkg/worker.js', start: 1, end: 5 }] },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[190, 132], [190, 240]], label: '派发', labelPos: [190, 186] },
            ],
          },
          {
            id: 'wide', minWidth: 680, width: 820, height: 240,
            nodes: [
              { id: 'n1', title: 'Ingress', code: 'start()', tone: 'blue', shape: 'double', x: 60, y: 76, w: 220, h: 88, citations: [gitCiteStr] },
              { id: 'n2', title: 'Worker', code: 'run()', tone: 'green', shape: 'card', x: 480, y: 76, w: 220, h: 88, citations: [{ source: archSource, path: 'pkg/worker.js', start: 1, end: 5 }] },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[284, 120], [480, 120]], label: '派发', labelPos: [382, 120] },
            ],
          },
        ],
      };
      const strictRespSpecPath = join(caseDir, 'strict-responsive.json');
      const strictRespHtmlPath = join(diagDir, 'core-responsive.html');
      writeFileSync(strictRespSpecPath, JSON.stringify(strictRespSpec, null, 2), 'utf8');
      const rSR = await runNodeAsync(cliScript, ['render', 'flow', strictRespSpecPath, strictRespHtmlPath], { cwd: caseDir });
      const cSR = rSR.status === 0 ? (await runNodeAsync(cliScript, ['check', 'flow', strictRespHtmlPath], { cwd: caseDir })) : { status: 9, json: null };

      // Inject real citations & ALL 3 iframes into report-shell.html while preserving its toolbar & section anchors intact
      const reportCiteGit = buildV3Citation(realGitSource, 'src/app.ts', 1, 5, reportDir, caseDir).html;
      const reportCiteArch = buildV3Citation(archSource, 'pkg/worker.js', 1, 5, reportDir, caseDir).html;
      const shellHtml = readFileSync(reportShellPath, 'utf8');
      const injectedBlock = `
        <p>入口主链参见 ${reportCiteGit}，归档执行器参见 ${reportCiteArch}。</p>
        <figure class="interactive-diagram-figure" data-diagram-id="core-flow">
          <iframe src="diagrams/core-flow.html" title="核心流程动态架构图" height="420" data-diagram-id="core-flow"></iframe>
          <figcaption class="diagram-bar">
            <span>核心流程动态架构图</span>
            <span class="diagram-actions">
              <a class="audit-source-link" href="diagrams/core-flow.html#diagram-source-index" target="_blank" rel="noopener noreferrer">节点源码索引 ↗</a>
              <a href="diagrams/core-flow.html" target="_blank" rel="noopener noreferrer">独立全屏打开 ↗</a>
            </span>
          </figcaption>
        </figure>
        <figure class="interactive-diagram-figure" data-diagram-id="core-responsive">
          <iframe src="diagrams/core-responsive.html" title="响应式流程动态架构图" height="420" data-diagram-id="core-responsive"></iframe>
          <figcaption class="diagram-bar">
            <span>响应式流程动态架构图</span>
            <span class="diagram-actions">
              <a class="audit-source-link" href="diagrams/core-responsive.html#diagram-source-index" target="_blank" rel="noopener noreferrer">节点源码索引 ↗</a>
              <a href="diagrams/core-responsive.html" target="_blank" rel="noopener noreferrer">独立全屏打开 ↗</a>
            </span>
          </figcaption>
        </figure>
        <figure class="interactive-diagram-figure" data-diagram-id="ch3-entities">
          <iframe src="diagrams/ch3-entities.html" title="核心领域实体类图" height="420" data-diagram-id="ch3-entities"></iframe>
          <figcaption class="diagram-bar">
            <span>核心领域实体类图</span>
            <span class="diagram-actions">
              <a class="audit-source-link" href="diagrams/ch3-entities.html#diagram-source-index" target="_blank" rel="noopener noreferrer">实体源码索引 ↗</a>
              <a href="diagrams/ch3-entities.html" target="_blank" rel="noopener noreferrer">独立全屏打开 ↗</a>
            </span>
          </figcaption>
        </figure>`;
      const reportHtmlPath = join(reportDir, 'index.html');
      const hostHtml = shellHtml.replace('<h2>1. 概览与核心流程</h2>', `<h2>1. 概览与核心流程</h2>${injectedBlock}`);
      writeFileSync(reportHtmlPath, hostHtml, 'utf8');

      // Build check.json via repo-product-research's build-check-config.mjs
      const manifestInputPath = join(caseDir, 'manifest-input.json');
      const cfgPath = join(caseDir, 'check.json');
      const manifestInput = {
        report: 'report/index.html',
        sources: [
          { id: 'demo', kind: 'git', origin: 'https://example.com/org/demo', revision: realGitRev, repoWeb: 'https://example.com/org/demo', root: 'git-repo' },
          { id: 'arch', kind: 'archive', archive: 'arch-1.0.0.zip', version: '1.0.0', sha256: archBundleSha, root: 'report/archive-src' },
        ],
        diagrams: [],
        interactiveDiagrams: [
          { id: 'core-flow', kind: 'flow', html: 'report/diagrams/core-flow.html' },
          { id: 'core-responsive', kind: 'flow', html: 'report/diagrams/core-responsive.html' },
          { id: 'ch3-entities', kind: 'class', html: 'report/diagrams/ch3-entities.html' },
        ],
        workspaceMaterials: [],
      };
      writeFileSync(manifestInputPath, JSON.stringify(manifestInput, null, 2), 'utf8');
      const bCfg = await runNodeAsync(buildCheckConfigScript, [manifestInputPath, cfgPath], { cwd: caseDir });

      // Positive: run repo-product-research check-report (--check-active-ids) & check-package
      const crPos = await runNodeAsync(checkReportScript, [cfgPath, '--check-active-ids'], { cwd: caseDir });
      const cpPos = await runNodeAsync(checkPackageScript, [cfgPath], { cwd: caseDir });

      // Negative (source-binding mismatch): clone passing case, replace flow citation with syntactically valid
      // citation pointing to wrong revision, refresh declared sha256 via build-check-config, assert citation-binding!
      const negCaseDir = join(workRoot, 'rpr-consumer-neg');
      cpSync(caseDir, negCaseDir, { recursive: true });
      const wrongRev = 'f'.repeat(40);
      const badCiteStr = buildV3Citation(
        { id: 'demo', kind: 'git', revision: wrongRev, repoWeb: 'https://example.com/org/demo' },
        'src/app.ts', 1, 5, join(negCaseDir, 'report', 'diagrams'), negCaseDir,
      ).html;
      const negFlowSpec = JSON.parse(readFileSync(join(negCaseDir, 'strict-flow.json'), 'utf8'));
      negFlowSpec.views[0].nodes[0].citations = [badCiteStr];
      const negFlowSpecPath = join(negCaseDir, 'strict-flow.json');
      const negFlowHtmlPath = join(negCaseDir, 'report', 'diagrams', 'core-flow.html');
      writeFileSync(negFlowSpecPath, JSON.stringify(negFlowSpec, null, 2), 'utf8');
      const rNegSF = await runNodeAsync(cliScript, ['render', 'flow', negFlowSpecPath, negFlowHtmlPath], { cwd: negCaseDir });
      const negCfgPath = join(negCaseDir, 'check.json');
      const bNegCfg = await runNodeAsync(buildCheckConfigScript, [join(negCaseDir, 'manifest-input.json'), negCfgPath], { cwd: negCaseDir });
      const crNeg = await runNodeAsync(checkReportScript, [negCfgPath, '--check-active-ids'], { cwd: negCaseDir });
      const hitCitationBinding = crNeg.status !== 0
        && Array.isArray(crNeg.json?.failures)
        && crNeg.json.failures.some(f => f.category === 'citation-binding')
        && !crNeg.json.failures.some(f => f.category === 'interactive-diagram-identity');

      // Strict-mode popover verification on BOTH consumer-verified strict diagrams (Git + archive nodes/types, read & audit views)
      const strictFlowPop = await evalInBrowser(strictFlowHtmlPath, `(async () => {
        const inspectNode = (nodeId) => {
          const el = document.querySelector('.view-panel.is-active .node[data-node-id="' + nodeId + '"]');
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          const pop = document.getElementById('node-popover');
          const links = [...pop.querySelectorAll('a.pop-source-link')].map(a => ({ text: a.textContent.trim(), href: a.getAttribute('href') }));
          const locReadDisplay = [...pop.querySelectorAll('.pop-source-loc')].map(s => getComputedStyle(s).display);
          document.documentElement.dataset.view = 'audit';
          const locAuditDisplay = [...pop.querySelectorAll('.pop-source-loc')].map(s => getComputedStyle(s).display);
          delete document.documentElement.dataset.view;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return { links, locReadDisplay, locAuditDisplay };
        };
        return { n1Git: inspectNode('n1'), n3Arch: inspectNode('n3') };
      })()`);

      const strictClassPop = await evalInBrowser(strictClassHtmlPath, `(async () => {
        const inspectType = (itemKey) => {
          const el = document.querySelector('[data-item-key="' + itemKey + '"]');
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          const pop = document.getElementById('class-popover');
          const links = [...pop.querySelectorAll('a.pop-source-link')].map(a => ({ text: a.textContent.trim(), href: a.getAttribute('href') }));
          const locReadDisplay = [...pop.querySelectorAll('.pop-source-loc')].map(s => getComputedStyle(s).display);
          document.documentElement.dataset.view = 'audit';
          const locAuditDisplay = [...pop.querySelectorAll('.pop-source-loc')].map(s => getComputedStyle(s).display);
          delete document.documentElement.dataset.view;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return { links, locReadDisplay, locAuditDisplay };
        };
        return { policyGit: inspectType('type:policy'), opArch: inspectType('type:op') };
      })()`);

      const strictPopOk = strictFlowPop?.n1Git?.links?.[0]?.text === '查看源码 ↗'
        && strictFlowPop.n1Git.links[0].href === `https://example.com/org/demo/blob/${realGitRev}/src/app.ts#L1-L5`
        && strictFlowPop.n1Git.locReadDisplay?.[0] === 'none'
        && strictFlowPop.n1Git.locAuditDisplay?.[0] !== 'none'
        && strictFlowPop?.n3Arch?.links?.[0]?.text === '查看源码 ↗'
        && strictFlowPop.n3Arch.links[0].href === '../archive-src/pkg/worker.js#L1-L5'
        && strictClassPop?.policyGit?.links?.[0]?.text === '查看源码 ↗'
        && strictClassPop.policyGit.links[0].href === `https://example.com/org/demo/blob/${realGitRev}/src/policy.ts#L1-L10`
        && strictClassPop.policyGit.locReadDisplay?.[0] === 'none'
        && strictClassPop.policyGit.locAuditDisplay?.[0] !== 'none'
        && strictClassPop?.opArch?.links?.[0]?.text === '查看源码 ↗'
        && strictClassPop.opArch.links[0].href === '../archive-src/pkg/worker.js#L11-L18';

      // Dual-iframe headless Chromium test on host report:
      // 1) Initial toggle sync + zero cross-talk + zero remote requests;
      // 2) Late-joined dual iframes appended AFTER host is already in dark + audit (proves rpr-diagram-ready triggers first sync without clicking host toggles again!)
      const remoteRequests = [];
      const iframeCheck = await evalInBrowser(reportHtmlPath, null, {
        enableNetwork: true,
        viewport: { width: 1360, height: 920 },
        beforeNavigate: async session => {
          session.onEvent('Network.requestWillBeSent', params => {
            const url = params?.request?.url || '';
            if (url && !url.startsWith('file://') && !url.startsWith('data:') && !url.startsWith('about:')) {
              remoteRequests.push(url);
            }
          });
        },
        run: async (session, sessionId) => {
          return await session.eval(`(async () => {
            const frames = [...document.querySelectorAll('iframe[data-diagram-id]')];
            await new Promise(r => setTimeout(r, 450));
            const flowFrame = frames.find(f => f.dataset.diagramId === 'core-flow');
            const classFrame = frames.find(f => f.dataset.diagramId === 'ch3-entities');

            // Click real report-shell.html host controls (#toggle-theme -> dark, #toggle-view -> audit)
            const themeBtn = document.getElementById('toggle-theme');
            const viewBtn = document.getElementById('toggle-view');
            if (themeBtn) themeBtn.click();
            if (viewBtn) viewBtn.click();
            await new Promise(r => setTimeout(r, 250));
            const flowDoc = flowFrame.contentDocument;
            const classDoc = classFrame.contentDocument;
            const hostTheme = document.querySelector('meta[name="color-scheme"]')?.content || null;
            const hostView = document.documentElement.dataset.view || null;
            const flowTheme = flowDoc?.documentElement?.dataset?.theme || null;
            const classTheme = classDoc?.documentElement?.dataset?.theme || null;
            const flowView = flowDoc?.documentElement?.dataset?.view || null;
            const classView = classDoc?.documentElement?.dataset?.view || null;

            // Zero cross-talk: open class source index -> only class iframe height changes, flow stays stable
            const flowHBefore = flowFrame.getBoundingClientRect().height;
            const classHBefore = classFrame.getBoundingClientRect().height;
            const classDetails = classDoc?.getElementById('diagram-source-index');
            if (classDetails) classDetails.open = true;
            await new Promise(r => setTimeout(r, 280));
            const flowHAfter = flowFrame.getBoundingClientRect().height;
            const classHAfter = classFrame.getBoundingClientRect().height;

            // Late-joined iframes: append fresh flow + class iframes AFTER host is already dark + audit,
            // without clicking any host button again. They MUST sync solely via their own rpr-diagram-ready handshake!
            const lateFlow = document.createElement('iframe');
            lateFlow.src = 'diagrams/core-flow.html';
            lateFlow.dataset.diagramId = 'core-flow';
            lateFlow.height = '300';
            const lateClass = document.createElement('iframe');
            lateClass.src = 'diagrams/ch3-entities.html';
            lateClass.dataset.diagramId = 'ch3-entities';
            lateClass.height = '300';
            const hostSec = document.getElementById('sec-overview') || document.body;
            const waitLoaded = (fr) => new Promise(res => fr.addEventListener('load', res, { once: true }));
            const p1 = waitLoaded(lateFlow);
            const p2 = waitLoaded(lateClass);
            hostSec.append(lateFlow, lateClass);
            await Promise.all([p1, p2]);
            await new Promise(r => setTimeout(r, 320));
            const lateFlowTheme = lateFlow.contentDocument?.documentElement?.dataset?.theme || null;
            const lateFlowView = lateFlow.contentDocument?.documentElement?.dataset?.view || null;
            const lateClassTheme = lateClass.contentDocument?.documentElement?.dataset?.theme || null;
            const lateClassView = lateClass.contentDocument?.documentElement?.dataset?.view || null;

            return {
              frameCount: frames.length,
              hostTheme,
              hostView,
              flowTheme,
              classTheme,
              flowView,
              classView,
              flowHBefore,
              flowHAfter,
              classHBefore,
              classHAfter,
              lateFlowTheme,
              lateFlowView,
              lateClassTheme,
              lateClassView,
            };
          })()`, sessionId, 15000);
        },
      });

      const themeSynced = iframeCheck?.flowTheme === iframeCheck?.classTheme
        && (iframeCheck?.hostTheme ? iframeCheck.flowTheme === iframeCheck.hostTheme : iframeCheck.flowTheme === 'dark');
      const viewSynced = iframeCheck?.flowView === 'audit' && iframeCheck?.classView === 'audit';
      const lateReadySynced = iframeCheck?.lateFlowTheme === 'dark' && iframeCheck?.lateFlowView === 'audit'
        && iframeCheck?.lateClassTheme === 'dark' && iframeCheck?.lateClassView === 'audit';
      const noCrossTalk = Math.abs((iframeCheck?.flowHAfter ?? 0) - (iframeCheck?.flowHBefore ?? 0)) <= 2
        && (iframeCheck?.classHAfter ?? 0) > (iframeCheck?.classHBefore ?? 0);
      const zeroRemote = remoteRequests.length === 0;

      record(
        'T8: repo-product-research consumer strict contract (Git+archive+responsive PASS, citation-binding negative, strict popovers, late-join rpr-diagram-ready sync, zero-crosstalk & offline)',
        gitInit.status === 0 && rSF.status === 0 && rSC.status === 0 && rSR.status === 0 && cSR.status === 0 && cSR.json?.status === 'PASS' && bCfg.status === 0
          && crPos.status === 0 && cpPos.status === 0
          && rNegSF.status === 0 && bNegCfg.status === 0 && hitCitationBinding
          && strictPopOk && iframeCheck?.frameCount === 3 && themeSynced && viewSynced && lateReadySynced && noCrossTalk && zeroRemote,
        {
          rSF: rSF.status,
          rSC: rSC.status,
          rSR: rSR.status,
          cSR: { status: cSR.status, recStatus: cSR.json?.status, violations: cSR.json?.violations },
          bCfg: bCfg.status,
          crPos: { status: crPos.status, failures: crPos.json?.failures },
          cpPos: { status: cpPos.status, failures: cpPos.json?.failures },
          crNeg: { status: crNeg.status, failures: crNeg.json?.failures },
          hitCitationBinding,
          strictPopOk,
          strictFlowPop,
          strictClassPop,
          iframeCheck,
          lateReadySynced,
          remoteRequests,
        },
      );
    }
  }, { serial: true });

  // === T9: Deep geometry, CDP transport, panel contract, hash deep-link, class DOM & Junction CLI regression suite ===
  cases.add("T9", async (results, _workRoot, execution) => {
    const record = resultRecorder(results);
    const regSummary = await runGeometryRegressions({ host: suiteHost, concurrency: options.concurrency, shuffle: options.shuffle }, execution);
    geometryResults = regSummary.results;
    geometrySchedule = regSummary.schedule;
    record(
      `T9: Deep geometry/CDP/DOM/Junction regression suite (${regSummary.passed}/${regSummary.total})`,
      regSummary.status === 'PASS' && regSummary.passed === regSummary.total && regSummary.total > 0,
      {
        status: regSummary.status,
        passed: regSummary.passed,
        total: regSummary.total,
        failed: regSummary.results.filter(r => !r.passed),
      },
    );
    if (regSummary.status === 'CANCELLED') {
      const entry = results.at(-1);
      entry.status = 'CANCELLED';
      entry.passed = null;
    }
  }, { nested: true, cost: 200 });

  // === T10: Embedded iframe 15px residual scrollbar baseline vs fix, high->low->high & index shrink, near-2400px & over-2400px cap dual control ===
  cases.add("T10", async (results, workRoot) => {
    const record = resultRecorder(results);
    const sbSpec = {
      diagramId: 'sb-regression',
      title: 'Iframe Scrollbar & Shrink Control',
      views: [
        {
          id: 'wide', tabLabel: '宽视角', width: 960, height: 320,
          nodes: [
            { id: 'n1', title: 'A', tone: 'blue', x: 40, y: 80, w: 180, h: 88 },
            { id: 'n2', title: 'B', tone: 'green', x: 520, y: 80, w: 180, h: 88 },
          ],
          edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]], label: '前进', labelPos: [370, 124] }],
        },
        {
          id: 'tall', tabLabel: '窄高视角', width: 480, height: 920,
          nodes: [
            { id: 'n1', title: 'A', tone: 'blue', x: 40, y: 40, w: 180, h: 88 },
            { id: 'n2', title: 'B', tone: 'green', x: 240, y: 760, w: 180, h: 88 },
          ],
          edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[130, 128], [130, 440], [330, 440], [330, 760]], label: '下行', labelPos: [230, 440] }],
        },
      ],
    };
    const fixedSbHtml = renderFlowDiagram(sbSpec);
    const fixedSbPath = join(workRoot, 't10-sb-fixed.html');
    writeFileSync(fixedSbPath, fixedSbHtml, 'utf8');

    // Old-version failure baseline: measure shell height WITHOUT suppressing scrollbar (reproduces sbW=15 equilibrium)
    const oldSbHtml = fixedSbHtml.replace(
      "const prevOverflow = root.style.overflow;\n        root.style.overflow = 'hidden';",
      "const prevOverflow = root.style.overflow;",
    );
    const oldMutated = oldSbHtml !== fixedSbHtml;
    const oldSbPath = join(workRoot, 't10-sb-old.html');
    writeFileSync(oldSbPath, oldSbHtml, 'utf8');

    // Non-shrinking baseline (simulates max(shell, root.scrollHeight) bug) -> must FAIL iframe-shrink-failed
    const stuckTallHtml = fixedSbHtml.replace(
      'h = Math.ceil(shell.getBoundingClientRect().height);',
      'h = Math.ceil(Math.max(shell.getBoundingClientRect().height, root.scrollHeight));',
    );
    const stuckTallMutated = stuckTallHtml !== fixedSbHtml;
    const stuckTallPath = join(workRoot, 't10-stuck-tall.html');
    writeFileSync(stuckTallPath, stuckTallHtml, 'utf8');

    // Near-2400px cap fixture: at 500px full-width (460px SVG), natural height ~2415px (>2400); clamped to 2400px with 15px scrollbar shrinks SVG < 2400px
    const makeTallFlowSpec = (id, viewH) => ({
      diagramId: id,
      title: 'Tall Cap Control',
      views: [{
        id: 'main', tabLabel: 'Main', width: 480, height: viewH,
        nodes: [
          { id: 'n1', title: 'Top', tone: 'blue', x: 40, y: 40, w: 180, h: 88 },
          { id: 'n2', title: 'Bottom', tone: 'green', x: 240, y: viewH - 140, w: 180, h: 88 },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[130, 128], [130, Math.round(viewH / 2)], [330, Math.round(viewH / 2)], [330, viewH - 140]], label: '长链', labelPos: [230, Math.round(viewH / 2)] }],
      }],
    });
    const nearCapPath = join(workRoot, 't10-near-cap.html');
    writeFileSync(nearCapPath, renderFlowDiagram(makeTallFlowSpec('near-cap', 2350)), 'utf8');
    const overCapHtml = renderFlowDiagram(makeTallFlowSpec('over-cap', 2850));
    const overCapPath = join(workRoot, 't10-over-cap.html');
    writeFileSync(overCapPath, overCapHtml, 'utf8');
    const lockedOverCapPath = join(workRoot, 't10-over-cap-locked.html');
    writeFileSync(lockedOverCapPath, overCapHtml.replace('</style>', 'html { overflow: hidden !important; }\n  </style>'), 'utf8');

    const fixedClassHtml = renderClassDiagram(makeCleanClassSpec({ diagramId: 't10-class-emb' }));
    const fixedClassPath = join(workRoot, 't10-class-fixed.html');
    writeFileSync(fixedClassPath, fixedClassHtml, 'utf8');

    // Missing/empty diagramId negative baselines (must return UNVERIFIED missing-diagram-id, NEVER PASS)
    const flowMissingIdHtml = fixedSbHtml.replace(/ data-diagram-id="[^"]*"/, '');
    const flowMissingIdMutated = flowMissingIdHtml !== fixedSbHtml;
    const flowMissingIdPath = join(workRoot, 't10-flow-missing-id.html');
    writeFileSync(flowMissingIdPath, flowMissingIdHtml, 'utf8');

    const flowBlankIdHtml = fixedSbHtml.replace(/ data-diagram-id="[^"]*"/, ' data-diagram-id="   "');
    const flowBlankIdPath = join(workRoot, 't10-flow-blank-id.html');
    writeFileSync(flowBlankIdPath, flowBlankIdHtml, 'utf8');

    const classMissingIdHtml = fixedClassHtml
      .replace(/ data-diagram-id="[^"]*"/, '')
      .replace(/"diagramId"\s*:\s*"[^"]*"/, '"diagramId":""');
    const classMissingIdMutated = classMissingIdHtml !== fixedClassHtml;
    const classMissingIdPath = join(workRoot, 't10-class-missing-id.html');
    writeFileSync(classMissingIdPath, classMissingIdHtml, 'utf8');

    // Class payload-only missing diagramId (shell data-diagram-id intact, #class-data diagramId emptied) -> must UNVERIFIED missing-diagram-id
    const classPayloadOnlyMissingHtml = fixedClassHtml.replace(/"diagramId"\s*:\s*"[^"]*"/, '"diagramId":""');
    const classPayloadOnlyMissingMutated = classPayloadOnlyMissingHtml !== fixedClassHtml
      && classPayloadOnlyMissingHtml.includes('data-diagram-id="t10-class-emb"');
    const classPayloadOnlyMissingPath = join(workRoot, 't10-class-payload-missing-id.html');
    writeFileSync(classPayloadOnlyMissingPath, classPayloadOnlyMissingHtml, 'utf8');

    // Leading/trailing whitespace in valid diagramId -> render & embedded check must preserve raw ID and PASS
    const flowSpacedIdPath = join(workRoot, 't10-flow-spaced-id.html');
    writeFileSync(flowSpacedIdPath, renderFlowDiagram({ ...sbSpec, diagramId: ' audit-flow ' }), 'utf8');
    const classSpacedIdPath = join(workRoot, 't10-class-spaced-id.html');
    writeFileSync(classSpacedIdPath, renderClassDiagram(makeCleanClassSpec({ diagramId: ' audit-class ' })), 'utf8');

    // Disabled switchView inside embedded iframe only -> tabs embedded probe must FAIL tabs-iframe-switch
    const disabledIframeSwitchHtml = fixedSbHtml.replace(
      'function switchView(targetPanelId) {\n        if (isResponsive) return;',
      'function switchView(targetPanelId) {\n        if (isResponsive || !isStandalone) return;',
    );
    const disabledSwitchMutated = disabledIframeSwitchHtml !== fixedSbHtml;
    const disabledSwitchPath = join(workRoot, 't10-disabled-iframe-switch.html');
    writeFileSync(disabledSwitchPath, disabledIframeSwitchHtml, 'utf8');

    const rFixed = await verifyFlowGeometry(fixedSbPath);
    const rOld = await verifyFlowGeometry(oldSbPath);
    const rStuck = await verifyFlowGeometry(stuckTallPath);
    const rNearCap = await verifyFlowGeometry(nearCapPath);
    const rOverCap = await verifyFlowGeometry(overCapPath);
    const rLockedCap = await verifyFlowGeometry(lockedOverCapPath);
    const rClassEmb = await verifyClassDiagramLayout(fixedClassPath);
    const rFlowMissingId = await verifyFlowGeometry(flowMissingIdPath);
    const rFlowBlankId = await verifyFlowGeometry(flowBlankIdPath);
    const rClassMissingId = await verifyClassDiagramLayout(classMissingIdPath);
    const rClassPayloadOnlyMissing = await verifyClassDiagramLayout(classPayloadOnlyMissingPath);
    const rFlowSpacedId = await verifyFlowGeometry(flowSpacedIdPath);
    const rClassSpacedId = await verifyClassDiagramLayout(classSpacedIdPath);
    const rDisabledSwitch = await verifyFlowGeometry(disabledSwitchPath);

    const findEmb = (rec, label) => (rec.embeddedCheck ?? []).find(st => st.label === label);
    const fixed500V0 = findEmb(rFixed, 'tabs-iframe-500px-v0-step0');
    const fixed500V1 = findEmb(rFixed, 'tabs-iframe-500px-v1-step1');
    const fixed500V0Back = findEmb(rFixed, 'tabs-iframe-500px-v0-step2');
    const fixed500IdxOpen = findEmb(rFixed, 'tabs-iframe-500px-index-open');
    const fixed500IdxClose = findEmb(rFixed, 'tabs-iframe-500px-index-close');
    const fixed390States = (rFixed.embeddedCheck ?? []).filter(st => st.label.startsWith('tabs-iframe-390px-'));
    const fixedAllZeroSb = Array.isArray(rFixed.embeddedCheck) && rFixed.embeddedCheck.length === 13
      && fixed390States.length === 3
      && rFixed.embeddedCheck.every(st => st.violations === 0 && (st.sbW ?? 99) <= 1)
      && Boolean(fixed500V0 && fixed500V1 && fixed500V0Back && fixed500IdxOpen && fixed500IdxClose)
      && fixed500V1.clientH > fixed500V0.clientH + 300
      && fixed500V0Back.clientH <= fixed500V0.clientH + 4
      && fixed500IdxOpen.clientH > fixed500V0Back.clientH + 20
      && fixed500IdxClose.clientH <= fixed500V0Back.clientH + 4;
    const oldHitGutter = rOld.status === 'FAIL' && (rOld.violations ?? []).some(v => v.check === 'iframe-scrollbar-gutter');
    const stuckHitShrink = rStuck.status === 'FAIL' && (rStuck.violations ?? []).some(v => v.check === 'iframe-shrink-failed');

    // Pinpoint 500px embedded states to distinguish near-cap visible vs true over-cap scrollable
    const nearCap500 = findEmb(rNearCap, 'tabs-iframe-500px-v0-step0');
    const overCap500 = findEmb(rOverCap, 'tabs-iframe-500px-v0-step0');
    const nearCap500Exact = Boolean(nearCap500)
      && nearCap500.naturalFullWidthHeight > 2400
      && Math.abs(nearCap500.clientH - 2400) <= 1
      && nearCap500.overcapBranch === 'near-cap-visible'
      && nearCap500.scrollH <= nearCap500.clientH + 1
      && nearCap500.shellBottomBefore <= nearCap500.clientH + 2
      && nearCap500.violations === 0;
    const overCap500Exact = Boolean(overCap500)
      && overCap500.naturalFullWidthHeight > 2600
      && Math.abs(overCap500.clientH - 2400) <= 1
      && overCap500.overcapBranch === 'scrollable'
      && overCap500.scrollH > overCap500.clientH + 1
      && overCap500.reachedBottom === true
      && overCap500.violations === 0;

    const lockedHitScrollLock = rLockedCap.status === 'FAIL' && (rLockedCap.violations ?? []).some(v => v.check === 'iframe-scroll-locked');
    const classEmbOk = rClassEmb.status === 'PASS' && Array.isArray(rClassEmb.embeddedCheck) && rClassEmb.embeddedCheck.length === 3
      && rClassEmb.embeddedCheck.every(st => st.violations === 0 && (st.sbW ?? 99) <= 1);
    const missingIdFailClosed = flowMissingIdMutated && classMissingIdMutated && classPayloadOnlyMissingMutated
      && rFlowMissingId.status === 'UNVERIFIED' && rFlowMissingId.reason === 'missing-diagram-id'
      && rFlowBlankId.status === 'UNVERIFIED' && rFlowBlankId.reason === 'missing-diagram-id'
      && rClassMissingId.status === 'UNVERIFIED' && rClassMissingId.reason === 'missing-diagram-id'
      && rClassPayloadOnlyMissing.status === 'UNVERIFIED' && rClassPayloadOnlyMissing.reason === 'missing-diagram-id';
    const spacedIdsPass = rFlowSpacedId.status === 'PASS'
      && Array.isArray(rFlowSpacedId.embeddedCheck) && rFlowSpacedId.embeddedCheck.length === 13
      && rFlowSpacedId.embeddedCheck.every(st => st.violations === 0 && (st.sbW ?? 99) <= 1)
      && rClassSpacedId.status === 'PASS'
      && Array.isArray(rClassSpacedId.embeddedCheck) && rClassSpacedId.embeddedCheck.length === 3
      && rClassSpacedId.embeddedCheck.every(st => st.violations === 0 && (st.sbW ?? 99) <= 1);
    const disabledSwitchCaught = disabledSwitchMutated
      && rDisabledSwitch.status === 'FAIL'
      && (rDisabledSwitch.violations ?? []).some(v => v.check === 'tabs-iframe-switch');

    record(
      'T10: Embedded iframe 15px scrollbar baseline FAIL vs fix PASS, 960/500px switch & index shrink, 500px near-cap/over-cap exact branches, missing/payload-missing-ID fail-closed, spaced-ID PASS & disabled-switchView rejection',
      oldMutated && stuckTallMutated
        && rFixed.status === 'PASS' && fixedAllZeroSb
        && oldHitGutter && stuckHitShrink
        && rNearCap.status === 'PASS' && nearCap500Exact
        && rOverCap.status === 'PASS' && overCap500Exact
        && lockedHitScrollLock && classEmbOk
        && missingIdFailClosed && spacedIdsPass && disabledSwitchCaught,
      {
        oldMutated,
        stuckTallMutated,
        flowMissingIdMutated,
        classMissingIdMutated,
        classPayloadOnlyMissingMutated,
        disabledSwitchMutated,
        fixedStatus: rFixed.status,
        fixedEmbedded: rFixed.embeddedCheck,
        oldViolations: rOld.violations,
        stuckViolations: rStuck.violations,
        nearCap500,
        overCap500,
        nearCapStatus: rNearCap.status,
        overCapStatus: rOverCap.status,
        lockedCapViolations: rLockedCap.violations,
        classEmb: { status: rClassEmb.status, embedded: rClassEmb.embeddedCheck, violations: rClassEmb.violations },
        missingIds: {
          flowMissing: { status: rFlowMissingId.status, reason: rFlowMissingId.reason },
          flowBlank: { status: rFlowBlankId.status, reason: rFlowBlankId.reason },
          classMissing: { status: rClassMissingId.status, reason: rClassMissingId.reason },
          classPayloadOnlyMissing: { status: rClassPayloadOnlyMissing.status, reason: rClassPayloadOnlyMissing.reason },
        },
        spacedIds: {
          flowSpaced: { status: rFlowSpacedId.status, count: rFlowSpacedId.embeddedCheck?.length, violations: rFlowSpacedId.violations },
          classSpaced: { status: rClassSpacedId.status, count: rClassSpacedId.embeddedCheck?.length, violations: rClassSpacedId.violations },
        },
        disabledSwitch: { status: rDisabledSwitch.status, violations: rDisabledSwitch.violations },
      },
    );
  });

  // === T11: Same-content responsive flow (6-node/5-edge 1440/768/390px, #view-* hash priority, no-JS cold nav, adjacent [0,320,321], flow.md §3.3 & negative rejections) ===
  cases.add("T11", async (results, workRoot) => {
    const record = resultRecorder(results);
    const make6NodeResponsiveSpec = (bp0 = 0, bp1 = 680, bp2 = 1040) => {
      const commonNodes = {
        n1: { id: 'n1', title: '请求受理', code: 'ingress()', summary: '校验签名', tone: 'blue', shape: 'double' },
        n2: { id: 'n2', title: '身份鉴权', code: 'auth()', summary: '核验令牌', tone: 'amber', shape: 'card' },
        n3: { id: 'n3', title: '策略判定', code: 'decide()', tone: 'amber', shape: 'diamond' },
        n4: { id: 'n4', title: '执行引擎', code: 'exec()', summary: '调度任务', tone: 'purple', shape: 'card' },
        n5: { id: 'n5', title: '结果落库', code: 'commit()', summary: '事务写入', tone: 'green', shape: 'card' },
        n6: { id: 'n6', title: '阻断审计', code: 'audit()', summary: '记录拒单', tone: 'red', shape: 'card' },
      };
      return {
        diagramId: 'resp-6n-5e',
        layoutMode: 'responsive',
        title: '六节点五连线响应式主链',
        subtitle: '按容器宽度自动切换宽/中/窄排版，零多余 Tab',
        views: [
          {
            id: 'narrow', minWidth: bp0, width: 380, height: 960,
            nodes: [
              { ...commonNodes.n1, x: 80, y: 40, w: 220, h: 88 },
              { ...commonNodes.n2, x: 80, y: 196, w: 220, h: 88 },
              { ...commonNodes.n3, x: 105, y: 352, w: 170, h: 88 },
              { ...commonNodes.n4, x: 80, y: 508, w: 220, h: 88 },
              { ...commonNodes.n5, x: 80, y: 664, w: 220, h: 88 },
              { ...commonNodes.n6, x: 80, y: 820, w: 220, h: 88 },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[190, 132], [190, 196]], label: '鉴权', labelPos: [190, 164] },
              { id: 'e2', from: 'n2', to: 'n3', tone: 'amber', points: [[190, 284], [190, 352]], label: '判定', labelPos: [190, 318] },
              { id: 'e3', from: 'n3', to: 'n4', tone: 'purple', points: [[190, 440], [190, 508]], label: '执行', labelPos: [190, 474] },
              { id: 'e4', from: 'n4', to: 'n5', tone: 'green', points: [[190, 596], [190, 664]], label: '落库', labelPos: [190, 630] },
              { id: 'e5', from: 'n3', to: 'n6', tone: 'red', points: [[275, 396], [342, 396], [342, 864], [300, 864]], label: '拦截', labelPos: [342, 630] },
            ],
          },
          {
            id: 'medium', minWidth: bp1, width: 660, height: 540,
            nodes: [
              { ...commonNodes.n1, x: 44, y: 44, w: 220, h: 88 },
              { ...commonNodes.n2, x: 380, y: 44, w: 220, h: 88 },
              { ...commonNodes.n3, x: 405, y: 212, w: 170, h: 88 },
              { ...commonNodes.n4, x: 44, y: 212, w: 220, h: 88 },
              { ...commonNodes.n5, x: 44, y: 392, w: 220, h: 88 },
              { ...commonNodes.n6, x: 380, y: 392, w: 220, h: 88 },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[268, 88], [380, 88]], label: '鉴权', labelPos: [324, 88] },
              { id: 'e2', from: 'n2', to: 'n3', tone: 'amber', points: [[490, 132], [490, 212]], label: '判定', labelPos: [490, 172] },
              { id: 'e3', from: 'n3', to: 'n4', tone: 'purple', points: [[405, 256], [264, 256]], label: '执行', labelPos: [334, 256] },
              { id: 'e4', from: 'n4', to: 'n5', tone: 'green', points: [[154, 300], [154, 392]], label: '落库', labelPos: [154, 346] },
              { id: 'e5', from: 'n3', to: 'n6', tone: 'red', points: [[490, 300], [490, 392]], label: '拦截', labelPos: [490, 346] },
            ],
          },
          {
            id: 'wide', minWidth: bp2, width: 1260, height: 360,
            nodes: [
              { ...commonNodes.n1, x: 40, y: 52, w: 190, h: 88 },
              { ...commonNodes.n2, x: 310, y: 52, w: 190, h: 88 },
              { ...commonNodes.n3, x: 580, y: 52, w: 160, h: 88 },
              { ...commonNodes.n4, x: 820, y: 52, w: 170, h: 88 },
              { ...commonNodes.n5, x: 1060, y: 52, w: 160, h: 88 },
              { ...commonNodes.n6, x: 565, y: 224, w: 190, h: 88 },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[234, 96], [310, 96]], label: '鉴权', labelPos: [272, 96] },
              { id: 'e2', from: 'n2', to: 'n3', tone: 'amber', points: [[500, 96], [580, 96]], label: '判定', labelPos: [540, 96] },
              { id: 'e3', from: 'n3', to: 'n4', tone: 'purple', points: [[740, 96], [820, 96]], label: '执行', labelPos: [780, 96] },
              { id: 'e4', from: 'n4', to: 'n5', tone: 'green', points: [[990, 96], [1060, 96]], label: '落库', labelPos: [1025, 96] },
              { id: 'e5', from: 'n3', to: 'n6', tone: 'red', points: [[660, 140], [660, 224]], label: '拦截', labelPos: [660, 182] },
            ],
          },
        ],
      };
    };

    const respSpecPath = join(workRoot, 't11-resp-6n.json');
    const respHtmlPath = join(workRoot, 't11-resp-6n.html');
    writeFileSync(respSpecPath, JSON.stringify(make6NodeResponsiveSpec(0, 680, 1040), null, 2), 'utf8');
    const rRespRender = await runNodeAsync(cliScript, ['render', 'flow', respSpecPath, respHtmlPath]);
    const rRespCheck = rRespRender.status === 0 ? (await runNodeAsync(cliScript, ['check', 'flow', respHtmlPath])) : { status: 9, json: null };

    // Cold-open with #view-narrow hash at 1440px -> width MUST win (wide active), 0 tabs, #diagram-source-index still opens
    const hashProbe = await evalInBrowser(respHtmlPath, null, {
      viewport: { width: 1440, height: 900 },
      hash: '#view-narrow',
      run: async (session, sessionId) => {
        const readState = async () => await session.eval(`(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const vis = [...document.querySelectorAll('.view-panel')].filter(p => getComputedStyle(p).display !== 'none').map(p => p.id);
          return {
            vis,
            tabs: document.querySelectorAll('.tab-btn, [role="tab"]').length,
            idxOpen: document.getElementById('diagram-source-index')?.open,
          };
        })()`, sessionId, 10000);
        const at1440WithNarrowHash = await readState();
        await session.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
        const at768 = await readState();
        await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
        const at390 = await readState();
        await session.eval(`(() => { location.hash = '#diagram-source-index'; })()`, sessionId, 5000);
        const afterIdxHash = await readState();
        return { at1440WithNarrowHash, at768, at390, afterIdxHash };
      },
    });
    const hashPriorityOk = hashProbe?.at1440WithNarrowHash?.tabs === 0
      && JSON.stringify(hashProbe?.at1440WithNarrowHash?.vis) === '["view-wide"]'
      && JSON.stringify(hashProbe?.at768?.vis) === '["view-medium"]'
      && JSON.stringify(hashProbe?.at390?.vis) === '["view-narrow"]'
      && hashProbe?.afterIdxHash?.idxOpen === true
      && JSON.stringify(hashProbe?.afterIdxHash?.vis) === '["view-narrow"]';

    // Adjacent breakpoints [0, 320, 321] regression
    const adjPath = join(workRoot, 't11-adjacent-bp.html');
    writeFileSync(adjPath, renderFlowDiagram(make6NodeResponsiveSpec(0, 320, 321)), 'utf8');
    const rAdj = await verifyFlowGeometry(adjPath);

    // references/flow.md §3.3 sample validation
    const flowDocMd = readFileSync(resolve(skillRoot, 'references', 'flow.md'), 'utf8');
    const jsonBlocks = [...flowDocMd.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(m => m[1]);
    const respDocSample = jsonBlocks.find(b => b.includes('"layoutMode": "responsive"'));
    let respDocCheck = { status: 'MISSING' };
    if (respDocSample) {
      const docSamplePath = join(workRoot, 't11-flow-doc-resp.html');
      writeFileSync(docSamplePath, renderFlowDiagram(JSON.parse(respDocSample)), 'utf8');
      respDocCheck = await verifyFlowGeometry(docSamplePath);
    }

    // Negative render-time rejections for responsive mode
    const cloneResp = () => JSON.parse(JSON.stringify(make6NodeResponsiveSpec(0, 680, 1040)));
    const negRespRenderCases = [
      ['omitted labelPos drops visible label', (() => { const s = cloneResp(); delete s.views[0].edges[0].labelPos; return s; })(), /responsive layoutMode requires finite \[x, y\] labelPos whenever label is non-empty/],
      ['non-string edge.label 0 rejected', (() => { const s = cloneResp(); s.views[0].edges[0].label = 0; s.views[1].edges[0].label = 0; s.views[2].edges[0].label = 0; return s; })(), /responsive layoutMode requires edge\.label to be a string/],
      ['non-string edge.label false rejected', (() => { const s = cloneResp(); s.views[0].edges[0].label = false; s.views[1].edges[0].label = false; s.views[2].edges[0].label = false; return s; })(), /responsive layoutMode requires edge\.label to be a string/],
      ['edge missing from rejected', (() => { const s = cloneResp(); delete s.views[0].edges[0].from; return s; })(), /responsive layoutMode requires valid from node id/],
      ['edge missing to rejected', (() => { const s = cloneResp(); delete s.views[0].edges[0].to; return s; })(), /responsive layoutMode requires valid to node id/],
      ['missing edge in one variant rejected', (() => { const s = cloneResp(); s.views[0].edges.pop(); return s; })(), /identical normalized edge semantics across variants/],
      ['reversed edge direction rejected', (() => { const s = cloneResp(); const e = s.views[0].edges[0]; [e.from, e.to] = [e.to, e.from]; return s; })(), /identical normalized edge semantics across variants/],
      ['changed edge label rejected', (() => { const s = cloneResp(); s.views[0].edges[0].label = '不同标签'; return s; })(), /identical normalized edge semantics across variants/],
      ['changed edge tone rejected', (() => { const s = cloneResp(); s.views[0].edges[0].tone = 'green'; return s; })(), /identical normalized edge semantics across variants/],
      ['changed edge certainty rejected', (() => { const s = cloneResp(); s.views[0].edges[0].certainty = 'unverified'; return s; })(), /identical normalized edge semantics across variants/],
      ['mismatched node IDs across variants rejected', (() => { const s = cloneResp(); s.views[0].nodes.pop(); s.views[0].edges.pop(); return s; })(), /identical node sets across variants/],
      ['missing minWidth 0 fallback rejected', (() => { const s = cloneResp(); s.views[0].minWidth = 360; return s; })(), /requires a fallback variant with minWidth: 0/],
      ['positive minWidth < 320 rejected', (() => { const s = cloneResp(); s.views[1].minWidth = 200; return s; })(), /positive responsive minWidth must be >= 320/],
      ['duplicate minWidth rejected', (() => { const s = cloneResp(); s.views[2].minWidth = 680; return s; })(), /Duplicate responsive minWidth/],
      ['single view with responsive rejected', (() => { const s = cloneResp(); s.views = [s.views[0]]; return s; })(), /Responsive layoutMode requires views array with 2 to 3 breakpoint variants/],
      ['invalid layoutMode rejected', (() => { const s = cloneResp(); s.layoutMode = 'auto'; return s; })(), /Spec layoutMode must be "tabs" or "responsive"/],
    ];
    const negRenderResults = negRespRenderCases.map(([label, sp, expectedPattern]) => {
      try {
        renderFlowDiagram(sp);
        return { label, threw: false, matched: false };
      } catch (e) {
        return { label, threw: true, matched: expectedPattern.test(e.message), msg: e.message };
      }
    });

    // Negative check-time rejections: rogue tab button & breakpoint gap
    const respHtmlRaw = readFileSync(respHtmlPath, 'utf8');
    const rogueTabPath = join(workRoot, 't11-rogue-tab.html');
    writeFileSync(rogueTabPath, respHtmlRaw.replace('</header>', '<button class="tab-btn" role="tab">Rogue</button></header>'), 'utf8');
    const gapBpPath = join(workRoot, 't11-gap-bp.html');
    writeFileSync(gapBpPath, respHtmlRaw.replace('data-layout-next-min-width="680"', 'data-layout-next-min-width="600"'), 'utf8');
    const rRogueTab = await verifyFlowGeometry(rogueTabPath);
    const rGapBp = await verifyFlowGeometry(gapBpPath);
    const rogueCaught = rRogueTab.status === 'FAIL' && (rRogueTab.violations ?? []).some(v => v.check === 'unexpected-responsive-tabs');
    const gapCaught = rGapBp.status === 'FAIL' && (rGapBp.violations ?? []).some(v => v.check === 'responsive-breakpoints');

    const respNarrowOk = rRespCheck.json?.narrowCheck?.length === 1
      && rRespCheck.json.narrowCheck[0].minReadableWidth === 270
      && rRespCheck.json.narrowCheck[0].svgWidth >= 270
      && Math.abs(rRespCheck.json.narrowCheck[0].svgWidth - rRespCheck.json.narrowCheck[0].stageClientW) <= 1.5
      && rRespCheck.json.narrowCheck[0].shouldScroll === false
      && rRespCheck.json.narrowCheck[0].hintVisible === false
      && (rAdj.narrowCheck ?? []).some(n => n.label === 'responsive-standalone-319px' && n.panelId === 'view-narrow')
      && (rAdj.narrowCheck ?? []).some(n => n.label === 'responsive-standalone-390px' && n.panelId === 'view-wide' && n.shouldScroll === true)
      && (rAdj.embeddedCheck ?? []).some(st => st.label.startsWith('responsive-iframe-390px-') && st.activePanels?.[0] === 'view-wide' && st.narrow?.shouldScroll === true && st.violations === 0);

    record(
      'T11: Same-content responsive flow (6-node/5-edge 1440/768/390px, #view-* priority, no-JS cold nav, adjacent [0,320,321] exact-390px, flow.md §3.3 & 18 matched negative rejections)',
      rRespRender.status === 0 && rRespRender.json?.layoutMode === 'responsive'
        && rRespCheck.status === 0 && rRespCheck.json?.status === 'PASS' && rRespCheck.json?.observedViews === 3
        && respNarrowOk
        && hashPriorityOk && rAdj.status === 'PASS' && respDocCheck.status === 'PASS'
        && negRenderResults.every(x => x.threw && x.matched) && rogueCaught && gapCaught,
      {
        rRespRender: rRespRender.json,
        rRespCheck: { status: rRespCheck.status, recStatus: rRespCheck.json?.status, narrow: rRespCheck.json?.narrowCheck, violations: rRespCheck.json?.violations },
        respNarrowOk,
        hashPriorityOk,
        hashProbe,
        rAdj: { status: rAdj.status, narrow: rAdj.narrowCheck, embedded: rAdj.embeddedCheck, violations: rAdj.violations },
        respDocCheck: { status: respDocCheck.status, violations: respDocCheck.violations },
        negRenderFailed: negRenderResults.filter(x => !x.threw || !x.matched),
        rogueCaught,
        gapCaught,
      },
    );
  });

  // === T12: 390px narrow-viewport readability, local scroll, 3-state popover sync, minor-overflow PASS, 2400px threshold & No-JS @container boundaries ===
  cases.add("T12", async (results, workRoot) => {
    const record = resultRecorder(results);
    const wide1320Spec = {
      diagramId: 't12-wide-1320',
      title: '宽幅流程图 390px 可读与局部横滚验证',
      subtitle: '1320px 宽画布在 390px 保持清晰字号、可横向滚动且浮窗随动/滚离必关',
      views: [{
        id: 'main',
        tabLabel: '主链',
        width: 1320,
        height: 320,
        nodes: [
          { id: 'n1', title: '请求入口', code: 'ingress()', summary: '验签与限流', tone: 'blue', shape: 'double', x: 44, y: 64, w: 220, h: 88, citations: [{ label: '入口文档', href: 'https://example.com/n1' }] },
          { id: 'n2', title: '策略判定', code: 'decide()', tone: 'amber', shape: 'diamond', x: 380, y: 64, w: 170, h: 88, citations: [{ label: '策略文档', href: 'https://example.com/n2' }] },
          { id: 'n3', title: '异步调度', code: 'dispatch()', summary: '派发执行队列', tone: 'purple', shape: 'card', x: 676, y: 64, w: 220, h: 88, citations: [{ label: '调度文档', href: 'https://example.com/n3' }] },
          { id: 'n4', title: '结果归档', code: 'archive()', summary: '持久化并回执', tone: 'green', shape: 'card', x: 1036, y: 64, w: 220, h: 88, citations: [{ label: '归档文档', href: 'https://example.com/n4' }] },
          { id: 'n5', title: '拒绝审计', code: 'reject()', summary: '记录阻断明细', tone: 'red', shape: 'card', x: 355, y: 204, w: 220, h: 84, citations: [{ label: '审计文档', href: 'https://example.com/n5' }] },
        ],
        edges: [
          { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[268, 108], [380, 108]], label: '核验', labelPos: [324, 108] },
          { id: 'e2', from: 'n2', to: 'n3', tone: 'purple', points: [[550, 108], [676, 108]], label: '放行', labelPos: [613, 108] },
          { id: 'e3', from: 'n3', to: 'n4', tone: 'green', points: [[896, 108], [1036, 108]], label: '完成', labelPos: [966, 108] },
          { id: 'e4', from: 'n2', to: 'n5', tone: 'red', points: [[465, 152], [465, 204]], label: '拦截', labelPos: [465, 178] },
        ],
      }],
    };
    const wide1320Html = renderFlowDiagram(wide1320Spec);
    const wide1320Path = join(workRoot, 't12-wide-1320.html');
    writeFileSync(wide1320Path, wide1320Html, 'utf8');

    // (a) Old squished baseline (strip --svg-min-w) -> MUST FAIL narrow-svg-font-too-small
    const squishedHtml = wide1320Html
      .replace(/ data-min-readable-width="\d+"/, '')
      .replace(/ style="--svg-min-w: ?\d+px"/, '');
    const squishedMutated = squishedHtml !== wide1320Html;
    const squishedPath = join(workRoot, 't12-squished.html');
    writeFileSync(squishedPath, squishedHtml, 'utf8');

    // (b) New 1320px PASS + desktop 1024px zero-horizontal-scroll check
    const rWide1320 = await verifyFlowGeometry(wide1320Path);
    const rSquished = await verifyFlowGeometry(squishedPath);
    const desktop1024 = await evalInBrowser(wide1320Path, null, {
      viewport: { width: 1024, height: 800 },
      run: async (session, sessionId) => await session.eval(`(async () => {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const st = document.querySelector('.svg-stage');
        const hint = document.querySelector('.stage-scroll-hint');
        return {
          stageScrollW: st.scrollWidth,
          stageClientW: st.clientWidth,
          hintDisplay: getComputedStyle(hint).display,
          rootOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      })()`, sessionId, 10000),
    });
    const wide1320Ok = rWide1320.status === 'PASS'
      && rWide1320.narrowCheck?.length === 1
      && rWide1320.narrowCheck[0].activationPath === 'touch-tap'
      && rWide1320.narrowCheck[0].shouldScroll === true
      && rWide1320.narrowCheck[0].minAllFontPx >= 7.2
      && (rWide1320.embeddedCheck ?? []).some(st => st.label.startsWith('tabs-iframe-390px-') && st.narrow?.shouldScroll === true && st.violations === 0)
      && desktop1024 && desktop1024.stageScrollW <= desktop1024.stageClientW + 1 && desktop1024.hintDisplay === 'none' && !desktop1024.rootOverflow;
    const squishedCaught = squishedMutated && rSquished.status === 'FAIL'
      && (rSquished.violations ?? []).some(v => v.check === 'narrow-svg-font-too-small');

    // (c) Minor-overflow PASS fixture (width=502 -> minReadableWidth=356 inside 350px stage -> 6px overflow, rightmost node visible at both ends)
    const minorOverflowSpec = {
      diagramId: 't12-minor-overflow',
      title: '轻微溢出不误拒正例',
      views: [{
        id: 'main', tabLabel: 'Main', width: 502, height: 260,
        nodes: [
          { id: 'a', title: '左侧节点', code: 'left()', tone: 'blue', x: 24, y: 76, w: 180, h: 88, citations: [{ label: '左文档', href: 'https://example.com/l' }] },
          { id: 'b', title: '右侧节点', code: 'right()', tone: 'green', x: 298, y: 76, w: 180, h: 88, citations: [{ label: '右文档', href: 'https://example.com/r' }] },
        ],
        edges: [{ id: 'e1', from: 'a', to: 'b', tone: 'blue', points: [[204, 120], [298, 120]], label: '传递', labelPos: [251, 120] }],
      }],
    };
    const minorOverflowPath = join(workRoot, 't12-minor-overflow.html');
    writeFileSync(minorOverflowPath, renderFlowDiagram(minorOverflowSpec), 'utf8');
    const rMinorOverflow = await verifyFlowGeometry(minorOverflowPath);
    const minorOverflowOk = rMinorOverflow.status === 'PASS'
      && rMinorOverflow.narrowCheck?.[0]?.shouldScroll === true
      && rMinorOverflow.narrowCheck?.[0]?.activationPath === 'touch-tap';

    // (e) 2400px threshold-crossing control at 390px: full-width (350px) fits minReadableWidth=344 without hint (~2355px <= 2400px);
    // with 15px gutter (335px < 344px) stale hint + h-scrollbar would cross 2400px -> verify full-width recomputation settles <= 2400px & sbW===0
    const thresholdSpec = {
      diagramId: 't12-2400-threshold',
      title: '390px 跨 2400px 阈值满宽重算对照',
      views: [{
        id: 'main', tabLabel: 'Main', width: 485, height: 3000,
        nodes: [
          { id: 'n1', title: 'Top', tone: 'blue', x: 40, y: 40, w: 180, h: 88 },
          { id: 'n2', title: 'Bottom', tone: 'green', x: 245, y: 2860, w: 180, h: 88 },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[130, 128], [130, 1500], [335, 1500], [335, 2860]], label: '长链', labelPos: [232, 1500] }],
      }],
    };
    const thresholdHtml = renderFlowDiagram(thresholdSpec);
    const thresholdPath = join(workRoot, 't12-2400-threshold.html');
    writeFileSync(thresholdPath, thresholdHtml, 'utf8');
    const rThreshold = await verifyFlowGeometry(thresholdPath);
    const threshold390 = (rThreshold.embeddedCheck ?? []).find(st => st.label === 'tabs-iframe-390px-v0-step0');
    const thresholdNoRecomputeHtml = thresholdHtml.replace(
      'try {\n          syncStageScrollState();\n          h = Math.ceil(shell.getBoundingClientRect().height);',
      'try {\n          h = Math.ceil(shell.getBoundingClientRect().height);',
    );
    const thresholdNoRecomputeMutated = thresholdNoRecomputeHtml !== thresholdHtml;
    const thresholdNoRecomputePath = join(workRoot, 't12-2400-threshold-no-recompute.html');
    writeFileSync(thresholdNoRecomputePath, thresholdNoRecomputeHtml, 'utf8');
    const probeCold390Host = async (diagramPath, tag) => {
      const hostPath = join(workRoot, `t12-cold390-${tag}.html`);
      writeFileSync(
        hostPath,
        `<!doctype html><html><body style="margin:0;padding:8px;"><script>window.__lastH=0;window.addEventListener('message',function(e){if(e.data&&e.data.type==='rpr-diagram-resize'){window.__lastH=Math.ceil(e.data.height);document.getElementById('f-cold').style.height=Math.max(260,Math.min(2400,window.__lastH))+'px';}});</script><iframe id="f-cold" src="${pathToFileURL(diagramPath).href}" style="width:390px;height:420px;border:0;display:block"></iframe></body></html>`,
        'utf8',
      );
      return await evalInBrowser(hostPath, null, {
        viewport: { width: 500, height: 800 },
        run: async (session, sessionId) => await session.eval(`(async () => {
          await new Promise(r => setTimeout(r, 360));
          const fr = document.getElementById('f-cold');
          const d = fr?.contentDocument;
          const w = fr?.contentWindow;
          if (!d || !w) return { error: 'iframe-inaccessible' };
          await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
          const root = d.documentElement;
          const st = d.querySelector('.svg-stage');
          const hint = d.querySelector('.stage-scroll-hint');
          return {
            reportedHeight: window.__lastH,
            iframeH: Math.round(fr.getBoundingClientRect().height),
            sbW: w.innerWidth - root.clientWidth,
            stageClientW: st.clientWidth,
            stageScrollW: st.scrollWidth,
            hintDisplay: w.getComputedStyle(hint).display,
          };
        })()`, sessionId, 10000),
      });
    };
    const coldThresholdPos = await probeCold390Host(thresholdPath, 'pos');
    const coldThresholdNeg = await probeCold390Host(thresholdNoRecomputePath, 'neg');
    const thresholdOk = rThreshold.status === 'PASS'
      && Boolean(threshold390)
      && threshold390.naturalFullWidthHeight <= 2400
      && threshold390.naturalFullWidthHeight >= 2280
      && (threshold390.sbW ?? 99) <= 1
      && threshold390.narrow?.hintVisible === false
      && threshold390.violations === 0
      && coldThresholdPos && coldThresholdPos.reportedHeight <= 2400 && coldThresholdPos.reportedHeight >= 2280
      && coldThresholdPos.iframeH <= 2400 && coldThresholdPos.sbW <= 1 && coldThresholdPos.hintDisplay === 'none'
      && thresholdNoRecomputeMutated
      && coldThresholdNeg && coldThresholdNeg.reportedHeight > 2400
      && Math.abs(coldThresholdNeg.iframeH - 2400) <= 1 && coldThresholdNeg.sbW >= 12 && coldThresholdNeg.hintDisplay === 'flex';

    // (f) Wide + tall (1280 x 3600) in the SAME 2400px-clamped 390px iframe: BOTH local horizontal scroll AND vertical scroll to bottom work simultaneously,
    // plus vertical-scroll Escape visible-focus restoration AND short-iframe (280px) capped scrollable popover check
    const wideTallSpec = {
      diagramId: 't12-wide-tall-390',
      title: '宽且高图 390px 截顶同框横纵双滚联测',
      views: [{
        id: 'main', tabLabel: 'Main', width: 1280, height: 3600,
        nodes: [
          {
            id: 'n1',
            title: '左上入口',
            code: 'start()',
            tone: 'blue',
            x: 48,
            y: 60,
            w: 220,
            h: 88,
            popover: {
              body: '该入口节点承载高并发请求接入、签名核验、租户配额校验、灰度路由分流与幂等键去重，并在超长浮窗状态下验证短视口 iframe 内部限高与纵向滚动条可用性。首段检查请求头与时间戳漂移，次段执行令牌桶限流与熔断降级判定，第三段写入链路追踪上下文并构造标准异步任务载荷，第四段校验下游队列水位并在拥塞时返回显式重试窗口，确保在 280px 短框内真实触及 max-height 限制而非短文本绕过。',
            },
            citations: [
              { label: '入口契约文档', href: 'https://example.com/s1' },
              { label: '签名与幂等设计', href: 'https://example.com/s2' },
              { label: '限流熔断策略', href: 'https://example.com/s3' },
              { label: '链路追踪规范', href: 'https://example.com/s4' },
            ],
          },
          { id: 'n2', title: '右下归档', code: 'end()', tone: 'green', x: 1000, y: 3440, w: 220, h: 88, citations: [{ label: '归档', href: 'https://example.com/e' }] },
        ],
        edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[268, 104], [640, 104], [640, 3484], [1000, 3484]], label: '主链', labelPos: [640, 1800] }],
      }],
    };
    const wideTallPath = join(workRoot, 't12-wide-tall.html');
    writeFileSync(wideTallPath, renderFlowDiagram(wideTallSpec), 'utf8');
    const rWideTall = await verifyFlowGeometry(wideTallPath);
    const wideTall390 = (rWideTall.embeddedCheck ?? []).find(st => st.label === 'tabs-iframe-390px-v0-step0');
    const wideTallOk = rWideTall.status === 'PASS'
      && Boolean(wideTall390)
      && wideTall390.overcapBranch === 'scrollable'
      && Math.abs(wideTall390.clientH - 2400) <= 1
      && wideTall390.reachedBottom === true
      && wideTall390.narrow?.shouldScroll === true
      && wideTall390.violations === 0;

    // Vertical-scroll off-screen Escape focus restoration on unmodified wideTallPath
    const vertScrollEsc = await evalInBrowser(wideTallPath, null, {
      viewport: { width: 390, height: 844 },
      run: async (session, sessionId) => {
        const before = await session.eval(`(async () => {
          const node = document.querySelector('.node[data-node-id="n1"]');
          node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const pop = document.getElementById('node-popover');
          const link = pop.querySelector('a.pop-source-link');
          if (!pop || pop.hidden || !link) return { error: 'missing-open-link' };
          link.focus();
          window.scrollTo(0, 850);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const nr = node.getBoundingClientRect();
          return {
            focusInPop: pop.contains(document.activeElement),
            beforeBottom: Math.round(nr.bottom),
            scrollY: Math.round(window.scrollY),
          };
        })()`, sessionId, 10000);
        await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
        const after = await session.eval(`(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const node = document.querySelector('.node[data-node-id="n1"]');
          const pop = document.getElementById('node-popover');
          const nr = node.getBoundingClientRect();
          const vw = document.documentElement.clientWidth || window.innerWidth;
          const vh = document.documentElement.clientHeight || window.innerHeight;
          return {
            hidden: pop.hidden,
            expanded: node.getAttribute('aria-expanded'),
            activeIsAnchor: document.activeElement === node,
            afterRect: { l: Math.round(nr.left), t: Math.round(nr.top), r: Math.round(nr.right), b: Math.round(nr.bottom) },
            inViewport2D: nr.top >= 0 && nr.bottom <= vh && nr.left >= 0 && nr.right <= vw,
          };
        })()`, sessionId, 10000);
        return { before, after };
      },
    });
    const vertScrollEscOk = Boolean(vertScrollEsc?.before?.focusInPop)
      && (vertScrollEsc?.before?.beforeBottom ?? 1) < 0
      && vertScrollEsc?.after?.hidden === true
      && vertScrollEsc?.after?.expanded === 'false'
      && vertScrollEsc?.after?.activeIsAnchor === true
      && vertScrollEsc?.after?.inViewport2D === true;

    // Short-iframe (280px height) & vertical-gutter client-area capped scrollable popover check
    const shortIframeHostPath = join(workRoot, 't12-short-iframe-host.html');
    writeFileSync(shortIframeHostPath, `<!doctype html><html><body style="margin:0;padding:8px;"><iframe id="f-short" src="${pathToFileURL(wideTallPath).href}" style="width:390px;height:280px;border:0;display:block"></iframe></body></html>`, 'utf8');
    const shortIframePop = await evalInBrowser(shortIframeHostPath, null, {
      viewport: { width: 500, height: 400 },
      run: async (session, sessionId) => await session.eval(`(async () => {
        await new Promise(r => setTimeout(r, 180));
        const fr = document.getElementById('f-short');
        const d = fr.contentDocument;
        const w = fr.contentWindow;
        const root = d.documentElement;
        const node = d.querySelector('.node[data-node-id="n1"]');
        node.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
        const pop = d.getElementById('node-popover');
        const pr = pop.getBoundingClientRect();
        const scrollH = pop.scrollHeight;
        const clientH = pop.clientHeight;
        pop.scrollTop = scrollH;
        const scrolledTop = pop.scrollTop;
        const linkCount = pop.querySelectorAll('a.pop-source-link').length;
        return {
          opened: !pop.hidden,
          hasVerticalGutter: (w.innerWidth - root.clientWidth) > 0,
          clientW: root.clientWidth,
          clientH: root.clientHeight,
          popScrollH: scrollH,
          popClientH: clientH,
          scrolledTop,
          linkCount,
          popRect: { l: pr.left, t: pr.top, r: pr.right, b: pr.bottom },
          cappedAndScrollable: scrollH > clientH + 20 && clientH <= 260 && scrolledTop > 0 && linkCount >= 4,
          fitsClient: !pop.hidden && pr.left >= -1 && pr.top >= -1 && pr.right <= root.clientWidth + 1 && pr.bottom <= root.clientHeight + 1,
        };
      })()`, sessionId, 10000),
    });

    // (g) No-JS @container exact boundary (min/min-1 hidden, min-2 visible) AND viewport=min+40 with 15px vertical scrollbar gutter (stage=min-15 -> visible!)
    const noJsShortSpec = {
      diagramId: 't12-nojs-short',
      title: 'No-JS 容器查询边界（无纵槽）',
      views: [{
        id: 'main', tabLabel: 'Main', width: 480, height: 240,
        nodes: [
          { id: 'a', title: 'A', tone: 'blue', x: 40, y: 70, w: 160, h: 88 },
          { id: 'b', title: 'B', tone: 'green', x: 280, y: 70, w: 160, h: 88 },
        ],
        edges: [{ id: 'e1', from: 'a', to: 'b', tone: 'blue', points: [[200, 114], [280, 114]], label: '边', labelPos: [240, 114] }],
      }],
    };
    const noJsTallSpec = {
      diagramId: 't12-nojs-tall',
      title: 'No-JS 容器查询边界（有纵槽）',
      views: [{
        id: 'main', tabLabel: 'Main', width: 480, height: 1800,
        nodes: [
          { id: 'a', title: 'A', tone: 'blue', x: 40, y: 40, w: 160, h: 88 },
          { id: 'b', title: 'B', tone: 'green', x: 280, y: 1660, w: 160, h: 88 },
        ],
        edges: [{ id: 'e1', from: 'a', to: 'b', tone: 'blue', points: [[120, 128], [120, 900], [360, 900], [360, 1660]], label: '边', labelPos: [240, 900] }],
      }],
    };
    const noJsShortPath = join(workRoot, 't12-nojs-short.html');
    const noJsTallPath = join(workRoot, 't12-nojs-tall.html');
    writeFileSync(noJsShortPath, renderFlowDiagram(noJsShortSpec), 'utf8');
    writeFileSync(noJsTallPath, renderFlowDiagram(noJsTallSpec), 'utf8');
    // minReadableWidth for width=480 with pill (11px) is 341px; shell horizontal padding = 40px -> exact equality viewport = 381px
    const noJsBoundaryShort = await evalInBrowser(noJsShortPath, null, {
      viewport: { width: 381, height: 960 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId, 10000);
      },
      run: async (session, sessionId) => {
        const probeW = async vw => {
          await session.send('Emulation.setDeviceMetricsOverride', { width: vw, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          return await session.eval(`(() => {
            void document.body.offsetWidth;
            const hint = document.querySelector('.stage-scroll-hint');
            const st = document.querySelector('.svg-stage');
            return {
              hasJs: document.documentElement.hasAttribute('data-js'),
              stageClientW: st.clientWidth,
              stageScrollW: st.scrollWidth,
              hintDisplay: getComputedStyle(hint).display,
            };
          })()`, sessionId, 5000);
        };
        return { at381: await probeW(381), at380: await probeW(380), at379: await probeW(379) };
      },
    });
    const noJsTallHostPath = join(workRoot, 't12-nojs-tall-host.html');
    writeFileSync(noJsTallHostPath, `<!doctype html><html><body style="margin:0;padding:0;"><iframe id="f-nojs-tall" src="${pathToFileURL(noJsTallPath).href}" style="width:381px;height:600px;border:0;display:block"></iframe></body></html>`, 'utf8');
    const noJsBoundaryTall = await evalInBrowser(noJsTallHostPath, null, {
      viewport: { width: 500, height: 700 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId, 10000);
      },
      run: async (session, sessionId) => await session.eval(`(() => {
        const fr = document.getElementById('f-nojs-tall');
        const d = fr?.contentDocument;
        const w = fr?.contentWindow;
        if (!d || !w) return { error: 'iframe-inaccessible' };
        void d.body.offsetWidth;
        const hint = d.querySelector('.stage-scroll-hint');
        const st = d.querySelector('.svg-stage');
        return {
          hasJs: d.documentElement.hasAttribute('data-js'),
          gutter: w.innerWidth - d.documentElement.clientWidth,
          stageClientW: st.clientWidth,
          stageScrollW: st.scrollWidth,
          hintDisplay: w.getComputedStyle(hint).display,
        };
      })()`, sessionId, 5000),
    });
    const noJsContainerOk = !noJsBoundaryShort?.at381?.hasJs
      && noJsBoundaryShort?.at381?.hintDisplay === 'none'
      && noJsBoundaryShort?.at380?.hintDisplay === 'none'
      && noJsBoundaryShort?.at379?.hintDisplay === 'flex'
      && !noJsBoundaryTall?.hasJs
      && noJsBoundaryTall?.gutter >= 12
      && noJsBoundaryTall?.stageClientW <= 339
      && noJsBoundaryTall?.hintDisplay === 'flex';

    // (h) Anti-false-green negative rejections
    // h1: remove .svg-stage scroll listener (popover already fits inside 390px!) -> MUST FAIL narrow-popover-scroll-sync
    const noStageListenerHtml = wide1320Html.replace(
      "stage.addEventListener('scroll', () => {",
      "stage.addEventListener('__disabled_scroll', () => {",
    );
    const noStageListenerMutated = noStageListenerHtml !== wide1320Html;
    const noStageListenerPath = join(workRoot, 't12-no-stage-listener.html');
    writeFileSync(noStageListenerPath, noStageListenerHtml, 'utf8');

    // h2: overflow-x: hidden on .svg-stage -> MUST FAIL narrow-stage-not-scrollable & narrow-stage-unscrollable
    const hiddenOverflowHtml = wide1320Html.replace('.svg-stage { width: 100%; overflow-x: auto;', '.svg-stage { width: 100%; overflow-x: hidden;');
    const hiddenOverflowMutated = hiddenOverflowHtml !== wide1320Html;
    const hiddenOverflowPath = join(workRoot, 't12-hidden-overflow.html');
    writeFileSync(hiddenOverflowPath, hiddenOverflowHtml, 'utf8');

    // h3: hide .stage-scroll-hint -> MUST FAIL narrow-scroll-hint-missing
    const hiddenHintPath = join(workRoot, 't12-hidden-hint.html');
    writeFileSync(hiddenHintPath, wide1320Html.replace('</style>', '.stage-scroll-hint { display: none !important; }\n  </style>'), 'utf8');

    // h4: iframe-only font/width degradation (standalone 390px still PASSES!) -> MUST FAIL in embedded 390px check
    const iframeOnlyBadHtml = wide1320Html.replace(
      'reportHeightNow();',
      "document.querySelectorAll('.arch-svg').forEach(s => { s.style.minWidth = '0px'; }); reportHeightNow();",
    );
    const iframeOnlyBadMutated = iframeOnlyBadHtml !== wide1320Html;
    const iframeOnlyBadPath = join(workRoot, 't12-iframe-only-bad.html');
    writeFileSync(iframeOnlyBadPath, iframeOnlyBadHtml, 'utf8');

    // h5: <=390px zero-font card titles (diamond title remains ~9.2px) -> MUST FAIL narrow-svg-font-too-small in BOTH standalone & embedded 390px
    const zeroFont390Html = wide1320Html.replace(
      '</style>',
      '@media (max-width: 390px) { .card-title { font-size: 0px !important; } }\n  </style>',
    );
    const zeroFont390Mutated = zeroFont390Html !== wide1320Html;
    const zeroFont390Path = join(workRoot, 't12-zero-font-390.html');
    writeFileSync(zeroFont390Path, zeroFont390Html, 'utf8');

    // h6: remove prev.focus() from closePopover -> MUST FAIL narrow-popover-scroll-sync (activeElement falls back to BODY)
    const noRestoreFocusHtml = wide1320Html.replace('prev.focus({ preventScroll: true });', '/* focus restoration removed */');
    const noRestoreFocusMutated = noRestoreFocusHtml !== wide1320Html;
    const noRestoreFocusPath = join(workRoot, 't12-no-restore-focus.html');
    writeFileSync(noRestoreFocusPath, noRestoreFocusHtml, 'utf8');

    const rNoStageListener = await verifyFlowGeometry(noStageListenerPath);
    const rHiddenOverflow = await verifyFlowGeometry(hiddenOverflowPath);
    const rHiddenHint = await verifyFlowGeometry(hiddenHintPath);
    const rIframeOnlyBad = await verifyFlowGeometry(iframeOnlyBadPath);
    const rZeroFont390 = await verifyFlowGeometry(zeroFont390Path);
    const rNoRestoreFocus = await verifyFlowGeometry(noRestoreFocusPath);

    const noStageListenerCaught = noStageListenerMutated && rNoStageListener.status === 'FAIL'
      && (rNoStageListener.violations ?? []).some(v => v.check === 'narrow-popover-scroll-sync');
    const hiddenOverflowCaught = hiddenOverflowMutated && rHiddenOverflow.status === 'FAIL'
      && (rHiddenOverflow.violations ?? []).some(v => v.check === 'narrow-stage-not-scrollable')
      && (rHiddenOverflow.violations ?? []).some(v => v.check === 'narrow-stage-unscrollable');
    const hiddenHintCaught = rHiddenHint.status === 'FAIL'
      && (rHiddenHint.violations ?? []).some(v => v.check === 'narrow-scroll-hint-missing');
    const iframeOnlyBadCaught = iframeOnlyBadMutated && rIframeOnlyBad.status === 'FAIL'
      && (rIframeOnlyBad.narrowCheck ?? []).every(n => n.violations === 0)
      && (rIframeOnlyBad.violations ?? []).some(v => v.check === 'narrow-svg-font-too-small' && String(v.detail).includes('tabs-iframe-390px-'));
    const zeroFont390Caught = zeroFont390Mutated && rZeroFont390.status === 'FAIL'
      && rZeroFont390.narrowCheck?.[0]?.minTitleFontPx === 0
      && rZeroFont390.narrowCheck?.[0]?.minAllFontPx === 0
      && (rZeroFont390.violations ?? []).some(v => v.check === 'narrow-svg-font-too-small' && String(v.detail).includes('tabs-standalone-390px-'))
      && (rZeroFont390.violations ?? []).some(v => v.check === 'narrow-svg-font-too-small' && String(v.detail).includes('tabs-iframe-390px-'));
    const noRestoreFocusCaught = noRestoreFocusMutated && rNoRestoreFocus.status === 'FAIL'
      && (rNoRestoreFocus.violations ?? []).some(v => v.check === 'narrow-popover-scroll-sync');

    record(
      'T12: 390px wide-flow readability & scroll (squished FAIL vs 1320px PASS + 3-state touch-tap popover, minor-overflow PASS, cold-open 2400px threshold pos/neg, wide+tall dual-scroll + vert-scroll Escape, short-iframe capped scroll popover, No-JS @container gutter & 6 anti-false-green negatives)',
      wide1320Ok && squishedCaught && minorOverflowOk && thresholdOk && wideTallOk && vertScrollEscOk
        && Boolean(shortIframePop?.fitsClient) && Boolean(shortIframePop?.cappedAndScrollable) && noJsContainerOk
        && noStageListenerCaught && hiddenOverflowCaught && hiddenHintCaught && iframeOnlyBadCaught
        && zeroFont390Caught && noRestoreFocusCaught,
      {
        wide1320: { status: rWide1320.status, narrow: rWide1320.narrowCheck, desktop1024, violations: rWide1320.violations },
        squishedCaught,
        minorOverflow: { status: rMinorOverflow.status, narrow: rMinorOverflow.narrowCheck, violations: rMinorOverflow.violations },
        threshold390,
        coldThresholdPos,
        coldThresholdNeg,
        wideTall390,
        vertScrollEsc,
        shortIframePop,
        noJsBoundaryShort,
        noJsBoundaryTall,
        negatives: {
          noStageListenerCaught,
          hiddenOverflowCaught,
          hiddenHintCaught,
          iframeOnlyBadCaught,
          zeroFont390Caught,
          noRestoreFocusCaught,
          noStageListenerViolations: rNoStageListener.violations,
          hiddenOverflowViolations: rHiddenOverflow.violations,
          hiddenHintViolations: rHiddenHint.violations,
          iframeOnlyBadViolations: rIframeOnlyBad.violations,
          zeroFont390Violations: rZeroFont390.violations,
          noRestoreFocusViolations: rNoRestoreFocus.violations,
        },
      },
    );
  }, { cost: 175 });

  // === T13: Lifecycle State-Guard & Orthogonal-Axis Positive/Negative Verification Matrix ===
  let lcHtmlText;
  let t13Positive;
  const t13Negatives = new Map();
  // Verified-mutation browser negative suite (every mutation MUST explicitly verify surgical match!)
  const runLifecycleNeg = async (workRoot, label, mutateFn, expectedCheck, expectedExit = 1) => {
    const resMut = mutateFn(lcHtmlText);
    const htmlMut = typeof resMut === 'string' ? resMut : resMut.html;
    const explicitMatched = typeof resMut === 'string' ? true : Boolean(resMut.matched);
    const mutated = explicitMatched && htmlMut !== lcHtmlText;
    const negPath = join(workRoot, `lc-neg-${label}.html`);
    writeFileSync(negPath, htmlMut, 'utf8');
    const cliSample = label === 'obs-double-ring' || label === 'missing-meta-unverified';
    const r = cliSample
      ? await runNodeAsync(cliScript, ['check', 'lifecycle', negPath])
      : checkReceipt(await verifyLifecycleDiagram(negPath));
    const hitExpected = expectedCheck
      ? (r.json?.violations ?? []).some(v => v.check === expectedCheck)
      : (r.json?.status === 'UNVERIFIED');
    return { label, mutated, status: r.status, reason: r.json?.reason,
      checks: (r.json?.violations ?? []).map(v => v.check), violations: r.json?.violations,
      ok: mutated && r.status === expectedExit && hitExpected };
  };

  const lcNegSpecs = [
    // (f1) observation gets double ring -> terminal-role-mismatch
    ['obs-double-ring', h => h.replace(
      /(data-node-id="degraded" data-state-role="observation"[^>]*>\s*<defs><clipPath[^>]*><rect[^>]*\/><\/clipPath><\/defs>)/,
      '$1\n  <rect class="node-double-ring" x="86" y="426" width="218" height="100" rx="15" ry="15"/>',
    ), 'terminal-role-mismatch', 1],

    // (f2) terminal loses double ring -> terminal-role-mismatch
    ['term-no-ring', h => h.replace(
      /<rect class="node-double-ring"[^>]*\/>\r?\n?/,
      '',
    ), 'terminal-role-mismatch', 1],

    // (f3) state card title collides with role-badge-bg -> title-badge-overlap
    ['title-badge-overlap', h => {
      const target = '<text class="card-title" x="104" y="456">降级观测 Degraded</text>';
      return {
        html: h.replace(target, '<text class="card-title" x="104" y="456">降级观测状态标题碰撞徽标演示</text>'),
        matched: h.includes(target),
      };
    }, 'title-badge-overlap', 1],

    // (g1) self-loop pill pushed exact 29.0u away (d_edge=29u > 28u) -> self-loop-label-occlusion
    ['pill-29u-far', h => {
      const pillRegex = /(<g class="edge-label-group[^"]*"[^>]*data-edge-id="loop_top"[\s\S]*?<rect class="edge-pill" x="[^"]+" y=")([0-9.]+)(")/;
      const m = h.match(pillRegex);
      return {
        html: h.replace(pillRegex, (_, pre, yVal, post) => `${pre}${(parseFloat(yVal) - 19).toFixed(1)}${post}`),
        matched: Boolean(m),
      };
    }, 'self-loop-label-occlusion', 1],

    // (g1b) self-loop pill moved to tight 16u offset (d_edge=5u, net=3.325u < 6u) -> self-loop-label-occlusion
    ['pill-16u-tight', h => {
      const pillRegex = /(<g class="edge-label-group[^"]*"[^>]*data-edge-id="loop_top"[\s\S]*?<rect class="edge-pill" x="[^"]+" y=")([0-9.]+)(")/;
      const m = h.match(pillRegex);
      return {
        html: h.replace(pillRegex, (_, pre, yVal, post) => `${pre}${(parseFloat(yVal) + 5).toFixed(1)}${post}`),
        matched: Boolean(m),
      };
    }, 'self-loop-label-occlusion', 1],

    // (g2) self-loop pill obscures another unrelated edge -> pill-obscures-unrelated-edge
    ['self-loop-pill-obscures-unrelated', h => {
      const pillGroupRe = /(<g class="edge-label-group[^"]*"[^>]*data-edge-id="loop_bottom_unv"[^>]*>[\s\S]*?<rect class="edge-pill" x=")([0-9.]+)(" y=")([0-9.]+)(" width=")([0-9.]+)("[\s\S]*?<text class="edge-pill-text" x=")([0-9.]+)(" y=")([0-9.]+)(")/;
      const m = h.match(pillGroupRe);
      if (!m) return { html: h, matched: false };
      const w = parseFloat(m[6]);
      return {
        html: h.replace(pillGroupRe, (_, a, _x, c, _y, e, _w, g, _tx, i, _ty, k) => `${a}360.0${c}280.0${e}${m[6]}${g}${(360 + w / 2).toFixed(1)}${i}295.0${k}`),
        matched: true,
      };
    }, 'pill-obscures-unrelated-edge', 1],

    // (h1) self-loop ports collapsed onto single point -> endpoint-attachment
    ['loop-single-port', h => h.replace(
      /(<path id="ep-v0-t1" class="edge-track edge-flow" data-path-id="ep-v0-t1" d=")[^"]+(")/,
      '$1M 590 140 L 590 96 L 600 96 L 590 96 L 590 140$2',
    ), 'endpoint-attachment', 1],

    // (h2) verified marker refX shifted -> detached arrowTip
    ['loop-marker-refx-shift', h => h.replace(
      'marker id="arrow-v0-amber" viewBox="0 0 10 10" refX="8.8"',
      'marker id="arrow-v0-amber" viewBox="0 0 10 10" refX="2.0"',
    ), 'endpoint-attachment', 1],

    // (h3) verified marker refY shifted laterally (refY 5 -> 9) -> endpoint-attachment
    ['loop-marker-refy-shift', h => {
      const re = /(<marker id="arrow-v0-amber"[^>]*refY=")5(")/;
      return { html: h.replace(re, '$19$2'), matched: re.test(h) };
    }, 'endpoint-attachment', 1],

    // (h4) verified marker missing internal <path> shape -> endpoint-attachment
    ['loop-marker-missing-shape', h => {
      const re = /(<marker id="arrow-v0-amber"[^>]*>)<path [^>]*\/>(<\/marker>)/;
      return { html: h.replace(re, '$1$2'), matched: re.test(h) };
    }, 'endpoint-attachment', 1],

    // (h5) verified marker replaced with degenerate zero-area unstroked path "M 0 0 L 10 5 Z" -> endpoint-attachment
    ['loop-marker-zero-area', h => {
      const re = /(<marker id="arrow-v0-amber"[^>]*><path d=")[^"]+(" class="marker-amber"\/>)/;
      return { html: h.replace(re, '$1M 0 0 L 10 5 Z$2'), matched: re.test(h) };
    }, 'endpoint-attachment', 1],

    // (h6) verified marker set to opacity="0" -> endpoint-attachment
    ['loop-marker-opacity-zero', h => {
      const re = /(<marker id="arrow-v0-amber")/;
      return { html: h.replace(re, '$1 opacity="0"'), matched: re.test(h) };
    }, 'endpoint-attachment', 1],

    // (h7) verified marker stroke-only with stroke-opacity="0" -> endpoint-attachment
    ['loop-marker-stroke-opacity-zero', h => {
      const re = /(<marker id="arrow-v0-amber"[^>]*>)<path [^>]*class="marker-amber"\/>/;
      return { html: h.replace(re, '$1<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" style="fill:none;stroke:red;stroke-width:2;stroke-opacity:0"/>'), matched: re.test(h) };
    }, 'endpoint-attachment', 1],

    // (i1) global #diagram-source-index duplicate article with identical ID -> completeness
    ['dup-index-article', h => {
      const m = h.match(/<article class="idx-item" data-item-id="tr:t_start"[\s\S]*?<\/article>/);
      return { html: m ? h.replace(m[0], `${m[0]}\n${m[0]}`) : h, matched: Boolean(m) };
    }, 'completeness', 1],

    // (i2) simultaneously delete BOTH trigger pill and matching <article> -> completeness via #lifecycle-meta
    ['remove-trigger-and-article', h => {
      const pillRe = /<g class="edge-label-group[^"]*"[^>]*data-item-id="tr:t_start"[\s\S]*?<\/g>/;
      const artRe = /<article class="idx-item" data-item-id="tr:t_start"[\s\S]*?<\/article>/;
      const m1 = pillRe.test(h);
      const m2 = artRe.test(h);
      return { html: h.replace(pillRe, '').replace(artRe, ''), matched: m1 && m2 };
    }, 'completeness', 1],

    // (i3) inject orphan extra <article> into #diagram-source-index -> completeness
    ['orphan-index-article', h => {
      const marker = '<div class="idx-grid">';
      return {
        html: h.replace(marker, `${marker}\n<article class="idx-item" data-item-id="tr:orphan_ghost"><h3 class="idx-title">Orphan</h3><p class="idx-desc">Ghost</p></article>`),
        matched: h.includes(marker),
      };
    }, 'completeness', 1],

    // (j) link parity tampered inside populateAndShow -> citation-parity
    ['link-parity-mismatch', h => h.replace(
      "a.textContent = labelText;",
      "a.textContent = labelText + ' (tampered)';",
    ), 'citation-parity', 1],

    // (k1) strip BOTH hover-steal-focus guards -> verify BOTH matched!
    ['hover-steal-focus', h => {
      let count = 0;
      const out = h.replaceAll("if (sm.mode === 'pinned' || trigFocus || popFocusWithin) return;", () => {
        count += 1;
        return "if (sm.mode === 'pinned') return;";
      });
      return { html: out, matched: count === 2 };
    }, 'popover-usability', 1],

    // (k2) restore fast sweep cancelling active closeTimer bug -> popover-usability
    ['sweep-strands-old-preview', h => {
      const target = "clearTimeout(sm.hoverTimer);\n          sm.hoverTimer = 0;";
      return { html: h.replace(target, "clearAllTimers();"), matched: h.includes(target) };
    }, 'popover-usability', 1],

    // (k2b) remove 90ms hoverTimer debounce delay so fast sweep flashes open -> popover-usability
    ['sweep-no-hover-timer', h => {
      const target = "}, 90);";
      return { html: h.replace(target, "}, 0);"), matched: h.includes(target) };
    }, 'popover-usability', 1],

    // (k3) strip !trigFocus (+ !liveFocused) from BOTH scheduleClose & closeTimer callback -> popover-usability
    ['close-timer-no-focus-recheck', h => {
      let count = 0;
      const out = h
        .replace("if (sm.mode !== 'preview' || trigHover || trigFocus || popHover || popFocusWithin) return;", () => { count += 1; return "if (sm.mode !== 'preview' || trigHover || popHover || popFocusWithin) return;"; })
        .replace("if (sm.mode === 'preview' && !trigHover && !trigFocus && !popHover && !popFocusWithin && !liveFocused && !liveHovered)", () => { count += 1; return "if (sm.mode === 'preview' && !trigHover && !popHover && !popFocusWithin && !liveHovered)"; });
      return { html: out, matched: count === 2 };
    }, 'popover-usability', 1],

    // (k4) strip pinned refocus retention in focusin -> popover-usability
    ['pinned-refocus-downgrade', h => {
      const re = /if \(sm\.mode === 'pinned' && sm\.activeEl === el\) \{[\s\S]*?return;\s*\}/;
      return { html: h.replace(re, '/* pinned retention removed */'), matched: re.test(h) };
    }, 'popover-usability', 1],

    // (k5) strip ALL suppressedEl guards (pointerenter + focusin, verify BOTH matched!) -> popover-usability
    ['escape-reopen', h => {
      let count = 0;
      const out = h.replaceAll("if (sm.suppressedEl === el) return;", () => {
        count += 1;
        return "/* suppressedEl removed */";
      });
      return { html: out, matched: count === 2 };
    }, 'popover-usability', 1],

    // (k6) strip popover links ONLY under <=420px narrow viewport so desktop passes while 390px catches -> popover-usability
    ['narrow-no-pop-links-390', h => {
      const target = "popSources.replaceChildren(...linkRows);";
      return {
        html: h.replace(target, "popSources.replaceChildren(...(window.innerWidth <= 420 ? [] : linkRows));"),
        matched: h.includes(target),
      };
    }, 'popover-usability', 1],

    // (k7) remove href (leaving tabIndex=0) ONLY under <=420px narrow viewport -> popover-usability
    ['narrow-no-pop-link-href-390', h => {
      const target = "row.append(a, loc);";
      return {
        html: h.replace(target, "if (window.innerWidth <= 420) { a.removeAttribute('href'); a.tabIndex = 0; } row.append(a, loc);")
          .replace("row.append(a);", "if (window.innerWidth <= 420) { a.removeAttribute('href'); a.tabIndex = 0; } row.append(a);"),
        matched: h.includes(target) && h.includes("row.append(a);"),
      };
    }, 'popover-usability', 1],

    // (l1) missing rpr-diagram-ready emission -> embedded-height-sync FAIL
    ['missing-rpr-ready', h => {
      const readyStmt = "window.parent.postMessage({ type: 'rpr-diagram-ready', diagramId }, '*');";
      return { html: h.replace(readyStmt, '/* ready removed */'), matched: h.includes(readyStmt) };
    }, 'embedded-height-sync', 1],

    // (l1b) monotonic non-shrinking height reporter (960 -> 390 -> 960 stays inflated) -> embedded-height-sync FAIL
    ['embedded-no-shrink-960', h => {
      const target = "if (h > 0 && Math.abs(h - lastReportedHeight) >= 1) {";
      return { html: h.replace(target, "if (h > lastReportedHeight) {"), matched: h.includes(target) };
    }, 'embedded-height-sync', 1],

    // (l1c) short diagram falsely reports height: 3000 -> embedded-height-sync FAIL
    ['embedded-fake-tall-height', h => {
      const target = "const h = measureNaturalHeight();";
      return { html: h.replace(target, "const h = 3000;"), matched: h.includes(target) };
    }, 'embedded-height-sync', 1],

    // (l2) missing #lifecycle-meta -> UNVERIFIED exit 2
    ['missing-meta-unverified', h => h.replace(
      /<script id="lifecycle-meta"[^>]*>[\s\S]*?<\/script>/,
      '',
    ), null, 2],
  ];

  // Popover mutations retain the quiet window so an unrelated fast sweep
  // cannot accidentally satisfy their expected popover-usability receipt.
  const t13PopoverNegative = entry => entry[2] === 'popover-usability';

  // Like the sensitive checks in check-batch, the 90 ms popover sweep needs exclusive browser access.
  cases.add("T13/fast-sweep", async (results, workRoot) => {
    const record = resultRecorder(results);
    const makeLifecycleSpec = ({
      diagramId = 'lc-positive',
      citationMode = 'optional',
      layoutMode = 'tabs',
      width = 1320,
      height = 600,
      includeCite = false,
      extraViews = [],
    } = {}) => {
      const cA = { source: GIT_SOURCE, path: 'src/state-machine.ts', start: 10, end: 42 };
      const cB = { source: GIT_SOURCE, path: 'src/guards.ts', start: 5, end: 28 };
      const mainView = {
        id: 'main-axis',
        tabLabel: '主状态与旁路观测',
        title: '任务生命周期与守卫矩阵',
        subtitle: '显式状态角色 · 四向自环 · 旁路观测 zero out-degree 不误绘双圈',
        width,
        height,
        zones: [
          { label: '主执行轴', tone: 'blue', x: 24, y: 40, w: width - 48, h: 310 },
          { label: '旁路观测轴（无出度非终态）', tone: 'slate', x: 24, y: 378, w: 500, h: 196 },
          { label: '终态收口区', tone: 'green', x: 560, y: 378, w: width - 584, h: 196 },
        ],
        states: [
          {
            id: 'idle', title: '待命 Idle', code: 'phase=idle', summary: '等待触发信号',
            role: 'initial', tone: 'blue', x: 150, y: 140, w: 180, h: 92,
            popover: { body: '初始待命状态，接收轮询信号或启动事件。' },
            ...(includeCite ? { citations: [cA] } : { citations: [{ label: '状态定义', href: 'https://example.com/idle' }] }),
          },
          {
            id: 'running', title: '执行中 Running', code: 'phase=active', summary: '执行主任务流',
            role: 'regular', tone: 'amber', x: 490, y: 140, w: 200, h: 92,
            popover: { body: '处于活动执行状态，允许心跳自环或进入暂停/旁路观测。' },
            ...(includeCite ? { citations: [cA] } : {}),
          },
          {
            id: 'paused', title: '挂起 Paused', code: 'phase=paused', summary: '等待审批或续租',
            role: 'regular', tone: 'purple', x: 840, y: 140, w: 180, h: 92,
            popover: { body: '挂起态维持上下文等待人工确认或超时收口。' },
            ...(includeCite ? { citations: [cA] } : {}),
          },
          {
            id: 'degraded', title: '降级观测 Degraded', code: 'obs=degraded', summary: '旁路指标零出度',
            // Keep the positive fixture clear of the badge across Windows runner fonts.
            role: 'observation', tone: 'amber', x: 90, y: 430, w: 244, h: 92,
            popover: { body: '旁路观测状态：无出度但严禁绘制终态双圈。' },
            ...(includeCite ? { citations: [cB] } : {}),
          },
          {
            id: 'closed', title: '正常关闭 Closed', code: 'terminal=ok', summary: '显式 terminal 双圈',
            role: 'terminal', tone: 'green', x: 820, y: 430, w: 220, h: 92,
            popover: { body: '终态状态：双圈仅由 role="terminal" 决定。' },
            ...(includeCite ? { citations: [cA] } : {}),
          },
        ],
        transitions: [
          {
            id: 'loop_left', from: 'idle', to: 'idle', label: '待命轮询',
            selfLoop: { side: 'left', bulge: 42 },
            trigger: 'pollTick', guard: 'queue.empty()', effect: 'updateHeartbeat()',
            tone: 'blue',
            ...(includeCite ? { citations: [cB] } : { citations: [{ label: '轮询说明', href: 'https://example.com/poll' }] }),
          },
          {
            id: 'loop_top', from: 'running', to: 'running', label: '心跳续约',
            selfLoop: { side: 'top', bulge: 44 },
            trigger: 'heartbeat', guard: 'leaseValid', effect: 'extendLease()',
            tone: 'amber',
            ...(includeCite ? { citations: [cB] } : {}),
          },
          {
            id: 'loop_bottom_unv', from: 'running', to: 'running',
            selfLoop: { side: 'bottom', bulge: 44 },
            certainty: 'unverified',
            label: '[retry < 3]',
            guard: 'retry < 3',
            tone: 'amber',
          },
          {
            id: 'loop_right', from: 'paused', to: 'paused', label: '续期等待',
            selfLoop: { side: 'right', bulge: 42 },
            trigger: 'extend', guard: 'approvalPending', effect: 'notifyOwner()',
            tone: 'purple',
            ...(includeCite ? { citations: [cB] } : {}),
          },
          {
            id: 't_start', from: 'idle', to: 'running', label: '启动 dispatch',
            trigger: 'startCmd', guard: 'ready === true', effect: 'spawnWorker()',
            tone: 'blue', points: [[330, 186], [490, 186]], labelPos: [410, 186],
            ...(includeCite ? { citations: [cA] } : {}),
          },
          {
            id: 't_pause', from: 'running', to: 'paused', label: '挂起 pause',
            trigger: 'askApproval', guard: 'needsGate', effect: 'saveCheckpoint()',
            tone: 'purple', points: [[690, 186], [840, 186]], labelPos: [765, 186],
            ...(includeCite ? { citations: [cB] } : {}),
          },
          {
            id: 't_obs', from: 'running', to: 'degraded', label: '旁路降级',
            trigger: 'highLatency', guard: 'p99 > 2000', effect: 'emitMetric()',
            tone: 'amber', points: [[490, 210], [420, 210], [420, 355], [195, 355], [195, 430]], labelPos: [315, 355],
            ...(includeCite ? { citations: [cB] } : {}),
          },
          {
            id: 't_close', from: 'paused', to: 'closed', label: '审批收口',
            trigger: 'approve', guard: 'signed', effect: 'archiveRun()',
            tone: 'green', points: [[930, 232], [930, 426]], labelPos: [930, 356],
            ...(includeCite ? { citations: [cA] } : {}),
          },
        ],
      };
      return {
        diagramId,
        title: 'Lifecycle Test Diagram',
        subtitle: '4-side self-loops + explicit roles + dual popover',
        citationMode,
        layoutMode,
        views: [mainView, ...extraViews],
      };
    };

    const lcSpecPath = join(workRoot, 'lc-pos-spec.json');
    const lcHtmlPath = join(workRoot, 'lc-pos.html');
    const lcPosSpec = makeLifecycleSpec({ diagramId: 'lc-pos-optional', citationMode: 'optional' });
    writeFileSync(lcSpecPath, JSON.stringify(lcPosSpec, null, 2), 'utf8');
    const rRenderPos = await runNodeAsync(cliScript, ['render', 'lifecycle', lcSpecPath, lcHtmlPath]);
    await recordReducedMotion('lifecycle', lcHtmlPath, record);
    await recordEmbeddedDrawers('lifecycle', lcHtmlPath, workRoot, record);
    const rCheckPos = await verifyLifecycleDiagram(lcHtmlPath);
    lcHtmlText = existsSync(lcHtmlPath) ? readFileSync(lcHtmlPath, 'utf8') : '';

    // Strict Git + archive check
    const strictArchiveRoot = join(workRoot, 'lc-strict-report');
    const strictPkgDir = join(strictArchiveRoot, 'sources', 'pkg');
    mkdirSync(strictPkgDir, { recursive: true });
    writeFileSync(join(strictPkgDir, 'sm.js'), 'export const sm = 1;\nexport const g = 2;\n', 'utf8');
    const strictSpec = makeLifecycleSpec({ diagramId: 'lc-strict', citationMode: 'v3-strict', includeCite: true });
    strictSpec.views[0].states[0].citations = [{ source: { id: 'arch', kind: 'archive', version: '1.0', sha256: sha256Text('a'), root: 'archive-root' }, path: 'sources/pkg/sm.js', start: 1, end: 2 }];
    const strictSpecPath = join(workRoot, 'lc-strict-spec.json');
    const strictHtmlPath = join(strictArchiveRoot, 'lc-strict.html');
    writeFileSync(strictSpecPath, JSON.stringify(strictSpec, null, 2), 'utf8');
    const rRenderStrict = await runNodeAsync(cliScript, ['render', 'lifecycle', strictSpecPath, strictHtmlPath], { cwd: strictArchiveRoot });
    const rCheckStrict = rRenderStrict.status === 0 ? await verifyLifecycleDiagram(strictHtmlPath) : { status: 'FAIL' };

    // Wide 1360px + tall (>2400px) embedded cap & 390px mandatory offscreen Escape checks
    const lcTallSpec = makeLifecycleSpec({ diagramId: 'lc-wide-tall', width: 1360, height: 3900, citationMode: 'optional' });
    const lcTallHtmlPath = join(workRoot, 'lc-tall.html');
    writeFileSync(lcTallHtmlPath, renderLifecycleDiagram(lcTallSpec), 'utf8');
    const rCheckTall = await verifyLifecycleDiagram(lcTallHtmlPath);

    // Responsive 2-breakpoint [0, 760] lifecycle positive check
    const makeResponsiveLifecycleSpec = () => {
      const base = makeLifecycleSpec({ diagramId: 'lc-responsive', layoutMode: 'responsive' });
      const narrow = JSON.parse(JSON.stringify(base.views[0]));
      narrow.id = 'compact';
      narrow.minWidth = 0;
      narrow.width = 560;
      narrow.height = 940;
      narrow.zones = [
        { label: '主执行轴', tone: 'blue', x: 20, y: 18, w: 520, h: 615 },
        { label: '观测与终态', tone: 'green', x: 20, y: 650, w: 520, h: 270 },
      ];
      narrow.states.find(s => s.id === 'idle').x = 40; narrow.states.find(s => s.id === 'idle').y = 104; narrow.states.find(s => s.id === 'idle').w = 170;
      narrow.states.find(s => s.id === 'running').x = 310; narrow.states.find(s => s.id === 'running').y = 250; narrow.states.find(s => s.id === 'running').w = 190;
      narrow.states.find(s => s.id === 'paused').x = 40; narrow.states.find(s => s.id === 'paused').y = 456; narrow.states.find(s => s.id === 'paused').w = 170;
      narrow.states.find(s => s.id === 'degraded').x = 40; narrow.states.find(s => s.id === 'degraded').y = 696;
      narrow.states.find(s => s.id === 'closed').x = 290; narrow.states.find(s => s.id === 'closed').y = 696;
      narrow.transitions.find(t => t.id === 'loop_left').selfLoop = { side: 'top', bulge: 36 };
      narrow.transitions.find(t => t.id === 'loop_right').selfLoop = { side: 'bottom', bulge: 36 };
      narrow.transitions.find(t => t.id === 't_start').points = [[125, 196], [125, 296], [310, 296]];
      narrow.transitions.find(t => t.id === 't_start').labelPos = [215, 296];
      narrow.transitions.find(t => t.id === 't_pause').points = [[500, 296], [526, 296], [526, 438], [125, 438], [125, 456]];
      narrow.transitions.find(t => t.id === 't_pause').labelPos = [380, 438];
      narrow.transitions.find(t => t.id === 't_obs').points = [[310, 326], [280, 326], [280, 640], [145, 640], [145, 696]];
      narrow.transitions.find(t => t.id === 't_obs').labelPos = [280, 520];
      narrow.transitions.find(t => t.id === 't_close').points = [[210, 502], [400, 502], [400, 692]];
      narrow.transitions.find(t => t.id === 't_close').labelPos = [400, 570];
      const desktop = JSON.parse(JSON.stringify(base.views[0]));
      desktop.minWidth = 760;
      return { ...base, views: [narrow, desktop] };
    };
    const lcRespSpecPath = join(workRoot, 'lc-resp-spec.json');
    const lcRespHtmlPath = join(workRoot, 'lc-resp.html');
    writeFileSync(lcRespSpecPath, JSON.stringify(makeResponsiveLifecycleSpec(), null, 2), 'utf8');
    const rRenderResp = await runNodeAsync(cliScript, ['render', 'lifecycle', lcRespSpecPath, lcRespHtmlPath]);
    const rCheckResp = rRenderResp.status === 0 ? await verifyLifecycleDiagram(lcRespHtmlPath) : { status: 'FAIL' };

    // Check embedded host wrong diagramId & wrong event.source rejection in real browser
    const embSpoofHostPath = join(workRoot, 'lc-spoof-host.html');
    writeFileSync(embSpoofHostPath, '<!doctype html><html><body></body></html>', 'utf8');
    const embSpoofCheck = await evalInBrowser(embSpoofHostPath, `(async () => {
      const wrap = document.createElement('div');
      const f = document.createElement('iframe');
      f.src = ${JSON.stringify(pathToFileURL(lcHtmlPath).href)};
      const decoy = document.createElement('iframe');
      decoy.src = 'about:blank';
      let hostValidCount = 0;
      let hostRejectedWrongId = 0;
      let hostRejectedWrongSrc = 0;
      window.addEventListener('message', ev => {
        if (!ev.data || ev.data.type !== 'rpr-diagram-resize') return;
        if (ev.source !== f.contentWindow) { hostRejectedWrongSrc += 1; return; }
        if (ev.data.diagramId !== 'lc-pos-optional') { hostRejectedWrongId += 1; return; }
        hostValidCount += 1;
      });
      wrap.append(f, decoy);
      document.body.appendChild(wrap);
      await new Promise(res => f.addEventListener('load', res, { once: true }));
      const initialTheme = f.contentDocument.documentElement.dataset.theme;
      // Spoofed rpr-theme-change from sibling iframe (!== window.parent) MUST be ignored by child
      decoy.contentWindow.eval('window.sendSpoof = function(target) { target.postMessage({ type: "rpr-theme-change", theme: "dark" }, "*"); };');
      decoy.contentWindow.sendSpoof(f.contentWindow);
      // Host validation of spoofed rpr-diagram-resize (wrong diagramId FROM f.contentWindow + wrong event.source FROM window)
      f.contentWindow.eval('window.parent.postMessage({ type: "rpr-diagram-resize", diagramId: "wrong-id", height: 999 }, "*");');
      window.postMessage({ type: 'rpr-diagram-resize', diagramId: 'lc-pos-optional', height: 999 }, '*');
      await new Promise(r => setTimeout(r, 80));
      const afterWrongTheme = f.contentDocument.documentElement.dataset.theme;
      f.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'dark' }, '*');
      await new Promise(r => setTimeout(r, 40));
      const afterValidParentTheme = f.contentDocument.documentElement.dataset.theme;
      return {
        initialTheme,
        afterWrongTheme,
        afterValidParentTheme,
        hostValidCount,
        hostRejectedWrongId,
        hostRejectedWrongSrc,
        rejected: initialTheme === 'light' && afterWrongTheme === 'light' && afterValidParentTheme === 'dark'
          && hostValidCount >= 1 && hostRejectedWrongId === 1 && hostRejectedWrongSrc === 1,
      };
    })()`);

    // Render-time rejections verified via real CLI (exit code 1 + exact error substring)
    const renderRejectSpecs = [
      ['strict-missing-verified-state-cite', 'State idle: v3-strict mode requires at least 1 valid v3 citation', () => {
        const s = makeLifecycleSpec({ citationMode: 'v3-strict', includeCite: true });
        s.views[0].states[0].citations = [];
        return s;
      }],
      ['strict-missing-verified-tr-cite', 'Transition t_start: v3-strict mode requires at least 1 valid v3 citation', () => {
        const s = makeLifecycleSpec({ citationMode: 'v3-strict', includeCite: true });
        s.views[0].transitions.find(t => t.id === 't_start').citations = [];
        return s;
      }],
      ['self-loop-invalid-false', 'selfLoop must be true or an object', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions[0].selfLoop = false;
        return s;
      }],
      ['self-loop-invalid-side', 'invalid side "diagonal"', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions[0].selfLoop = { side: 'diagonal' };
        return s;
      }],
      ['non-self-loop-with-flag', 'selfLoop is only valid when from === to', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions[4].selfLoop = { side: 'top', bulge: 44 };
        return s;
      }],
      ['left-loop-card-too-short', 'usable straight length', () => {
        const s = makeLifecycleSpec();
        s.views[0].states[0].h = 68;
        return s;
      }],
      ['cross-view-interactive-mismatch', 'shared transition id "t_start" conflicts with earlier view', () => {
        const s = makeLifecycleSpec();
        const v2 = JSON.parse(JSON.stringify(s.views[0]));
        v2.id = 'v2';
        v2.tabLabel = '视角二';
        v2.transitions.find(t => t.id === 't_start').to = 'paused';
        s.views.push(v2);
        return s;
      }],
      ['cross-view-non-interactive-label-mismatch', 'shared transition id "tr_plain" conflicts with earlier view on field\\(s\\): label', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions.push({ id: 'tr_plain', from: 'idle', to: 'closed', label: '旁路通道A', tone: 'green', points: [[240, 232], [240, 360], [790, 360], [790, 476], [816, 476]] });
        const v2 = JSON.parse(JSON.stringify(s.views[0]));
        v2.id = 'v2';
        v2.tabLabel = '视角二';
        v2.transitions.find(t => t.id === 'tr_plain').label = '旁路通道B';
        s.views.push(v2);
        return s;
      }],
      ['unverified-omits-explicit-label-even-with-guard', 'unverified transition requires an explicit non-empty label', () => {
        const s = makeLifecycleSpec();
        delete s.views[0].transitions[2].label;
        return s;
      }],
      ['self-loop-label-too-far-29u', '28u ownership cap', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions[1].labelPos = [590, 56]; // top apex y=96 -> pill height 22 -> bottom=67 -> d_edge=29u > 28u
        return s;
      }],
      ['self-loop-label-tight-16u', 'net clearance 3.325u < 6u', () => {
        const s = makeLifecycleSpec();
        s.views[0].transitions[1].labelPos = [590, 80]; // top apex y=96 -> pill bottom=91 -> d_edge=5u -> net=3.325u < 6u
        return s;
      }],
      ['title-badge-overlap', 'collides with "Observation" role badge', () => {
        const s = makeLifecycleSpec();
        const obs = s.views[0].states.find(st => st.id === 'degraded');
        obs.title = '沙箱停毁联动';
        obs.w = 162;
        return s;
      }],
    ];
    const renderRejectResults = await mapSeries(renderRejectSpecs, async ([label, expErrRe, buildFn]) => {
      const spPath = join(workRoot, `lc-rrej-${label}.json`);
      const outPath = join(workRoot, `lc-rrej-${label}.html`);
      writeFileSync(spPath, JSON.stringify(buildFn()), 'utf8');
      const res = await runNodeAsync(cliScript, ['render', 'lifecycle', spPath, outPath]);
      const errMatch = new RegExp(expErrRe).test(res.stderr);
      return { label, status: res.status, errMatch, stderr: res.stderr.trim(), ok: res.status === 1 && errMatch };
    });
    const renderRejectedOk = renderRejectResults.every(r => r.ok);
    t13Positive = { rRenderPos, rCheckPos, rRenderStrict, rCheckStrict, rRenderResp, rCheckResp,
      rCheckTall, embSpoofCheck, renderRejectResults, renderRejectedOk };
    for (const [label, fn, expCheck, expExit] of lcNegSpecs.filter(t13PopoverNegative)) {
      t13Negatives.set(label, await runLifecycleNeg(workRoot, label, fn, expCheck, expExit));
    }
  }, { serial: true, shardCost: 65 });

  cases.add("T13/mutations", async (_results, workRoot) => {
    for (const [label, fn, expCheck, expExit] of lcNegSpecs.filter(entry => !t13PopoverNegative(entry))) {
      t13Negatives.set(label, await runLifecycleNeg(workRoot, label, fn, expCheck, expExit));
    }
  }, { after: ['T13/fast-sweep'], cost: 95, shardCost: 125 });

  cases.add("T13", async (results) => {
    const record = resultRecorder(results);
    const { rRenderPos, rCheckPos, rRenderStrict, rCheckStrict, rRenderResp, rCheckResp,
      rCheckTall, embSpoofCheck, renderRejectResults, renderRejectedOk } = t13Positive;
    const lcNegs = lcNegSpecs.map(([label]) => t13Negatives.get(label));
    const t13Passed = rRenderPos.status === 0
      && rCheckPos.status === 'PASS'
      && rRenderStrict.status === 0
      && rCheckStrict.status === 'PASS'
      && rRenderResp.status === 0
      && rCheckResp.status === 'PASS'
      && rCheckTall.status === 'PASS'
      && rCheckTall.embeddedCheck?.some(e => e.lastReported > 2400 && e.bottomScrollOk)
      && Boolean(embSpoofCheck?.rejected)
      && renderRejectedOk
      && lcNegs.every(n => n.ok);

    record(
      'T13: Lifecycle state-guard & orthogonal-axes matrix (4-side self-loops, terminal-role, strict Git/archive, responsive, wide 390px offscreen Escape, >2400px iframe cap, spoof rejection & verified-mutation negative suite)',
      t13Passed,
      {
        posStatus: rCheckPos.status,
        strictStatus: rCheckStrict.status,
        respStatus: rCheckResp.status,
        tallStatus: rCheckTall.status,
        tallEmbedded: rCheckTall.embeddedCheck,
        embSpoofCheck,
        renderRejectResults,
        negs: lcNegs,
        posViolations: rCheckPos.violations,
        strictViolations: rCheckStrict.violations,
        respViolations: rCheckResp.violations,
        tallViolations: rCheckTall.violations,
      },
    );
  }, { after: ['T13/fast-sweep', 'T13/mutations'] });

  // T14: Sequence diagram comprehensive positive & verified-mutation negative suite
  const makeSequenceSpec = ({
    diagramId = 'seq-pos-full',
    citationMode = 'optional',
    layoutMode = 'tabs',
    includeCite = false,
    wide6 = false,
  } = {}) => {
    const mkCite = (relPath, s, e) => (includeCite
      ? [{ source: GIT_SOURCE, path: relPath, start: s, end: e }]
      : [{ label: '设计文档', href: 'https://example.com/seq-spec' }]);
    const participants = [
      { id: 'ui', title: '调用端控制台', code: 'ClientUI', role: 'caller', kind: 'actor', tone: 'blue', summary: '发起调用并展示阻塞审批弹窗。', citations: mkCite('src/ui.ts', 10, 24) },
      { id: 'orch', title: '编排调度器', code: 'Orchestrator', role: 'coordinator', kind: 'service', tone: 'blue', summary: '维护租约并按阶段推进执行。', citations: mkCite('src/orch.ts', 40, 88) },
      { id: 'gate', title: '审批闸门', code: 'ApprovalGate', role: 'policy', kind: 'queue', tone: 'amber', summary: '策略命中后挂起并等待一次性放行。', citations: mkCite('src/gate.ts', 12, 35) },
      { id: 'worker', title: '沙箱执行器', code: 'WorkerRunner', role: 'sandbox', kind: 'external', tone: 'green', summary: '按需创建并在释放时彻底销毁。', citations: mkCite('src/worker.ts', 5, 42) },
    ];
    if (wide6) {
      participants.push(
        { id: 'audit', title: '审计归档服务', code: 'AuditSink', role: 'logger', kind: 'store', tone: 'purple', summary: '持久化合规事件流。', citations: mkCite('src/audit.ts', 1, 20) },
        { id: 'obs', title: '遥测观测总线', code: 'TelemetryBus', role: 'metrics', kind: 'queue', tone: 'amber', summary: '采集端到端时延指标。', citations: mkCite('src/obs.ts', 1, 15) },
      );
    }
    const messages = [
      { id: 'm1', from: 'ui', to: 'orch', kind: 'sync', label: 'submitTask(args)', activate: 'from', summary: '提交请求并开启控制台长激活条。', citations: mkCite('src/orch.ts', 45, 50) },
      { id: 'm2', from: 'orch', to: 'orch', kind: 'self', label: 'acquirePolicyLock()', note: '局部锁保护策略快照', citations: mkCite('src/orch.ts', 51, 58) },
      { id: 'm3', from: 'orch', to: 'gate', kind: 'sync', label: 'requestApproval(runId)', activate: true, summary: '进入敏感工具审批等待。', citations: mkCite('src/gate.ts', 15, 22) },
      { id: 'm4', from: 'gate', to: 'ui', kind: 'async', label: 'pushApprovalCard()', summary: '异步推送审批通知卡片。', citations: mkCite('src/ui.ts', 30, 38) },
      { id: 'm5', from: 'ui', to: 'gate', kind: 'sync', label: 'approveOnce(token)', deactivate: 'to', summary: '授予单次授权并结束闸门激活。', citations: mkCite('src/gate.ts', 24, 30) },
      { id: 'm6', from: 'orch', to: 'worker', kind: 'create', label: 'spawnSandbox(lease)', activate: true, summary: '动态拉起沙箱并自头框底起开启激活条。', citations: mkCite('src/worker.ts', 8, 16) },
      { id: 'm7', from: 'orch', to: 'worker', kind: 'sync', label: 'execPayload(step1)', summary: '投递沙箱子步骤指令。', citations: mkCite('src/worker.ts', 18, 28) },
      { id: 'm8', from: 'orch', to: 'worker', kind: 'destroy', label: 'destroySandbox()', summary: '销毁沙箱并自动收束未闭激活条。', citations: mkCite('src/worker.ts', 30, 39) },
      { id: 'm9', from: 'orch', to: 'ui', kind: 'reply', label: 'returnOutcome(ok)', deactivate: 'to', summary: '在销毁后向控制台返回最终结果。', citations: mkCite('src/orch.ts', 80, 86) },
      { id: 'm10', from: wide6 ? 'ui' : 'ui', to: wide6 ? 'obs' : 'orch', kind: 'async', label: 'speculativeTelemetry()', certainty: 'unverified' },
    ];
    if (wide6) {
      messages.splice(9, 0, {
        id: 'm9b', from: 'orch', to: 'audit', kind: 'async', label: 'flushAuditRecord()', summary: '异步写入跨多列审计存储。', citations: mkCite('src/audit.ts', 4, 15),
      });
    }
    const view0 = {
      id: 'main',
      tabLabel: '主时序全链',
      title: '多方审批与动态沙箱严格时序',
      subtitle: 'create/destroy + 互斥激活 + alt/loop 共享末步嵌套',
      ...(layoutMode === 'responsive' ? { minWidth: 760 } : {}),
      participants,
      messages,
      activations: [
        { id: 'act-orch-outer', participant: 'orch', startMsg: 'm1', endMsg: 'm9', tone: 'blue' },
        { id: 'act-orch-nested', participant: 'orch', startMsg: 'm2', endMsg: 'm3', tone: 'purple' },
      ],
      fragments: [
        {
          id: 'frag-self-opt',
          kind: 'opt',
          operands: [
            { guard: '单列自调用守卫', messageIds: ['m2'] },
          ],
        },
        {
          id: 'frag-branch',
          kind: 'alt',
          summary: '审批挂起分支与动态沙箱生命周期分支。',
          citations: mkCite('src/orch.ts', 60, 79),
          operands: [
            { guard: '敏感策略待批', messageIds: ['m3', 'm4', 'm5'] },
            { guard: '沙箱执行周期', messageIds: ['m6', 'm7', 'm8'] },
          ],
        },
        {
          id: 'frag-exec-loop',
          kind: 'loop',
          summary: '共享 alt 末步 m8 的内嵌循环，验证紧邻后续非成员 m9。',
          citations: mkCite('src/worker.ts', 18, 39),
          operands: [
            { guard: '单轮执行与销毁', messageIds: ['m7', 'm8'] },
          ],
        },
      ],
    };

    if (layoutMode === 'responsive') {
      const narrow = JSON.parse(JSON.stringify(view0));
      narrow.id = 'compact';
      narrow.minWidth = 0;
      narrow.colGap = 150;
      narrow.stepGap = 18;
      narrow.participants.forEach(p => { p.showBottomMirror = false; });
      return { diagramId, title: '响应式时序测试', subtitle: '0/760 断点严格同内容不变式', citationMode, layoutMode: 'responsive', views: [narrow, view0] };
    }
    const views = [view0];
    if (!wide6 && !includeCite) {
      const view1 = JSON.parse(JSON.stringify(view0));
      view1.id = 'recovery';
      view1.tabLabel = '异常回收分支';
      view1.title = '超时清理与未证实补偿';
      // Add an anonymous interactive message in each view + an explicit ID matching anon pattern to prove disjoint isolation
      view0.messages.push({ from: 'ui', to: 'orch', kind: 'sync', label: 'view0Anon()', summary: 'tab1 anon', citations: [{ label: 'Tab1Link', href: 'https://example.com/tab1' }] });
      view1.messages.push({ from: 'ui', to: 'orch', kind: 'sync', label: 'view1Anon()', summary: 'tab2 anon', citations: [{ label: 'Tab2Link', href: 'https://example.com/tab2' }] });
      view1.messages.push({ id: 'main:m11', from: 'orch', to: 'ui', kind: 'reply', label: 'explicitClashKey()', summary: 'explicit id matching view0 anon name', citations: [{ label: 'MixedExplicitLink', href: 'https://example.com/mixed-explicit' }] });
      views.push(view1);
    }
    return { diagramId, title: '严格时序回归矩阵', subtitle: '全要素与双视图校验', citationMode, layoutMode, views };
  };

  cases.add('pointer-hover-without-hover-media', async (results, workRoot) => {
    const lifecycleDoc = readFileSync(resolve(skillRoot, 'references', 'lifecycle.md'), 'utf8');
    const lifecycleSpec = lifecycleDoc.match(/## 3\.[^\r\n]*[\r\n]+```json[\r\n]+([\s\S]*?)[\r\n]+```/)?.[1];
    const fixtures = [
      ['flow', renderFlowDiagram(makeCleanFlowSpec())],
      ['lifecycle', renderLifecycleDiagram(JSON.parse(lifecycleSpec))],
      ['sequence', renderSequenceDiagram(makeSequenceSpec())],
    ];
    const probes = [];
    for (const [type, html] of fixtures) {
      const file = join(workRoot, type + '.html');
      writeFileSync(file, html, 'utf8');
      const detail = await evalInBrowser(file, null, {
        viewport: { width: 1440, height: 900 },
        beforeNavigate: (session, sid) => session.send('Page.addScriptToEvaluateOnNewDocument', {
          source: '(' + (() => {
            const original = window.matchMedia.bind(window);
            window.matchMedia = query => query === '(hover: hover)'
              ? original('not all')
              : original(query);
          }).toString() + ')()',
        }, sid),
        run: async (session, sid) => {
          const point = await session.eval('(' + (() => {
            const target = document.querySelector('.view-panel.is-active [aria-controls="node-popover"]');
            target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rect = target.getBoundingClientRect();
            const events = [];
            window.__pointerProbe = { target, events, blockMouse: true };
            document.addEventListener('pointerenter', e => {
              if (e.target !== target) return;
              events.push({ type: e.pointerType, trusted: e.isTrusted });
              if (window.__pointerProbe.blockMouse && e.pointerType === 'mouse') e.stopPropagation();
            }, true);
            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
          }).toString() + ')()', sid);
          const move = pt => session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', pointerType: 'mouse', ...pt }, sid);
          const visible = "!document.getElementById('node-popover').hidden";
          await move(point);
          const touchHovered = await session.eval('window.__pointerProbe.target.matches(":hover")', sid);
          // Keep native :hover true so the renderer's touch guard is the behavior under test.
          await session.eval('window.__pointerProbe.target.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "touch" }))', sid);
          const touchOpened = await cdpBrowser.waitForPageCondition(session, sid, visible, 240);
          await move({ x: 1, y: 1 });
          await session.eval('window.__pointerProbe.blockMouse = false', sid);
          await move(point);
          const mouseOpened = await cdpBrowser.waitForPageCondition(session, sid,
            visible + ' && window.__pointerProbe.target.matches(":hover")', 1000);
          const inputs = await session.eval(`({
            hoverMedia: matchMedia('(hover: hover)').matches, events: window.__pointerProbe.events,
          })`, sid);
          return { ...inputs, touchHovered, touchOpened, mouseOpened };
        },
      });
      const passed = detail.hoverMedia === false && detail.touchHovered && !detail.touchOpened && detail.mouseOpened
        && isDeepStrictEqual(detail.events, [
          { type: 'mouse', trusted: true },
          { type: 'touch', trusted: false },
          { type: 'mouse', trusted: true },
        ]);
      probes.push({ type, passed, ...detail });
    }
    resultRecorder(results)('Flow, lifecycle and sequence: mouse opens preview without hover media; touch does not',
      probes.every(probe => probe.passed), { probes });
  }, { serial: true });

  const runSequenceNeg = async (workRoot, label, mutateFn, expectedCheck, expectedExit = 1, baseHtml, detailRe = null) => {
    const mutated = mutateFn(baseHtml);
    const htmlText = typeof mutated === 'string' ? mutated : mutated.html;
    const matched = typeof mutated === 'string' ? htmlText !== baseHtml : Boolean(mutated.matched && htmlText !== baseHtml);
    const p = join(workRoot, `seq-neg-${label}.html`);
    writeFileSync(p, htmlText, 'utf8');
    const cliSample = label === 'label-hit-lifeline' || label === 'missing-meta-unverified';
    const r = cliSample
      ? await runNodeAsync(cliScript, ['check', 'sequence', p])
      : checkReceipt(await verifySequenceDiagram(p));
    const matchingViolations = expectedCheck === null
      ? []
      : (r.json?.violations ?? []).filter(v => v.check === expectedCheck);
    const hasCheck = expectedCheck === null
      ? true
      : (detailRe
        ? matchingViolations.some(v => detailRe.test(v.detail || ''))
        : matchingViolations.length > 0);
    const statusOk = r.status === expectedExit && (expectedExit !== 2 || r.json?.status === 'UNVERIFIED');
    return { label, matched, status: r.status, verdict: r.json?.status, hasCheck,
      reason: r.json?.reason, violations: r.json?.violations, ok: matched && statusOk && hasCheck };
  };

  const makeSequenceNegativeSpecs = (seqPosHtml, seqStrictHtml) => [
    // (f-unv) Missing #sequence-meta & missing data-geometry-contract -> UNVERIFIED exit 2
    ['missing-meta-unverified', h => h.replace(/<script id="sequence-meta"[^>]*>[\s\S]*?<\/script>/, ''), null, 2],
    ['missing-contract-unverified', h => h.replace('data-geometry-contract="1"', ''), null, 2],

    // (g) Shift message cushion over middle lifeline, guard pill over activation bar & guard pill onto m3 arrowTip -> label-and-guard-clearance
    ['label-hit-lifeline', h => {
      const re = /(<g class="msg-label-group[^>]*data-msg-id="m3"[\s\S]*?<rect class="msg-hit-cushion" x=")(\d+(?:\.\d+)?)"/;
      const next = h.replace(re, (_, pre, x) => `${pre}${Number(x) - 180}"`);
      return { html: next, matched: re.test(h) };
    }, 'label-and-guard-clearance', 1],
    ['guard-hit-activation', h => {
      const re = /(<g class="frag-guard-group" data-frag-id="frag-branch" data-operand-idx="0"[\s\S]*?<rect class="frag-guard-pill" x=")(\d+(?:\.\d+)?)"/;
      const next = h.replace(re, (_, pre, x) => `${pre}${Number(x) - 200}"`);
      return { html: next, matched: re.test(h) };
    }, 'label-and-guard-clearance', 1],
    ['guard-hit-arrow-tip', h => {
      const m3Path = /<g class="msg-group[^>]*data-msg-id="m3"[\s\S]*?<path[^>]*d="M (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) L (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(h);
      const grdRe = /(<g class="frag-guard-group" data-frag-id="frag-branch" data-operand-idx="0">[\s\S]*?<rect class="frag-guard-pill" x=")(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)" width="(\d+(?:\.\d+)?)" height="(\d+(?:\.\d+)?)"([^>]*\/>\s*<text class="frag-guard-txt" x=")(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)"/;
      if (!m3Path || !grdRe.test(h)) return { html: h, matched: false };
      const tipX = Number(m3Path[3]);
      const tipY = Number(m3Path[4]);
      const next = h.replace(grdRe, (_, pre, _ox, _oy, w, ht, mid, _tx, _ty) => {
        const nx = Math.round(tipX - Number(w) / 2);
        const ny = Math.round(tipY - Number(ht) / 2);
        return `${pre}${nx}" y="${ny}" width="${w}" height="${ht}"${mid}${nx + 8}" y="${ny + 13}"`;
      });
      return { html: next, matched: next !== h };
    }, 'label-and-guard-clearance', 1, seqPosHtml, /arrowTip|arrowhead/],

    // (h1) Message Y inverted backwards -> message-order-and-endpoint
    ['msg-y-inverted', h => {
      const re = /(<g class="msg-group[^>]*data-msg-id="m4"[\s\S]*?<path id="[^"]+" class="msg-line"[^>]*d=")M ([^"]+)"/;
      const next = h.replace(re, '$1M 100 120 L 200 120"');
      return { html: next, matched: re.test(h) };
    }, 'message-order-and-endpoint', 1],

    // (h2) Shift <marker refX> so arrowTip detaches from target edge -> message-order-and-endpoint
    ['marker-refx-detached', h => {
      const target = '<marker id="arr-v0-solid-blue" viewBox="0 0 10 10" refX="8.8"';
      return { html: h.replace(target, '<marker id="arr-v0-solid-blue" viewBox="0 0 10 10" refX="3.0"'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],

    // (h3) Empty marker & degenerate single-point marker shape (no synthesized fake tip) -> message-order-and-endpoint
    ['empty-marker-rejected', h => {
      const target = '<marker id="arr-v0-solid-blue" viewBox="0 0 10 10" refX="8.8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/></marker>';
      return { html: h.replace(target, '<marker id="arr-v0-solid-blue" viewBox="0 0 10 10" refX="8.8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"></marker>'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],
    ['degenerate-point-marker', h => {
      const target = '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/>';
      return { html: h.replace(target, '<path d="M 8.8 5" class="marker-solid-blue"/>'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],
    ['multi-move-zero-len-marker', h => {
      const target = '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/>';
      return { html: h.replace(target, '<path d="M 1.2 1.4 M 8.8 5 M 1.2 8.6" class="marker-solid-blue"/>'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],
    ['trailing-move-marker', h => {
      const target = '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/>';
      return { html: h.replace(target, '<path d="M 1.2 1.4 L 1.2 8.6 M 8.8 5" class="marker-solid-blue"/>'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],
    ['invisible-opacity-marker', h => {
      const target = '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/>';
      return { html: h.replace(target, '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" opacity="0" class="marker-solid-blue"/>'), matched: h.includes(target) };
    }, 'message-order-and-endpoint', 1],
    ['solid-marker-fill-opacity-0', h => {
      const target = '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-blue"/>';
      return { html: h.replace(target, '<path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" fill-opacity="0" class="marker-solid-blue"/>'), matched: h.includes(target) };
    }, 'animation-parity', 1],
    ['open-marker-stroke-opacity-0', h => {
      const target = 'fill="none" class="marker-open-purple"';
      return { html: h.replace(target, 'fill="none" stroke-opacity="0" class="marker-open-purple"'), matched: h.includes(target) };
    }, 'animation-parity', 1],
    ['solid-marker-srgb-alpha-0', h => {
      const target = '.marker-solid-blue { fill: var(--blue-accent); }';
      return { html: h.replace(target, '.marker-solid-blue { fill: color(srgb 1 0 0 / 0); }'), matched: h.includes(target) };
    }, 'animation-parity', 1],
    ['open-marker-srgb-alpha-0', h => {
      const target = '.marker-open-purple { stroke: var(--purple-accent); }';
      return { html: h.replace(target, '.marker-open-purple { stroke: color(srgb 1 0 0 / 0); }'), matched: h.includes(target) };
    }, 'animation-parity', 1],

    // (h4) Move created participant DOM header so create arrow misses DOM header edge -> message-order-and-endpoint
    ['create-dom-header-detached', h => {
      const re = /(<g class="node part-node[^"]*" data-item-id="part:worker"[\s\S]*?<rect class="part-bg" x=")(\d+(?:\.\d+)?)"/;
      const next = h.replace(re, (_, pre, x) => `${pre}${Number(x) + 40}"`);
      return { html: next, matched: re.test(h) };
    }, 'message-order-and-endpoint', 1],

    // (i1) Shrink outer alt frag-box so nested loop fails 8u containment -> fragment-containment
    ['shrink-outer-frag-box', h => {
      const re = /(<g class="fragment-group" data-frag-id="frag-branch"[\s\S]*?<rect class="frag-box" x="[^"]+" y="[^"]+" width="[^"]+" height=")(\d+(?:\.\d+)?)"/;
      const next = h.replace(re, (_, pre, ht) => `${pre}${Math.max(40, Number(ht) - 24)}"`);
      return { html: next, matched: re.test(h) };
    }, 'fragment-containment', 1],

    // (i2) Move alt operand divider directly inside child fragment bounds -> fragment-containment
    ['divider-crosses-child-frag', h => {
      const loopM = /<g class="fragment-group" data-frag-id="frag-exec-loop"[\s\S]*?<rect class="frag-box" x="[^"]+" y="(\d+(?:\.\d+)?)"/.exec(h);
      const re = /(<g class="fragment-group" data-frag-id="frag-branch"[\s\S]*?<line class="frag-divider" data-operand-idx="1" x1="[^"]+" y1=")(\d+(?:\.\d+)?)" x2="([^"]+)" y2="(\d+(?:\.\d+)?)"/;
      if (!loopM || !re.test(h)) return { html: h, matched: false };
      const badY = Number(loopM[1]) + 25;
      const next = h.replace(re, (_, pre, _y1, x2) => `${pre}${badY}" x2="${x2}" y2="${badY}"`);
      return { html: next, matched: next !== h };
    }, 'fragment-containment', 1],

    // (i3) Move alt operand divider onto non-nested member message m6 path -> fragment-containment
    ['divider-hit-member-msg', h => {
      const m6M = /<g class="msg-group[^>]*data-msg-id="m6"[\s\S]*?<path[^>]*d="M \d+(?:\.\d+)? (\d+(?:\.\d+)?) L/.exec(h);
      const re = /(<g class="fragment-group" data-frag-id="frag-branch"[\s\S]*?<line class="frag-divider" data-operand-idx="1" x1="[^"]+" y1=")(\d+(?:\.\d+)?)" x2="([^"]+)" y2="(\d+(?:\.\d+)?)"/;
      if (!m6M || !re.test(h)) return { html: h, matched: false };
      const m6Y = Number(m6M[1]);
      const next = h.replace(re, (_, pre, _y1, x2) => `${pre}${m6Y}" x2="${x2}" y2="${m6Y}"`);
      return { html: next, matched: next !== h };
    }, 'fragment-containment', 1, seqPosHtml, /collides with message "m6"/],

    // (j1) Inject arrow + animateMotion onto unverified message -> unverified-contract
    ['unverified-with-arrow', h => {
      const target = '<g class="msg-group msg-unverified"';
      const sub = '<g class="msg-group msg-unverified"';
      const re = /(<g class="msg-group msg-unverified"[\s\S]*?<path id="([^"]+)" class="msg-line" data-path-id="[^"]+" d="[^"]+")\/>/;
      const next = h.replace(re, '$1 marker-end="url(#arr-v0-open-amber)"/><circle class="msg-particle" r="2.8"><animateMotion dur="2s" repeatCount="indefinite"><mpath href="#$2"/></animateMotion></circle>');
      return { html: next, matched: h.includes(target) && re.test(h) };
    }, 'unverified-contract', 1],

    // (j2) Freeze @keyframes seqFlow while keeping particles moving -> animation-parity
    ['freeze-seqflow-dash', h => {
      const target = '@keyframes seqFlow {\n      from { stroke-dashoffset: 20; }\n      to { stroke-dashoffset: 0; }\n    }';
      const altTarget = target.replace(/\n/g, '\r\n');
      const matched = h.includes(target) || h.includes(altTarget);
      const rep = '@keyframes seqFlow { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 20; } }';
      return { html: h.includes(target) ? h.replace(target, rep) : h.replace(altTarget, rep), matched };
    }, 'animation-parity', 1],

    // (j3) Strip particle from a verified message -> animation-parity
    ['strip-verified-particle', h => {
      const re = /(<g class="msg-group msg-sync tone-blue" data-path-id="sp-v0-m0"[\s\S]*?)<circle class="msg-particle"[\s\S]*?<\/circle>/;
      return { html: h.replace(re, '$1'), matched: re.test(h) };
    }, 'animation-parity', 1],

    // (j4) Flatten dashed async line into solid stroke-dasharray: none -> animation-parity
    ['async-solid-dasharray', h => {
      const target = '.msg-async .msg-line { stroke-dasharray: 6 4;';
      return { html: h.replace(target, '.msg-async .msg-line { stroke-dasharray: none;'), matched: h.includes(target) };
    }, 'animation-parity', 1],

    // (j4b) Swap dotted (2 5) and dashed (6 4 / 5 3) patterns -> animation-parity
    ['dashed-dotted-swapped', h => {
      const t1 = '.msg-async .msg-line { stroke-dasharray: 6 4;';
      const t2 = '.msg-reply .msg-line { stroke-dasharray: 5 3;';
      const t3 = '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2 5;';
      const matched = h.includes(t1) && h.includes(t2) && h.includes(t3);
      const next = h
        .replace(t1, '.msg-async .msg-line { stroke-dasharray: 2 5;')
        .replace(t2, '.msg-reply .msg-line { stroke-dasharray: 2 5;')
        .replace(t3, '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 6 4;');
      return { html: next, matched };
    }, 'animation-parity', 1],

    // (j4c) Percentage units in unverified stroke-dasharray -> unverified-contract
    ['unverified-percent-dasharray', h => {
      const target = '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2 5;';
      return { html: h.replace(target, '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2% 5%;'), matched: h.includes(target) };
    }, 'unverified-contract', 1],

    // (j4d) Zero stroke-opacity on unverified dotted line -> unverified-contract
    ['unverified-line-stroke-opacity-0', h => {
      const target = '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2 5; stroke-width: 1.5; animation: none; }';
      return { html: h.replace(target, '.msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2 5; stroke-width: 1.5; stroke-opacity: 0; animation: none; }'), matched: h.includes(target) };
    }, 'unverified-contract', 1],

    // (j5) Paint open marker interior black (violating open arrowhead contract) -> animation-parity
    ['open-marker-filled-black', h => {
      const target = 'fill="none" class="marker-open-purple"';
      return { html: h.replace(target, 'fill="rgb(0, 0, 0)" class="marker-open-purple"'), matched: h.includes(target) };
    }, 'animation-parity', 1],

    // (k1) Delete both trigger and #diagram-source-index article for part:gate -> completeness
    ['delete-trigger-and-article', h => {
      const trRe = /(<g class="node part-node[^"]*" )data-item-id="part:gate" /g;
      const artRe = /<article class="idx-item" data-item-id="part:gate"[\s\S]*?<\/article>/;
      const next = h.replace(trRe, '$1').replace(artRe, '');
      return { html: next, matched: trRe.test(h) && artRe.test(h) };
    }, 'completeness', 1],

    // (k2) Duplicate an article in #diagram-source-index -> completeness
    ['duplicate-index-article', h => {
      const artRe = /(<article class="idx-item" data-item-id="part:ui"[\s\S]*?<\/article>)/;
      return { html: h.replace(artRe, '$1\n$1'), matched: artRe.test(h) };
    }, 'completeness', 1],

    // (k3) Mutate index link href -> citation-parity
    ['corrupt-index-link-href', h => {
      const target = 'href="https://example.com/seq-spec"';
      return { html: h.replace(target, 'href="https://example.com/CORRUPTED"'), matched: h.includes(target) };
    }, 'citation-parity', 1],

    // (k4) Mutate ONLY popover link href (index stays intact) -> citation-parity
    ['corrupt-popover-link-only', h => {
      const target = "a.setAttribute('href', srcLink.getAttribute('href') || '');";
      return { html: h.replace(target, "a.setAttribute('href', 'https://example.com/POPOVER-ONLY-DRIFT');"), matched: h.includes(target) };
    }, 'citation-parity', 1],

    // (k5) Spoof #diagram-source-index verified item as unverified message without cites in v3-strict -> citation-parity
    ['index-spoof-unverified', h => {
      const artRe = /<article class="idx-item" data-item-id="part:gate" data-participant-id="gate" data-participant-kind="queue">([\s\S]*?)<div class="idx-cites">[\s\S]*?<\/div>\s*<\/article>/;
      const metaRe = /<script id="sequence-meta" type="application\/json">([\s\S]*?)<\/script>/;
      if (!artRe.test(h) || !metaRe.test(h)) return { html: h, matched: false };
      let next = h.replace(artRe, '<article class="idx-item" data-item-id="part:gate" data-msg-id="m3" data-certainty="unverified">$1</article>');
      next = next.replace(metaRe, (_, rawJson) => {
        const m = JSON.parse(rawJson);
        if (m.expectedLinks) m.expectedLinks['part:gate'] = [];
        for (const p of m.panels ?? []) {
          if (p.expectedLinks) p.expectedLinks['part:gate'] = [];
        }
        return `<script id="sequence-meta" type="application/json">${JSON.stringify(m)}</script>`;
      });
      return { html: next, matched: next !== h };
    }, 'citation-parity', 1, seqStrictHtml],

    // (l0) Short diagram falsely reporting height 3000 via postMessage -> embedded-rpr
    ['host-spoof-tall-3000', h => {
      const target = 'const h = measureNaturalHeight();';
      return { html: h.replace(target, 'const h = 3000;'), matched: h.includes(target) };
    }, 'embedded-rpr', 1],

    // (l0b) Spacer-add postMessage receipt inflated by +300px over actual shell -> embedded-rpr
    ['host-inflated-spacer-receipt', h => {
      const target = 'h = Math.ceil(shell.getBoundingClientRect().height);';
      return {
        html: h.replace(target, 'h = Math.ceil(shell.getBoundingClientRect().height) + (shell.querySelector("div[style*=\\"2500px\\"]") ? 300 : 0);'),
        matched: h.includes(target),
      };
    }, 'embedded-rpr', 1],

    // (l0c) Short diagram forcing overflow-y: scroll leaving 15px scrollbar gutter -> embedded-rpr
    ['host-forced-short-vscroll-gutter', h => {
      const target = 'color-scheme: light dark;';
      return { html: h.replace(target, 'color-scheme: light dark;\n      overflow-y: scroll;'), matched: h.includes(target) };
    }, 'embedded-rpr', 1],

    // (l0d) Force overflow-y: scroll ONLY after spacer removal -> embedded-rpr
    ['post-restore-vscroll-gutter', h => {
      const target = 'h = Math.ceil(shell.getBoundingClientRect().height);';
      return {
        html: h.replace(target, 'const sp = Boolean(shell.querySelector("div[style*=\\"2500px\\"]")); if (sp) window.__wasTallR = true; if (!sp && window.__wasTallR) root.style.overflowY = "scroll"; h = Math.ceil(shell.getBoundingClientRect().height);'),
        matched: h.includes(target),
      };
    }, 'embedded-rpr', 1],

    // (l1) Break trigFocus hover preemption protection -> popover-usability
    ['break-trigfocus-preempt', h => {
      const target = 'if (sm.mode === \'pinned\' || trigFocus || popFocusWithin) return;';
      return { html: h.replaceAll(target, 'if (sm.mode === \'pinned\' || popFocusWithin) return;'), matched: h.includes(target) };
    }, 'popover-usability', 1],

    // (l2) Break Escape suppressedEl retention -> popover-usability
    ['break-escape-suppression', h => {
      const target = 'if (suppress && prev) sm.suppressedEl = prev;';
      return { html: h.replace(target, 'if (false && prev) sm.suppressedEl = prev;'), matched: h.includes(target) };
    }, 'popover-usability', 1],

    // (l3) Break pinned retention (click renders preview instead of pinned) -> popover-usability
    ['break-pinned-retention', h => {
      const target = "populateAndShow(el, 'pinned');";
      return {
        html: h.replaceAll(target, "populateAndShow(el, 'preview');"),
        matched: h.includes(target),
      };
    }, 'popover-usability', 1],

    // (l4) Break closeTimer hover-into-popover recheck & pointerenter cancellation -> popover-usability
    ['break-closetimer-hover', h => {
      const target = "pop.addEventListener('pointerenter', () => {\n        popHover = true;\n        clearTimeout(sm.closeTimer);\n        sm.closeTimer = 0;\n      });";
      const altTarget = target.replace(/\n/g, '\r\n');
      const target2 = "const liveHovered = Boolean(sm.activeEl && (sm.activeEl.matches(':hover') || pop.matches(':hover')));";
      const target3 = "if (sm.mode === 'preview' && !trigHover && !trigFocus && !popHover && !popFocusWithin && !liveFocused && !liveHovered) {";
      const matched = (h.includes(target) || h.includes(altTarget)) && h.includes(target2) && h.includes(target3);
      const repEnter = "pop.addEventListener('pointerenter', () => { popHover = false; });";
      const next = (h.includes(target) ? h.replace(target, repEnter) : h.replace(altTarget, repEnter))
        .replace(target2, 'const liveHovered = false;')
        .replace(target3, "if (sm.mode === 'preview' && !trigHover && !trigFocus && !popHover && !popFocusWithin && !liveFocused) {");
      return { html: next, matched };
    }, 'popover-usability', 1],
  ];

  const t14PopoverNegative = entry => entry[2] === 'popover-usability';
  const t14Negatives = new Map();
  let t14Specs;
  let t14Positive;
  let t14MutationResults;

  // Keep the close-timer checks exclusive and reuse their fixtures for the remaining checks.
  cases.add("T14/popover-window", async (_results, workRoot) => {
    // (a) + (b tabs) Full multi-view sequence positive check
    const seqPosSpecPath = join(workRoot, 'seq-pos-spec.json');
    const seqPosHtmlPath = join(workRoot, 'seq-pos.html');
    writeFileSync(seqPosSpecPath, JSON.stringify(makeSequenceSpec(), null, 2), 'utf8');
    const rSeqRenderPos = await runNodeAsync(cliScript, ['render', 'sequence', seqPosSpecPath, seqPosHtmlPath]);
    const rSeqCheckPos = rSeqRenderPos.status === 0 ? await verifySequenceDiagram(seqPosHtmlPath) : { status: 'FAIL', violations: [rSeqRenderPos.stderr] };
    const seqPosHtml = existsSync(seqPosHtmlPath) ? readFileSync(seqPosHtmlPath, 'utf8') : '';

    // (b responsive) Responsive [0, 760] positive
    const seqRespSpecPath = join(workRoot, 'seq-resp-spec.json');
    const seqRespHtmlPath = join(workRoot, 'seq-resp.html');
    writeFileSync(seqRespSpecPath, JSON.stringify(makeSequenceSpec({ diagramId: 'seq-resp', layoutMode: 'responsive' }), null, 2), 'utf8');
    const rSeqRenderResp = await runNodeAsync(cliScript, ['render', 'sequence', seqRespSpecPath, seqRespHtmlPath]);
    const rSeqCheckResp = rSeqRenderResp.status === 0 ? await verifySequenceDiagram(seqRespHtmlPath) : { status: 'FAIL' };

    // (c) v3-strict Git + archive subdirectory citations + static verified message + unverified interactive message w/o citations
    const seqStrictRoot = join(workRoot, 'seq-strict-report');
    const seqPkgDir = join(seqStrictRoot, 'sources', 'pkg');
    mkdirSync(seqPkgDir, { recursive: true });
    writeFileSync(join(seqPkgDir, 'ui.ts'), 'export const ui = 1;\nexport const card = 2;\n', 'utf8');
    const seqStrictSpec = makeSequenceSpec({ diagramId: 'seq-strict', citationMode: 'v3-strict', includeCite: true });
    seqStrictSpec.views[0].participants[0].citations = [{
      source: { id: 'arch', kind: 'archive', version: '1.0', sha256: sha256Text('ui'), root: 'archive-root' },
      path: 'sources/pkg/ui.ts', start: 1, end: 2,
    }];
    // Verified non-interactive static message + unverified interactive message with note & no citations must BOTH pass v3-strict
    seqStrictSpec.views[0].messages.splice(2, 0, { id: 'm2_static', from: 'orch', to: 'ui', kind: 'sync', label: 'staticVerifiedPing()' });
    seqStrictSpec.views[0].messages.find(m => m.id === 'm10').note = 'unverified interactive note without citation';
    const seqStrictSpecPath = join(workRoot, 'seq-strict-spec.json');
    const seqStrictHtmlPath = join(seqStrictRoot, 'seq-strict.html');
    writeFileSync(seqStrictSpecPath, JSON.stringify(seqStrictSpec, null, 2), 'utf8');
    const rSeqRenderStrict = await runNodeAsync(cliScript, ['render', 'sequence', seqStrictSpecPath, seqStrictHtmlPath], { cwd: seqStrictRoot });
    const rSeqCheckStrict = rSeqRenderStrict.status === 0 ? await verifySequenceDiagram(seqStrictHtmlPath) : { status: 'FAIL' };
    const seqStrictHtml = existsSync(seqStrictHtmlPath) ? readFileSync(seqStrictHtmlPath, 'utf8') : '';

    // Naturally-tall (>2400px) sequence positive check (verifies long embedded branch without <=2400 false fail)
    const seqTallSpec = {
      diagramId: 'seq-tall-natural',
      title: '超长严格时序图',
      citationMode: 'optional',
      layoutMode: 'tabs',
      views: [{
        id: 'long',
        tabLabel: '长链路',
        participants: [
          { id: 'c', title: 'Client', kind: 'actor', tone: 'blue', summary: 'caller' },
          { id: 's', title: 'Server', kind: 'service', tone: 'green', summary: 'callee' },
        ],
        messages: Array.from({ length: 65 }, (_, idx) => ({
          id: `t${idx + 1}`,
          from: idx % 2 === 0 ? 'c' : 's',
          to: idx % 2 === 0 ? 's' : 'c',
          kind: idx % 2 === 0 ? 'sync' : 'reply',
          label: `stepCall_${idx + 1}()`,
          ...(idx === 0 ? { summary: 'start' } : {}),
        })),
      }],
    };
    const seqTallHtmlPath = join(workRoot, 'seq-tall.html');
    writeFileSync(seqTallHtmlPath, renderSequenceDiagram(seqTallSpec), 'utf8');
    const rSeqCheckTall = await verifySequenceDiagram(seqTallHtmlPath);

    // (d) Wide 6-column 390px narrow scrollRange > 200px + offscreen per-class Escape focus restoration
    const seqWideSpecPath = join(workRoot, 'seq-wide-spec.json');
    const seqWideHtmlPath = join(workRoot, 'seq-wide.html');
    writeFileSync(seqWideSpecPath, JSON.stringify(makeSequenceSpec({ diagramId: 'seq-wide6', wide6: true }), null, 2), 'utf8');
    const rSeqRenderWide = await runNodeAsync(cliScript, ['render', 'sequence', seqWideSpecPath, seqWideHtmlPath]);
    const rSeqCheckWide = rSeqRenderWide.status === 0 ? await verifySequenceDiagram(seqWideHtmlPath) : { status: 'FAIL' };

    t14Positive = { workRoot, seqPosHtml, seqPosHtmlPath, seqRespHtmlPath, seqWideHtmlPath,
      rSeqRenderPos, rSeqCheckPos, rSeqRenderResp, rSeqCheckResp, rSeqRenderStrict,
      rSeqCheckStrict, rSeqCheckTall, rSeqRenderWide, rSeqCheckWide };
    t14Specs = makeSequenceNegativeSpecs(seqPosHtml, seqStrictHtml);
    for (const [label, fn, expCheck, expExit, baseHtml, detailRe] of t14Specs.filter(t14PopoverNegative)) {
      t14Negatives.set(label, await runSequenceNeg(workRoot, label, fn, expCheck, expExit, baseHtml ?? seqPosHtml, detailRe ?? null));
    }
  }, { serial: true, shardCost: 65 });

  cases.add("T14/mutations", async (results) => {
    const record = resultRecorder(results);
    const { workRoot, seqPosHtml, seqPosHtmlPath, seqRespHtmlPath, seqWideHtmlPath } = t14Positive;
    const noJsRespOk = await evalInBrowser(seqRespHtmlPath, null, {
      viewport: { width: 390, height: 844 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId);
      },
      run: async (session, sessionId) => {
        const at390 = await session.eval(`(() => [...document.querySelectorAll('.view-panel')].map(p => ({ id: p.dataset.viewPanel, vis: getComputedStyle(p).display !== 'none' })))()`, sessionId);
        await session.send('Emulation.setDeviceMetricsOverride', { width: 920, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
        const at920 = await session.eval(`(() => [...document.querySelectorAll('.view-panel')].map(p => ({ id: p.dataset.viewPanel, vis: getComputedStyle(p).display !== 'none' })))()`, sessionId);
        return Boolean(
          at390.find(x => x.id === 'compact')?.vis && !at390.find(x => x.id === 'main')?.vis
          && !at920.find(x => x.id === 'compact')?.vis && at920.find(x => x.id === 'main')?.vis,
        );
      },
    });

    const wideScrollRange = await evalInBrowser(seqWideHtmlPath, `(() => {
      const st = document.querySelector('.view-panel.is-active .svg-stage');
      return st ? st.scrollWidth - st.clientWidth : 0;
    })()`, { viewport: { width: 390, height: 844 } });

    // (f) Render rejections (invalid JSON -> exit 2, semantic/geometry specs -> exit 1)
    const badJsonPath = join(workRoot, 'seq-bad-json.json');
    writeFileSync(badJsonPath, '{ not valid json', 'utf8');
    const badJsonRes = await runNodeAsync(cliScript, ['render', 'sequence', badJsonPath, join(workRoot, 'bad.html')]);

    const rejectCases = [
      ['unverified-create', s => { s.views[0].messages.find(m => m.id === 'm6').certainty = 'unverified'; }],
      ['unverified-destroy', s => { s.views[0].messages.find(m => m.id === 'm8').certainty = 'unverified'; }],
      ['unverified-shortcut-act', s => { s.views[0].messages.find(m => m.id === 'm10').activate = 'from'; }],
      ['unverified-explicit-act', s => {
        s.views[0].activations.push({ id: 'act-unv', participant: 'ui', startMsg: 'm10', endMsg: 'm10', tone: 'amber' });
      }],
      ['mixed-act-style', s => { s.views[0].messages[0].activate = 'to'; }],
      ['crossing-explicit-act', s => {
        s.views[0].activations.push({ id: 'act-cross', participant: 'orch', startMsg: 'm3', endMsg: 'm10', tone: 'green' });
      }],
      ['after-destroy-msg', s => {
        s.views[0].messages.splice(9, 0, { id: 'm8x', from: 'worker', to: 'orch', kind: 'async', label: 'late()' });
      }],
      ['after-destroy-explicit-act', s => {
        s.views[0].messages.find(m => m.id === 'm6').activate = false;
        s.views[0].activations.push({ id: 'act-worker-late', participant: 'worker', startMsg: 'm6', endMsg: 'm9', tone: 'green' });
      }],
      ['mismatch-self-kind', s => { s.views[0].messages[0].kind = 'self'; }],
      ['responsive-role-drift', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad1', layoutMode: 'responsive' });
        rs.views[1].participants[0].role = 'changed-role';
        return rs;
      }],
      ['responsive-seqlabel-drift', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad2', layoutMode: 'responsive' });
        rs.views[1].messages[9].seqLabel = 'X99';
        return rs;
      }],
      ['responsive-note-drift', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad3', layoutMode: 'responsive' });
        rs.views[1].messages[1].note = 'drifted note';
        return rs;
      }],
      ['responsive-summary-drift', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad3b', layoutMode: 'responsive' });
        rs.views[1].messages[0].summary = 'drifted summary';
        return rs;
      }],
      ['responsive-add-static-msg', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad4', layoutMode: 'responsive' });
        rs.views[1].messages.push({ id: 'm11', from: 'ui', to: 'orch', kind: 'sync', label: 'extra' });
        return rs;
      }],
      ['responsive-activate-drift', s => {
        const rs = makeSequenceSpec({ diagramId: 'seq-r-bad5', layoutMode: 'responsive' });
        rs.views[1].messages[0].activate = false;
        return rs;
      }],
      ['strict-frag-missing-cite', s => {
        const ss = makeSequenceSpec({ diagramId: 'seq-s-bad', citationMode: 'v3-strict', includeCite: true });
        ss.views[0].fragments[1].citations = [];
        return ss;
      }],
      ['nested-equal-operand', s => {
        s.views[0].fragments[2].operands[0].messageIds = ['m6', 'm7', 'm8'];
      }],
    ];
    const seqRejectResults = [];
    for (const [label, fn] of rejectCases) {
      const sp = makeSequenceSpec();
      const maybeNew = fn(sp);
      const specObj = maybeNew ?? sp;
      const p = join(workRoot, `seq-rej-${label}.json`);
      writeFileSync(p, JSON.stringify(specObj, null, 2), 'utf8');
      const r = await runNodeAsync(cliScript, ['render', 'sequence', p, join(workRoot, `seq-rej-${label}.html`)]);
      seqRejectResults.push({ label, status: r.status, ok: r.status === 1 });
    }

    for (const [label, fn, expCheck, expExit, baseHtml, detailRe] of t14Specs.filter(entry => !t14PopoverNegative(entry))) {
      t14Negatives.set(label, await runSequenceNeg(workRoot, label, fn, expCheck, expExit, baseHtml ?? seqPosHtml, detailRe ?? null));
    }

    const seqReducedProbe = await recordReducedMotion('sequence', seqPosHtmlPath, record);
    await recordEmbeddedDrawers('sequence', seqPosHtmlPath, workRoot, record);
    t14MutationResults = { noJsRespOk, wideScrollRange, badJsonRes, seqRejectResults, seqReducedProbe };
  }, { after: ['T14/popover-window'], cost: 340 });

  cases.add("T14", async (results) => {
    const record = resultRecorder(results);
    const { rSeqRenderPos, rSeqCheckPos, rSeqRenderResp, rSeqCheckResp, rSeqRenderStrict,
      rSeqCheckStrict, rSeqCheckTall, rSeqRenderWide, rSeqCheckWide } = t14Positive;
    const { noJsRespOk, wideScrollRange, badJsonRes, seqRejectResults, seqReducedProbe } = t14MutationResults;
    const seqNegs = t14Specs.map(([label]) => t14Negatives.get(label));
    const seqReducedOk = seqReducedProbe.passed;

    const t14Passed = rSeqRenderPos.status === 0
      && rSeqCheckPos.status === 'PASS'
      && seqReducedOk
      && rSeqRenderResp.status === 0
      && rSeqCheckResp.status === 'PASS'
      && noJsRespOk === true
      && rSeqRenderStrict.status === 0
      && rSeqCheckStrict.status === 'PASS'
      && rSeqCheckTall.status === 'PASS'
      && rSeqRenderWide.status === 0
      && rSeqCheckWide.status === 'PASS'
      && wideScrollRange > 200
      && badJsonRes.status === 2
      && seqRejectResults.every(x => x.ok)
      && seqNegs.every(n => n.ok);

    record(
      'T14: Sequence diagram matrix (lifecycle create/destroy, mutually exclusive activations, unified motion + reduced-motion parity, alt->loop nested, tabs/responsive no-JS, v3-strict, tall >2400px, wide 390px, rpr-* & verified-mutation negative suite)',
      t14Passed,
      {
        posStatus: rSeqCheckPos.status,
        seqReducedProbe,
        respStatus: rSeqCheckResp.status,
        noJsRespOk,
        strictStatus: rSeqCheckStrict.status,
        tallStatus: rSeqCheckTall.status,
        wideStatus: rSeqCheckWide.status,
        wideScrollRange,
        badJsonExit: badJsonRes.status,
        rejects: seqRejectResults,
        negs: seqNegs,
        posViolations: rSeqCheckPos.violations,
        respViolations: rSeqCheckResp.violations,
        strictViolations: rSeqCheckStrict.violations,
        tallViolations: rSeqCheckTall.violations,
        wideViolations: rSeqCheckWide.violations,
      },
    );
  }, { after: ['T14/popover-window', 'T14/mutations'] });

  // === T15: Scenario Diagram End-to-End Positive & Verified-Mutation Negative Matrix ===
  let rLcDocPass = false;
  let rLcDocCheck;
  cases.add("T15/lifecycle-doc", async (_results, workRoot) => {
    // P4b: Verify references/lifecycle.md skeleton renders & checks PASS (guards doc observation badge width)
    const lcDocMd = readFileSync(resolve(skillRoot, 'references', 'lifecycle.md'), 'utf8');
    const lcDocMatch = lcDocMd.match(/## 3\.[^\r\n]*[\r\n]+```json[\r\n]+([\s\S]*?)[\r\n]+```/);
    if (lcDocMatch) {
      const lcDocSpecPath = join(workRoot, 'lc-doc-skel.json');
      const lcDocHtmlPath = join(workRoot, 'lc-doc-skel.html');
      writeFileSync(lcDocSpecPath, lcDocMatch[1], 'utf8');
      const rLcDocRender = await runNodeAsync(cliScript, ['render', 'lifecycle', lcDocSpecPath, lcDocHtmlPath]);
      if (rLcDocRender.status === 0) {
        rLcDocCheck = await verifyLifecycleDiagram(lcDocHtmlPath);
        rLcDocPass = rLcDocCheck.status === 'PASS';
      }
    }
  }, { serial: true });
  cases.add("T15", async (results, workRoot) => {
    const record = resultRecorder(results);
    const cGit1 = { source: GIT_SOURCE, path: 'src/orchestrator/dispatch.ts', start: 12, end: 48 };
    const cGit2 = { source: GIT_SOURCE, path: 'src/orchestrator/worker.ts', start: 20, end: 64 };
    const cGit3 = { source: GIT_SOURCE, path: 'src/orchestrator/aggregate.ts', start: 5, end: 36 };

    // P1: 3-col dual-state routing + shared field + same-slot bi-dir + async abort stage separation (optional)
    const p1Spec = {
      diagramId: 'scen-p1-dual-abort',
      title: '双状态路由与异步中止推演（P1）',
      subtitle: '3 列固定拓扑 · 共享字段 · 同槽正反向 · 异步中止阶段分离',
      scenarioBadge: '示意场景：研究任务复用与中止',
      citationMode: 'optional',
      entryStepId: 'p1-s1',
      columns: [
        { id: 'caller', title: '主控会话' },
        { id: 'router', title: '调度表' },
        { id: 'worker', title: '子代理' },
      ],
      zones: [
        { id: 'z-ctrl', label: '控制面', tone: 'blue', columnIds: ['caller', 'router'] },
        { id: 'z-exec', label: '执行面', tone: 'green', columnIds: ['worker'] },
      ],
      nodes: [
        {
          id: 'parent', columnId: 'caller', title: '主控会话', code: 'Parent', tone: 'blue',
          headBadge: { key: 'agentStatus' },
          blocks: [{
            id: 'actions', kind: 'slots',
            items: [
              { id: 'sl-send', kicker: '① 派发/续传', title: 'send(handle)', tone: 'green', mechanismId: 'M1' },
              { id: 'sl-abort', kicker: '② 异步中止', title: 'abort(handle)', tone: 'red', mechanismId: 'M3' },
            ],
          }],
          citations: [{ label: '主控文档', href: 'https://example.com/parent' }],
        },
        {
          id: 'registry', columnId: 'router', title: '路由注册表', code: 'Registry', tone: 'purple',
          blocks: [{
            id: 'state-rows', kind: 'fields', layout: 'rows',
            items: [
              { key: 'agentStatus', label: '状态', style: 'pill' },
              { key: 'handleId', label: '句柄', style: 'text' },
            ],
          }],
        },
        {
          id: 'runner', columnId: 'worker', title: '后台执行器', code: 'Worker', tone: 'green',
          blocks: [{ id: 'ctx', kind: 'track', heading: '轮次上下文', slotCount: 2 }],
        },
      ],
      edges: [
        { id: 'e-send', from: 'parent', to: 'registry', fromSlot: 'sl-send', action: '派发或复用', tone: 'green' },
        { id: 'e-reply', from: 'registry', to: 'parent', toSlot: 'sl-send', action: '回传句柄', tone: 'blue' },
        { id: 'e-run', from: 'registry', to: 'runner', action: '投递指令', tone: 'green' },
        { id: 'e-abort', from: 'parent', to: 'registry', fromSlot: 'sl-abort', action: '请求中止', tone: 'red' },
        { id: 'e-sig', from: 'registry', to: 'runner', action: '下发取消', tone: 'red' },
        { id: 'e-ack', from: 'runner', to: 'registry', action: '确认已退出', tone: 'amber' },
      ],
      mechanisms: [
        { id: 'M0', title: '空闲基线', tone: 'slate', guard: '无活跃句柄', effect: '保持 idle' },
        { id: 'M1', title: '创建并绑定句柄', tone: 'green', guard: '句柄不存在', effect: '签发句柄并回传主控', citations: [{ label: '新建派发说明', href: 'https://example.com/m1-spawn' }] },
        { id: 'M2', title: '复用运行中上下文', tone: 'blue', guard: '句柄处于 running', effect: '追加指令至同一执行器', citations: [{ label: '续传复用说明', href: 'https://example.com/m2-reuse' }] },
        { id: 'M3', title: '投递异步中止', tone: 'red', stage: 'request', stageGroup: 'abort', guard: 'running', effect: '进入 cancelling' },
        { id: 'M4', title: '检查点确认退出', tone: 'amber', stage: 'acknowledge', stageGroup: 'abort', guard: 'cancelling', effect: '回写 cancelled' },
      ],
      initialFields: {
        agentStatus: { text: 'idle', tone: 'slate' },
        handleId: { text: '—', tone: 'slate' },
      },
      steps: [
        { id: 'p1-s1', shortLabel: '1. 空闲', title: '前置空闲态', tone: 'slate', mechanismIds: ['M0'], caption: '无活跃句柄。', hops: [] },
        {
          id: 'p1-s2', shortLabel: '2. 新建', title: '首次派发并回传句柄', tone: 'green', mechanismIds: ['M1'],
          caption: '签发 agent#1 并反向回传句柄。',
          highlightSlots: ['sl-send'],
          hops: [
            { id: 'h1', edgeId: 'e-send', mechanismId: 'M1', capsule: '① 派发新任务', handle: 'agent#1', tone: 'green' },
            { id: 'h2', edgeId: 'e-run', mechanismId: 'M1', capsule: '启动第 1 轮', tone: 'green', after: ['h1'] },
            { id: 'h3', edgeId: 'e-reply', mechanismId: 'M1', capsule: '返回 agent#1', tone: 'blue', after: ['h1'] },
          ],
          fieldDeltas: [
            { key: 'agentStatus', text: 'running', tone: 'green' },
            { key: 'handleId', text: 'agent#1', tone: 'blue' },
          ],
          trackUpdates: [{ nodeId: 'runner', blockId: 'ctx', slots: [{ kind: 'active', tone: 'green', tag: 'T1', text: '检索索引' }, { kind: 'empty', tone: 'slate', tag: 'T2', text: '待命' }] }],
        },
        {
          id: 'p1-s3', shortLabel: '3. 复用', title: '同句柄续传指令', tone: 'blue', mechanismIds: ['M2'],
          caption: '共用 e-send/e-run 边绑定 M2 续传。',
          highlightSlots: ['sl-send'],
          hops: [
            { id: 'h4', edgeId: 'e-send', mechanismId: 'M2', capsule: '续传 agent#1', handle: 'agent#1', payload: '补查日志', tone: 'blue' },
            { id: 'h5', edgeId: 'e-run', mechanismId: 'M2', capsule: '追加第 2 轮', tone: 'blue', after: ['h4'] },
          ],
          trackUpdates: [{ nodeId: 'runner', blockId: 'ctx', slots: [{ kind: 'kept', tone: 'slate', tag: 'T1', text: '检索索引' }, { kind: 'active', tone: 'blue', tag: 'T2', text: '补查日志' }] }],
        },
        {
          id: 'p1-s4', shortLabel: '4. 取消', title: '发起中止请求', tone: 'red', mechanismIds: ['M3'],
          caption: '发出中止信号，尚未退出。',
          highlightSlots: ['sl-abort'],
          hops: [
            { id: 'h6', edgeId: 'e-abort', mechanismId: 'M3', capsule: '② 请求中止', tone: 'red' },
            { id: 'h7', edgeId: 'e-sig', mechanismId: 'M3', capsule: '下发 AbortSignal', tone: 'red', after: ['h6'] },
          ],
          fieldDeltas: [{ key: 'agentStatus', text: 'cancelling', tone: 'amber' }],
        },
        {
          id: 'p1-s5', shortLabel: '5. 退出', title: '确认退出回写', tone: 'amber', mechanismIds: ['M4'],
          caption: '子代理反向回传取消终态。',
          hops: [{ id: 'h8', edgeId: 'e-ack', mechanismId: 'M4', capsule: '确认已取消', tone: 'amber' }],
          fieldDeltas: [{ key: 'agentStatus', text: 'cancelled', tone: 'red' }],
        },
      ],
    };

    const p1SpecPath = join(workRoot, 'scen-p1.spec.json');
    const p1HtmlPath = join(workRoot, 'scen-p1.html');
    writeFileSync(p1SpecPath, JSON.stringify(p1Spec, null, 2), 'utf8');
    const rScenRenderP1 = await runNodeAsync(cliScript, ['render', 'scenario', p1SpecPath, p1HtmlPath]);
    await recordReducedMotion('scenario', p1HtmlPath, record);
    await recordEmbeddedDrawers('scenario', p1HtmlPath, workRoot, record);
    const rScenCheckP1 = rScenRenderP1.status === 0 ? await verifyScenarioDiagram(p1HtmlPath) : { status: 'FAIL' };
    const p1HtmlText = existsSync(p1HtmlPath) ? readFileSync(p1HtmlPath, 'utf8') : '';

    // P2: 4-col parallel fan-out + same-column vertical wide capsule + reverse fan-in + v3-strict (Git + archive subdir)
    const p2ArchiveRoot = join(workRoot, 'scen-p2-strict-report');
    const p2SrcDir = join(p2ArchiveRoot, 'sources', 'orch');
    mkdirSync(p2SrcDir, { recursive: true });
    writeFileSync(join(p2SrcDir, 'fanout.js'), 'export function fanout() { return true; }\nexport function join() { return true; }\n', 'utf8');
    const cArch = { source: { id: 'orch-arch', kind: 'archive', version: '1.0', sha256: sha256Text('orch'), root: 'archive-root' }, path: 'sources/orch/fanout.js', start: 1, end: 2 };

    const p2Spec = {
      diagramId: 'scen-p2-fanout-strict',
      title: '4 列并行扇出与反向汇聚（v3-strict）',
      subtitle: '覆盖 4 列、同列竖向宽胶囊、并行扇出与反向汇总',
      scenarioBadge: '示意场景：双路并发检索与汇总',
      citationMode: 'v3-strict',
      entryStepId: 'p2-s1',
      columns: [
        { id: 'gw', title: '网关' },
        { id: 'coord', title: '协调器' },
        { id: 'pool', title: '并发池' },
        { id: 'store', title: '结果库' },
      ],
      zones: [
        { id: 'z-front', label: '接入与协调', tone: 'blue', columnIds: ['gw', 'coord'] },
        { id: 'z-workers', label: '并行工作域', tone: 'green', columnIds: ['pool'] },
      ],
      nodes: [
        { id: 'gateway', columnId: 'gw', title: '入口网关', code: 'Gateway', tone: 'blue', summary: '鉴权并派发任务', citations: [cGit1] },
        {
          id: 'coordNode', columnId: 'coord', title: '任务协调器', code: 'Coordinator', tone: 'purple',
          blocks: [{ id: 'cf', kind: 'fields', items: [{ key: 'phase', label: '编排阶段', style: 'pill' }] }],
          citations: [cArch],
        },
        { id: 'w1', columnId: 'pool', title: '检索节点 A', code: 'WorkerA', tone: 'green', summary: '负责主索引分片', citations: [cGit2] },
        { id: 'w2', columnId: 'pool', title: '检索节点 B', code: 'WorkerB', tone: 'green', summary: '负责归档分片与汇总', citations: [cGit2] },
        { id: 'sink', columnId: 'store', title: '归档结果库', code: 'ResultStore', tone: 'amber', summary: '持久化最终摘要', citations: [cGit3] },
      ],
      edges: [
        { id: 'e-in', from: 'gateway', to: 'coordNode', action: '提交批次', tone: 'blue' },
        { id: 'e-f1', from: 'coordNode', to: 'w1', action: '派发分片 A', tone: 'green' },
        { id: 'e-f2', from: 'coordNode', to: 'w2', action: '派发分片 B', tone: 'green' },
        { id: 'e-v12', from: 'w1', to: 'w2', action: '同列同步检查点', tone: 'blue' },
        { id: 'e-save', from: 'w2', to: 'sink', action: '写入归档', tone: 'amber' },
        { id: 'e-ret', from: 'w2', to: 'coordNode', action: '回传汇总', tone: 'purple' },
      ],
      mechanisms: [
        { id: 'M1', title: '并发扇出派发', tone: 'green', guard: '配额充足', effect: '同时派发 A/B 两路', citations: [cGit1] },
        { id: 'M2', title: '同列检查点协同与汇总', tone: 'purple', guard: '双路完成', effect: '落库并反向回写协调器', citations: [cGit3] },
      ],
      initialFields: { phase: { text: 'queued', tone: 'slate' } },
      steps: [
        {
          id: 'p2-s1', shortLabel: '1. 扇出', title: '接收请求并双路扇出', tone: 'green', mechanismIds: ['M1'],
          caption: '网关提交后协调器并行派发 A/B 节点。',
          hops: [
            { id: 'h1', edgeId: 'e-in', mechanismId: 'M1', capsule: '提交并发任务', tone: 'blue' },
            { id: 'h2', edgeId: 'e-f1', mechanismId: 'M1', capsule: '扇出分片 A', tone: 'green', after: ['h1'] },
            { id: 'h3', edgeId: 'e-f2', mechanismId: 'M1', capsule: '扇出分片 B', tone: 'green', after: ['h1'] },
          ],
          fieldDeltas: [{ key: 'phase', text: 'running', tone: 'green' }],
        },
        {
          id: 'p2-s2', shortLabel: '2. 汇聚', title: '同列宽胶囊同步并反向回写', tone: 'purple', mechanismIds: ['M2'],
          caption: 'A 与 B 同列同步检查点后写库并反向汇报协调器。',
          hops: [
            { id: 'h4', edgeId: 'e-v12', mechanismId: 'M2', capsule: '同步分片检查点摘要', tone: 'blue' },
            { id: 'h5', edgeId: 'e-save', mechanismId: 'M2', capsule: '落盘最终结果', tone: 'amber', after: ['h4'] },
            { id: 'h6', edgeId: 'e-ret', mechanismId: 'M2', capsule: '反向汇总完成', tone: 'purple', after: ['h4'] },
          ],
          fieldDeltas: [{ key: 'phase', text: 'done', tone: 'purple' }],
        },
      ],
    };
    const p2SpecPath = join(workRoot, 'scen-p2.spec.json');
    const p2HtmlPath = join(p2ArchiveRoot, 'scen-p2.html');
    writeFileSync(p2SpecPath, JSON.stringify(p2Spec, null, 2), 'utf8');
    const rScenRenderP2 = await runNodeAsync(cliScript, ['render', 'scenario', p2SpecPath, p2HtmlPath], { cwd: p2ArchiveRoot });
    const rScenCheckP2 = rScenRenderP2.status === 0 ? await verifyScenarioDiagram(p2HtmlPath) : { status: 'FAIL' };

    // P3: 2-step zero-hop-first-step fixture + two cards with same-named `history` tracks (r1 conditions 1 & 5)
    const p3Spec = {
      diagramId: 'scen-p3-two-step-tracks',
      title: '支付幂等网关两拍演进与双局部轨道（P3）',
      citationMode: 'optional',
      entryStepId: 'p3-s1',
      columns: [{ id: 'gw', title: '支付网关' }, { id: 'ledger', title: '幂等账本' }],
      nodes: [
        {
          id: 'payGw', columnId: 'gw', title: '支付网关', code: 'PayGateway', tone: 'blue',
          blocks: [{ id: 'history', kind: 'track', heading: '网关请求轨', slotCount: 2 }],
        },
        {
          id: 'idempLedger', columnId: 'ledger', title: '幂等账本', code: 'Ledger', tone: 'green',
          blocks: [{ id: 'history', kind: 'track', heading: '账本落库轨', slotCount: 2 }],
        },
      ],
      edges: [{ id: 'e-pay', from: 'payGw', to: 'idempLedger', action: '写入幂等键', tone: 'green' }],
      mechanisms: [
        { id: 'M0', title: '初始空账本', tone: 'slate', guard: '无交易记录', effect: '双轨道待命' },
        { id: 'M1', title: '首次扣款落账', tone: 'green', guard: '幂等键未命中', effect: '两张卡各自更新同名 history 轨' },
      ],
      initialFields: { idemKey: { text: 'none', tone: 'slate' } },
      steps: [
        { id: 'p3-s1', shortLabel: '1. 待命', title: '零跳前置基线', tone: 'slate', mechanismIds: ['M0'], caption: '首拍零 hop，专验两拍终拍停与重播。', hops: [] },
        {
          id: 'p3-s2', shortLabel: '2. 扣款', title: '首笔扣款落账', tone: 'green', mechanismIds: ['M1'],
          caption: '写入幂等键并同步更新两张卡各自同名 history 轨道。',
          hops: [{ id: 'h1', edgeId: 'e-pay', mechanismId: 'M1', capsule: '扣款 key=ord-9', tone: 'green' }],
          fieldDeltas: [{ key: 'idemKey', text: 'ord-9', tone: 'green' }],
          trackUpdates: [
            { nodeId: 'payGw', blockId: 'history', slots: [{ kind: 'active', tone: 'blue', tag: 'Req1', text: '发送 ord-9' }, { kind: 'empty', tone: 'slate', tag: 'Req2', text: '空' }] },
            { nodeId: 'idempLedger', blockId: 'history', slots: [{ kind: 'active', tone: 'green', tag: 'Row1', text: '已锁 ord-9' }, { kind: 'empty', tone: 'slate', tag: 'Row2', text: '空' }] },
          ],
        },
      ],
    };
    const p3SpecPath = join(workRoot, 'scen-p3.spec.json');
    const p3HtmlPath = join(workRoot, 'scen-p3.html');
    writeFileSync(p3SpecPath, JSON.stringify(p3Spec, null, 2), 'utf8');
    const rScenRenderP3 = await runNodeAsync(cliScript, ['render', 'scenario', p3SpecPath, p3HtmlPath]);
    const rScenCheckP3 = rScenRenderP3.status === 0 ? await verifyScenarioDiagram(p3HtmlPath) : { status: 'FAIL' };

    // P4: Extract minimal skeleton directly from references/scenario.md -> render -> check PASS
    const scenDocMd = readFileSync(resolve(skillRoot, 'references', 'scenario.md'), 'utf8');
    const scenDocMatch = scenDocMd.match(/## 3\.[^\r\n]*[\r\n]+```json[\r\n]+([\s\S]*?)[\r\n]+```/);
    let rScenDocPass = false;
    if (scenDocMatch) {
      const docSpecPath = join(workRoot, 'scen-doc-skel.json');
      const docHtmlPath = join(workRoot, 'scen-doc-skel.html');
      writeFileSync(docSpecPath, scenDocMatch[1], 'utf8');
      const rDocRender = await runNodeAsync(cliScript, ['render', 'scenario', docSpecPath, docHtmlPath]);
      const rDocCheck = rDocRender.status === 0 ? await verifyScenarioDiagram(docHtmlPath) : { status: 'FAIL' };
      rScenDocPass = rDocRender.status === 0 && rDocCheck.status === 'PASS';
    }

    // P5: 4-col dual-zone scenario with 0 cross-zone edges fits 1440px desktop embedded stage (<= 998px) without horizontal scroll & uses CJK sans for .mech-link-btn
    const p5Spec = {
      diagramId: 'scen-p5-dual-zone-4col',
      title: '双路径断线与休眠恢复对照推演',
      subtitle: '验证 4 列双分区无跨区边场景图在 1440px 报告正文栏免横滚展示',
      scenarioBadge: '示意场景：双路径并行恢复',
      citationMode: 'optional',
      entryStepId: 's1',
      columns: [
        { id: 'c1', title: '路径 A 宿主' },
        { id: 'c2', title: '路径 A 守护' },
        { id: 'c3', title: '路径 B 节点' },
        { id: 'c4', title: '路径 B 终端' },
      ],
      zones: [
        { id: 'za', label: '路径 A：内存留存与重放', tone: 'blue', columnIds: ['c1', 'c2'] },
        { id: 'zb', label: '路径 B：休眠排空与重挂', tone: 'green', columnIds: ['c3', 'c4'] },
      ],
      nodes: [
        {
          id: 'n1', columnId: 'c1', title: '客户端记忆与连接', code: 'InMemoryPersist', tone: 'blue',
          headBadge: { key: 'st1' },
          blocks: [{ id: 's1', kind: 'slots', items: [
            { id: 'sl-a1', kicker: '分支 1', title: '原绑定有效', desc: '复用原会话编号', tone: 'green', mechanismId: 'M1' },
            { id: 'sl-a2', kicker: '分支 2', title: '连接失效重建', desc: '按预算拼接重放', tone: 'amber', mechanismId: 'M1' },
          ] }],
          popover: { body: '维护客户端绑定与历史缓存。' },
        },
        {
          id: 'n2', columnId: 'c2', title: '守护内存代理实例', code: 'ProxyInstance', tone: 'blue',
          headBadge: { key: 'st2' },
          blocks: [{ id: 'f2', kind: 'fields', layout: 'rows', items: [
            { key: 'sess', label: '远端会话号', style: 'text' },
            { key: 'replay', label: '注入重放', style: 'text' },
          ] }],
          popover: { body: '托管容器内代理会话实例。' },
        },
        {
          id: 'n3', columnId: 'c3', title: '长驻节点与订阅表', code: 'DurableWatch', tone: 'green',
          headBadge: { key: 'st3' },
          blocks: [{ id: 'f3', kind: 'fields', layout: 'rows', items: [
            { key: 'rows', label: '持久化订阅', style: 'text' },
          ] }],
          popover: { body: '休眠排空期间持久化订阅列表。' },
        },
        {
          id: 'n4', columnId: 'c4', title: '在线与离线终端', code: 'conn#1 vs conn#2', tone: 'green',
          headBadge: { key: 'st4' },
          blocks: [{ id: 't4', kind: 'track', heading: '终端重挂轨', slotCount: 2 }],
          popover: { body: '对比在线终端与离线终端的恢复差异。' },
        },
      ],
      edges: [
        { id: 'ea1', from: 'n1', to: 'n2', fromSlot: 'sl-a1', action: '直连复用', tone: 'green' },
        { id: 'ea2', from: 'n2', to: 'n1', action: '实例已断开', tone: 'red' },
        { id: 'ea3', from: 'n1', to: 'n2', fromSlot: 'sl-a2', action: '预算拼接重放', tone: 'amber' },
        { id: 'eb1', from: 'n4', to: 'n3', action: '建立双订阅', tone: 'blue' },
        { id: 'eb2', from: 'n3', to: 'n4', action: '恢复在线连接', tone: 'green' },
        { id: 'eb3', from: 'n3', to: 'n4', action: '清理离线订阅', tone: 'amber' },
      ],
      mechanisms: [
        { id: 'M0', title: '基线双路径正常运行态', tone: 'slate', guard: '两侧连接均正常', effect: '等待断线或休眠事件' },
        { id: 'M1', title: '路径 A 断线重建与重放', tone: 'amber', guard: '原实例失联', effect: '新建会话并注入历史摘要' },
        { id: 'M2', title: '路径 B 休眠唤醒按需重挂', tone: 'green', guard: '节点唤醒', effect: '恢复在线连接并清理离线记录' },
      ],
      initialFields: {
        st1: { text: '已绑定', tone: 'blue' },
        st2: { text: '运行中', tone: 'green' },
        sess: { text: 'sess_1', tone: 'blue' },
        replay: { text: '无重放', tone: 'slate' },
        st3: { text: 'open', tone: 'green' },
        rows: { text: 'conn#1, #2', tone: 'blue' },
        st4: { text: '双窗在线', tone: 'green' },
      },
      steps: [
        { id: 's1', shortLabel: '1. 基线', title: '双路径稳态运行', tone: 'slate', mechanismIds: ['M0'], caption: '两条路径均处于正常连接基线。', hops: [] },
        {
          id: 's2', shortLabel: '2. A 断线', title: '路径 A 失效并重建重放', tone: 'amber', mechanismIds: ['M1'],
          caption: '原代理断开后按预算重放历史。',
          highlightSlots: ['sl-a1', 'sl-a2'],
          hops: [
            { id: 'ha1', edgeId: 'ea1', mechanismId: 'M1', capsule: '尝试复用旧绑定', tone: 'green' },
            { id: 'ha2', edgeId: 'ea2', mechanismId: 'M1', capsule: '旧代理实例已断开', tone: 'red', after: ['ha1'] },
            { id: 'ha3', edgeId: 'ea3', mechanismId: 'M1', capsule: '取 50 条拼 12k 预算', tone: 'amber', after: ['ha2'] },
          ],
          fieldDeltas: [
            { key: 'st1', text: '失效重建', tone: 'amber' },
            { key: 'sess', text: 'sess_2 (新)', tone: 'amber' },
            { key: 'replay', text: '50 条 / 12k', tone: 'amber' },
          ],
        },
        {
          id: 's3', shortLabel: '3. B 唤醒', title: '路径 B 唤醒重挂与清理', tone: 'green', mechanismIds: ['M2'],
          caption: '仅恢复在网终端并清理离线订阅。',
          hops: [
            { id: 'hb1', edgeId: 'eb1', mechanismId: 'M2', capsule: '两窗口建立订阅', tone: 'blue' },
            { id: 'hb2', edgeId: 'eb2', mechanismId: 'M2', capsule: 'conn#1 获第 0 帧', tone: 'green', after: ['hb1'] },
            { id: 'hb3', edgeId: 'eb3', mechanismId: 'M2', capsule: '删 conn#2 离线订阅', tone: 'amber', after: ['hb1'] },
          ],
          fieldDeltas: [
            { key: 'st3', text: 'sleeping', tone: 'amber' },
            { key: 'rows', text: '仅留 conn#1', tone: 'green' },
            { key: 'st4', text: '1 在网 / 2 离线', tone: 'amber' },
          ],
          trackUpdates: [{
            nodeId: 'n4', blockId: 't4',
            slots: [
              { kind: 'active', tone: 'green', tag: 'conn#1', text: '唤醒自动重挂' },
              { kind: 'kept', tone: 'slate', tag: 'conn#2', text: '离线订阅已删' },
            ],
          }],
        },
      ],
    };
    const p5SpecPath = join(workRoot, 'scen-p5.spec.json');
    const p5HtmlPath = join(workRoot, 'scen-p5.html');
    writeFileSync(p5SpecPath, JSON.stringify(p5Spec, null, 2), 'utf8');
    const rScenRenderP5 = await runNodeAsync(cliScript, ['render', 'scenario', p5SpecPath, p5HtmlPath]);
    const rScenCheckP5 = rScenRenderP5.status === 0 ? await verifyScenarioDiagram(p5HtmlPath) : { status: 'FAIL' };
    const p5EmbedHostPath = join(workRoot, 'scen-p5-embed-host.html');
    writeFileSync(
      p5EmbedHostPath,
      `<!doctype html><html><body style="margin:0"><iframe id="f" src="${pathToFileURL(p5HtmlPath).href}" style="width:1022px;height:760px;border:0;display:block"></iframe></body></html>`,
      'utf8',
    );
    const p5Probe = rScenRenderP5.status === 0
      ? await evalInBrowser(p5EmbedHostPath, `(async () => {
          const f = document.getElementById('f');
          for (let i = 0; i < 40; i += 1) {
            if (f.contentDocument?.getElementById('scenario-svg-stage')) break;
            await new Promise(r => setTimeout(r, 30));
          }
          const d = f.contentDocument;
          const stage = d.getElementById('scenario-svg-stage');
          const btn = d.getElementById('active-mech-btn');
          const tag = d.getElementById('step-counter');
          return {
            embedded: d.documentElement.dataset.embedded || null,
            clientW: stage ? Math.round(stage.clientWidth) : 0,
            scrollW: stage ? Math.round(stage.scrollWidth) : 0,
            mechFont: btn ? getComputedStyle(btn).fontFamily : '',
            tagFont: tag ? getComputedStyle(tag).fontFamily : '',
          };
        })()`, { viewport: { width: 1440, height: 900 } })
      : null;
    const monoFallbackFiles = ['render-flow.mjs', 'render-class.mjs', 'render-lifecycle.mjs', 'render-sequence.mjs', 'render-scenario.mjs'];
    const allMonoHaveCjkFallback = monoFallbackFiles.every(fn =>
      readFileSync(resolve(here, fn), 'utf8').includes('"Noto Sans SC", "PingFang SC", "Microsoft YaHei", monospace'),
    );

    // P5b (A-1 regression): 4-col narrow card (w=184) with short field label + medium-long style:"pill" value passes content-fit
    const p5PillSpec = {
      diagramId: 'scen-p5b-4col-narrow-pill',
      title: '4 列窄卡短标签胶囊字段回归',
      subtitle: '验证 4 列最小宽 184 卡内短标签配中长 pill 不发生 content-fit 溢出',
      scenarioBadge: '示意场景：4 列窄卡胶囊',
      citationMode: 'optional',
      entryStepId: 's1',
      columns: [
        { id: 'c1', title: '列 1' },
        { id: 'c2', title: '列 2' },
        { id: 'c3', title: '列 3' },
        { id: 'c4', title: '列 4' },
      ],
      nodes: [
        { id: 'n1', columnId: 'c1', title: '入口', tone: 'blue', blocks: [], summary: '发起请求', popover: { body: '入口节点。' } },
        { id: 'n2', columnId: 'c2', title: '路由', tone: 'purple', blocks: [], summary: '转发路由', popover: { body: '路由节点。' } },
        {
          id: 'n3', columnId: 'c3', title: '终端', tone: 'green',
          blocks: [{ id: 'f3', kind: 'fields', layout: 'rows', items: [{ key: 'connState', label: '状态', style: 'pill' }] }],
          popover: { body: '展示短标签配中长 pill 字段。' },
        },
        { id: 'n4', columnId: 'c4', title: '观测', tone: 'amber', blocks: [], summary: '记录结果', popover: { body: '观测节点。' } },
      ],
      edges: [
        { id: 'e12', from: 'n1', to: 'n2', action: '派发', tone: 'blue' },
        { id: 'e23', from: 'n2', to: 'n3', action: '同步', tone: 'green' },
        { id: 'e34', from: 'n3', to: 'n4', action: '上报', tone: 'amber' },
      ],
      mechanisms: [
        { id: 'M0', title: '基线态', tone: 'slate', guard: '初始', effect: '等待' },
        { id: 'M1', title: '状态变更', tone: 'green', guard: '收到同步', effect: '更新状态胶囊' },
      ],
      initialFields: { connState: { text: '双窗在线', tone: 'green' } },
      steps: [
        { id: 's1', shortLabel: '1. 基线', title: '初始基线', tone: 'slate', mechanismIds: ['M0'], caption: '基线态。', hops: [] },
        {
          id: 's2', shortLabel: '2. 变更', title: '半数离线', tone: 'amber', mechanismIds: ['M1'],
          caption: '更新短标签胶囊为中长状态文本。',
          hops: [
            { id: 'h1', edgeId: 'e12', mechanismId: 'M1', capsule: '派发检查', tone: 'blue' },
            { id: 'h2', edgeId: 'e23', mechanismId: 'M1', capsule: '同步在线态', tone: 'green', after: ['h1'] },
            { id: 'h3', edgeId: 'e34', mechanismId: 'M1', capsule: '上报观测', tone: 'amber', after: ['h2'] },
          ],
          fieldDeltas: [{ key: 'connState', text: '1 在网 / 2 离线', tone: 'amber' }],
        },
      ],
    };
    const p5PillSpecPath = join(workRoot, 'scen-p5b-pill.spec.json');
    const p5PillHtmlPath = join(workRoot, 'scen-p5b-pill.html');
    writeFileSync(p5PillSpecPath, JSON.stringify(p5PillSpec, null, 2), 'utf8');
    const rScenRenderP5b = await runNodeAsync(cliScript, ['render', 'scenario', p5PillSpecPath, p5PillHtmlPath]);
    const rScenCheckP5b = rScenRenderP5b.status === 0 ? await verifyScenarioDiagram(p5PillHtmlPath) : { status: 'FAIL' };

    const p5CompactOk = Boolean(
      rScenRenderP5.status === 0
      && rScenCheckP5.status === 'PASS'
      && (rScenRenderP5.json?.layoutMetrics?.minReadableWidth ?? 9999) <= 980
      && p5Probe?.embedded === '1'
      && p5Probe?.clientW >= 990
      && p5Probe?.scrollW <= p5Probe?.clientW + 1
      && !/JetBrains Mono|Consolas/i.test(p5Probe?.mechFont ?? '')
      && !/JetBrains Mono|Consolas/i.test(p5Probe?.tagFont ?? '')
      && allMonoHaveCjkFallback
      && rScenRenderP5b.status === 0
      && rScenCheckP5b.status === 'PASS',
    );

    // CLI bad JSON -> exit 2, single-step invalid spec -> exit 1, --out alias -> exit 2
    const scenBadJsonPath = join(workRoot, 'scen-bad.json');
    writeFileSync(scenBadJsonPath, '{ not valid json', 'utf8');
    const scenBadJsonRes = await runNodeAsync(cliScript, ['render', 'scenario', scenBadJsonPath, join(workRoot, 'scen-bad.html')]);

    const scenSingleStepSpec = JSON.parse(JSON.stringify(p3Spec));
    scenSingleStepSpec.steps = [scenSingleStepSpec.steps[0]];
    const scenSinglePath = join(workRoot, 'scen-single.json');
    writeFileSync(scenSinglePath, JSON.stringify(scenSingleStepSpec), 'utf8');
    const scenSingleRes = await runNodeAsync(cliScript, ['render', 'scenario', scenSinglePath, join(workRoot, 'scen-single.html')]);

    const scenOutAliasRes = await runNodeAsync(cliScript, ['check', 'scenario', p1HtmlPath, '--out', p1HtmlPath]);

    // Verified-mutation negative suite on P1 HTML (assert matched === true before asserting exact exitCode & violation.check)
    const runScenarioNeg = async (label, mutateFn, expectedCheck, expectedExit, detailPattern) => {
      const { html, matched } = mutateFn(p1HtmlText);
      if (!matched) return { label, ok: false, reason: 'mutation-did-not-match' };
      const p = join(workRoot, `scen-neg-${label}.html`);
      writeFileSync(p, html, 'utf8');
      const rep = await verifyScenarioDiagram(p);
      const exitOk = rep.exitCode === expectedExit;
      const checkHit = (rep.violations ?? []).some(v => v.check === expectedCheck && (!detailPattern || detailPattern.test(v.detail)));
      return { label, ok: exitOk && checkHit, exit: rep.exitCode, expectedExit, expectedCheck, checks: (rep.violations ?? []).map(v => v.check) };
    };

    const scenNegSpecs = [
      // Missing contract -> 2 UNVERIFIED (paired with valid-contract geometry mutations -> 1 FAIL)
      ['missing-contract', h => {
        const target = 'data-geometry-contract="1"';
        return { html: h.replace(target, ''), matched: h.includes(target) };
      }, 'contract-present', 2],

      // Capsule moved onto card -> 1 FAIL capsule-clearance
      ['capsule-on-card', h => {
        const target = 'data-edge-id="e-send"';
        const re = /(<g class="edge-group[^>]*data-edge-id="e-send"[^>]*data-cap-cx=")([^"]+)(" data-cap-cy=")([^"]+)(")/;
        const matched = re.test(h);
        return { html: h.replace(re, '$180.0$3110.0$5'), matched: matched && h.includes(target) };
      }, 'capsule-clearance', 1],

      // Zone cutout removed (full solid right border line added across z-ctrl) -> 1 FAIL route-clearance
      ['zone-cutout-closed', h => {
        const target = '<g class="layer-zones">';
        const m = /data-zone-id="z-ctrl" data-logic-x="([^"]+)" data-logic-y="([^"]+)" data-logic-w="([^"]+)" data-logic-h="([^"]+)"/.exec(h);
        if (!m) return { html: h, matched: false };
        const rx = Number(m[1]) + Number(m[3]);
        const y1 = Number(m[2]);
        const y2 = y1 + Number(m[4]);
        const extra = `<line class="zone-border-seg" data-zone-id="z-ctrl" x1="${rx}" y1="${y1}" x2="${rx}" y2="${y2}"/>`;
        return { html: h.replace(target, target + extra), matched: h.includes(target) };
      }, 'route-clearance', 1],

      // Text clipped against avail box -> 1 FAIL content-fit
      ['text-clipped', h => {
        const re = /(<text class="card-title" data-avail-x="[^"]+" data-avail-y="[^"]+" data-avail-w=")([^"]+)(")/;
        return { html: h.replace(re, '$110$3'), matched: re.test(h) };
      }, 'content-fit', 1],

      // Card height drifts on step switch -> 1 FAIL card-invariance
      ['card-height-drift', h => {
        const target = 'const step = runtime.steps[currentStep];';
        return {
          html: h.replace(target, target + ' const bg0 = document.querySelector(".card-bg"); if (bg0 && currentStep > 0) bg0.setAttribute("height", String(Number(bg0.getAttribute("height")) + 24));'),
          matched: h.includes(target),
        };
      }, 'card-invariance', 1],

      // Second play/motion button injected in corner -> 1 FAIL single-play-control
      ['second-play-btn', h => {
        const target = '<button type="button" id="toggle-theme" class="micro-btn standalone-only">切换明暗</button>';
        return {
          html: h.replace(target, '<button type="button" id="dup-motion" class="micro-btn">停止动效</button>' + target),
          matched: h.includes(target),
        };
      }, 'single-play-control', 1],

      // Disable dash flow & particle motion -> 1 FAIL animation-parity
      ['dead-motion', h => {
        const target = '@keyframes scenarioDashFlow { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 0; } }';
        return {
          html: h.replace(target, '@keyframes scenarioDashFlow { from { stroke-dashoffset: 0; } to { stroke-dashoffset: 0; } }'),
          matched: h.includes(target),
        };
      }, 'animation-parity', 1],

      // Duplicate article in #diagram-source-index -> 1 FAIL completeness
      ['dup-index-article', h => {
        const m = /(<article class="idx-item" id="idx-node_parent"[\s\S]*?<\/article>)/.exec(h);
        if (!m) return { html: h, matched: false };
        return { html: h.replace(m[1], m[1] + m[1]), matched: true };
      }, 'completeness', 1],

      // Tamper popover link href -> 1 FAIL citation-parity
      ['tamper-popover-href', h => {
        const target = "link.href = a.getAttribute('href') || '#';";
        return {
          html: h.replace(target, "link.href = 'https://evil.invalid/tampered';"),
          matched: h.includes(target),
        };
      }, 'citation-parity', 1],

      // Break Escape focus restore -> 1 FAIL popover-usability
      ['break-escape-focus', h => {
        const target = "if (e.key === 'Escape' && popMode !== 'closed') {\n          e.preventDefault();\n          closePopover(true);";
        const alt = target.replace(/\n/g, '\r\n');
        const matched = h.includes(target) || h.includes(alt);
        const rep = "if (e.key === 'Escape' && popMode !== 'closed') {\n          e.preventDefault();\n          closePopover(false);";
        return { html: h.includes(target) ? h.replace(target, rep) : h.replace(alt, rep), matched };
      }, 'popover-usability', 1],

      // Break child non-parent event.source rejection -> 1 FAIL embedded-rpr
      ['break-rpr-source-check', h => {
        const target = 'if (event.source !== window.parent) return;';
        return { html: h.replace(target, '// stripped source check'), matched: h.includes(target) };
      }, 'embedded-rpr', 1],

      // Drop all exec-slot elements (entire track missing) -> 1 FAIL completeness
      ['drop-entire-track', h => {
        const re = /<g class="exec-slot[\s\S]*?<\/g>/g;
        const matched = re.test(h);
        return { html: h.replace(re, ''), matched };
      }, 'completeness', 1],

      // Break autoplay interval (never auto-advances) -> 1 FAIL motion-interrupt
      ['broken-autoplay-interval', h => {
        const target = '}, 2600);';
        return { html: h.replace(target, '}, 26000000);'), matched: h.includes(target) };
      }, 'motion-interrupt', 1],

      // Replace no-JS reader step bodies with placeholder text -> 1 FAIL no-js
      ['nojs-placeholder-body', h => {
        const re = /(<li class="reader-step" data-reader-step-id="[^"]+">)[\s\S]*?(<\/li>)/g;
        const matched = re.test(h);
        return { html: h.replace(re, '$1占位文本内容超过十个字符用于验证无JS盲区$2'), matched };
      }, 'no-js', 1],

      // Stale cross-step pinned capsule popover -> 1 FAIL popover-usability
      ['stale-cross-step-popover', h => {
        const target = "openPopover(activeCapTrigger, popMode === 'pinned' ? 'pinned' : 'preview');";
        return { html: h.replace(target, '// skip live refresh'), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Deactivated capsule loses focus fallback -> 1 FAIL popover-usability
      ['deactivated-capsule-focus-lost', h => {
        const target = 'closePopover(focusWasOnCapsuleOrPop || popMode === \'pinned\');';
        return { html: h.replace(target, 'closePopover(false);'), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Stale popover example text on cross-step refresh -> 1 FAIL popover-usability
      ['stale-popover-example', h => {
        const target = "popExample.textContent = '本拍示意 · ' + bits.join(' ｜ ');";
        return { html: h.replace(target, "if (!popExample.textContent) popExample.textContent = '本拍示意 · ' + bits.join(' ｜ ');"), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Closed-popover deactivated capsule (Enter -> Escape -> ArrowRight) loses focus fallback -> 1 FAIL popover-usability
      ['closed-pop-deactivated-focus-lost', h => {
        const target = 'else if (prevFocusedCap && !hopByEdge.has(prevFocusedCap.dataset.edgeId))';
        return { html: h.replace(target, 'else if (false && prevFocusedCap)'), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Enter -> Tab -> ArrowRight loses focus on refreshed popover source link -> 1 FAIL popover-usability
      ['refresh-link-focus-lost', h => {
        const target = 'if (prevFocusWasLink) {';
        return { html: h.replace(target, 'if (false && prevFocusWasLink) {'), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Wrong track owner node/block in no-JS reader -> 1 FAIL no-js
      ['nojs-wrong-track-owner', h => {
        const target = '后台执行器[ctx] →';
        return { html: h.replace(target, '错误执行器[wrong] →'), matched: h.includes(target) };
      }, 'no-js', 1],

      // Prefix-substring track owner tamper in no-JS reader -> 1 FAIL no-js
      ['nojs-prefix-track-owner', h => {
        const target = '后台执行器[ctx] →';
        return { html: h.replace(target, '错误后台执行器[ctx] →'), matched: h.includes(target) };
      }, 'no-js', 1],

      // Suffix-substring field value tamper in no-JS reader -> 1 FAIL no-js
      ['nojs-suffix-field-val', h => {
        const target = '<code class="reader-field-delta">handleId = agent#1</code>';
        return { html: h.replace(target, '<code class="reader-field-delta">handleId = agent#10</code>'), matched: h.includes(target) };
      }, 'no-js', 1],

      // Hidden #pop-title while popover is open -> 1 FAIL popover-usability
      ['hidden-pop-title', h => {
        const target = '<h2 id="pop-title" class="pop-title"></h2>';
        return { html: h.replace(target, '<h2 id="pop-title" class="pop-title" hidden></h2>'), matched: h.includes(target) };
      }, 'popover-usability', 1],

      // Re-introducing auto-open of #diagram-source-index on rpr-view-change: audit -> 1 FAIL embedded-rpr
      ['audit-auto-opens-index', h => {
        const target = 'root.dataset.view = data.view;';
        return {
          html: h.replace(target, target + "\n            if (data.view === 'audit' && sourceDetails) sourceDetails.open = true;"),
          matched: h.includes(target),
        };
      }, 'embedded-rpr', 1],
    ];

    const scenNegs = [];
    for (const [label, fn, expCheck, expExit] of scenNegSpecs) {
      scenNegs.push(await runScenarioNeg(label, fn, expCheck, expExit));
    }
    const ignoredReducedMotion = await runScenarioNeg('ignore-reduced-motion-change', h => {
      const target = 'if (ev.matches && playing) stopPlay(false);';
      return { html: h.replace(target, '// ignore reduced-motion preference changes'), matched: h.includes(target) };
    }, 'motion-interrupt', 1, /^prefers-reduced-motion contract failed \(\{"stoppedNow":false,/);

    const t15Passed = rScenRenderP1.status === 0
      && rScenCheckP1.status === 'PASS'
      && rScenRenderP2.status === 0
      && rScenCheckP2.status === 'PASS'
      && rScenRenderP3.status === 0
      && rScenCheckP3.status === 'PASS'
      && rScenDocPass === true
      && rLcDocPass === true
      && p5CompactOk === true
      && scenBadJsonRes.status === 2
      && scenSingleRes.status === 1
      && scenOutAliasRes.status === 2
      && ignoredReducedMotion.ok
      && scenNegs.every(n => n.ok);

    record(
      'T15: Scenario diagram matrix (3-col dual-state + abort stages, 4-col fan-out/vertical/fan-in v3-strict, 4-col dual-zone compact 1440px fit + CJK font-mono/sans, 2-step zero-hop + same-name tracks, doc skeletons, CLI exits & 24 verified-mutation negatives)',
      t15Passed,
      {
        p1: { render: rScenRenderP1.status, check: rScenCheckP1.status, violations: rScenCheckP1.violations },
        p2: { render: rScenRenderP2.status, check: rScenCheckP2.status, violations: rScenCheckP2.violations },
        p3: { render: rScenRenderP3.status, check: rScenCheckP3.status, violations: rScenCheckP3.violations },
        p5: { render: rScenRenderP5.status, layout: rScenRenderP5.json?.layoutMetrics, check: rScenCheckP5.status, probe: p5Probe, allMonoHaveCjkFallback, p5bRender: rScenRenderP5b.status, p5bCheck: rScenCheckP5b.status, p5bViolations: rScenCheckP5b.violations, violations: rScenCheckP5.violations },
        rScenDocPass,
        rLcDocPass,
        rLcDocViolations: rLcDocCheck?.violations ?? [],
        rLcDocStatus: rLcDocCheck?.status ?? 'FAIL',
        cliExits: { badJson: scenBadJsonRes.status, singleStep: scenSingleRes.status, outAlias: scenOutAliasRes.status },
        ignoredReducedMotion,
        negs: scenNegs,
      },
    );
  }, { after: ['T15/lifecycle-doc'], cost: 280, shardCost: 370 });
  // T16: Recreate both measured field overlaps in Chromium, and mutate other capsule predicates independently.
  const fieldCases = [
    { type: 'flow', render: renderFlowDiagram, zone: [580, 356, 248, 24], edge: [726.5, 349, 103, 22] },
    { type: 'lifecycle', render: renderLifecycleDiagram, zone: [288, 194, 161, 24], edge: [357, 186, 90, 22] },
  ];
  function makeFieldCases(fixture) {
    const rectTag = name => new RegExp('<rect class="' + name + '"[^>]*>');
    const textTag = name => new RegExp('<text class="' + name + '"[^>]*>');
    const replaceAttribute = (tag, key, value) => tag.replace(new RegExp(' ' + key + '="[^"]*"'), ' ' + key + '="' + value + '"');
    const placeHeader = (html, [x, y, w, h]) => html
      .replace(rectTag('zone-pill'), tag => [['x', x], ['y', y], ['width', w], ['height', h]]
        .reduce((markup, [key, value]) => replaceAttribute(markup, key, value), tag))
      .replace(textTag('zone-label'), tag => replaceAttribute(replaceAttribute(tag, 'x', x + w / 2), 'y', y + 15.5));

    const { type, render, zone, edge } = fixture;
    const [ex, ey, ew, eh] = edge;
    const y = ey + eh / 2;
    const start = { id: 'start', title: 'Ready', x: 80, y: y - 44, w: 180, h: 88 };
    const end = { id: 'end', title: 'Done', x: 900, y: y - 44, w: 180, h: 88 };
    const handoff = { id: 'handoff', from: 'start', to: 'end', label: 'Dispatch', labelPos: [ex + ew / 2, y] };
    const view = {
      id: 'field', tabLabel: 'Field', width: 1120, height: 600,
      zones: [{ x: 20, y: 40, w: 1060, h: 350, label: 'Intake' }, { x: 810, y: 470, w: 280, h: 90, label: 'Archive' }],
      ...(type === 'flow'
        ? { nodes: [start, end], edges: [{ ...handoff, points: [[260, y], [900, y]] }] }
        : {
          states: [
            { ...start, role: 'initial', citations: [{ label: 'State definition', href: 'https://example.com/state' }] },
            { ...end, role: 'terminal' },
          ],
          transitions: [{
            ...handoff, points: [[260, y], [896, y]], trigger: 'dispatch',
            citations: [{ label: 'Dispatch definition', href: 'https://example.com/dispatch' }],
          }],
        }),
    };
    const base = render({ diagramId: 'field-' + type, title: 'Zone header collision', views: [view] });
    const field = base.replace(rectTag('edge-pill'), tag => replaceAttribute(replaceAttribute(tag, 'x', ex), 'width', ew));
    const second = [...field.matchAll(/<rect class="zone-pill" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g)][1];
    const secondRect = second.slice(1).map(Number);
    const movedClear = placeHeader(placeHeader(field, zone), [36, 28, zone[2], 24]);
    const cases = [
      ['field overlap', placeHeader(field, zone), 'zone-pill-overlaps-edge-pill', 'handoff'],
      ['field title moved clear', movedClear, null],
      ['two zone titles', placeHeader(field, secondRect), 'zone-pill-overlaps-zone-pill', 'zone-pill #2'],
      ['node contour', placeHeader(field, [100, y - 20, 80, 24]), 'zone-pill-overlaps-node', 'start'],
      ['canvas bounds', placeHeader(field, [1041, 50, 80, 24]), 'canvas-bounds', 'zone-pill'],
      ['label overflow', field.replace(textTag('zone-label'), tag => replaceAttribute(tag, 'x', 290)), 'zone-label-overflow', 'Intake'],
    ];

    return { field, cases };
  }

  async function checkFieldCase(workRoot, type, i, html) {
    const path = join(workRoot, 't16-' + type + '-' + i + '.html');
    writeFileSync(path, html, 'utf8');
    return runNodeAsync(cliScript, ['check', type, path]);
  }

  let lifecycleClear;
  cases.add("T16/lifecycle-clear", async (_results, workRoot) => {
    const fixture = fieldCases.find(({ type }) => type === 'lifecycle');
    const variants = makeFieldCases(fixture);
    const clearIndex = variants.cases.findIndex(([name]) => name === 'field title moved clear');
    const [, html] = variants.cases[clearIndex];
    const checked = await checkFieldCase(workRoot, fixture.type, clearIndex, html);
    lifecycleClear = { ...variants, clearIndex, checked };
  }, { serial: true });

  cases.add("T16", async (results, workRoot) => {
    const record = resultRecorder(results);
    for (const fixture of fieldCases) {
      const { type } = fixture;
      const isolated = type === 'lifecycle' ? lifecycleClear : null;
      const { field, cases } = isolated ?? makeFieldCases(fixture);
      for (const [i, [name, html, expected, diagnostic]] of cases.entries()) {
        const checked = i === isolated?.clearIndex
          ? isolated.checked
          : await checkFieldCase(workRoot, type, i, html);
        const passed = html !== field && (expected
          ? checked.status === 1 && checked.json?.status === 'FAIL'
            && checked.json.violations.some(v => v.viewId === 'field' && v.check === expected && v.detail.includes(diagnostic))
          : checked.status === 0 && checked.json?.status === 'PASS');
        record('T16 ' + type + ': ' + name, passed, {
          exit: checked.status, status: checked.json?.status, reason: checked.json?.reason, violations: checked.json?.violations,
        });
      }
    }
  }, { after: ['T16/lifecycle-clear'], cost: 105 });

  // T17: Readable widths agree at the renderer, active SVG and checker entrypoints.
  const makeWidthView = (type, id, width, minColGap) => {
    const base = { id, tabLabel: id };
    if (type === 'sequence') {
      return {
        ...base, minColGap,
        participants: [
          { id: 'a', title: 'Client', kind: 'actor', summary: 'caller' },
          { id: 'b', title: 'Server', kind: 'service', summary: 'callee' },
        ],
        messages: [{ id: 'send', from: 'a', to: 'b', kind: 'sync', label: 'deliver', summary: 'send' }],
      };
    }
    const start = { id: 'a', title: 'Ready', x: 160, y: 155, w: 180, h: 88 };
    const end = { id: 'b', title: 'Done', x: 630, y: 155, w: 180, h: 88 };
    const main = { ...base, width, height: 500, zones: [{ x: 20, y: 40, w: 1060, h: 410, label: 'Intake' }] };
    if (type === 'flow') {
      return {
        ...main, nodes: [start, end],
        edges: [{ id: 'send', from: 'a', to: 'b', points: [[340, 199], [630, 199]], label: 'dispatch', labelPos: [480, 199] }],
      };
    }
    return {
      ...main,
      states: [
        { ...start, role: 'initial', citations: [{ label: 'State definition', href: 'https://example.com/state' }] },
        { ...end, role: 'terminal' },
      ],
      transitions: [
        { id: 'send', from: 'a', to: 'b', points: [[340, 199], [626, 199]] },
        {
          id: 'loop', from: 'a', to: 'a', guard: 'pending', selfLoop: { side: 'bottom', bulge: 40 },
          citations: [{ label: 'Retry definition', href: 'https://example.com/retry' }],
        },
      ],
    };
  };

  function desktopWidthModes(type) {
    const tabViews = [
      makeWidthView(type, 'fit', 1407, 1159),
      makeWidthView(type, 'one-over', 1408, 1160),
      makeWidthView(type, 'wide', 1500, 1220),
    ];
    const responsiveViews = [
      { ...makeWidthView(type, 'compact', 1420, 1184), minWidth: 0 },
      { ...makeWidthView(type, 'desktop', 1408, 1160), minWidth: 1022 },
      { ...makeWidthView(type, 'wider', 1500, 1220), minWidth: 1023 },
    ];
    return [['tabs', tabViews], ['responsive', responsiveViews]];
  }

  async function checkDesktopWidth(workRoot, type, mode, views) {
    const diagramId = 'desktop-width-' + type + '-' + mode;
    const specPath = join(workRoot, diagramId + '.json');
    const htmlPath = join(workRoot, diagramId + '.html');
    writeFileSync(specPath, JSON.stringify({ diagramId, title: 'Desktop width', layoutMode: mode, views }), 'utf8');
    const rendered = await runNodeAsync(cliScript, ['render', type, specPath, htmlPath]);
    const checked = rendered.status === 0 ? (await runNodeAsync(cliScript, ['check', type, htmlPath])) : null;
    const fromDom = rendered.status === 0 ? await evalInBrowser(htmlPath, `[...document.querySelectorAll('svg.arch-svg')].map(svg => ({
      viewId: svg.closest('.view-panel').dataset.viewPanel,
      width: svg.viewBox.baseVal.width,
      minReadableWidth: Number(svg.dataset.minReadableWidth),
      cssWidth: svg.style.getPropertyValue('--svg-min-w').trim(),
    }))`) : null;
    return { htmlPath, rendered, checked, fromDom };
  }

  const lifecycleWidths = new Map();
  cases.add("T17/lifecycle", async () => {
    for (const [mode, views] of desktopWidthModes('lifecycle')) {
      lifecycleWidths.set(mode, await checkDesktopWidth(workRoot, 'lifecycle', mode, views));
    }
  }, { serial: true });

  const sequenceWidths = new Map();
  cases.add("T17/sequence", async () => {
    for (const [mode, views] of desktopWidthModes('sequence')) {
      sequenceWidths.set(mode, await checkDesktopWidth(workRoot, 'sequence', mode, views));
    }
  }, { serial: true });

  cases.add("T17", async (results, workRoot) => {
    const record = resultRecorder(results);
    const widthInfo = receipt => receipt?.advisories?.filter(a => a.check === 'desktop-embedded-width');
    const pickWidths = ({ viewId, width, minReadableWidth }) => ({ viewId, width, minReadableWidth });
    const typePaths = [];
    let sequenceResponsivePath;
    for (const type of ['flow', 'lifecycle', 'sequence']) {
      for (const [mode, views] of desktopWidthModes(type)) {
        const isolatedWidths = type === 'lifecycle' ? lifecycleWidths : sequenceWidths;
        const { htmlPath, rendered, checked, fromDom } = type === 'flow'
          ? await checkDesktopWidth(workRoot, type, mode, views)
          : isolatedWidths.get(mode);
        const fromRender = rendered.json?.layoutMetrics?.map(pickWidths);
        const fromCheck = (checked?.json?.views ?? checked?.json?.panels)?.map(view => pickWidths({ viewId: view.viewId, ...view.layoutMetrics }));
        const normalizedLoop = type !== 'lifecycle' || (existsSync(htmlPath)
          && /class="edge-pill-text"[^>]*>\[pending\]<\/text>/.test(readFileSync(htmlPath, 'utf8')));
        const expectedInfo = mode === 'tabs' ? ['one-over', 'wide'] : ['desktop'];
        const expectedWidths = mode === 'tabs'
          ? type === 'sequence' ? [[1343, 998], [1344, 999], [1404, 1043]] : [[1407, 998], [1408, 999], [1500, 1064]]
          : type === 'sequence' ? [[1368, 1017], [1344, 999], [1404, 1043]] : [[1420, 1007], [1408, 999], [1500, 1064]];
        const expected = Object.fromEntries(views.map((v, i) => [v.id, expectedWidths[i]]));
        const matches = rows => rows?.length === views.length && Object.keys(expected).every(id => {
          const report = rows.find(row => row.viewId === id);
          return report?.width === expected[id][0] && report.minReadableWidth === expected[id][1];
        });
        const infoMatches = receipt => {
          const info = widthInfo(receipt);
          return info?.length === expectedInfo.length && info.every((a, i) => a.viewId === expectedInfo[i] && a.severity === 'INFO'
            && a.detail === 'minReadableWidth=' + expected[a.viewId][1] + 'px; referenceStageWidth=998px at iframeWidth=1022px');
        };
        const lifecycleMarginsOk = type !== 'lifecycle' || checked?.json?.views?.every(v =>
          typeof v.layoutMetrics.topMargin === 'number' && !Object.hasOwn(v.layoutMetrics, 'layoutMetrics'));
        record('T17 ' + type + ' ' + mode + ': render, DOM and check width/advisory parity', rendered.status === 0 && checked?.status === 0
          && matches(fromRender) && matches(fromCheck) && matches(fromDom)
          && fromDom.every(row => row.cssWidth === row.minReadableWidth + 'px')
          && infoMatches(rendered.json) && infoMatches(checked.json) && normalizedLoop && lifecycleMarginsOk, {
          renderExit: rendered.status, checkExit: checked?.status, expected, fromRender, fromCheck, fromDom, normalizedLoop,
          renderInfo: widthInfo(rendered.json), checkInfo: widthInfo(checked?.json), violations: checked?.json?.violations,
          errors: [rendered.stderr, checked?.stderr],
        });
        if (mode === 'tabs') typePaths.push([type, htmlPath]);
        else if (type === 'sequence') sequenceResponsivePath = htmlPath;
      }
    }

    // Real same-origin iframe viewports, including mobile and the desktop spacing boundary.
    const hostPath = join(workRoot, 't17-embed-host.html');
    writeFileSync(hostPath, '<!doctype html><body style="margin:0">' + typePaths.map(([type, path]) =>
      '<iframe id="' + type + '" src="' + pathToFileURL(path).href + '" style="display:block;border:0;width:1022px;height:2400px"></iframe>'
    ).join(''), 'utf8');
    function measureWidth(doc) {
      const win = doc.defaultView;
      const shellStyle = win.getComputedStyle(doc.querySelector('.diagram-shell'));
      const panel = [...doc.querySelectorAll('.view-panel')].find(el => el.getClientRects().length > 0);
      const stage = panel.querySelector('.svg-stage');
      const svg = stage.querySelector('svg');
      stage.scrollLeft = stage.scrollWidth;
      const result = {
        width: win.innerWidth,
        embedded: doc.documentElement.dataset.embedded ?? null,
        standalone: doc.documentElement.dataset.standalone ?? null,
        js: doc.documentElement.dataset.js ?? null,
        padding: [shellStyle.paddingInlineStart, shellStyle.paddingInlineEnd, shellStyle.paddingTop, shellStyle.paddingBottom],
        viewId: panel.dataset.viewPanel,
        clientWidth: stage.clientWidth,
        scrollWidth: stage.scrollWidth,
        scrollLeft: stage.scrollLeft,
        rightReachable: svg.getBoundingClientRect().right <= stage.getBoundingClientRect().right + 1,
        hint: win.getComputedStyle(panel.querySelector('.stage-scroll-hint')).display !== 'none',
      };
      stage.scrollLeft = 0;
      return result;
    }
    const measureFrames = '(' + measureWidth.toString() + ')';
    const hostOptions = { viewport: { width: 1440, height: 900 } };
    const embedded = await evalInBrowser(hostPath, `(async () => {
      const measure = ${measureFrames};
      const frames = [...document.querySelectorAll('iframe')];
      const settle = async () => {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise(r => setTimeout(r, 80));
      };
      const probes = {};
      for (const width of [639, 640, 1022, 390]) {
        for (const frame of frames) frame.style.width = width + 'px';
        await settle();
        probes[width] = Object.fromEntries(frames.map(f => [f.id, measure(f.contentDocument)]));
      }
      for (const frame of frames) {
        frame.style.width = '1022px';
        frame.contentDocument.querySelector('[data-view-target="wide"]').click();
      }
      await settle();
      probes.wide = Object.fromEntries(frames.map(f => [f.id, measure(f.contentDocument)]));
      return probes;
    })()`, hostOptions);
    const noJs = await evalInBrowser(hostPath, `Object.fromEntries([...document.querySelectorAll('iframe')]
      .map(f => [f.id, ${measureFrames}(f.contentDocument)]))`, {
      ...hostOptions,
      beforeNavigate: (session, sid) => session.send('Emulation.setScriptExecutionDisabled', { value: true }, sid),
    });
    for (const [type, path] of typePaths) {
      const standalone = await evalInBrowser(path, measureFrames + '(document)', { viewport: { width: 1022, height: 900 } });
      const padding = (result, inline) => result.padding.join(',') === [inline, inline, 24, 22].map(n => n + 'px').join(',');
      const probesOk = [[639, 20, 599], [640, 12, 616], [1022, 12, 998], [390, 20, 350]].every(([width, inline, client]) => {
        const p = embedded[width][type];
        return p.width === width && p.embedded === '1' && !p.standalone && p.viewId === 'fit' && padding(p, inline)
          && p.clientWidth === client && p.scrollWidth === 998 && p.hint === (width !== 1022) && p.rightReachable;
      });
      const wide = embedded.wide[type];
      const off = noJs[type];
      record('T17 ' + type + ': real iframe 639/640/1022/390px, desktop local scroll, standalone and no-JS', probesOk
        && wide.embedded === '1' && wide.viewId === 'wide' && wide.clientWidth === 998
        && wide.scrollWidth > 1000 && wide.scrollLeft > 0 && wide.hint && wide.rightReachable
        && !off.embedded && !off.standalone && !off.js && padding(off, 20)
        && off.viewId === 'fit' && off.clientWidth === 982 && off.scrollWidth === 998 && off.hint && off.rightReachable
        && !standalone.embedded && standalone.standalone === '1' && padding(standalone, 20)
        && standalone.clientWidth === 982 && standalone.scrollWidth === 998 && standalone.rightReachable, {
        iframe: [639, 640, 1022, 390].map(width => embedded[width][type]), wide, noJs: off, standalone,
      });
    }

    const sequenceHtml = readFileSync(sequenceResponsivePath, 'utf8');
    const hideMid = /(@media \(min-width: 1022px\) \{\n)[^\n]*\.view-panel\[data-layout-min-width\] \{ display: none; \}\n/;
    const withoutHide = sequenceHtml.replace(hideMid, '$1');
    const noJsBadPath = join(workRoot, 't17-sequence-middle-hide-removed.html');
    writeFileSync(noJsBadPath, withoutHide, 'utf8');
    const checkWithoutHide = await runNodeAsync(cliScript, ['check', 'sequence', noJsBadPath]);
    const visibleWithNoJs = path => evalInBrowser(path, null, {
      ...hostOptions,
      beforeNavigate: (session, sid) => session.send('Emulation.setScriptExecutionDisabled', { value: true }, sid),
      run: async (session, sid) => {
        const observations = [];
        for (const width of [1021, 1022, 1023]) {
          await session.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
          observations.push(await session.eval(`[...document.querySelectorAll('.view-panel')]
            .filter(el => el.getClientRects().length > 0).map(el => el.dataset.viewPanel)`, sid));
        }
        return observations;
      },
    });
    const [visibleGood, visibleBad] = await mapSeries([sequenceResponsivePath, noJsBadPath], visibleWithNoJs);
    record('T17 sequence: no-JS 0/1022/1023px switch and middle hide-rule mutation', withoutHide !== sequenceHtml
      && withoutHide.includes('data-layout-min-width="1022"] { display: block; }')
      && withoutHide.includes('html[data-embedded="1"] .diagram-shell { padding-inline: 12px; }')
      && JSON.stringify(visibleGood) === JSON.stringify([['compact'], ['desktop'], ['wider']])
      && JSON.stringify(visibleBad) === JSON.stringify([['compact'], ['compact', 'desktop'], ['wider']])
      && checkWithoutHide.status === 1 && checkWithoutHide.json?.violations?.some(v => v.check === 'responsive-nojs'), {
      visibleGood, visibleBad, exit: checkWithoutHide.status, violations: checkWithoutHide.json?.violations,
    });

    const extraVisiblePath = join(workRoot, 't17-sequence-extra-visible.html');
    writeFileSync(extraVisiblePath, sequenceHtml.replace('</style>',
      'html[data-js="1"] .view-panel[data-layout-min-width="1022"] { display: block; }</style>'), 'utf8');
    const extraVisible = await runNodeAsync(cliScript, ['check', 'sequence', extraVisiblePath]);
    record('T17 sequence: refuses to measure the wrong visible responsive panel', extraVisible.status === 1
      && extraVisible.json?.violations?.some(v => v.check === 'responsive-breakpoint-switch' && v.viewId === 'compact')
      && !extraVisible.json?.panels?.some(p => p.viewId === 'compact'), {
      exit: extraVisible.status, violations: extraVisible.json?.violations,
    });
  }, { after: ['T17/lifecycle', 'T17/sequence'], cost: 70 });

  // T18: CWD is distinct from the output directory, including a real cross-volume Windows case.
  cases.add("T18", async (results, workRoot) => {
    const record = resultRecorder(results);
    const archiveRoot = join(workRoot, 't18-archive');
    const reportDir = join(workRoot, 't18-sequence-report');
    const sameVolumeCwd = join(workRoot, 't18-cwd');
    for (const dir of [archiveRoot, reportDir, sameVolumeCwd]) mkdirSync(dir);
    const sourceText = 'export const ready = true;\n';
    writeFileSync(join(archiveRoot, 'source.mjs'), sourceText, 'utf8');
    const cite = {
      source: {
        id: 'archive', kind: 'archive', version: '1.0', sha256: sha256Text(sourceText), root: archiveRoot,
      },
      path: 'source.mjs', start: 1, end: 1,
    };
    const makeSpec = reference => ({
      diagramId: 'archive-width-sequence', title: 'Archive references', citationMode: 'v3-strict',
      views: [{
        id: 'main', tabLabel: 'Main',
        participants: [
          { id: 'sender', title: 'Sender', summary: 'Send request', citations: [reference] },
          { id: 'receiver', title: 'Receiver', summary: 'Receive request', citations: [reference] },
        ],
        messages: [{ id: 'send', from: 'sender', to: 'receiver', kind: 'sync', label: 'send', summary: 'Dispatch', citations: [reference] }],
      }],
    });
    const specPath = join(workRoot, 't18-archive-sequence.json');
    writeFileSync(specPath, JSON.stringify(makeSpec(cite)), 'utf8');
    const direct = resolve(here, 'render-sequence.mjs');
    const expectedHref = 'href="../t18-archive/source.mjs#L1-L1"';
    const volume = path => parse(path).root.toLowerCase();
    const foreignCwd = process.platform === 'win32'
      ? [skillRoot, ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => letter + ':/')]
        .find(dir => volume(dir) !== volume(reportDir) && existsSync(dir))
      : null;
    const environments = [['separate directory', sameVolumeCwd]];
    if (foreignCwd) environments.push(['different Windows volume', foreignCwd]);
    for (const [i, [name, cwd]] of environments.entries()) {
      const cliOut = join(reportDir, 'cli-' + i + '.html');
      const directOut = join(reportDir, 'direct-' + i + '.html');
      const cli = await runNodeAsync(cliScript, ['render', 'sequence', specPath, cliOut], { cwd });
      const directRun = await runNodeAsync(direct, [specPath, directOut], { cwd });
      const checked = cli.status === 0 ? (await runNodeAsync(cliScript, ['check', 'sequence', cliOut], { cwd })) : null;
      record('T18 sequence archive from ' + name + ': CLI and direct renderer', cli.status === 0 && directRun.status === 0
        && checked?.status === 0
        && readFileSync(cliOut, 'utf8').includes(expectedHref) && readFileSync(directOut, 'utf8').includes(expectedHref)
        && cli.json?.layoutMetrics?.[0]?.minReadableWidth > 0
        && JSON.stringify(cli.json.layoutMetrics) === JSON.stringify(directRun.json.layoutMetrics), {
        cwdVolume: volume(cwd), reportVolume: volume(reportDir), cliExit: cli.status, directExit: directRun.status,
        checkExit: checked?.status, diagnostics: [cli.stderr, directRun.stderr, checked?.json?.violations],
      });
    }

    const badSpecPath = join(workRoot, 't18-archive-mismatch.json');
    writeFileSync(badSpecPath, JSON.stringify(makeSpec({ ...cite, reportDir: sameVolumeCwd })), 'utf8');
    const badCliOut = join(reportDir, 'mismatch-cli.html');
    const badDirectOut = join(reportDir, 'mismatch-direct.html');
    const badCli = await runNodeAsync(cliScript, ['render', 'sequence', badSpecPath, badCliOut]);
    const badDirect = await runNodeAsync(direct, [badSpecPath, badDirectOut]);
    record('T18 sequence archive: explicit reportDir mismatch fails before HTML is written',
      [badCli, badDirect].every(r => r.status === 1 && /does not match final output directory/.test(r.stderr))
      && !existsSync(badCliOut) && !existsSync(badDirectOut), {
      exits: [badCli.status, badDirect.status], diagnostics: [badCli.stderr, badDirect.stderr],
      crossVolumeAvailable: Boolean(foreignCwd),
    });
  }, { serial: true });

  cases.add('check-batch', async (results, workRoot) => {
    const record = resultRecorder(results);
    async function expect(name, verify) {
      try {
        record(name, true, await verify());
      } catch (error) {
        record(name, false, { error: error.message, stack: error.stack });
      }
    }
    function referenceSpec(type) {
      const doc = readFileSync(resolve(skillRoot, 'references', type + '.md'), 'utf8');
      return JSON.parse(doc.match(/## 3\.[^\r\n]*[\r\n]+```json[\r\n]+([\s\S]*?)[\r\n]+```/)[1]);
    }

    const specs = {
      flow: makeCleanFlowSpec(),
      class: makeCleanClassSpec(),
      lifecycle: referenceSpec('lifecycle'),
      sequence: makeSequenceSpec(),
      scenario: referenceSpec('scenario'),
    };
    const items = Object.entries(specs).map(([type, spec]) => {
      const diagramPath = join(workRoot, type + '.html');
      writeFileSync(diagramPath, DIAGRAM_REGISTRY[type].render(spec, { outputDir: workRoot }).html);
      return { type, diagramPath };
    });
    const [flow] = items;
    const expectedFailure = { type: 'scenario', diagramPath: join(workRoot, 'ignore-reduced-motion.html') };
    const scenarioHtml = readFileSync(items.at(-1).diagramPath, 'utf8');
    const scenarioMutation = scenarioHtml.replace('if (ev.matches && playing) stopPlay(false);', '// ignore reduced-motion preference changes');
    assert.notEqual(scenarioMutation, scenarioHtml, 'T15 mutation must change the HTML');
    writeFileSync(expectedFailure.diagramPath, scenarioMutation);
    const missing = { type: 'sequence', diagramPath: join(workRoot, 'missing.html') };
    const directory = { type: 'flow', diagramPath: workRoot };
    const fileArgs = entries => entries.flatMap(({ type, diagramPath }) => ['--item', type, diagramPath]);

    async function batch(args, traceTag) {
      const trace = join(workRoot, 'batch-' + traceTag + '.jsonl');
      const env = { ...process.env, LIVE_DIAGRAM_HOST: 'shared', LIVE_DIAGRAM_TRACE_FILE: trace };
      const output = await runNodeAsync(cliScript, ['check-batch', ...args], { env });
      const spans = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
      assert.ok(output.json, output.stderr || output.stdout);
      return { ...output, launches: spans.filter(span => span.kind === 'launch').length };
    }

    await expect('B1 check-batch: five diagrams pass in input order with one browser host', async () => {
      const output = await batch(fileArgs(items), 'positive');
      const receipt = output.json;
      assert.equal(output.status, 0, JSON.stringify(receipt.results.filter(item => item.exitCode)));
      assert.deepEqual(receipt.results.map(({ type, diagramPath }) => ({ type, diagramPath })), items);
      assert.deepEqual(receipt.results.map(item => item.exitCode), [0, 0, 0, 0, 0]);
      assert.equal(receipt.host.stats.launches, 1);
      assert.equal(receipt.host.stats.contextFallbacks, 0);
      assert.equal(receipt.host.stats.restarts, 0);
      assert.ok(receipt.host.close.exited && receipt.host.close.profileRemoved);
      assert.equal(output.launches, 1);
      return { host: receipt.host, browser: receipt.browser, launches: output.launches };
    });

    await expect('B2 check-batch: mixed inputs retain native missing receipts and run the remaining checks', async () => {
      const output = await batch(fileArgs([flow, missing, directory, expectedFailure]), 'mixed');
      assert.equal(output.status, 2);
      assert.deepEqual(output.json.results.map(item => item.exitCode), [0, 2, 2, 1]);
      assert.equal(output.json.results[2].receipt.reason, 'invalid-input-path');
      assert.equal(output.launches, 1);
      for (const { type } of items) {
        const native = await runNodeAsync(cliScript, ['check', type, missing.diagramPath]);
        assert.equal(native.status, 2);
        assert.deepEqual(buildMissingDiagramReceipt(type, missing.diagramPath), native.json);
      }
      assert.deepEqual(output.json.results[1].receipt, buildMissingDiagramReceipt(missing.type, missing.diagramPath));
      return { exit: output.status, launches: output.launches, results: output.json.results.map(item => item.exitCode) };
    });

    await expect('B3 check-batch: a checked failure returns exit 1 when every item is verified', async () => {
      const output = await batch(fileArgs([flow, expectedFailure]), 'failure');
      assert.equal(output.status, 1);
      assert.equal(output.json.status, 'FAIL');
      assert.equal(output.json.unverified, 0);
      assert.deepEqual(output.json.results.map(item => item.exitCode), [0, 1]);
      assert.ok(output.json.results[1].receipt.violations.some(v => v.check === 'motion-interrupt'));
      return { exit: output.status, violation: 'motion-interrupt' };
    });

    await expect('B4 check-batch: rejected, missing, non-regular and unreadable inputs start no browser', async () => {
      const absentBrowser = join(workRoot, 'missing-browser');
      const trials = [
        [['--item', 'constructor', flow.diagramPath], 'unknown-diagram-type'],
        [[...fileArgs([flow]), '--concurrency', '6'], 'invalid-cli-args'],
        [[...fileArgs([flow]), '--browser', absentBrowser, '--browser', absentBrowser], 'invalid-cli-args'],
        [[...fileArgs([flow]), '--out', flow.diagramPath], 'output-aliases-input'],
      ];
      for (const [index, [args, reason]] of trials.entries()) {
        const output = await batch(args, 'preflight-' + index);
        assert.equal(output.status, 2);
        assert.equal(output.json.reason, reason);
        assert.equal(output.launches, 0);
        assert.ok(!Object.hasOwn(output.json, 'results'));
      }
      for (const [index, entries] of [[directory, directory], [missing, missing], [directory, missing]].entries()) {
        const output = await batch([...fileArgs(entries), '--browser', absentBrowser], 'non-runnable-' + index);
        assert.equal(output.status, 2);
        assert.equal(output.json.command, 'check-batch');
        assert.equal(output.json.concurrency, 0);
        assert.equal(output.json.browser, null);
        assert.deepEqual(output.json.host, { mode: 'none' });
        assert.equal(output.launches, 0);
        assert.equal(output.json.results.length, entries.length);
      }
      const appearing = { type: 'sequence', diagramPath: join(workRoot, 'appeared.html') };
      const never = async () => assert.fail('non-runnable item triggered a browser operation');
      const result = await executeBatchItems([flow, appearing], {
        stat(path) {
          if (path === flow.diagramPath) return { isFile: () => true };
          writeFileSync(path, scenarioHtml);
          throw Object.assign(new Error('observed as missing'), { code: 'ENOENT' });
        },
        open() { throw Object.assign(new Error('denied reading diagram'), { code: 'EACCES' }); },
        createHost: never,
        check: never,
      });
      assert.equal(result.status, 'UNVERIFIED');
      assert.deepEqual(result.host, { mode: 'none' });
      assert.equal(result.results[0].receipt.reason, 'input-unreadable');
      assert.deepEqual(result.results[1].receipt, buildMissingDiagramReceipt(appearing.type, appearing.diagramPath));
      assert.ok(existsSync(appearing.diagramPath));
      const unavailable = await batch([...fileArgs([missing, flow]), '--browser', absentBrowser], 'open-failure');
      assert.equal(unavailable.status, 2);
      assert.equal(unavailable.json.reason, 'browser-not-found');
      assert.equal(unavailable.launches, 0);
      assert.deepEqual(unavailable.json.results[0].receipt, buildMissingDiagramReceipt(missing.type, missing.diagramPath));
      assert.equal(unavailable.json.results[1].receipt.reason, 'browser-not-found');
      return { zeroLaunchProbes: 8, unavailable: unavailable.json.host };
    });

    await expect('B5 check-batch: receipt equivalence, output errors and sensitive lane isolation', async () => {
      const source = readFileSync(flow.diagramPath);
      const alias = join(workRoot, 'late-alias.json');
      const outPath = join(workRoot, 'receipt.json');
      const stub = { browserExe: 'fixture-browser', stats: () => ({ launches: 1 }),
        close: async () => ({ exited: true, profileRemoved: true }) };
      const raw = { status: 'PASS', violations: [], untouched: { source: 'test checker' } };
      const starts = [];
      const intervals = new Map();
      let event = 0;
      let letRegularFinish;
      const regularReady = new Promise(resolve => { letRegularFinish = resolve; });
      const regularOrder = ['scenario', 'flow', 'class'];
      const sensitiveOrder = ['lifecycle', 'sequence'];
      const probed = await executeBatchItems(items, {
        concurrency: 3,
        createHost: async () => stub,
        check: async (item, opts) => {
          assert.equal(opts.host, stub);
          assert.equal(opts.browserPath, stub.browserExe);
          starts.push(item.type);
          const started = ++event;
          if (regularOrder.includes(item.type)) {
            if (starts.filter(type => regularOrder.includes(type)).length === 2) letRegularFinish();
            // A timer lets a broken serial scheduler finish and fail the overlap assertion.
            let timer;
            try {
              await Promise.race([regularReady, new Promise(resolve => { timer = setTimeout(resolve, 100); })]);
            } finally {
              clearTimeout(timer);
            }
          } else {
            await Promise.resolve();
          }
          intervals.set(item.type, [started, ++event]);
          return raw;
        },
        outPath,
        cold: false,
      });
      assert.equal(probed.status, 'PASS');
      assert.deepEqual(starts, [...regularOrder, ...sensitiveOrder]);
      assert.ok(intervals.get('scenario')[1] > intervals.get('flow')[0], 'regular checks must overlap');
      for (const type of sensitiveOrder) {
        const [start, finish] = intervals.get(type);
        for (const [other, [otherStart, otherFinish]] of intervals) {
          if (other === type) continue;
          assert.ok(finish < otherStart || otherFinish < start, type + ' overlapped with ' + other);
        }
      }
      assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), probed);
      assert.deepEqual(probed.results.map(item => item.receipt), items.map(() => raw));
      const fake = { cold: false, createHost: async () => stub, check: async () => raw };
      const lateAlias = await executeBatchItems([flow], { ...fake, outPath: alias, check: async () => {
        linkSync(flow.diagramPath, alias);
        return raw;
      } });
      assert.equal(lateAlias.reason, 'output-aliases-input');
      assert.equal(lateAlias.status, 'UNVERIFIED');
      assert.deepEqual(readFileSync(flow.diagramPath), source);
      assert.deepEqual(lateAlias.results.map(item => item.receipt), [raw]);
      const unwritable = await executeBatchItems([flow], { ...fake, outPath: workRoot });
      assert.equal(unwritable.reason, 'output-write-failed');
      assert.deepEqual(unwritable.results.map(item => item.receipt), [raw]);
      const closeFailure = await executeBatchItems([flow], {
        ...fake, createHost: async () => ({ ...stub, close() { throw new Error('fixture close failed'); } }),
      });
      assert.equal(closeFailure.reason, 'host-close-failed');
      assert.equal(closeFailure.host.closeError, 'fixture close failed');
      assert.equal(closeFailure.host.close, null);
      assert.equal(closeFailure.passed, 1);
      assert.deepEqual(closeFailure.results.map(item => item.receipt), [raw]);
      return { starts, intervals: Object.fromEntries(intervals), lateAlias: lateAlias.reason,
        unwritable: unwritable.reason, closeFailure: closeFailure.reason };
    });
  }, { serial: true, cost: 70 });

  if (options.shardPlan) console.log(JSON.stringify(cases.planShards(options.shardPlan)));
  else suiteReceipt = await cases.run(options);
};

try {
  if (options.shardPlan) await runSuite(null);
  else await withBrowser({ onClose: result => { hostLifecycle = result; } }, runSuite);
} finally {
  try { rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch {}
}

if (options.shardPlan) process.exit(0);
const { results, schedule, subprocessTemp } = suiteReceipt;
const passedCount = results.filter(r => r.passed).length;
const allPassed = !suiteReceipt.cancelled && passedCount === results.length;
console.log(JSON.stringify({
  status: allPassed ? 'PASS' : 'FAIL',
  passed: passedCount,
  total: results.length,
  results,
  geometryResults,
  schedule,
  geometrySchedule,
  ...(options.shard && { shard: options.shard, browserVersion }),
  subprocessTemp,
  ...(childBrowserCleanup.length && { childBrowserCleanup }),
  hostLifecycle,
}, null, 2));
process.exitCode = allPassed ? 0 : 1;
