#!/usr/bin/env node
/**
 * Deep geometry, CDP transport, panel contract, hash deep-link, class DOM,
 * Junction CLI, and strict input validation regression suite for live-diagram.
 *
 * Migrated 1:1 from historical counterexamples (N24a-r, N25-N27, P12-P14, P17,
 * P20/N27b, P22 DOM assertions, N22-render, N22-cli class duplicate flags) so
 * live-diagram owns the full diagram-engine regression fence with zero external
 * dependencies.
 *
 * Standalone run: node scripts/test-geometry-regressions.mjs
 * Also invoked as T9 by scripts/test-live-diagram.mjs.
 */
import {
  readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync,
  readdirSync, symlinkSync, unlinkSync, rmdirSync,
} from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCaseRegistry, mapSeries, parseSuiteArgs, runProcessAsync, suiteConcurrency, systemTempDirectory } from './lib/regression-suite.mjs';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './lib/is-main.mjs';
import { buildV3Citation } from './lib/citation.mjs';
import { evalInBrowser as originalEval, withBrowser } from './lib/cdp-browser.mjs';
import { renderFlowDiagram } from './render-flow.mjs';
import { verifyFlowGeometry as origVerifyFlowGeometry } from './check-flow.mjs';
import { renderClassDiagram } from './render-class.mjs';
import { verifyClassDiagramLayout as origVerifyClassDiagramLayout } from './check-class.mjs';
import { renderLifecycleDiagram } from './render-lifecycle.mjs';
import { verifyLifecycleDiagram as origVerifyLifecycleDiagram } from './check-lifecycle.mjs';
import {
  checkSequenceLayoutGeometry,
  checkScenarioLayoutGeometry,
  checkZonePillGeometry,
  computeViewLayoutMetrics,
  computeMarkerArrowEnvelope as computeSeqMarkerEnvelope,
  computeMarkerArrowTip as computeSeqMarkerTip,
} from './lib/diagram-geometry.mjs';
import { renderSequenceDiagram } from './render-sequence.mjs';
import { buildScenarioModel } from './lib/scenario-model.mjs';
import { computeScenarioLayout } from './lib/scenario-layout.mjs';
import { renderScenarioDiagram } from './render-scenario.mjs';
import {
  pointToOuterRectContourDist,
  computeMarkerArrowTip,
  checkSelfLoopLabelClearance,
  SELF_LOOP_SAMPLE_EPS,
} from './lib/diagram-geometry.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const skillRoot = resolve(here, '..');
const cliScript = resolve(here, 'cli.mjs');
const renderFlowScript = resolve(here, 'render-flow.mjs');
const checkFlowScript = resolve(here, 'check-flow.mjs');
const renderClassScript = resolve(here, 'render-class.mjs');
const checkClassScript = resolve(here, 'check-class.mjs');
const checkLifecycleScript = resolve(here, 'check-lifecycle.mjs');

const PROFILE_PREFIXES = ['live-diagram-flow-profile-', 'live-diagram-profile-'];

function listProfiles(dir) {
  return readdirSync(dir).filter(x => PROFILE_PREFIXES.some(p => x.startsWith(p)));
}

function parseJsonSafe(str) {
  try { return JSON.parse(str); } catch { return null; }
}

async function runNodeAsync(script, args = [], opts = {}) {
  const res = await runProcessAsync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    ...opts,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json: parseJsonSafe((res.stdout || '').trim()),
  };
}

export async function runGeometryRegressions({ host, concurrency = suiteConcurrency(process.env.LD_TEST_CONCURRENCY), shuffle, case: caseName } = {}, execution) {
  const workRoot = mkdtempSync(join(tmpdir(), 'live-diagram-geom-reg-'));
  let suiteReceipt;
  let junctionDir = null;

  const gitSource = {
    id: 'demo',
    kind: 'git',
    revision: '0123456789abcdef0123456789abcdef01234567',
    repoWeb: 'https://example.com/org/demo',
  };
  const c1 = buildV3Citation(gitSource, 'src/app.ts', 1, 3, workRoot, workRoot).html;
  const c2 = buildV3Citation(gitSource, 'src/app.ts', 4, 5, workRoot, workRoot).html;

  let hostLifecycle;
  const run = async suiteHost => {
    const cases = createCaseRegistry(workRoot);
    const evalInBrowser = (p, expr, o = {}) => originalEval(p, expr, { host: suiteHost, ...o });
    const verifyFlowGeometry = (p, o = {}) => origVerifyFlowGeometry(p, { host: suiteHost, ...o });
    const verifyClassDiagramLayout = (p, o = {}) => origVerifyClassDiagramLayout(p, { host: suiteHost, ...o });
    const verifyLifecycleDiagram = (p, o = {}) => origVerifyLifecycleDiagram(p, { host: suiteHost, ...o });
    // Zone header geometry: SVG user-coordinate overlap, bounds and label containment.
    cases.add("zone-geometry", async (results, workRoot) => {
      const viewBox = { x: 0, y: 0, w: 1200, h: 800 };
      const rect = (x, y, w, h) => ({ x, y, w, h });
      const zone = (pillRect, fields = {}) => ({
        zoneIndex: 0, label: 'Section', rect: rect(20, 40, 720, 310),
        pillRect, pillRx: 12, labelBox: null, pillCount: 1, labelCount: 1,
        unmeasurableReason: null, ...fields,
      });
      const edge = (box, edgeId) => ({ rect: box, rx: 11, text: 'dispatch', edgeId });
      const other = pillRect => zone(pillRect, { zoneIndex: 1 }); // The same label is allowed.
      const card = { id: 'terminal', shape: 'card', x: 100, y: 100, w: 60, h: 60 };
      const diamond = { id: 'decision', shape: 'diamond', x: 100, y: 100, w: 100, h: 80 };
      const cases = [
        ['first field overlap 101.5 × 15u', { zones: [zone(rect(580, 356, 248, 24))], pills: [edge(rect(726.5, 349, 103, 22), 'field-a')] }, 'zone-pill-overlaps-edge-pill', 'field-a'],
        ['second field overlap 90 × 14u', { zones: [zone(rect(288, 194, 161, 24))], pills: [edge(rect(357, 186, 90, 22), 'field-b')] }, 'zone-pill-overlaps-edge-pill', 'field-b'],
        ['same-name sections overlap only once', { zones: [zone(rect(80, 80, 60, 24)), other(rect(105, 81, 60, 24))] }, 'zone-pill-overlaps-zone-pill', 'zone-pill #2'],
        ['same-name sections tangent', { zones: [zone(rect(80, 80, 24, 24)), other(rect(104, 80, 24, 24))] }],
        ['rounded outlines clear despite intersecting boxes', { zones: [zone(rect(80, 80, 24, 24)), other(rect(100, 100, 24, 24))] }],
        ['ordinary card collision', { zones: [zone(rect(88, 118, 28, 24))], nodes: [card] }, 'zone-pill-overlaps-node', 'terminal'],
        ['card contour clear', { zones: [zone(rect(70, 118, 28, 24))], nodes: [card] }],
        ['outer double ring collision', { zones: [zone(rect(70, 118, 28, 24))], nodes: [{ ...card, shape: 'double' }] }, 'zone-pill-overlaps-node', 'terminal'],
        ['open corner of diamond', { zones: [zone(rect(100, 100, 16, 16))], nodes: [diamond] }],
        ['diamond miter tip collision', { zones: [zone(rect(200.2, 130, 24, 20))], nodes: [diamond] }, 'zone-pill-overlaps-node', 'decision'],
        ['canvas tolerance inclusive', { zones: [zone(rect(-0.5, 80, 100, 24))] }],
        ['capsule outside canvas', { zones: [zone(rect(-0.51, 80, 100, 24))] }, 'canvas-bounds', 'zone-pill'],
        ['label fits capsule', { zones: [zone(rect(80, 80, 100, 24), { labelBox: rect(93, 82, 74, 20) })] }],
        ['label exceeds straight edge', { zones: [zone(rect(80, 80, 100, 24), { labelBox: rect(72, 86, 8, 13) })] }, 'zone-label-overflow'],
        ['label only exceeds rounded corner', { zones: [zone(rect(80, 80, 100, 24), { labelBox: rect(80.5, 80.5, 10, 13) })] }, 'zone-label-overflow'],
        ['no zones', {}],
      ];
      for (const [name, inputs, expected, detail] of cases) {
        const observed = checkZonePillGeometry('section-view', { viewBox, zones: [], nodes: [], pills: [], ...inputs });
        const passed = expected
          ? observed.length === 1 && observed[0].viewId === 'section-view'
            && observed[0].check === expected && (!detail || observed[0].detail.includes(detail))
          : observed.length === 0;
        results.push({ name: 'Zone capsules: ' + name, kind: expected ? 'negative' : 'positive', passed, observed });
      }

      const widthResults = [null, 'bad', 998, 999].map(minReadableWidth =>
        computeViewLayoutMetrics('section-view', viewBox, { zones: [zone(rect(580, 2, 248, 24))], minReadableWidth }));
      const hiddenWide = computeViewLayoutMetrics('off-desktop', viewBox, { minReadableWidth: 999, checkDesktopEmbeddedWidth: false });
      const emptyWide = computeViewLayoutMetrics('empty', viewBox, { minReadableWidth: 999 });
      results.push({
        name: 'Desktop width metrics: 998px fits, 999px INFO, missing/invalid null and zone-box margin preserved',
        kind: 'positive',
        passed: widthResults.every((r, i) => r.layoutMetrics.width === 1200
          && r.layoutMetrics.minReadableWidth === [null, null, 998, 999][i] && r.layoutMetrics.topMargin === 40)
          && widthResults.slice(0, 3).every(r => r.advisories.filter(a => a.check === 'desktop-embedded-width').length === 0)
          && widthResults[3].advisories.some(a => a.severity === 'INFO' && a.viewId === 'section-view'
            && a.check === 'desktop-embedded-width' && a.detail === 'minReadableWidth=999px; referenceStageWidth=998px at iframeWidth=1022px')
          && hiddenWide.layoutMetrics.minReadableWidth === 999 && hiddenWide.advisories.length === 0
          && emptyWide.layoutMetrics.topMargin === 0 && emptyWide.advisories[0]?.check === 'desktop-embedded-width',
        detail: { widthResults, hiddenWide, emptyWide },
      });
    });

    // Exercise the actual browser extractors and CLI exit codes for missing vs unmeasurable geometry.
    {
      const view = {
        id: 'main', tabLabel: 'Main', width: 800, height: 340,
        zones: [{ x: 20, y: 40, w: 760, h: 270, label: 'Section' }],
      };
      const start = { id: 'start', title: 'Ready', x: 60, y: 125, w: 180, h: 88 };
      const end = { id: 'end', title: 'Done', x: 610, y: 125, w: 180, h: 88 };
      const path = { id: 'handoff', from: 'start', to: 'end', label: 'handoff', labelPos: [530, 169] };
      const flowSpec = { diagramId: 'zone-extract-flow', title: 'Flow', views: [{
        ...view, nodes: [start, end], edges: [{ ...path, points: [[240, 169], [610, 169]] }],
      }] };
      const lifecycleSpec = { diagramId: 'zone-extract-lifecycle', title: 'Lifecycle', views: [{
        ...view, states: [
          { ...start, role: 'initial', citations: [{ label: 'State definition', href: 'https://example.com/state' }] },
          { ...end, role: 'terminal' },
        ],
        transitions: [{
          ...path, points: [[240, 169], [606, 169]], trigger: 'dispatch',
          citations: [{ label: 'Dispatch definition', href: 'https://example.com/dispatch' }],
        }],
      }] };
      const pillTag = /<rect class="zone-pill"[^>]*\/>/;
      const labelTag = /<text class="zone-label"[^>]*>[^<]*<\/text>/;
      const mutations = [
        ['absent capsule', h => h.replace(pillTag, ''), 1, 'completeness', '0 capsule(s)'],
        ['absent label', h => h.replace(labelTag, ''), 1, 'completeness', '0 label(s)'],
        ['duplicate capsule', h => h.replace(pillTag, '$&$&'), 1, 'completeness', '2 capsule(s)'],
        ['duplicate label', h => h.replace(labelTag, '$&$&'), 1, 'completeness', '2 label(s)'],
        ['degenerate capsule', h => h.replace(pillTag, tag => tag.replace(/width="[^"]+"/, 'width="0"')), 1, 'completeness', 'degenerate'],
        ['whitespace label', h => h.replace(labelTag, tag => tag.replace('>Section<', '>  <')), 0, null],
        ['transformed capsule', h => h.replace('<rect class="zone-pill"', '<rect transform="translate(3 0)" class="zone-pill"'), 2, 'zone-pill-unmeasurable', 'transform'],
        ['nonempty label without bounds', h => h.replace('<text class="zone-label"', '<text display="none" class="zone-label"'), 2, 'zone-pill-unmeasurable', 'label bounding box'],
      ];
      for (const [type, html] of [['flow', renderFlowDiagram(flowSpec)], ['lifecycle', renderLifecycleDiagram(lifecycleSpec)]]) {
        for (const [i, [name, mutate, code, check, detail]] of mutations.entries()) {
          cases.add('zone-' + type + '-' + i, async (results, workRoot) => {
            const candidate = mutate(html);
            const file = join(workRoot, 'zone-' + type + '-' + i + '.html');
            writeFileSync(file, candidate, 'utf8');
            const checked = await runNodeAsync(cliScript, ['check', type, file]);
            const hit = code === 1 ? checked.json?.violations?.some(v => v.viewId === 'main' && v.check === check && v.detail.includes(detail))
              : code === 2 ? checked.json?.reason === check && checked.json?.detail?.includes(detail)
                : checked.json?.status === 'PASS';
            results.push({
              name: 'Zone DOM ' + type + ': ' + name, kind: code === 0 ? 'positive' : 'negative',
              passed: candidate !== html && checked.status === code && Boolean(hit),
              detail: { exit: checked.status, status: checked.json?.status, reason: checked.json?.reason, diagnostic: checked.json?.detail, violations: checked.json?.violations },
            });
          }, { serial: code === 0 });
        }
      }

      cases.add('zone-lifecycle-responsive', async (results, workRoot) => {
      const responsive = structuredClone(lifecycleSpec);
      responsive.layoutMode = 'responsive';
      responsive.views = [{ ...responsive.views[0], minWidth: 0 }, { ...responsive.views[0], id: 'wide', minWidth: 760 }];
      const responsiveHtml = renderLifecycleDiagram(responsive);
      const responsiveBad = join(workRoot, 'zone-lifecycle-responsive-bad.html');
      writeFileSync(responsiveBad, responsiveHtml.replace(/(<text class="zone-label"[^>]*)(?=>)/,
        '$1 transform="translate(3 0)"'), 'utf8');
      const rResponsiveBad = await runNodeAsync(cliScript, ['check', 'lifecycle', responsiveBad]);
      results.push({
        name: 'Lifecycle responsive zone measurement failure exits 2',
        kind: 'negative',
        passed: rResponsiveBad.status === 2 && rResponsiveBad.json?.status === 'UNVERIFIED'
          && rResponsiveBad.json.reason === 'zone-pill-unmeasurable',
        detail: rResponsiveBad.json,
      });
      });

      const lifecycleHtml = renderLifecycleDiagram(lifecycleSpec);
      const brokenFont = lifecycleHtml.replace('</style>',
        '@font-face { font-family: "MissingZoneFont"; src: url("missing-zone-font.woff2"); } .zone-label { font-family: "MissingZoneFont", sans-serif; }</style>');
      const hungFont = lifecycleHtml.replace('<script>',
        '<script>Object.defineProperty(document, "fonts", { value: { [Symbol.iterator]: function*(){}, ready: new Promise(() => {}) } });</script><script>');
      for (const [name, html, reason] of [
        ['broken', brokenFont, 'font-load-failed'],
        ['hung', hungFont, 'font-load-timeout'],
      ]) {
        cases.add('zone-lifecycle-' + name + '-font', async (results, workRoot) => {
        const file = join(workRoot, 'zone-lifecycle-' + name + '-font.html');
        writeFileSync(file, html, 'utf8');
        const checked = await runNodeAsync(checkLifecycleScript, [file]);
        results.push({
          name: 'Lifecycle ' + name + ' font: UNVERIFIED exit 2',
          kind: 'negative',
          passed: html !== lifecycleHtml && checked.status === 2 && checked.json?.status === 'UNVERIFIED' && checked.json.reason === reason,
          detail: { exit: checked.status, receipt: checked.json },
        });
        }, { serial: name === 'hung' });
      }
    }

    // === 1. P12 (engine half) & P13: Collision-prone IDs, unverified edge computed styles, multi-view CLI PASS & 0 leaked profiles ===
    cases.add("P12-P13", async (results, workRoot) => {
      const p12Html = renderFlowDiagram({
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
      });
      const p12Path = resolve(workRoot, 'p12-collision.html');
      writeFileSync(p12Path, p12Html, 'utf8');

      const idMatches = [...p12Html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      const uniqueDomIds = idMatches.length > 0 && new Set(idMatches).size === idMatches.length;

      const probeResult = await evalInBrowser(p12Path, `(() => {
        const n = document.querySelector('.view-panel.is-active .node[data-node-id="n.1"]');
        const readState = () => {
          const verG = document.querySelector('.view-panel.is-active g.edge[data-certainty="verified"]');
          const verP = verG.querySelector('path.edge-track');
          const unvG = document.querySelector('.view-panel.is-active g.edge[data-certainty="unverified"]');
          const unvP = unvG.querySelector('path.edge-track');
          const unvLbl = document.querySelector('.view-panel.is-active g.edge-label-group[data-certainty="unverified"]');
          const vcs = getComputedStyle(verP);
          const ucs = getComputedStyle(unvP);
          const lcs = getComputedStyle(unvLbl);
          return {
            verConnected: verG.classList.contains('edge-connected'),
            verStrokeWidth: parseFloat(vcs.strokeWidth),
            unvConnected: unvG.classList.contains('edge-connected'),
            unvStrokeWidth: parseFloat(ucs.strokeWidth),
            unvAnimation: ucs.animationName,
            unvMarkerEnd: ucs.markerEnd,
            unvDots: unvG.querySelectorAll('.edge-start').length,
            unvParticles: unvG.querySelectorAll('.edge-particle').length,
            unvLabelOpacity: parseFloat(lcs.opacity),
            unvLabelText: unvLbl.textContent.trim(),
          };
        };
        n.dispatchEvent(new FocusEvent('focus'));
        const onFocus = readState();
        n.dispatchEvent(new FocusEvent('blur'));
        n.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        const onHover = readState();
        return { ...onFocus, hoverVerConnected: onHover.verConnected, hoverUnvConnected: onHover.unvConnected, hoverUnvOpacity: onHover.unvLabelOpacity };
      })()`);

      const runtimeOk = Boolean(
        probeResult
        && probeResult.verConnected === true
        && probeResult.verStrokeWidth >= 2.3
        && probeResult.unvConnected === false
        && Math.abs(probeResult.unvStrokeWidth - 1.5) < 0.1
        && probeResult.unvAnimation === 'none'
        && probeResult.unvMarkerEnd === 'none'
        && probeResult.unvDots === 0
        && probeResult.unvParticles === 0
        && probeResult.unvLabelOpacity === 1
        && probeResult.unvLabelText.includes('未证实')
        && probeResult.hoverVerConnected === true
        && probeResult.hoverUnvConnected === false
        && probeResult.hoverUnvOpacity === 1,
      );

      results.push({
        name: 'P12-engine: Collision-prone special-char IDs stay unique in DOM & unverified edge computed styles (no arrow/dot/particle/animation/highlight/dimming)',
        kind: 'positive',
        passed: uniqueDomIds && runtimeOk,
        detail: { uniqueDomIds, totalIds: idMatches.length, probeResult },
      });

      // P13: Both cli.mjs check flow and direct check-flow.mjs PASS on 2-view diagram with expectedViews/observedViews/0 violations & 0 leaked profiles
      const productionTemp = mkdtempSync(join(systemTempDirectory(), 'ld-iso-temp-p13-'));
      try {
        const isoTempCli = resolve(productionTemp, 'iso-temp-p13-cli');
        const isoTempDirect = resolve(productionTemp, 'iso-temp-p13-direct');
        mkdirSync(isoTempCli, { recursive: true });
        mkdirSync(isoTempDirect, { recursive: true });
        const cliPass = await runNodeAsync(cliScript, ['check', 'flow', p12Path], {
          env: { ...process.env, LIVE_DIAGRAM_HOST: 'cold', TEMP: isoTempCli, TMP: isoTempCli, TMPDIR: isoTempCli },
        });
        const directPass = await runNodeAsync(checkFlowScript, [p12Path], {
          env: { ...process.env, LIVE_DIAGRAM_HOST: 'cold', TEMP: isoTempDirect, TMP: isoTempDirect, TMPDIR: isoTempDirect },
        });
        const leakedCli = listProfiles(isoTempCli);
        const leakedDirect = listProfiles(isoTempDirect);
        for (const isolated of [isoTempCli, isoTempDirect]) {
          const hostProfiles = readdirSync(isolated).filter(name => name.startsWith('live-diagram-host-'));
          if (hostProfiles.length) throw new Error('P13 host profiles remain in ' + isolated + ': ' + hostProfiles.join(', '));
        }
        const okP13 = (r, leaked) => r.status === 0
          && r.json?.status === 'PASS'
          && r.json?.expectedViews === 2
          && r.json?.observedViews === 2
          && Array.isArray(r.json?.violations) && r.json.violations.length === 0
          && leaked.length === 0;

        results.push({
          name: 'P13: cli.mjs check flow & check-flow.mjs PASS on 2-view diagram (expectedViews=2, observedViews=2, 0 violations, 0 leaked live-diagram profiles)',
          kind: 'positive',
          passed: okP13(cliPass, leakedCli) && okP13(directPass, leakedDirect),
          detail: {
            cli: { exit: cliPass.status, status: cliPass.json?.status, expectedViews: cliPass.json?.expectedViews, observedViews: cliPass.json?.observedViews, violations: cliPass.json?.violations, leaked: leakedCli },
            direct: { exit: directPass.status, status: directPass.json?.status, expectedViews: directPass.json?.expectedViews, observedViews: directPass.json?.observedViews, violations: directPass.json?.violations, leaked: leakedDirect },
          },
        });
      } finally {
        rmSync(productionTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      }
    }, { serial: true });

    // === 2. N24a-g, N24p: Real headless browser geometry negative counterexamples ===
    cases.add("N24-geometry", async (results, workRoot) => {
      const geomCases = [
        {
          name: 'N24a: Geometry check catches diagonal rounded-pill overlap (R1 M1 counterexample)',
          expectCheck: 'pill-overlap',
          spec: {
            diagramId: 'g-ov', citationMode: 'v3-strict', title: 'Overlap', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 340,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
                { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 620, y: 80, w: 180, h: 88, citations: [c2] },
              ],
              edges: [
                { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 100], [620, 100]], label: 'A', labelPos: [400, 100] },
                { id: 'e2', from: 'n1', to: 'n2', tone: 'green', points: [[220, 113.5], [620, 113.5]], label: 'B', labelPos: [439.9, 113.5] },
              ],
            }],
          },
        },
        {
          name: 'N24b: Geometry check catches unrelated edge obscured by visible stroke half-width',
          expectCheck: 'pill-obscures-unrelated-edge',
          spec: {
            diagramId: 'g-stroke', citationMode: 'v3-strict', title: 'Stroke Graze', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 340,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
                { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
              ],
              edges: [
                { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 100], [520, 100]], label: '通道一', labelPos: [370, 100] },
                { id: 'e2', from: 'n1', to: 'n2', tone: 'amber', points: [[220, 111.5], [520, 111.5]] },
              ],
            }],
          },
        },
        {
          name: 'N24c: Geometry check catches pill grazing diamond vertex visible stroke (R1 M1 counterexample)',
          expectCheck: 'pill-overlaps-node',
          spec: {
            diagramId: 'g-dia', citationMode: 'v3-strict', title: 'Diamond Vertex Graze', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 360,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 106, w: 180, h: 88, citations: [c1] },
                { id: 'd1', title: '判断', code: 'ok?', tone: 'amber', shape: 'diamond', x: 380, y: 92, w: 200, h: 116, citations: [c2] },
              ],
              edges: [
                { id: 'e1', from: 'n1', to: 'd1', tone: 'blue', points: [[220, 150], [380, 150]], label: 'A', labelPos: [356.8, 150] },
              ],
            }],
          },
        },
        {
          name: 'N24p: Geometry check catches pill overlapping diamond sharp miter tip extension (R2 M1 counterexample)',
          expectCheck: 'pill-overlaps-node',
          spec: {
            diagramId: 'g-dia-miter', citationMode: 'v3-strict', title: 'Diamond Miter Tip', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 360,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 106, w: 180, h: 88, citations: [c1] },
                { id: 'd1', title: '判断', code: 'ok?', tone: 'amber', shape: 'diamond', x: 380, y: 100, w: 180, h: 100, citations: [c2] },
              ],
              edges: [
                { id: 'e1', from: 'n1', to: 'd1', tone: 'blue', points: [[220, 150], [380, 150]], label: 'A', labelPos: [355.6, 150] },
              ],
            }],
          },
        },
        {
          name: 'N24d: Geometry check catches diamond text overflowing slanted contour',
          expectCheck: 'text-overflow',
          spec: {
            diagramId: 'g-txt', citationMode: 'v3-strict', title: 'Diamond Text Overflow', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 360,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 100, w: 180, h: 88, citations: [c1] },
                { id: 'd1', title: '这是一段超级长的菱形标题一定会溢出斜边', code: 'veryLongIdentifierNameExceedingDiamond()', tone: 'amber', shape: 'diamond', x: 380, y: 100, w: 150, h: 90, citations: [c2] },
              ],
              edges: [
                { id: 'e1', from: 'n1', to: 'd1', tone: 'blue', points: [[220, 144], [380, 145]], label: '走线', labelPos: [300, 144] },
              ],
            }],
          },
        },
        {
          name: 'N24e: Geometry check catches e_r2-style endpoint graze (dist 4.0 from card bottom, never passed silently)',
          expectCheck: 'endpoint-graze',
          spec: {
            diagramId: 'g-er2', citationMode: 'v3-strict', title: 'Endpoint Graze', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 720,
              nodes: [
                { id: 'n1', title: 'Card', code: 'card()', tone: 'blue', x: 320, y: 556, w: 200, h: 88, citations: [c1] },
                { id: 'n2', title: 'Target', code: 'sink()', tone: 'green', x: 620, y: 556, w: 200, h: 88, citations: [c2] },
              ],
              edges: [
                { id: 'e_r2', from: 'n1', to: 'n2', tone: 'blue', points: [[414, 648], [414, 680], [720, 680], [720, 644]], label: '擦框', labelPos: [567, 680] },
              ],
            }],
          },
        },
        {
          name: 'N24g: Geometry check catches own edge > 12 from true rounded pill contour (R1 M1 counterexample)',
          expectCheck: 'pill-far-from-own-edge',
          spec: {
            diagramId: 'g-far', citationMode: 'v3-strict', title: 'Far Pill Rounded', views: [{
              id: 'v1', tabLabel: 'V1', width: 900, height: 340,
              nodes: [
                { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
                { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 620, y: 80, w: 180, h: 88, citations: [c2] },
              ],
              edges: [
                { id: 'e1', tone: 'blue', points: [[431, 119], [431, 123]], label: 'A', labelPos: [400, 100] },
              ],
            }],
          },
        },
      ];

      const geomOutputs = await mapSeries(geomCases, async gc => {
        const outFile = resolve(workRoot, `${gc.spec.diagramId}.html`);
        writeFileSync(outFile, renderFlowDiagram(gc.spec), 'utf8');
        const rec = await verifyFlowGeometry(outFile);
        return { gc, rec };
      });
      for (const { gc, rec } of geomOutputs) {
        const hit = rec.status === 'FAIL' && rec.violations.some(v => v.check === gc.expectCheck);
        results.push({
          name: gc.name,
          kind: 'negative',
          passed: hit,
          expected: gc.expectCheck,
          observed: { status: rec.status, reason: rec.reason, detail: rec.detail, violations: rec.violations.map(v => `${v.check}: ${v.detail}`) },
        });
      }

      // N24h: Pill text overflowing rounded corner
      {
        const outFile = resolve(workRoot, 'g-pill-corner.html');
        const baseHtml = renderFlowDiagram({
          diagramId: 'g-pill-corner', citationMode: 'v3-strict', title: 'Pill Corner Text Overflow', views: [{
            id: 'v1', tabLabel: 'V1', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 620, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 108], [620, 108]], label: 'W', labelPos: [412, 108] },
            ],
          }],
        }).replace(
          /<text class="edge-pill-text"[^>]*>W<\/text>/,
          '<text class="edge-pill-text" x="390" y="110" text-anchor="start">W</text>',
        );
        writeFileSync(outFile, baseHtml, 'utf8');
        const rec = await verifyFlowGeometry(outFile);
        results.push({
          name: 'N24h: Geometry check catches pill text overflowing rounded corner (R1 M1 counterexample)',
          kind: 'negative',
          passed: rec.status === 'FAIL' && rec.violations.some(v => v.check === 'pill-text-overflow'),
          expected: 'pill-text-overflow',
          observed: rec.violations.map(v => `${v.check}: ${v.detail}`),
        });
      }

      // N24r: Diamond miter-limit bevel fallback passes without false-positive outside beveled edge
      {
        const fBevel = resolve(workRoot, 'g-dia-bevel-pass.html');
        const bevelHtml = renderFlowDiagram({
          diagramId: 'g-dia-bevel', citationMode: 'v3-strict', title: 'Diamond Bevel Pass', views: [{
            id: 'v1', tabLabel: 'V1', width: 900, height: 360,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 106, w: 180, h: 88, citations: [c1] },
              { id: 'd1', title: '判断', code: 'ok?', tone: 'amber', shape: 'diamond', x: 380, y: 100, w: 180, h: 100, citations: [c2] },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'd1', tone: 'blue', points: [[220, 150], [380, 150]], label: 'A', labelPos: [356.2, 150] },
            ],
          }],
        }).replace('</style>', '.diamond-bg { stroke-miterlimit: 1.5; }</style>');
        writeFileSync(fBevel, bevelHtml, 'utf8');
        const rBevel = await verifyFlowGeometry(fBevel);
        results.push({
          name: 'N24r: Diamond stroke-miterlimit bevel fallback passes without false-positive outside beveled edge (R3 M1)',
          kind: 'positive',
          passed: rBevel.status === 'PASS' && rBevel.violations.length === 0,
          detail: rBevel,
        });
      }
    });

    // === 3. N24i, N24j, N24m, N24n, N24q: Panel/DOM contract fail-closed UNVERIFIED & completeness FAIL ===
    cases.add("N24-panels", async (results, workRoot) => {
      const baseClean = renderFlowDiagram({
        diagramId: 'g-b1', citationMode: 'v3-strict', title: 'B1', views: [{
          id: 'v1', tabLabel: 'V1', width: 900, height: 340,
          nodes: [
            { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
            { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
          ],
          edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]] }],
        }],
      });
      const fMissing = resolve(workRoot, 'g-b1-missing.html');
      writeFileSync(fMissing, baseClean.replace(/\s*data-expected-tracks="1"/, '').replace(/<path[^>]*class="edge-track[^"]*"[^>]*\/>/, ''), 'utf8');
      const fEmpty = resolve(workRoot, 'g-b1-empty.html');
      writeFileSync(fEmpty, baseClean.replace('data-expected-tracks="1"', 'data-expected-tracks=""').replace(/<path[^>]*class="edge-track[^"]*"[^>]*\/>/, ''), 'utf8');
      const fNan = resolve(workRoot, 'g-b1-nan.html');
      writeFileSync(fNan, baseClean.replace(/d="M 220 124 L 520 124"/, 'd="M 220 124 L NaN 124"'), 'utf8');
      const fZeroLen = resolve(workRoot, 'g-b1-zero.html');
      writeFileSync(fZeroLen, baseClean.replace(/d="M 220 124 L 520 124"/, 'd="M 220 124 L 220 124"'), 'utf8');
      const fHidden = resolve(workRoot, 'g-b1-hidden.html');
      writeFileSync(fHidden, baseClean.replace('class="view-panel is-active"', 'class="view-panel" style="display:none"'), 'utf8');

      const [rMissing, rEmpty, rNan, rZeroLen, rHidden] = await mapSeries(
        [fMissing, fEmpty, fNan, fZeroLen, fHidden],
        p => verifyFlowGeometry(p),
      );
      const cliMissing = await runNodeAsync(cliScript, ['check', 'flow', fMissing]);
      const cliNan = await runNodeAsync(cliScript, ['check', 'flow', fNan]);

      results.push({
        name: 'N24i: Missing/empty data-expected-tracks & hidden panel -> UNVERIFIED (exit 2); NaN & zero-length track -> FAIL completeness (exit 1)',
        kind: 'negative',
        passed: rMissing.status === 'UNVERIFIED'
          && rEmpty.status === 'UNVERIFIED'
          && rHidden.status === 'UNVERIFIED'
          && cliMissing.status === 2 && cliMissing.json?.status === 'UNVERIFIED'
          && rNan.status === 'FAIL' && rNan.violations.some(v => v.check === 'completeness')
          && rZeroLen.status === 'FAIL' && rZeroLen.violations.some(v => v.check === 'completeness')
          && cliNan.status === 1 && cliNan.json?.status === 'FAIL' && (cliNan.json?.violations ?? []).some(v => v.check === 'completeness'),
        detail: {
          rMissing: rMissing.status, rEmpty: rEmpty.status, rHidden: rHidden.status,
          cliMissingExit: cliMissing.status, rNan: rNan.status, rZeroLen: rZeroLen.status, cliNanExit: cliNan.status,
        },
      });

      const multiBase = renderFlowDiagram({
        diagramId: 'g-b1-multi', citationMode: 'v3-strict', title: 'B1 Multi', views: [
          {
            id: 'v1', tabLabel: 'V1', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]] }],
          },
          {
            id: 'v2', tabLabel: 'V2', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e2', from: 'n1', to: 'n2', tone: 'green', points: [[220, 124], [520, 124]] }],
          },
        ],
      });
      const fDual = resolve(workRoot, 'g-b1-dual.html');
      writeFileSync(fDual, multiBase.replace('p.classList.toggle(\'is-active\', p.id === targetPanelId);', 'p.classList.add(\'is-active\');'), 'utf8');
      const fCssVis = resolve(workRoot, 'g-b1-cssvis.html');
      writeFileSync(fCssVis, multiBase.replace('</style>', '.view-panel { display: block !important; }</style>'), 'utf8');
      const fSwap = resolve(workRoot, 'g-b1-swap.html');
      writeFileSync(
        fSwap,
        multiBase
          .replace('aria-controls="view-v1"', 'aria-controls="view-v2-tmp"')
          .replace('aria-controls="view-v2"', 'aria-controls="view-v1"')
          .replace('aria-controls="view-v2-tmp"', 'aria-controls="view-v2"'),
        'utf8',
      );
      const fDupTabId = resolve(workRoot, 'g-b1-duptab.html');
      writeFileSync(
        fDupTabId,
        multiBase
          .replace('id="tab-v1"', 'id="tab-v0"')
          .replace('aria-labelledby="tab-v1"', 'aria-labelledby="tab-v0"'),
        'utf8',
      );
      const [rDual, rCssVis, rSwap, rDupTabId] = await mapSeries(
        [fDual, fCssVis, fSwap, fDupTabId],
        p => verifyFlowGeometry(p),
      );
      results.push({
        name: 'N24j: Simultaneously active multi-view panels rejected as UNVERIFIED (tab-switch-failed)',
        kind: 'negative',
        passed: rDual.status === 'UNVERIFIED' && rDual.reason === 'tab-switch-failed',
        detail: rDual,
      });
      results.push({
        name: 'N24m: CSS-forced dual visible panels (.view-panel { display: block !important }) rejected as UNVERIFIED',
        kind: 'negative',
        passed: rCssVis.status === 'UNVERIFIED' && rCssVis.reason === 'tab-switch-failed',
        detail: rCssVis,
      });
      results.push({
        name: 'N24n: Swapped tab aria-controls / panel aria-labelledby mismatch rejected as UNVERIFIED',
        kind: 'negative',
        passed: rSwap.status === 'UNVERIFIED' && rSwap.reason === 'tab-switch-failed',
        detail: rSwap,
      });
      results.push({
        name: 'N24q: Duplicate tab DOM id bypassing aria-labelledby string match rejected as UNVERIFIED',
        kind: 'negative',
        passed: rDupTabId.status === 'UNVERIFIED' && rDupTabId.reason === 'tab-switch-failed',
        detail: rDupTabId,
      });
    });

    // === 4. N24o, N24k, N24f (direct), N24l: CDP drop, font failure/timeout, unavailable browser, trailing flags & dir input ===
    cases.add("N24-transport-and-hung-font", async (results, workRoot) => {
      const sampleOk = resolve(workRoot, 'g-h1-nav-ok.html');
      const baseClean = renderFlowDiagram({
        diagramId: 'g-nav', citationMode: 'v3-strict', title: 'Nav Drop', views: [{
          id: 'v1', tabLabel: 'V1', width: 900, height: 340,
          nodes: [
            { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
            { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
          ],
          edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]], label: '走线', labelPos: [370, 124] }],
        }],
      });
      writeFileSync(sampleOk, baseClean, 'utf8');

      // N24o: CDP WebSocket close & error during Page.navigate on both check-flow.mjs and cli.mjs check flow
      const hookCjs = resolve(workRoot, 'ws-drop-hook.cjs');
      writeFileSync(hookCjs, `const fs = require('node:fs');
const mode = process.env.LD_TEST_WS_DROP;
const markerFile = process.env.LD_TEST_WS_MARKER;
const origSend = globalThis.WebSocket.prototype.send;
globalThis.WebSocket.prototype.send = function(data) {
  if (typeof data === 'string' && data.includes('"Page.navigate"')) {
    if (markerFile) fs.writeFileSync(markerFile, String(mode || 'unknown'), 'utf8');
    if (mode === 'close') { setImmediate(() => this.close()); }
    else if (mode === 'error') { setImmediate(() => this.dispatchEvent(new Event('error'))); }
  }
  return origSend.call(this, data);
};
`, 'utf8');
      const navChecks = [];
      for (const [entryLabel, argv] of [
        ['check-flow', ['--require', hookCjs, checkFlowScript, sampleOk]],
        ['cli-check-flow', ['--require', hookCjs, cliScript, 'check', 'flow', sampleOk]],
      ]) {
        for (const mode of ['close', 'error']) {
          const isoTempNav = resolve(workRoot, `iso-temp-nav-${entryLabel}-${mode}`);
          mkdirSync(isoTempNav, { recursive: true });
          const markerFile = resolve(workRoot, `ws-marker-${entryLabel}-${mode}.txt`);
          const r = await runProcessAsync(process.execPath, argv, {
            encoding: 'utf8',
            env: {
              ...process.env,
              LD_TEST_WS_DROP: mode,
              LD_TEST_WS_MARKER: markerFile,
              TEMP: isoTempNav,
              TMP: isoTempNav,
              TMPDIR: isoTempNav,
            },
          });
          const j = parseJsonSafe((r.stdout || '').trim());
          const leaked = listProfiles(isoTempNav);
          const injectedMode = existsSync(markerFile) ? readFileSync(markerFile, 'utf8').trim() : null;
          const wsDetailOk = /^CDP WebSocket (closed|error)$/i.test(String(j?.detail || ''));
          navChecks.push({
            entryLabel,
            mode,
            injectedMode,
            exit: r.status,
            status: j?.status,
            reason: j?.reason,
            detail: j?.detail,
            wsDetailOk,
            leaked,
          });
        }
      }
      results.push({
        name: 'N24o: CDP WebSocket close & error during Page.navigate reach hook, fail with WebSocket runtime-error UNVERIFIED (exit 2) & 0 leaked profiles',
        kind: 'negative',
        passed: navChecks.every(x => x.injectedMode === x.mode && x.exit === 2 && x.status === 'UNVERIFIED' && x.reason === 'runtime-error' && x.wsDetailOk && x.leaked.length === 0),
        detail: navChecks,
      });

      // N24k: Broken @font-face (CLI exit 2, font-load-failed) & hung document.fonts.ready (API font-load-timeout) + 0 leaked profiles
      const fBrokenFont = resolve(workRoot, 'g-h1-broken-font.html');
      writeFileSync(fBrokenFont, baseClean.replace('</style>', '@font-face { font-family: "MissingTestFont"; src: url("missing-font-xyz.woff2"); } .edge-pill-text { font-family: "MissingTestFont", sans-serif; }</style>'), 'utf8');
      const isoTempFont = resolve(workRoot, 'iso-temp-font');
      mkdirSync(isoTempFont, { recursive: true });
      const cliFont = await runNodeAsync(checkFlowScript, [fBrokenFont], {
        env: { ...process.env, TEMP: isoTempFont, TMP: isoTempFont, TMPDIR: isoTempFont },
      });
      const leakedFontCli = listProfiles(isoTempFont);

      const fHungFont = resolve(workRoot, 'g-h1-hung-font.html');
      writeFileSync(fHungFont, baseClean.replace('<script>', '<script>Object.defineProperty(document, "fonts", { value: { [Symbol.iterator]: function*(){}, ready: new Promise(() => {}) } });</script><script>'), 'utf8');
      const beforeHungProfiles = new Set(listProfiles(tmpdir()));
      const rHung = await verifyFlowGeometry(fHungFont, { fontTimeoutMs: 600 });
      const leakedFontHung = listProfiles(tmpdir()).filter(x => !beforeHungProfiles.has(x));

      results.push({
        name: 'N24k: Broken @font-face CLI (exit 2, font-load-failed) & hung document.fonts.ready API (font-load-timeout) with 0 leaked live-diagram profiles',
        kind: 'negative',
        passed: cliFont.status === 2
          && cliFont.json?.status === 'UNVERIFIED'
          && cliFont.json?.reason === 'font-load-failed'
          && leakedFontCli.length === 0
          && rHung.status === 'UNVERIFIED'
          && rHung.reason === 'font-load-timeout'
          && leakedFontHung.length === 0,
        detail: { cliExit: cliFont.status, cliJson: cliFont.json, leakedFontCli, rHung, leakedFontHung },
      });

      // N24f (direct entrypoint complementing T2): check-flow.mjs returns UNVERIFIED exit 2 when browser unavailable
      const rNoBrowser = await runNodeAsync(checkFlowScript, [sampleOk, '--browser', resolve(workRoot, 'no-such-browser.exe')]);
      results.push({
        name: 'N24f-direct: check-flow.mjs returns UNVERIFIED (exit 2, browser-not-found) when browser is unavailable (complements T2)',
        kind: 'negative',
        passed: rNoBrowser.status === 2 && rNoBrowser.json?.status === 'UNVERIFIED' && rNoBrowser.json?.reason === 'browser-not-found',
        detail: { status: rNoBrowser.status, json: rNoBrowser.json },
      });

      // N24l: Trailing --browser/--out & directory input across cli check flow/class & direct check-flow/check-class
      const n24lChecks = [];
      for (const [label, script, prefix] of [
        ['cli-flow', cliScript, ['check', 'flow']],
        ['cli-class', cliScript, ['check', 'class']],
        ['direct-flow', checkFlowScript, []],
        ['direct-class', checkClassScript, []],
      ]) {
        const rTB = await runNodeAsync(script, [...prefix, sampleOk, '--browser']);
        const rTO = await runNodeAsync(script, [...prefix, sampleOk, '--out']);
        const rDir = await runNodeAsync(script, [...prefix, workRoot]);
        n24lChecks.push({
          label,
          trailBrowser: { exit: rTB.status, status: rTB.json?.status },
          trailOut: { exit: rTO.status, status: rTO.json?.status },
          dirInput: { exit: rDir.status, status: rDir.json?.status },
          ok: rTB.status === 2 && rTB.json?.status === 'UNVERIFIED'
            && rTO.status === 2 && rTO.json?.status === 'UNVERIFIED'
            && rDir.status === 2 && rDir.json?.status === 'UNVERIFIED',
        });
      }
      results.push({
        name: 'N24l: Trailing --browser/--out flags and directory input return UNVERIFIED JSON (exit 2) without EISDIR across all 4 check entrypoints',
        kind: 'negative',
        passed: n24lChecks.every(x => x.ok),
        detail: n24lChecks,
      });
    }, { serial: true });

    // === 5. P14 (engine half): All 7 hash deep-link state transitions & collision rules ===
    cases.add("P14-deep-links", async (results, workRoot) => {
      const deepPath = resolve(workRoot, 'p14-deep.html');
      writeFileSync(deepPath, renderFlowDiagram({
        diagramId: 'core-flow',
        citationMode: 'v3-strict',
        title: 'Deep Link Test',
        subtitle: 'Initial main subtitle',
        views: [
          {
            id: 'main', tabLabel: '主链', title: '主链视角', subtitle: '主链副标题', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]] }],
          },
          {
            id: 'resume', tabLabel: '恢复', title: '恢复视角', subtitle: '恢复副标题', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n3', title: 'C', code: 'c()', tone: 'purple', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e2', from: 'n1', to: 'n3', tone: 'purple', points: [[220, 124], [520, 124]] }],
          },
        ],
      }), 'utf8');

      const colPath = resolve(workRoot, 'p14-collision.html');
      writeFileSync(colPath, renderFlowDiagram({
        diagramId: 'col-views', citationMode: 'v3-strict', title: 'Collision Views', views: [
          {
            id: 'a/b', tabLabel: 'Slash', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [],
          },
          {
            id: 'a_b', tabLabel: 'Clean', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [],
          },
        ],
      }), 'utf8');

      const prefixPath = resolve(workRoot, 'p14-prefix-clash.html');
      writeFileSync(prefixPath, renderFlowDiagram({
        diagramId: 'prefix-clash', citationMode: 'v3-strict', title: 'Prefix Clash', views: [
          {
            id: 'main', tabLabel: 'Main', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [],
          },
          {
            id: 'view-main', tabLabel: 'View Main', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [],
          },
        ],
      }), 'utf8');

      const [dlProbe, colProbe, prefixProbe] = await mapSeries([
        () => evalInBrowser(deepPath, `(async () => {
          const activeId = () => document.querySelector('.view-panel.is-active')?.id;
          const targetId = () => document.querySelector(':target')?.id || null;
          const initId = activeId();
          const initTarget = targetId();
          const initTitle = document.getElementById('hero-title').textContent;
          const initSub = document.getElementById('hero-subtitle').textContent;
          location.hash = '#main';
          await new Promise(r => setTimeout(r, 40));
          const afterRaw = activeId();
          const afterRawTitle = document.getElementById('hero-title').textContent;
          const afterRawSub = document.getElementById('hero-subtitle').textContent;
          location.hash = '#nonexistent-view';
          await new Promise(r => setTimeout(r, 40));
          const afterBogus = activeId();
          location.hash = '#diagram-source-index';
          await new Promise(r => setTimeout(r, 40));
          const idxOpen = document.getElementById('diagram-source-index').open;
          const idxTarget = targetId();
          return { initId, initTarget, initTitle, initSub, afterRaw, afterRawTitle, afterRawSub, afterBogus, idxOpen, idxTarget };
        })()`, { hash: '#view-resume' }),
        () => evalInBrowser(colPath, `(async () => {
          const activeView = () => document.querySelector('.view-panel.is-active')?.dataset.viewPanel;
          const targetId = () => document.querySelector(':target')?.id || null;
          const initView = activeView();
          const initTarget = targetId();
          const cleanPanelId = document.querySelector('[data-view-panel="a_b"]')?.id;
          const slashPanelId = document.querySelector('[data-view-panel="a/b"]')?.id;
          location.hash = '#a/b';
          await new Promise(r => setTimeout(r, 40));
          const afterSlash = activeView();
          return { initView, initTarget, cleanPanelId, slashPanelId, afterSlash };
        })()`, { hash: '#view-a_b' }),
        () => evalInBrowser(prefixPath, `(async () => {
          const activeView = () => document.querySelector('.view-panel.is-active')?.dataset.viewPanel;
          const targetId = () => document.querySelector(':target')?.id || null;
          const initView = activeView();
          const initTarget = targetId();
          location.hash = '#view-view-main';
          await new Promise(r => setTimeout(r, 40));
          const afterSecond = activeView();
          const secondTarget = targetId();
          location.hash = '#view-main';
          await new Promise(r => setTimeout(r, 40));
          const backToMain = activeView();
          const backTarget = targetId();
          return { initView, initTarget, afterSecond, secondTarget, backToMain, backTarget };
        })()`, { hash: '#view-main' }),
      ], fn => fn());

      results.push({
        name: 'P14-engine: Hash deep-link native :target (#view-resume/#view-a_b/#view-main/#view-view-main/#diagram-source-index), hero sync, raw #main/#a/b fallback & unknown hash no-op',
        kind: 'positive',
        passed: dlProbe?.initId === 'view-resume'
          && dlProbe?.initTarget === 'view-resume'
          && dlProbe?.initTitle === '恢复视角'
          && dlProbe?.initSub === '恢复副标题'
          && dlProbe?.afterRaw === 'view-main'
          && dlProbe?.afterRawTitle === '主链视角'
          && dlProbe?.afterRawSub === '主链副标题'
          && dlProbe?.afterBogus === 'view-main'
          && dlProbe?.idxOpen === true
          && dlProbe?.idxTarget === 'diagram-source-index'
          && colProbe?.cleanPanelId === 'view-a_b'
          && colProbe?.slashPanelId !== 'view-a_b'
          && colProbe?.initView === 'a_b'
          && colProbe?.initTarget === 'view-a_b'
          && colProbe?.afterSlash === 'a/b'
          && prefixProbe?.initView === 'main'
          && prefixProbe?.initTarget === 'view-main'
          && prefixProbe?.afterSecond === 'view-main'
          && prefixProbe?.secondTarget === 'view-view-main'
          && prefixProbe?.backToMain === 'main'
          && prefixProbe?.backTarget === 'view-main',
        detail: { dlProbe, colProbe, prefixProbe },
      });
    });

    // === 6. P17 (engine half): Windows Junction / POSIX dir symlink missing-args exit 2 & flow render layoutMetrics ===
    cases.add("P17-junction", async (results, workRoot) => {
      junctionDir = resolve(workRoot, 'skill-junction');
      let linked = false;
      try {
        symlinkSync(skillRoot, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        linked = false;
      }
      if (!linked) {
        results.push({ name: 'P17-engine: Junction CLI entry check', kind: 'positive', passed: false, detail: 'failed to create test junction' });
      } else {
        const jCli = await runNodeAsync(resolve(junctionDir, 'scripts', 'cli.mjs'));
        const jRF = await runNodeAsync(resolve(junctionDir, 'scripts', 'render-flow.mjs'));
        const jCF = await runNodeAsync(resolve(junctionDir, 'scripts', 'check-flow.mjs'));
        const jRC = await runNodeAsync(resolve(junctionDir, 'scripts', 'render-class.mjs'));
        const jCC = await runNodeAsync(resolve(junctionDir, 'scripts', 'check-class.mjs'));

        const jSpec = resolve(workRoot, 'p17-flow.spec.json');
        const jOutCli = resolve(workRoot, 'p17-flow-cli.html');
        const jOutDirect = resolve(workRoot, 'p17-flow-direct.html');
        writeFileSync(jSpec, JSON.stringify({
          diagramId: 'j-test', citationMode: 'v3-strict', title: 'Junction Render', views: [{
            id: 'main', tabLabel: 'Main', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [520, 124]] }],
          }],
        }), 'utf8');
        const jFlowCli = await runNodeAsync(resolve(junctionDir, 'scripts', 'cli.mjs'), ['render', 'flow', jSpec, jOutCli]);
        const jFlowDirect = await runNodeAsync(resolve(junctionDir, 'scripts', 'render-flow.mjs'), [jSpec, jOutDirect]);

        results.push({
          name: 'P17-engine: Junction/symlink CLI entries exit 2 on missing args & flow render outputs OK + layoutMetrics',
          kind: 'positive',
          passed: jCli.status === 2
            && jRF.status === 2
            && jCF.status === 2 && jCF.json?.status === 'UNVERIFIED'
            && jRC.status === 2
            && jCC.status === 2 && jCC.json?.status === 'UNVERIFIED'
            && jFlowCli.status === 0 && jFlowCli.json?.status === 'OK' && Array.isArray(jFlowCli.json?.layoutMetrics)
            && jFlowDirect.status === 0 && jFlowDirect.json?.status === 'OK' && Array.isArray(jFlowDirect.json?.layoutMetrics),
          detail: {
            missingExits: { cli: jCli.status, rf: jRF.status, cf: jCF.status, rc: jRC.status, cc: jCC.status },
            flowCli: { exit: jFlowCli.status, status: jFlowCli.json?.status, hasMetrics: Array.isArray(jFlowCli.json?.layoutMetrics) },
            flowDirect: { exit: jFlowDirect.status, status: jFlowDirect.json?.status, hasMetrics: Array.isArray(jFlowDirect.json?.layoutMetrics) },
          },
        });
      }
    }, { serial: true });

    // === 7. N25, N26, N27, P20/N27b: Render-time semantics, edge-crosses-node, collinear overlap, rounded corners & Bezier fold-back ===
    cases.add("N25-N27-flow", async (results, workRoot) => {
      // N25: Cross-view conflicting node.id semantics
      let errMsg = '';
      try {
        renderFlowDiagram({
          diagramId: 'conflict-node', citationMode: 'v3-strict', title: 'Conflict', views: [
            {
              id: 'v1', tabLabel: 'V1', width: 900, height: 340,
              nodes: [
                { id: 'shared', title: 'Worker', code: 'work()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
                { id: 'n2', title: 'Sink', code: 'sink()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
              ],
              edges: [],
            },
            {
              id: 'v2', tabLabel: 'V2', width: 900, height: 340,
              nodes: [
                { id: 'shared', title: 'Different Gate', code: 'gate()', tone: 'amber', x: 40, y: 80, w: 180, h: 88, citations: [c2] },
                { id: 'n3', title: 'End', code: 'end()', tone: 'purple', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
              ],
              edges: [],
            },
          ],
        });
      } catch (e) { errMsg = e.message; }
      results.push({
        name: 'N25: renderFlowDiagram rejects cross-view shared node.id with conflicting semantics',
        kind: 'negative',
        passed: errMsg.includes('conflicts with earlier view') && errMsg.includes('title'),
        detail: errMsg,
      });

      // N26: edge-crosses-node (unrelated card + own-node interior at render; diamond in browser geometry)
      let renderCrossErr = '';
      try {
        renderFlowDiagram({
          diagramId: 'cross-card', citationMode: 'v3-strict', title: 'Cross Card', views: [{
            id: 'v1', tabLabel: 'V1', width: 960, height: 340,
            nodes: [
              { id: 'n1', title: 'Left', code: 'a()', tone: 'blue', x: 40, y: 100, w: 160, h: 88, citations: [c1] },
              { id: 'mid', title: 'Mid', code: 'm()', tone: 'amber', x: 340, y: 100, w: 160, h: 88, citations: [c1] },
              { id: 'n2', title: 'Right', code: 'b()', tone: 'green', x: 640, y: 100, w: 160, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e_cross', from: 'n1', to: 'n2', tone: 'blue', points: [[200, 144], [640, 144]] }],
          }],
        });
      } catch (e) { renderCrossErr = e.message; }

      let renderOwnCutErr = '';
      try {
        renderFlowDiagram({
          diagramId: 'cross-own', citationMode: 'v3-strict', title: 'Cross Own', views: [{
            id: 'v1', tabLabel: 'V1', width: 960, height: 340,
            nodes: [
              { id: 'n1', title: 'Left', code: 'a()', tone: 'blue', x: 140, y: 100, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'Right', code: 'b()', tone: 'green', x: 520, y: 100, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e_own', from: 'n1', to: 'n2', tone: 'blue', points: [[140, 144], [520, 144]] }],
          }],
        });
      } catch (e) { renderOwnCutErr = e.message; }

      const cleanCrossHtml = renderFlowDiagram({
        diagramId: 'cross-dom', citationMode: 'v3-strict', title: 'Cross DOM', views: [{
          id: 'v1', tabLabel: 'V1', width: 960, height: 380,
          nodes: [
            { id: 'n1', title: 'Left', code: 'a()', tone: 'blue', x: 40, y: 120, w: 160, h: 88, citations: [c1] },
            { id: 'mid', title: '判定', code: 'ok?', tone: 'amber', shape: 'diamond', x: 340, y: 106, w: 160, h: 116, citations: [c1] },
            { id: 'n2', title: 'Right', code: 'b()', tone: 'green', x: 640, y: 120, w: 160, h: 88, citations: [c2] },
          ],
          edges: [{ id: 'e_clean', from: 'n1', to: 'n2', tone: 'blue', points: [[120, 120], [120, 40], [720, 40], [720, 120]] }],
        }],
      });
      const fCrossDom = resolve(workRoot, 'g-cross-dom.html');
      writeFileSync(fCrossDom, cleanCrossHtml.replace(/d="M 120 120[^"]+"/, 'd="M 200 164 L 640 164"'), 'utf8');
      const rCrossDom = await verifyFlowGeometry(fCrossDom);

      results.push({
        name: 'N26: edge-crosses-node (unrelated card/diamond & own-node interior) caught at both render time and verifyFlowGeometry',
        kind: 'negative',
        passed: renderCrossErr.includes('edge-crosses-node')
          && renderOwnCutErr.includes('edge-crosses-node')
          && rCrossDom.status === 'FAIL'
          && rCrossDom.violations.some(v => v.check === 'edge-crosses-node' && v.detail.includes('mid')),
        detail: { renderCrossErr, renderOwnCutErr, domViolations: rCrossDom.violations },
      });

      // N27: edge-collinear-overlap caught at render & browser; perpendicular crossing + asymmetric layout PASS with INFO advisory
      let renderColErr = '';
      try {
        renderFlowDiagram({
          diagramId: 'collinear-render', citationMode: 'v3-strict', title: 'Collinear', views: [{
            id: 'v1', tabLabel: 'V1', width: 960, height: 380,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 120, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 40, w: 180, h: 88, citations: [c2] },
              { id: 'n3', title: 'C', code: 'c()', tone: 'amber', x: 520, y: 220, w: 180, h: 88, citations: [c2] },
            ],
            edges: [
              { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 164], [340, 164], [340, 84], [520, 84]] },
              { id: 'e2', from: 'n1', to: 'n3', tone: 'amber', points: [[220, 164], [340, 164], [340, 264], [520, 264]] },
            ],
          }],
        });
      } catch (e) { renderColErr = e.message; }

      const fPerp = resolve(workRoot, 'g-perp-asym.html');
      writeFileSync(fPerp, renderFlowDiagram({
        diagramId: 'perp-asym', citationMode: 'v3-strict', title: 'Perp & Asymmetric', views: [{
          id: 'v1', tabLabel: 'V1', width: 1100, height: 420,
          nodes: [
            { id: 'n1', title: 'Left', code: 'a()', tone: 'blue', x: 40, y: 160, w: 180, h: 88, citations: [c1] },
            { id: 'n2', title: 'Right', code: 'b()', tone: 'green', x: 520, y: 160, w: 180, h: 88, citations: [c2] },
            { id: 'n3', title: 'Top', code: 'c()', tone: 'amber', x: 280, y: 24, w: 180, h: 88, citations: [c1] },
            { id: 'n4', title: 'Bottom', code: 'd()', tone: 'purple', x: 280, y: 300, w: 180, h: 88, citations: [c2] },
          ],
          edges: [
            { id: 'e_h', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 204], [520, 204]] },
            { id: 'e_v', from: 'n3', to: 'n4', tone: 'amber', points: [[370, 112], [370, 300]] },
          ],
        }],
      }), 'utf8');
      const rPerp = await verifyFlowGeometry(fPerp);

      const fColDom = resolve(workRoot, 'g-col-dom.html');
      const rawColDomHtml = renderFlowDiagram({
        diagramId: 'col-dom', citationMode: 'v3-strict', title: 'Collinear DOM', views: [{
          id: 'v1', tabLabel: 'V1', width: 960, height: 360,
          nodes: [
            { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 120, w: 180, h: 88, citations: [c1] },
            { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 120, w: 180, h: 88, citations: [c2] },
          ],
          edges: [
            { id: 'e1', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 144], [520, 144]] },
            { id: 'e2', from: 'n1', to: 'n2', tone: 'green', points: [[220, 184], [520, 184]] },
          ],
        }],
      });
      const colDomHtml = rawColDomHtml.replace('d="M 220 184 L 520 184"', 'd="M 220 145 L 520 145"');
      const colDomMutated = colDomHtml !== rawColDomHtml;
      writeFileSync(fColDom, colDomHtml, 'utf8');
      const rColDom = await verifyFlowGeometry(fColDom);

      results.push({
        name: 'N27: edge-collinear-overlap caught at render & browser geometry; perpendicular crossing & asymmetric layout PASS with INFO advisory',
        kind: 'negative',
        passed: renderColErr.includes('edge-collinear-overlap')
          && colDomMutated
          && rColDom.status === 'FAIL'
          && rColDom.violations.some(v => v.check === 'edge-collinear-overlap')
          && rPerp.status === 'PASS'
          && rPerp.violations.length === 0
          && rPerp.views[0]?.layoutMetrics?.horizontalOffset > 20
          && rPerp.advisories.some(a => a.severity === 'INFO' && a.check === 'layout-horizontal-eccentricity'),
        detail: {
          renderColErr,
          colDomMutated,
          colStatus: rColDom.status,
          colReason: rColDom.reason,
          colDetail: rColDom.detail,
          colViolations: rColDom.violations,
          perpStatus: rPerp.status,
          perpReason: rPerp.reason,
          perpDetail: rPerp.detail,
          perpAdvisories: rPerp.advisories,
        },
      });

      // P20/N27b: Rounded-corner non-overlapping & short Bezier fold-back (<=2u) PASS; long 180-deg fold-back CAUGHT
      const fRounded = resolve(workRoot, 'g-rounded-clear.html');
      writeFileSync(fRounded, renderFlowDiagram({
        diagramId: 'rounded-no-ov', citationMode: 'v3-strict', title: 'Rounded Corner Clear', views: [{
          id: 'v1', tabLabel: 'V1', width: 960, height: 360,
          nodes: [
            { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 120, w: 160, h: 88, citations: [c1] },
            { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 340, y: 16, w: 160, h: 88, citations: [c2] },
            { id: 'n3', title: 'C', code: 'c()', tone: 'amber', x: 300, y: 240, w: 160, h: 88, citations: [c1] },
            { id: 'n4', title: 'D', code: 'd()', tone: 'purple', x: 640, y: 120, w: 160, h: 88, citations: [c2] },
          ],
          edges: [
            { id: 'eA', from: 'n1', to: 'n2', tone: 'blue', points: [[200, 164], [420, 164], [420, 104]] },
            { id: 'eB', from: 'n3', to: 'n4', tone: 'amber', points: [[414, 240], [414, 164], [640, 164]] },
          ],
        }],
      }), 'utf8');
      const rRounded = await verifyFlowGeometry(fRounded);

      let foldBackErr = '';
      try {
        renderFlowDiagram({
          diagramId: 'fold-back', citationMode: 'v3-strict', title: 'Fold Back', views: [{
            id: 'v1', tabLabel: 'V1', width: 900, height: 340,
            nodes: [
              { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 40, y: 80, w: 180, h: 88, citations: [c1] },
              { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 520, y: 80, w: 180, h: 88, citations: [c2] },
            ],
            edges: [{ id: 'e_fold', from: 'n1', to: 'n2', tone: 'blue', points: [[220, 124], [380, 124], [300, 124], [520, 124]] }],
          }],
        });
      } catch (e) { foldBackErr = e.message; }

      const fShortFold = resolve(workRoot, 'g-short-fold-ok.html');
      writeFileSync(fShortFold, renderFlowDiagram({
        diagramId: 'short-fold-ok', citationMode: 'v3-strict', title: 'Short Fold Pass', views: [{
          id: 'v1', tabLabel: 'V1', width: 900, height: 340,
          nodes: [
            { id: 'n1', title: 'A', code: 'a()', tone: 'blue', x: 52, y: 48, w: 210, h: 88, citations: [c1] },
            { id: 'n2', title: 'B', code: 'b()', tone: 'green', x: 340, y: 48, w: 210, h: 88, citations: [c2] },
          ],
          edges: [{ id: 'e_short', from: 'n1', to: 'n2', tone: 'blue', points: [[262, 92], [342.5, 92], [340, 92]] }],
        }],
      }), 'utf8');
      const rShortFold = await verifyFlowGeometry(fShortFold);

      results.push({
        name: 'P20/N27b: Rounded-corner non-overlapping & short Bezier fold-back (<=2u) PASS render & geometry; long 180-deg fold-back CAUGHT',
        kind: 'positive',
        passed: rRounded.status === 'PASS' && rRounded.violations.length === 0
          && rShortFold.status === 'PASS' && rShortFold.violations.length === 0
          && foldBackErr.includes('edge-collinear-overlap'),
        detail: { roundedStatus: rRounded.status, shortFoldStatus: rShortFold.status, foldBackErr },
      });
    });

    // === 8. P22 (engine DOM assertions half): Collision-free class IDs, WCAG focus/Escape, read/audit toggle, scoped type cites, member vs entity targets, no-JS enum & enum XSS literal ===
    cases.add("P22-class-dom", async (results, workRoot) => {
      const classHtml = renderClassDiagram({
        diagramId: 'p22-class-dom',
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
      });
      const classPath = resolve(workRoot, 'p22-class-dom.html');
      writeFileSync(classPath, classHtml, 'utf8');

      const classIds = [...classHtml.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      const uniqueClassIds = classIds.length > 0 && new Set(classIds).size === classIds.length;
      const layout = await verifyClassDiagramLayout(classPath);

      const domCheck = await evalInBrowser(classPath, `(() => {
        const mRow = document.querySelector('[data-item-key="attr:policy:0"]');
        mRow.click();
        const pop = document.getElementById('class-popover');
        const enumVals = [...pop.querySelectorAll('.pop-enum-val')].map(el => el.textContent);
        const popLink1 = pop.querySelector('a.pop-source-link');
        const popHref1 = popLink1?.getAttribute('href') || '';
        const readLoc1Hidden = getComputedStyle(pop.querySelector('.pop-source-loc')).display === 'none';

        const opHead = document.querySelector('[data-item-key="type:policy-a0"]');
        opHead.click();
        const opLinks = [...pop.querySelectorAll('a.pop-source-link')];
        const opHrefs = opLinks.map(a => a.getAttribute('href') || '');
        const readLoc2Hidden = getComputedStyle(pop.querySelector('.pop-source-loc')).display === 'none';

        document.documentElement.dataset.view = 'audit';
        const auditLoc2Visible = getComputedStyle(pop.querySelector('.pop-source-loc')).display !== 'none';
        delete document.documentElement.dataset.view;

        // WCAG keyboard focus + Escape closes popover & returns focus cleanly
        opHead.focus();
        const openOnFocus = !pop.hidden;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const closedOnEsc = pop.hidden && document.activeElement === opHead;

        const srcIdxText = document.getElementById('diagram-source-index')?.textContent || '';
        return {
          enumVals,
          compactReadModeAndAuditToggle: readLoc1Hidden && readLoc2Hidden && auditLoc2Visible && opLinks[0]?.textContent?.trim() === '查看源码 ↗',
          typeScopedOwnCitesOnly: opHrefs.length === 1 && opHrefs[0].includes('#L4-L5'),
          distinctSources: popHref1 !== (opHrefs[0] || '') && popHref1.includes('#L1-L3') && (opHrefs[0] || '').includes('#L4-L5'),
          noJsFallbackHasInheritedEnum: srcIdxText.includes('fallbackMode') && srcIdxText.includes('默认拒绝'),
          wcagFocusAndEsc: openOnFocus && closedOnEsc,
        };
      })()`, { viewport: { width: 960, height: 840 } });

      const enumRenderedSafely = Array.isArray(domCheck?.enumVals) && domCheck.enumVals.includes('strict<1>');
      results.push({
        name: 'P22-engine: Class DOM collision-free IDs, WCAG focus/Escape, read/audit source toggle, scoped type cites, member/entity targets, no-JS enum & enum XSS literal',
        kind: 'positive',
        passed: uniqueClassIds && layout.status === 'PASS'
          && enumRenderedSafely
          && Boolean(domCheck?.compactReadModeAndAuditToggle)
          && Boolean(domCheck?.typeScopedOwnCitesOnly)
          && Boolean(domCheck?.distinctSources)
          && Boolean(domCheck?.noJsFallbackHasInheritedEnum)
          && Boolean(domCheck?.wcagFocusAndEsc),
        detail: { uniqueClassIds, layoutStatus: layout.status, domCheck },
      });
    });

    // === 9. N22-render: Class strict & optional security/coord rejections + references/flow.md & references/class.md doc samples ===
    cases.add("N22-render", async (results, workRoot) => {
      const baseSpec = {
        diagramId: 'bad-class',
        citationMode: 'v3-strict',
        title: 'Bad Class',
        columns: 2,
        types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: ['plain text not a cite'] }],
        relationships: [],
      };
      const dig64 = 'b'.repeat(64);
      const rev40 = 'a'.repeat(40);
      const strictCases = [
        ['plain-text citation', baseSpec],
        ['XSS onclick citation', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="https://example.com/blob/${rev40}/src/a.ts#L1-L2" onclick="alert(1)" data-source-id="demo" data-path="src/a.ts" data-start="1" data-end="2" data-revision="${rev40}" class="cite">demo src/a.ts L1-L2</a>`] }],
        }],
        ['archive mailto scheme', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="mailto:user@example.com#L1-L2" data-source-id="arch" data-path="pkg/a.js" data-start="1" data-end="2" data-version="1.0" data-digest="${dig64}" class="cite">arch pkg/a.js L1-L2</a>`] }],
        }],
        ['archive ftp scheme', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="ftp://evil.example/pkg/a.js#L1-L2" data-source-id="arch" data-path="pkg/a.js" data-start="1" data-end="2" data-version="1.0" data-digest="${dig64}" class="cite">arch pkg/a.js L1-L2</a>`] }],
        }],
        ['archive leading C0 control + mailto', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="\u0001mailto:user@example.com#L1-L2" data-source-id="arch" data-path="pkg/a.js" data-start="1" data-end="2" data-version="1.0" data-digest="${dig64}" class="cite">arch pkg/a.js L1-L2</a>`] }],
        }],
        ['archive leading C0 control + protocol-relative', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="\u0001//example.invalid/pkg/a.js#L1-L2" data-source-id="arch" data-path="pkg/a.js" data-start="1" data-end="2" data-version="1.0" data-digest="${dig64}" class="cite">arch pkg/a.js L1-L2</a>`] }],
        }],
        ['git string anchor missing host', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="https:///blob/${rev40}/src/a.ts#L1-L2" data-source-id="demo" data-path="src/a.ts" data-start="1" data-end="2" data-revision="${rev40}" class="cite">demo src/a.ts L1-L2</a>`] }],
        }],
        ['git string anchor unparseable URL', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [`<a href="https://:80/blob/${rev40}/src/a.ts#L1-L2" data-source-id="demo" data-path="src/a.ts" data-start="1" data-end="2" data-revision="${rev40}" class="cite">demo src/a.ts L1-L2</a>`] }],
        }],
        ['git structured citation empty host', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ source: { ...gitSource, repoWeb: 'https://' }, path: 'src/app.ts', start: 1, end: 2 }] }],
        }],
        ['git structured citation invalid port host', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ source: { ...gitSource, repoWeb: 'https://:80/org/repo' }, path: 'src/app.ts', start: 1, end: 2 }] }],
        }],
        ['derived columns > 6 when columns omitted', {
          diagramId: 'bad-cols-derived',
          citationMode: 'v3-strict',
          title: 'Bad Derived Cols',
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 6, citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] }],
          relationships: [],
        }],
        ['NaN col', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 'abc', citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] }],
        }],
        ['boolean row', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: true, col: 0, citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] }],
        }],
        ['null col', {
          ...baseSpec,
          types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: null, citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] }],
        }],
        ['duplicate rel id', {
          ...baseSpec,
          types: [
            { id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] },
            { id: 't2', label: 'T2', kind: 'class', row: 0, col: 1, citations: [{ source: gitSource, path: 'src/app.ts', start: 1, end: 2 }] },
          ],
          relationships: [
            { id: 'r1', from: 't1', to: 't2', kind: 'dependency', label: 'a' },
            { id: 'r1', from: 't2', to: 't1', kind: 'association', label: 'b' },
          ],
        }],
      ];

      const optSecCases = [
        ['optional XSS raw html', { ...baseSpec, citationMode: 'optional', types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: ['<img src=x onerror=alert(1)>'] }] }],
        ['optional mailto ref-link', { ...baseSpec, citationMode: 'optional', types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ label: 'mail', href: 'mailto:a@b.c' }] }] }],
        ['optional ftp ref-link', { ...baseSpec, citationMode: 'optional', types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ label: 'ftp', href: 'ftp://evil.example/a' }] }] }],
        ['optional C0 control ref-link', { ...baseSpec, citationMode: 'optional', types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ label: 'c0', href: '\u0001https://example.com' }] }] }],
        ['optional hostless https:// ref-link', { ...baseSpec, citationMode: 'optional', types: [{ id: 't1', label: 'T1', kind: 'class', row: 0, col: 0, citations: [{ label: 'hostless', href: 'https://' }] }] }],
      ];

      const rejected = [...strictCases, ...optSecCases].map(([label, sp]) => {
        try { renderClassDiagram(sp); return { label, threw: false }; } catch (e) { return { label, threw: true, msg: e.message }; }
      });

      const flowMd = readFileSync(resolve(skillRoot, 'references', 'flow.md'), 'utf8');
      const flowJsonBlocks = [...flowMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]);
      let flowDocSampleOk = false;
      try {
        const flowBlock = flowJsonBlocks.find(b => b.includes('"order-pipeline"'));
        if (flowBlock) {
          const out = renderFlowDiagram(JSON.parse(flowBlock));
          flowDocSampleOk = out.includes('data-geometry-contract="1"');
        }
      } catch {}

      const classMd = readFileSync(resolve(skillRoot, 'references', 'class.md'), 'utf8');
      const classJsonBlocks = [...classMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]);
      let classDocSampleOk = false;
      try {
        const classBlock = classJsonBlocks.find(b => b.includes('"approval-entities"'));
        if (classBlock) {
          const out = renderClassDiagram(JSON.parse(classBlock));
          classDocSampleOk = out.includes('data-diagram-kind="interactive-class"');
        }
      } catch {}

      results.push({
        name: 'N22-render: renderClassDiagram rejects strict/optional security & coord errors; references/flow.md §3.1 & class.md §2.1 samples render verbatim',
        kind: 'negative',
        passed: rejected.every(x => x.threw) && flowDocSampleOk && classDocSampleOk,
        detail: { rejectedCount: rejected.filter(x => x.threw).length, totalRejectedCases: rejected.length, flowDocSampleOk, classDocSampleOk, failures: rejected.filter(x => !x.threw) },
      });
    });

    // === 10. N22-cli (class duplicate flags complementing T7): cli.mjs check class & check-class.mjs ===
    cases.add("N22-cli", async (results, workRoot) => {
      const validClassFile = resolve(workRoot, 'valid-class-dup.html');
      const origContent = renderClassDiagram({
        diagramId: 'dup-flag-class',
        citationMode: 'optional',
        title: 'Valid Class For Dup Flag Check',
        columns: 2,
        types: [
          { id: 't1', label: 'Alpha', zhName: '甲', kind: 'class', row: 0, col: 0, summary: 'A' },
          { id: 't2', label: 'Beta', zhName: '乙', kind: 'class', row: 0, col: 1, summary: 'B' },
        ],
        relationships: [{ id: 'r1', from: 't1', to: 't2', kind: 'dependency', label: '依赖' }],
      });
      writeFileSync(validClassFile, origContent, 'utf8');
      const dupChecks = [
        ['cli-dup-out', 'duplicate option: --out', await runNodeAsync(cliScript, ['check', 'class', validClassFile, '--out', resolve(workRoot, 'a.json'), '--out', resolve(workRoot, 'b.json')])],
        ['cli-dup-browser', 'duplicate option: --browser', await runNodeAsync(cliScript, ['check', 'class', validClassFile, '--browser', 'a.exe', '--browser', 'b.exe'])],
        ['direct-dup-out', 'duplicate option: --out', await runNodeAsync(checkClassScript, [validClassFile, '--out', resolve(workRoot, 'c.json'), '--out', resolve(workRoot, 'd.json')])],
        ['direct-dup-browser', 'duplicate option: --browser', await runNodeAsync(checkClassScript, [validClassFile, '--browser', 'a.exe', '--browser', 'b.exe'])],
      ];
      const bytesIntact = readFileSync(validClassFile, 'utf8') === origContent;
      results.push({
        name: 'N22-cli-class-dup: cli.mjs check class & check-class.mjs reject duplicate --out/--browser with invalid-cli-args UNVERIFIED JSON (exit 2) & intact valid class HTML',
        kind: 'negative',
        passed: bytesIntact && dupChecks.every(([, expectedDetail, r]) => (
          r.status === 2
          && r.json?.status === 'UNVERIFIED'
          && r.json?.reason === 'invalid-cli-args'
          && r.json?.detail === expectedDetail
        )),
        detail: {
          bytesIntact,
          checks: dupChecks.map(([label, expectedDetail, r]) => ({
            label,
            expectedDetail,
            exit: r.status,
            status: r.json?.status,
            reason: r.json?.reason,
            detail: r.json?.detail,
          })),
        },
      });
    });

    // === 11. Lifecycle Self-Loop Geometry, Marker ArrowTip, Doc Skeleton & CLI Flag Regressions ===
    cases.add("lifecycle-and-sequence", async (results, workRoot) => {
      const regularNode = { id: 's1', shape: 'card', x: 100, y: 120, w: 200, h: 88 };
      const doubleNode = { id: 's2', shape: 'double', x: 100, y: 120, w: 200, h: 88 };
      const dRegOuter = pointToOuterRectContourDist(200, 120, regularNode);
      const dDblInner = pointToOuterRectContourDist(200, 120, doubleNode);
      const dDblOuter = pointToOuterRectContourDist(200, 116, doubleNode);
      const outerContourOk = Math.abs(dRegOuter) < 1e-6 && Math.abs(dDblInner - 4) < 1e-6 && Math.abs(dDblOuter) < 1e-6;

      const alignedTip = computeMarkerArrowTip([236, 120], [0, 1], { refX: 8.8, refY: 5, tipX: 8.8, tipY: 5, viewBoxW: 10, viewBoxH: 10, markerWidth: 6.5, markerHeight: 6.5, markerUnits: 'strokeWidth' }, 1.75);
      const shiftedTip = computeMarkerArrowTip([236, 120], [0, 1], { refX: 4.0, refY: 5, tipX: 8.8, tipY: 5, viewBoxW: 10, viewBoxH: 10, markerWidth: 6.5, markerHeight: 6.5, markerUnits: 'strokeWidth' }, 1.75);
      const refYShiftedTip = computeMarkerArrowTip([236, 120], [0, 1], { refX: 8.8, refY: 9, tipX: 8.8, tipY: 5, viewBoxW: 10, viewBoxH: 10, markerWidth: 6.5, markerHeight: 6.5, markerUnits: 'strokeWidth' }, 1.75);
      const invalidShapeTip = computeMarkerArrowTip([236, 120], [0, 1], { invalidShape: true }, 1.75);
      const markerTipOk = alignedTip && Math.abs(alignedTip[0] - 236) < 1e-6 && Math.abs(alignedTip[1] - 120) < 1e-6
        && shiftedTip && Math.abs(shiftedTip[0] - 236) < 1e-6 && Math.abs(shiftedTip[1] - (120 + (8.8 - 4.0) * (6.5 / 10) * 1.75)) < 1e-4
        && refYShiftedTip && Math.abs(refYShiftedTip[1] - 120) < 1e-6 && Math.abs(refYShiftedTip[0] - (236 - (5 - 9) * (6.5 / 10) * 1.75)) < 1e-4
        && invalidShapeTip === null;

      const loopPts = [[164, 120], [164, 72], [236, 72], [236, 120]];
      // pill height 22u: offset=21u -> pill y=40, bottom=62, raw d_edge=10u, net = 10 - 0.875 - 0.8 = 8.325u >= 6u
      const posClearance = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_pos',
        side: 'top',
        stateNode: regularNode,
        hasArrow: true,
        arrowTip: [236, 120],
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 40, w: 100, h: 22 }, rx: 11, text: 'pos' },
      }]);
      const unverifiedClearance = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_unv',
        side: 'top',
        stateNode: regularNode,
        hasArrow: false,
        arrowTip: null,
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 40, w: 100, h: 22 }, rx: 11, text: 'unv' },
      }]);
      // offset=16u -> pill y=45, bottom=67, raw d_edge=5u, net = 5 - 0.875 - 0.8 = 3.325u < 6u -> FAIL
      const negTight = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_tight',
        side: 'top',
        stateNode: regularNode,
        hasArrow: true,
        arrowTip: [236, 120],
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 45, w: 100, h: 22 }, rx: 11, text: 'tight' },
      }]);
      // raw d_edge=29u > 28u (net 27.325u) -> MUST STILL FAIL both render and check
      const negFar29 = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_far29',
        side: 'top',
        stateNode: regularNode,
        hasArrow: true,
        arrowTip: [236, 120],
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 21, w: 100, h: 22 }, rx: 11, text: 'far29' },
      }]);
      // shifted marker tip extending into pill / detaching from V -> MUST FAIL
      const negShiftedTip = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_tip_bad',
        side: 'top',
        stateNode: regularNode,
        hasArrow: true,
        arrowTip: [236, 125],
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 40, w: 100, h: 22 }, rx: 11, text: 'tipbad' },
      }]);
      // refY shifted laterally by 4.55u (>2.5u from P_end) -> MUST FAIL
      const negRefYTip = checkSelfLoopLabelClearance('v0', [{
        edgeId: 'loop_refy_bad',
        side: 'top',
        stateNode: regularNode,
        hasArrow: true,
        arrowTip: refYShiftedTip,
        strokeWidth: 1.75,
        pts: loopPts,
        pill: { rect: { x: 150, y: 40, w: 100, h: 22 }, rx: 11, text: 'refybad' },
      }]);

      const lifecycleMd = readFileSync(resolve(skillRoot, 'references', 'lifecycle.md'), 'utf8');
      const lifecycleBlocks = [...lifecycleMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]);
      let lifecycleDocSampleOk = false;
      let validLifecycleFile = null;
      let lifecycleOrigHtml = '';
      try {
        const lcBlock = lifecycleBlocks.find(b => b.includes('"task-run-lifecycle"'));
        if (lcBlock) {
          lifecycleOrigHtml = renderLifecycleDiagram(JSON.parse(lcBlock));
          lifecycleDocSampleOk = lifecycleOrigHtml.includes('data-diagram-kind="interactive-lifecycle"')
            && lifecycleOrigHtml.includes('id="lifecycle-meta"');
          validLifecycleFile = resolve(workRoot, 'valid-lifecycle-dup.html');
          writeFileSync(validLifecycleFile, lifecycleOrigHtml, 'utf8');
        }
      } catch {}

      const typesRes = await runNodeAsync(cliScript, ['types']);
      const typesHasLifecycle = typesRes.status === 0
        && Array.isArray(typesRes.json?.types)
        && typesRes.json.types.some(t => t.type === 'lifecycle');

      const dupLifecycleChecks = validLifecycleFile ? [
        ['cli-lc-dup-out', 'duplicate option: --out', await runNodeAsync(cliScript, ['check', 'lifecycle', validLifecycleFile, '--out', resolve(workRoot, 'la.json'), '--out', resolve(workRoot, 'lb.json')])],
        ['direct-lc-dup-browser', 'duplicate option: --browser', await runNodeAsync(checkLifecycleScript, [validLifecycleFile, '--browser', 'a.exe', '--browser', 'b.exe'])],
      ] : [];
      const lcIntact = validLifecycleFile ? readFileSync(validLifecycleFile, 'utf8') === lifecycleOrigHtml : false;

      results.push({
        name: 'Lifecycle-geom: outer-contour distance, arrowTip shift, shared 6u/28u clearance, unverified omit arrow, doc skeleton & CLI flags',
        kind: 'both',
        passed: outerContourOk && markerTipOk
          && posClearance.length === 0
          && unverifiedClearance.length === 0
          && negTight.some(v => v.check === 'self-loop-label-occlusion')
          && negFar29.some(v => v.check === 'self-loop-label-occlusion')
          && negShiftedTip.some(v => v.check === 'endpoint-attachment')
          && negRefYTip.some(v => v.check === 'endpoint-attachment')
          && lifecycleDocSampleOk && typesHasLifecycle && lcIntact
          && dupLifecycleChecks.length === 2
          && dupLifecycleChecks.every(([, exp, r]) => r.status === 2 && r.json?.status === 'UNVERIFIED' && r.json?.reason === 'invalid-cli-args' && r.json?.detail === exp)
          && SELF_LOOP_SAMPLE_EPS === 0.8,
        detail: {
          outerContourOk,
          markerTipOk,
          posLen: posClearance.length,
          unverifiedLen: unverifiedClearance.length,
          negTight: negTight.map(x => x.check),
          negFar29: negFar29.map(x => x.check),
          negShiftedTip: negShiftedTip.map(x => x.check),
          lifecycleDocSampleOk,
          typesHasLifecycle,
        },
      });

      // Sequence-geom unit + CLI flag + doc skeleton checks
      const seqParts = [
        { id: 'A', x: 40, y: 18, w: 120, h: 56 },
        { id: 'B', x: 260, y: 18, w: 120, h: 56 },
        { id: 'C', x: 480, y: 18, w: 120, h: 56 },
      ];
      const seqLifelines = [
        { participantId: 'A', x: 100, y1: 74, y2: 340, hasDestroy: false, destroyMark: null },
        { participantId: 'B', x: 320, y1: 74, y2: 340, hasDestroy: false, destroyMark: null },
        { participantId: 'C', x: 540, y1: 74, y2: 260, hasDestroy: true, destroyMark: { x: 540, y: 260 } },
      ];
      const seqMirrors = [
        { participantId: 'A', x: 55, y: 340, w: 90, h: 26 },
        { participantId: 'B', x: 275, y: 340, w: 90, h: 26 },
      ];
      const seqActs = [
        { id: 'act-a', participantId: 'A', x: 94, y: 110, w: 12, h: 190, level: 0, startStep: 0, endStep: 2 },
      ];
      const solidMeta = { refX: 8.8, refY: 5, tipX: 8.8, tipY: 5, minX: 1.2, maxX: 8.8, minY: 1.4, maxY: 8.6, viewBoxW: 10, viewBoxH: 10, markerWidth: 6.5, markerHeight: 6.5, markerUnits: 'strokeWidth' };
      const tipM0 = computeSeqMarkerTip([540, 140], [1, 0], solidMeta, 1.75);
      const envM0 = computeSeqMarkerEnvelope([540, 140], [1, 0], solidMeta, 1.75);
      const tipM1 = computeSeqMarkerTip([540, 260], [1, 0], solidMeta, 1.75);
      const envM1 = computeSeqMarkerEnvelope([540, 260], [1, 0], solidMeta, 1.75);
      const seqPosGeom = {
        participants: seqParts,
        mirrors: seqMirrors,
        lifelines: seqLifelines,
        activations: seqActs,
        messages: [
          {
            id: 'm0', step: 0, from: 'A', to: 'C', kind: 'sync', hasArrow: true,
            pts: [[106, 140], [540, 140]], arrowTip: tipM0, arrowEnvelope: envM0,
            expectedStartRange: { x: 106, yMin: 110, yMax: 300 },
            expectedEndRange: { x: 540, yMin: 74, yMax: 260 },
          },
          {
            id: 'm1', step: 1, from: 'A', to: 'C', kind: 'destroy', hasArrow: true,
            pts: [[106, 260], [540, 260]], arrowTip: tipM1, arrowEnvelope: envM1,
            expectedStartRange: { x: 106, yMin: 110, yMax: 300 },
            expectedEndRange: { x: 540, yMin: 74, yMax: 260 },
          },
        ],
        labels: [
          { msgId: 'm0', rect: { x: 140, y: 110, w: 140, h: 22 }, rx: 8, text: '1 · callC()' },
          { msgId: 'm1', rect: { x: 140, y: 230, w: 140, h: 22 }, rx: 8, text: '2 · killC()' },
        ],
        guards: [],
        fragments: [
          // act-a spans step 0..2 ([110, 300]), fragment wraps step 0..1 ([100, 274]); external vertical extent of act-a must NOT trigger containment error
          {
            id: 'f_outer', kind: 'opt', rect: { x: 76, y: 92, w: 482, h: 196 }, tagRect: { x: 76, y: 92, w: 44, h: 22 },
            dividers: [], memberMsgIds: ['m0', 'm1'], childFragIds: ['f_inner'], allDescendantIds: ['f_inner'], relatedParticipantIds: ['A', 'C'],
          },
          {
            id: 'f_inner', kind: 'loop', rect: { x: 86, y: 102, w: 462, h: 176 }, tagRect: { x: 86, y: 102, w: 48, h: 22 },
            dividers: [], memberMsgIds: ['m0', 'm1'], childFragIds: [], allDescendantIds: [], relatedParticipantIds: ['A', 'C'],
          },
        ],
      };
      const seqPosViol = checkSequenceLayoutGeometry('v0', seqPosGeom);

      // Negative checks on shared checkSequenceLayoutGeometry
      const seqNegLabelMidLifeline = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        labels: [
          { msgId: 'm0', rect: { x: 250, y: 110, w: 140, h: 22 }, rx: 8, text: '1 · crossesB' },
          seqPosGeom.labels[1],
        ],
      });
      const seqNegGuardMidLifeline = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        guards: [
          { id: 'g#0', fragId: 'f_outer', operandIdx: 0, text: '[crossesB]', rect: { x: 270, y: 96, w: 100, h: 19 }, rx: 6 },
        ],
      });
      const shiftedSolidTip = computeSeqMarkerTip([540, 140], [1, 0], { ...solidMeta, refX: 4.0 }, 1.75);
      const seqNegArrowTip = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        messages: [{ ...seqPosGeom.messages[0], arrowTip: shiftedSolidTip }, seqPosGeom.messages[1]],
      });
      const seqNegDestroyMirror = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        mirrors: [...seqMirrors, { participantId: 'C', x: 495, y: 260, w: 90, h: 26 }],
      });
      const seqNegFragPad = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        fragments: [
          seqPosGeom.fragments[0],
          { ...seqPosGeom.fragments[1], rect: { x: 80, y: 96, w: 474, h: 188 } },
        ],
      });
      const seqNegDividerChildFrag = checkSequenceLayoutGeometry('v0', {
        ...seqPosGeom,
        fragments: [
          { ...seqPosGeom.fragments[0], dividers: [{ operandIdx: 1, x1: 76, x2: 558, y: 180 }] },
          seqPosGeom.fragments[1],
        ],
      });

      // Render-level verification for r1 findings:
      // 1) create activation starts at exact headerBottom (not +2) for shortcut and explicit
      // 2) alt 2nd operand divider precedes child loop opening at same step
      // 3) anonymous interactive messages across 2 tabs keep view-scoped itemIds without overwriting
      // 4) unverified prefix normalization ("This is 未证实 only later" -> "未证实 · This is 未证实 only later")
      const { analyzeSequenceLayout } = await import('./render-sequence.mjs');
      const r1UnitHtml = renderSequenceDiagram({
        diagramId: 'r1-unit-seq',
        title: 'R1 Verification',
        citationMode: 'optional',
        layoutMode: 'tabs',
        views: [
          {
            id: 'v1',
            tabLabel: 'Tab1',
            participants: [
              { id: 'A', title: 'Alpha', kind: 'actor', tone: 'blue' },
              { id: 'B', title: 'Beta', kind: 'service', tone: 'green' },
              { id: 'C', title: 'Gamma', kind: 'external', tone: 'amber' },
            ],
            messages: [
              { id: 'm1', from: 'A', to: 'B', kind: 'sync', label: 'go', citations: [{ label: 'T1Doc', href: 'https://example.com/t1' }] },
              { id: 'm2', from: 'B', to: 'C', kind: 'create', label: 'spawn', activate: true },
              { id: 'm3', from: 'C', to: 'A', kind: 'reply', label: 'done', deactivate: 'from' },
              { id: 'm4', from: 'B', to: 'A', kind: 'sync', label: 'afterLoop' },
              { from: 'A', to: 'B', kind: 'async', label: 'anon1', summary: 'tab1 anon', citations: [{ label: 'Anon1Doc', href: 'https://example.com/anon1' }] },
              { id: 'm6', from: 'A', to: 'B', kind: 'async', label: 'This is 未证实 only later', certainty: 'unverified' },
            ],
            fragments: [
              { id: 'f-alt', kind: 'alt', operands: [{ guard: 'b1', messageIds: ['m1'] }, { guard: 'b2', messageIds: ['m2', 'm3', 'm4'] }] },
              { id: 'f-loop', kind: 'loop', operands: [{ guard: 'inner', messageIds: ['m2', 'm3'] }] },
            ],
          },
          {
            id: 'v2',
            tabLabel: 'Tab2',
            participants: [
              { id: 'A', title: 'Alpha', kind: 'actor', tone: 'blue' },
              { id: 'B', title: 'Beta', kind: 'service', tone: 'green' },
            ],
            messages: [
              { from: 'A', to: 'B', kind: 'async', label: 'anon2', summary: 'tab2 anon', citations: [{ label: 'Anon2Doc', href: 'https://example.com/anon2' }] },
              { id: 'v1:m5', from: 'A', to: 'B', kind: 'sync', label: 'explicitClashKey', summary: 'explicit msg with anon-like id', citations: [{ label: 'ExplicitDoc', href: 'https://example.com/explicit' }] },
            ],
          },
        ],
      });
      const r1PrefixOk = r1UnitHtml.includes('未证实 · This is 未证实 only later');
      const r1AnonScopedOk = r1UnitHtml.includes('Anon1Doc') && r1UnitHtml.includes('Anon2Doc') && r1UnitHtml.includes('ExplicitDoc')
        && r1UnitHtml.includes('data-item-id="msg:anon:v1:m5"')
        && r1UnitHtml.includes('data-item-id="msg:anon:v2:m1"')
        && r1UnitHtml.includes('data-item-id="msg:id:v1:m5"');
      let equalOperandThrew = false;
      try {
        renderSequenceDiagram({
          diagramId: 'r2-eq-operand',
          title: 'Equal Operand Reject',
          citationMode: 'optional',
          views: [{
            id: 'v0',
            participants: [{ id: 'A', title: 'A' }, { id: 'B', title: 'B' }],
            messages: [
              { id: 'm1', from: 'A', to: 'B', kind: 'sync', label: 'one' },
              { id: 'm2', from: 'A', to: 'B', kind: 'sync', label: 'two' },
              { id: 'm3', from: 'B', to: 'A', kind: 'reply', label: 'three' },
            ],
            fragments: [
              { id: 'f-alt', kind: 'alt', operands: [{ guard: 'b1', messageIds: ['m1'] }, { guard: 'b2', messageIds: ['m2', 'm3'] }] },
              { id: 'f-loop', kind: 'loop', operands: [{ guard: 'eq', messageIds: ['m2', 'm3'] }] },
            ],
          }],
        });
      } catch {
        equalOperandThrew = true;
      }
      const r1MetaMatch = /<script id="sequence-meta" type="application\/json">([\s\S]*?)<\/script>/.exec(r1UnitHtml);
      const r1Meta = r1MetaMatch ? JSON.parse(r1MetaMatch[1]) : null;
      const cPart = r1Meta?.panels?.[0]?.participants?.find(p => p.id === 'C');
      const cAct = r1Meta?.panels?.[0]?.activations?.find(a => a.participantId === 'C');
      const r1CreateHeaderBottomOk = Boolean(cPart && cAct && cAct.y === cPart.y + cPart.h);
      const r1AnalyzerOk = Boolean(analyzeSequenceLayout);

      const sequenceMd = readFileSync(resolve(skillRoot, 'references', 'sequence.md'), 'utf8');
      const seqBlocks = [...sequenceMd.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => m[1]);
      let seqDocSkeletonOk = false;
      let validSeqFile = null;
      let seqOrigHtml = '';
      try {
        const sqBlock = seqBlocks.find(b => b.includes('"tool-approval-seq"'));
        if (sqBlock) {
          const parsedSkel = JSON.parse(sqBlock);
          // Populate minimal view from skeleton to verify top-level doc keys + render
          parsedSkel.views[0].participants = [
            { id: 'A', title: 'Client', kind: 'actor', tone: 'blue' },
            { id: 'B', title: 'Server', kind: 'service', tone: 'green' },
          ];
          parsedSkel.views[0].messages = [
            { id: 'm1', from: 'A', to: 'B', kind: 'sync', label: 'request()', activate: true },
            { id: 'm2', from: 'B', to: 'A', kind: 'reply', label: 'response()', deactivate: 'from' },
          ];
          seqOrigHtml = renderSequenceDiagram(parsedSkel);
          seqDocSkeletonOk = seqOrigHtml.includes('data-diagram-kind="interactive-sequence"')
            && seqOrigHtml.includes('id="sequence-meta"');
          validSeqFile = resolve(workRoot, 'valid-seq-dup.html');
          writeFileSync(validSeqFile, seqOrigHtml, 'utf8');
        }
      } catch {}

      const typesHasSequence = typesRes.status === 0
        && Array.isArray(typesRes.json?.types)
        && typesRes.json.types.some(t => t.type === 'sequence');
      const checkSequenceScript = resolve(dirname(cliScript), 'check-sequence.mjs');
      const dupSequenceChecks = validSeqFile ? [
        ['cli-seq-dup-out', 'duplicate option: --out', await runNodeAsync(cliScript, ['check', 'sequence', validSeqFile, '--out', resolve(workRoot, 'sa.json'), '--out', resolve(workRoot, 'sb.json')])],
        ['direct-seq-dup-browser', 'duplicate option: --browser', await runNodeAsync(checkSequenceScript, [validSeqFile, '--browser', 'a.exe', '--browser', 'b.exe'])],
      ] : [];
      const seqIntact = validSeqFile ? readFileSync(validSeqFile, 'utf8') === seqOrigHtml : false;

      results.push({
        name: 'Sequence-geom: shared geometry (crossing-lifeline label/guard, divider crossing child, shifted arrowTip, destroy no-mirror, nested frag pad, create headerBottom, scoped anon IDs, unverified prefix, doc skeleton & CLI flags)',
        kind: 'both',
        passed: seqPosViol.length === 0
          && seqNegLabelMidLifeline.some(v => v.check === 'label-and-guard-clearance')
          && seqNegGuardMidLifeline.some(v => v.check === 'label-and-guard-clearance')
          && seqNegDividerChildFrag.some(v => v.check === 'fragment-containment')
          && seqNegArrowTip.some(v => v.check === 'message-order-and-endpoint')
          && seqNegDestroyMirror.some(v => v.check === 'lifeline-alignment')
          && seqNegFragPad.some(v => v.check === 'fragment-containment')
          && r1PrefixOk && r1AnonScopedOk && equalOperandThrew && r1CreateHeaderBottomOk && r1AnalyzerOk
          && seqDocSkeletonOk && typesHasSequence && seqIntact
          && dupSequenceChecks.length === 2
          && dupSequenceChecks.every(([, exp, r]) => r.status === 2 && r.json?.status === 'UNVERIFIED' && r.json?.reason === 'invalid-cli-args' && r.json?.detail === exp),
        detail: {
          seqPosLen: seqPosViol.length,
          seqPosViol,
          negLabelMid: seqNegLabelMidLifeline.map(x => x.check),
          negGuardMid: seqNegGuardMidLifeline.map(x => x.check),
          negDivChild: seqNegDividerChildFrag.map(x => x.check),
          negTip: seqNegArrowTip.map(x => x.check),
          negDestroyMirror: seqNegDestroyMirror.map(x => x.check),
          negFragPad: seqNegFragPad.map(x => x.check),
          r1PrefixOk,
          r1AnonScopedOk,
          r1CreateHeaderBottomOk,
          seqDocSkeletonOk,
          typesHasSequence,
        },
      });
    });

    // === 14. Scenario-geom: model reducer, layout engine (vertical wide capsule + same-slot bi-dir port separation), shared geometry mutations, doc skeleton & CLI flags ===
    cases.add("scenario-geometry", async (results, workRoot) => {
      const makeUnitScenarioSpec = () => ({
        diagramId: 'scen-unit-geom',
        title: 'Scenario Unit Geometry',
        citationMode: 'optional',
        entryStepId: 's1',
        columns: [
          { id: 'c1', title: 'Col1' },
          { id: 'c2', title: 'Col2' },
        ],
        zones: [
          { id: 'z1', label: 'Left Domain', tone: 'blue', columnIds: ['c1'] },
          { id: 'z2', label: 'Right Domain', tone: 'green', columnIds: ['c2'] },
        ],
        nodes: [
          {
            id: 'a', columnId: 'c1', title: 'Client', code: 'Client', tone: 'blue',
            headBadge: { key: 'status' },
            blocks: [
              {
                id: 'slotsA', kind: 'slots', items: [
                  { id: 'sl1', title: 'Trigger Req', mechanismId: 'M1' },
                  { id: 'sl2', title: 'Receive Ack', mechanismId: 'M2' },
                ],
              },
              { id: 'history', kind: 'track', heading: 'Client History', slotCount: 2 },
            ],
          },
          {
            id: 'b1', columnId: 'c2', title: 'Gateway', code: 'Gateway', tone: 'purple',
            blocks: [
              { id: 'fB1', kind: 'fields', items: [{ key: 'status', label: 'Shared Status', style: 'pill' }] },
              { id: 'history', kind: 'track', heading: 'Gateway History', slotCount: 2 },
            ],
          },
          {
            id: 'b2', columnId: 'c2', title: 'Worker', code: 'Worker', tone: 'green',
            summary: 'Same-column vertical target',
          },
        ],
        edges: [
          { id: 'e-fwd', from: 'a', to: 'b1', fromSlot: 'sl1', action: 'Forward Req', tone: 'blue' },
          { id: 'e-rev', from: 'b1', to: 'a', toSlot: 'sl1', action: 'Reverse Ack', tone: 'amber' },
          { id: 'e-vert', from: 'b1', to: 'b2', action: 'Vertical Wide Dispatch', tone: 'green' },
        ],
        mechanisms: [
          { id: 'M1', title: 'Send Request', tone: 'blue', stage: 'request', stageGroup: 'grp1', guard: 'idle', effect: 'send' },
          { id: 'M2', title: 'Ack & Dispatch', tone: 'amber', stage: 'acknowledge', stageGroup: 'grp1', guard: 'pending', effect: 'ack' },
        ],
        initialFields: {
          status: { text: 'idle', tone: 'slate' },
        },
        initialTracks: {
          'b1.history': [
            { kind: 'kept', tone: 'slate', tag: 'T0', text: 'Init' },
            { kind: 'empty', tone: 'slate', tag: 'T1', text: 'Wait' },
          ],
        },
        steps: [
          {
            id: 's1', shortLabel: '1. Req', title: 'Request', tone: 'blue', mechanismIds: ['M1'],
            caption: 'Send request',
            hops: [{ id: 'h1', edgeId: 'e-fwd', mechanismId: 'M1', capsule: 'Send Req', tone: 'blue' }],
            fieldDeltas: [{ key: 'status', text: 'pending', tone: 'amber' }],
            trackUpdates: [{
              nodeId: 'a', blockId: 'history',
              slots: [
                { kind: 'active', tone: 'blue', tag: 'T1', text: 'Sent' },
                { kind: 'empty', tone: 'slate', tag: 'T2', text: 'Idle' },
              ],
            }],
          },
          {
            id: 's2', shortLabel: '2. Ack', title: 'Ack & Vertical', tone: 'amber', mechanismIds: ['M2'],
            caption: 'Reverse ack and vertical wide capsule',
            hops: [
              { id: 'h2', edgeId: 'e-rev', mechanismId: 'M2', capsule: 'Reverse Ack', tone: 'amber' },
              { id: 'h3', edgeId: 'e-vert', mechanismId: 'M2', capsule: 'Wide Vertical Capsule Test', tone: 'green' },
            ],
            fieldDeltas: [{ key: 'status', text: 'done', tone: 'green' }],
            trackUpdates: [{
              nodeId: 'b1', blockId: 'history',
              slots: [
                { kind: 'kept', tone: 'slate', tag: 'T0', text: 'Init' },
                { kind: 'active', tone: 'green', tag: 'T1', text: 'Acked' },
              ],
            }],
          },
        ],
      });

      const unitSpec = makeUnitScenarioSpec();
      const unitModel = buildScenarioModel(unitSpec);
      const unitLayout = computeScenarioLayout(unitModel);

      // Verify shared field + two distinct same-named `history` tracks + default empty slots for omitted `a.history`
      const tracksOk = unitModel.initialTracks.get('a.history')?.length === 2
        && unitModel.initialTracks.get('a.history').every(s => s.kind === 'empty')
        && unitModel.initialTracks.get('b1.history')?.[0]?.tag === 'T0'
        && unitModel.snapshots[0].tracks['a.history'].slots[0].text === 'Sent'
        && unitModel.snapshots[0].tracks['b1.history'].slots[0].text === 'Init'
        && unitModel.snapshots[1].tracks['b1.history'].slots[1].text === 'Acked';

      // Verify same-slot forward & reverse ports are separated >= 16u and same-column edge uses bottom->top ports
      const rFwd = unitLayout.routePlans.get('e-fwd');
      const rRev = unitLayout.routePlans.get('e-rev');
      const rVert = unitLayout.routePlans.get('e-vert');
      const nB1 = unitLayout.nodeLayouts.get('b1');
      const nB2 = unitLayout.nodeLayouts.get('b2');
      const portSepOk = Math.abs(rFwd.pts[0][1] - rRev.pts[rRev.pts.length - 1][1]) >= 16 - 0.1
        && Math.abs(rVert.pts[0][1] - (nB1.y + nB1.h)) <= 1.5
        && Math.abs(rVert.pts[rVert.pts.length - 1][1] - nB2.y) <= 1.5;

      // Verify shared geometry predicate PASS on positive step 2 + targeted mutations FAIL exact checks
      const baseStep2Geom = {
        viewBox: unitLayout.viewBox,
        cards: [...unitLayout.nodeLayouts.values()].map(nl => ({ id: nl.id, rx: 12, rect: { x: nl.x, y: nl.y, w: nl.w, h: nl.h } })),
        logicZones: unitLayout.zoneLayouts.map(z => ({ id: z.id, rect: z.rect, pillRect: z.pillRect, memberNodeIds: z.memberNodeIds, cutouts: z.cutouts })),
        zoneSegments: unitLayout.zoneLayouts.flatMap(z => z.segments.map(s => ({ zoneId: z.id, ...s }))),
        routes: [rRev, rVert].map(rp => ({ edgeId: rp.edge.id, from: rp.edge.from, to: rp.edge.to, pts: rp.pts, strokeWidth: 2, active: true, hasArrow: false })),
        activeCapsules: [
          { edgeId: 'e-rev', rect: { x: rRev.capCenterX - 50, y: rRev.capCenterY - 14, w: 100, h: 28 }, intraZoneId: rRev.intraZoneId },
          { edgeId: 'e-vert', rect: { x: rVert.capCenterX - 90, y: rVert.capCenterY - 14, w: 180, h: 28 }, intraZoneId: rVert.intraZoneId },
        ],
        textBoxes: [
          { id: 'ok-txt', actualRect: { x: nB1.x + 14, y: nB1.y + 14, w: 80, h: 16 }, availRect: { x: nB1.x + 12, y: nB1.y + 12, w: 160, h: 22 } },
        ],
      };
      const scenGeomPos = checkScenarioLayoutGeometry('s2', baseStep2Geom);
      const scenNegCapCard = checkScenarioLayoutGeometry('s2', {
        ...baseStep2Geom,
        activeCapsules: [{ edgeId: 'e-rev', rect: { x: nB1.x + 4, y: nB1.y + 4, w: 100, h: 28 }, intraZoneId: null }],
      });
      const scenNegNoCutout = checkScenarioLayoutGeometry('s2', {
        ...baseStep2Geom,
        zoneSegments: [
          ...baseStep2Geom.zoneSegments,
          { zoneId: 'z2', x1: unitLayout.zoneLayouts[1].rect.x, y1: unitLayout.zoneLayouts[1].rect.y, x2: unitLayout.zoneLayouts[1].rect.x, y2: unitLayout.zoneLayouts[1].rect.y + unitLayout.zoneLayouts[1].rect.h },
        ],
      });
      const scenNegTextOverflow = checkScenarioLayoutGeometry('s2', {
        ...baseStep2Geom,
        textBoxes: [{ id: 'bad-txt', actualRect: { x: nB1.x + 14, y: nB1.y + 14, w: 240, h: 16 }, availRect: { x: nB1.x + 12, y: nB1.y + 12, w: 80, h: 22 } }],
      });

      // Model error-code rejections (r1 audit conditions)
      const expectModelErr = (mutFn, expectedCode) => {
        const s = makeUnitScenarioSpec();
        mutFn(s);
        try {
          buildScenarioModel(s);
          return { ok: false, expectedCode, got: 'NO_THROW' };
        } catch (err) {
          return { ok: err.code === expectedCode, expectedCode, got: err.code || err.message };
        }
      };
      const modelErrChecks = [
        expectModelErr(s => { s.extraBogus = 1; }, 'scenario-unknown-field'),
        expectModelErr(s => { s.nodes[0].headBadge = { key: 'undeclaredKey' }; }, 'scenario-unknown-field-key'),
        expectModelErr(s => { s.steps[0].fieldDeltas.push({ key: 'status', text: 'dup', tone: 'red' }); }, 'scenario-state-write-conflict'),
        expectModelErr(s => { s.steps[0].trackUpdates[0].slots.pop(); }, 'scenario-track-slot-count'),
        expectModelErr(s => { s.steps[0].trackUpdates.push(JSON.parse(JSON.stringify(s.steps[0].trackUpdates[0]))); }, 'scenario-track-write-conflict'),
        expectModelErr(s => { s.steps[0].hops[0].mechanismId = 'M2'; }, 'scenario-hop-mechanism-not-in-step'),
        expectModelErr(s => { delete s.mechanisms[0].stageGroup; }, 'scenario-stage-pair'),
        expectModelErr(s => { s.steps = [s.steps[1], s.steps[0]]; }, 'scenario-stage-order'),
        expectModelErr(s => { s.steps = [s.steps[0]]; }, 'scenario-steps-range'),
        expectModelErr(s => { s.edges.push({ id: 'e-self', from: 'a', to: 'a', action: 'Self' }); }, 'scenario-self-loop'),
        expectModelErr(s => { s.steps[0].hops[0].capsule = '这是一条故意超过二十八个显示单位的超长测试消息胶囊文案'; }, 'scenario-capsule-too-long'),
        expectModelErr(s => { s.edges.push({ id: 'e-unused', from: 'a', to: 'b1', action: 'Unused' }); }, 'scenario-unused-edge'),
        expectModelErr(s => { s.citationMode = 'v3-strict'; }, 'scenario-strict-citation-missing'),
      ];

      // Cross-step shared edge owner resolution (edge without own citations uses per-step mech:<id>)
      const sharedEdgeSpec = makeUnitScenarioSpec();
      sharedEdgeSpec.edges = [{ id: 'e-shared', from: 'a', to: 'b1', action: 'Shared' }];
      sharedEdgeSpec.nodes.pop();
      sharedEdgeSpec.steps[0].hops = [{ id: 'h1', edgeId: 'e-shared', mechanismId: 'M1', capsule: 'Step1', tone: 'blue' }];
      sharedEdgeSpec.steps[1].hops = [{ id: 'h2', edgeId: 'e-shared', mechanismId: 'M2', capsule: 'Step2', tone: 'amber' }];
      const sharedModel = buildScenarioModel(sharedEdgeSpec);
      const sharedOwnerOk = sharedModel.steps[0].hops[0].ownerId === 'mech:M1'
        && sharedModel.steps[1].hops[0].ownerId === 'mech:M2'
        && !sharedModel.sourceOwners.has('edge:e-shared');

      // Extract doc skeleton from references/scenario.md + verify CLI types & duplicate option rejection
      const scenMd = readFileSync(resolve(skillRoot, 'references', 'scenario.md'), 'utf8');
      const scenSkelMatch = scenMd.match(/## 3\.[^\r\n]*[\r\n]+```json[\r\n]+([\s\S]*?)[\r\n]+```/);
      let scenDocSkeletonOk = false;
      let validScenFile = null;
      let scenOrigHtml = '';
      if (scenSkelMatch) {
        try {
          const parsedSkel = JSON.parse(scenSkelMatch[1]);
          scenOrigHtml = renderScenarioDiagram(parsedSkel);
          scenDocSkeletonOk = scenOrigHtml.includes('data-diagram-kind="interactive-scenario"')
            && scenOrigHtml.includes('id="scenario-meta"');
          validScenFile = resolve(workRoot, 'valid-scen-dup.html');
          writeFileSync(validScenFile, scenOrigHtml, 'utf8');
        } catch {}
      }
      const scenTypesRes = await runNodeAsync(cliScript, ['types']);
      const typesHasScenario = scenTypesRes.status === 0
        && Array.isArray(scenTypesRes.json?.types)
        && scenTypesRes.json.types.some(t => t.type === 'scenario');
      const checkScenarioScript = resolve(dirname(cliScript), 'check-scenario.mjs');
      const dupScenarioChecks = validScenFile ? [
        ['cli-scen-dup-out', 'duplicate option: --out', await runNodeAsync(cliScript, ['check', 'scenario', validScenFile, '--out', resolve(workRoot, 'sca.json'), '--out', resolve(workRoot, 'scb.json')])],
        ['direct-scen-dup-browser', 'duplicate option: --browser', await runNodeAsync(checkScenarioScript, [validScenFile, '--browser', 'a.exe', '--browser', 'b.exe'])],
      ] : [];
      const scenIntact = validScenFile ? readFileSync(validScenFile, 'utf8') === scenOrigHtml : false;

      results.push({
        name: 'Scenario-geom: model reducer, shared field & same-name tracks, same-slot port separation, vertical wide capsule, shared geometry mutations, doc skeleton & CLI flags',
        kind: 'both',
        passed: tracksOk
          && portSepOk
          && scenGeomPos.length === 0
          && scenNegCapCard.some(v => v.check === 'capsule-clearance')
          && scenNegNoCutout.some(v => v.check === 'route-clearance')
          && scenNegTextOverflow.some(v => v.check === 'content-fit')
          && modelErrChecks.every(x => x.ok)
          && sharedOwnerOk
          && scenDocSkeletonOk
          && typesHasScenario
          && scenIntact
          && dupScenarioChecks.length === 2
          && dupScenarioChecks.every(([, exp, r]) => r.status === 2 && r.json?.status === 'UNVERIFIED' && r.json?.reason === 'invalid-cli-args' && r.json?.detail === exp),
        detail: {
          tracksOk,
          portSepOk,
          scenGeomPos,
          negCapCard: scenNegCapCard.map(v => v.check),
          negNoCutout: scenNegNoCutout.map(v => v.check),
          negTextOverflow: scenNegTextOverflow.map(v => v.check),
          modelErrChecks,
          sharedOwnerOk,
          scenDocSkeletonOk,
          typesHasScenario,
        },
      });
    });
    suiteReceipt = await cases.run({ concurrency, shuffle, case: caseName }, execution);
  };

  try {
    await withBrowser({ host, profileRoot: workRoot, onClose: result => { hostLifecycle = result; } }, run);
  } finally {
    const hostProfiles = readdirSync(workRoot).filter(name => name.startsWith('live-diagram-host-'));
    if (hostProfiles.length) throw new Error('Geometry suite host profiles remain: ' + hostProfiles.join(', '));
    if (junctionDir) {
      try { unlinkSync(junctionDir); } catch {
        try { rmdirSync(junctionDir); } catch {}
      }
    }
    try { rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch {}
  }

  const { results, schedule, subprocessTemp } = suiteReceipt;
  const failed = results.filter(r => !r.passed);
  return {
    status: suiteReceipt.cancelled && failed.length === 0 ? 'CANCELLED'
      : !suiteReceipt.cancelled && failed.length === 0 ? 'PASS' : 'FAIL',
    passed: results.length - failed.length,
    total: results.length,
    results,
    hostLifecycle,
    schedule,
    subprocessTemp,
  };
}

if (isMainModule(import.meta.url)) {
  const summary = await runGeometryRegressions(parseSuiteArgs(process.argv.slice(2)));
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.status === 'PASS' ? 0 : 1);
}
