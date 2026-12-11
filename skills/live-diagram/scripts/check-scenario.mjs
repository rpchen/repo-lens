#!/usr/bin/env node
/**
 * Headless Chromium (CDP) + shared-geometry verifier for `live-diagram` scenario diagrams.
 *
 * Usage:
 *   node scripts/check-scenario.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL (real layout, motion, interaction, or contract violation in diagram)
 *   2 = UNVERIFIED (missing/unreadable input, missing scenario contract, bad CLI args, or browser unavailable)
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import {
  evalInBrowser,
  withBrowser,
  flushFrame,
  formatUnverifiedCliReceipt,
  parseCheckCli,
  sha256File,
  writeReceiptSafe,
  pollPageCondition, waitForPageCondition,
} from './lib/cdp-browser.mjs';
import {
  checkScenarioLayoutGeometry,
  computeMarkerArrowEnvelope,
  computeMarkerArrowTip,
} from './lib/diagram-geometry.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitRaf2 = (session, sessionId) => session.eval(
  'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
  sessionId,
);

function parsePathVertices(dAttr) {
  const tokens = String(dAttr ?? '').match(/[MLHVmlhv]|-?\d*\.?\d+(?:e[+-]?\d+)?/g) ?? [];
  const pts = [];
  let cmd = '';
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[MLHVmlhv]$/.test(t)) {
      cmd = t;
      i += 1;
      continue;
    }
    if (cmd === 'M' || cmd === 'L') {
      const nx = Number(tokens[i]);
      const ny = Number(tokens[i + 1]);
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        x = nx;
        y = ny;
        pts.push([x, y]);
        if (cmd === 'M') cmd = 'L';
      }
      i += 2;
    } else if (cmd === 'm' || cmd === 'l') {
      const dx = Number(tokens[i]);
      const dy = Number(tokens[i + 1]);
      if (Number.isFinite(dx) && Number.isFinite(dy)) {
        x += dx;
        y += dy;
        pts.push([x, y]);
        if (cmd === 'm') cmd = 'l';
      }
      i += 2;
    } else if (cmd === 'H') {
      const nx = Number(tokens[i]);
      if (Number.isFinite(nx)) { x = nx; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'h') {
      const dx = Number(tokens[i]);
      if (Number.isFinite(dx)) { x += dx; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'V') {
      const ny = Number(tokens[i]);
      if (Number.isFinite(ny)) { y = ny; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'v') {
      const dy = Number(tokens[i]);
      if (Number.isFinite(dy)) { y += dy; pts.push([x, y]); }
      i += 1;
    } else {
      i += 1;
    }
  }
  return pts;
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(rgbA, rgbB) {
  if (!rgbA || !rgbB) return 0;
  const la = relativeLuminance(rgbA);
  const lb = relativeLuminance(rgbB);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function sameLinks(a, b) {
  const sa = [...(a ?? [])];
  const sb = [...(b ?? [])];
  if (sa.length !== sb.length) return false;
  return sa.every((va, i) => {
    const vb = sb[i];
    if (!va || !vb || typeof va !== 'object' || typeof vb !== 'object') return false;
    return va.kind === vb.kind && va.href === vb.href && va.label === vb.label;
  });
}

function rederiveSnapshotsFromMeta(meta) {
  const curFields = new Map();
  for (const [k, v] of Object.entries(meta.initialFields ?? {})) {
    curFields.set(k, { text: v.text, tone: v.tone });
  }
  const curTracks = new Map();
  for (const [tk, slots] of Object.entries(meta.initialTracks ?? {})) {
    curTracks.set(tk, slots.map(s => ({ ...s })));
  }

  const snapshots = [];
  for (const st of meta.steps ?? []) {
    const changedFields = new Set();
    for (const fd of st.fieldDeltas ?? []) {
      curFields.set(fd.key, { text: fd.text, tone: fd.tone });
      changedFields.add(fd.key);
    }
    const updatedTracks = new Map();
    for (const tu of st.trackUpdates ?? []) {
      const tk = `${tu.nodeId}.${tu.blockId}`;
      const prev = curTracks.get(tk) ?? [];
      const changedIdx = [];
      for (let i = 0; i < tu.slots.length; i += 1) {
        const a = prev[i];
        const b = tu.slots[i];
        if (!a || a.kind !== b.kind || a.tone !== b.tone || a.tag !== b.tag || a.text !== b.text || (a.sub || '') !== (b.sub || '')) {
          changedIdx.push(i);
        }
      }
      curTracks.set(tk, tu.slots.map(s => ({ ...s })));
      updatedTracks.set(tk, changedIdx);
    }

    const fieldsObj = {};
    for (const [k, v] of curFields.entries()) {
      fieldsObj[k] = { text: v.text, tone: v.tone, changed: changedFields.has(k) };
    }
    const tracksObj = {};
    for (const [tk, slots] of curTracks.entries()) {
      tracksObj[tk] = { slots: slots.map(s => ({ ...s })), updatedIndices: updatedTracks.get(tk) ?? [] };
    }
    snapshots.push({ stepId: st.id, fields: fieldsObj, tracks: tracksObj });
  }
  return snapshots;
}

function popoverReady(ownerId, { pinned = false } = {}) {
  return `(() => {
    const pop = document.querySelector('#node-popover:not([hidden])');
    return pop && pop.dataset.ownerId === ${JSON.stringify(ownerId)}
      && (!${pinned} || pop.dataset.pinned === '1')
      && pop.getBoundingClientRect().width > 0;
  })()`;
}

async function setViewport(session, sessionId, width, height) {
  await session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 480,
  }, sessionId);
  await waitForPageCondition(session, sessionId, `matchMedia('(width: ${width}px) and (height: ${height}px)').matches`, 1000);
}

async function dispatchMouseMove(session, sessionId, x, y) {
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, sessionId);
}

async function dispatchMouseClick(session, sessionId, x, y) {
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, sessionId);
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
}

async function dispatchKey(session, sessionId, key, code, vk) {
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, sessionId);
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, sessionId);
}

const dispatchEscapeKey = (session, sessionId) => dispatchKey(session, sessionId, 'Escape', 'Escape', 27);
const dispatchTabKey = (session, sessionId) => dispatchKey(session, sessionId, 'Tab', 'Tab', 9);
const dispatchEnterKey = (session, sessionId) => dispatchKey(session, sessionId, 'Enter', 'Enter', 13);
const dispatchArrowRightKey = (session, sessionId) => dispatchKey(session, sessionId, 'ArrowRight', 'ArrowRight', 39);

function safeDomId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '_');
}

const EXTRACT_OVERVIEW_EXPR = `(() => {
  const shell = document.querySelector('.diagram-shell');
  const metaEl = document.getElementById('scenario-meta');
  const idxEl = document.getElementById('diagram-source-index');
  const popEl = document.getElementById('node-popover');
  const svg = document.querySelector('svg.arch-svg');
  let meta = null;
  let metaParseError = null;
  if (metaEl) {
    try { meta = JSON.parse(metaEl.textContent || 'null'); } catch (e) { metaParseError = String(e); }
  }
  const toolbar = document.getElementById('step-toolbar');
  const cornerBtns = [...document.querySelectorAll('.corner-controls button')].map(b => ({
    id: b.id,
    text: (b.textContent || '').trim(),
    cls: b.className,
  }));
  const allPlayLikeBtns = [...document.querySelectorAll('button')].filter(b => {
    const id = b.id || '';
    const txt = (b.textContent || '').trim();
    const aria = b.getAttribute('aria-label') || '';
    return id === 'toggle-motion' || /播放|暂停|动效|停止动效|开启动效/.test(txt + ' ' + aria);
  }).map(b => ({
    id: b.id,
    inToolbar: Boolean(toolbar && toolbar.contains(b)),
    inCorner: Boolean(b.closest('.corner-controls')),
    text: (b.textContent || '').trim(),
  }));

  return {
    hasShell: Boolean(shell),
    diagramKind: shell?.getAttribute('data-diagram-kind') ?? null,
    geometryContract: shell?.getAttribute('data-geometry-contract') ?? null,
    diagramId: shell?.getAttribute('data-diagram-id') ?? null,
    citationMode: shell?.getAttribute('data-citation-mode') ?? null,
    stepCountAttr: Number(shell?.getAttribute('data-step-count') ?? '0'),
    hasMeta: Boolean(meta),
    metaParseError,
    meta,
    hasIndex: Boolean(idxEl),
    hasPopover: Boolean(popEl),
    hasSvg: Boolean(svg),
    cornerBtns,
    allPlayLikeBtns,
    jumpCount: document.querySelectorAll('.step-jump').length,
    readerStepCount: document.querySelectorAll('#diagram-source-index .reader-step').length,
  };
})()`;

const EXTRACT_STEP_STATE_AND_GEOM_EXPR = `(() => {
  const svg = document.querySelector('svg.arch-svg');
  if (!svg) return { error: 'missing-svg' };
  const vb = svg.viewBox?.baseVal;
  const viewBox = { x: vb?.x ?? 0, y: vb?.y ?? 0, w: vb?.width ?? 0, h: vb?.height ?? 0 };

  const toBox = el => {
    if (!el || typeof el.getBBox !== 'function') return null;
    try {
      const b = el.getBBox();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    } catch { return null; }
  };

  const paintCtx = document.createElement('canvas').getContext('2d');
  const parseRgb = (cssColor) => {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent' || !paintCtx) return null;
    paintCtx.clearRect(0, 0, 1, 1);
    paintCtx.fillStyle = 'rgba(0,0,0,0)';
    paintCtx.fillStyle = cssColor;
    paintCtx.fillRect(0, 0, 1, 1);
    const d = paintCtx.getImageData(0, 0, 1, 1).data;
    return d[3] > 0 ? [d[0], d[1], d[2]] : null;
  };

  const markers = {};
  for (const m of svg.querySelectorAll('defs marker[id]')) {
    const mVb = m.viewBox?.baseVal;
    let tipX = 8.8;
    let tipY = 5;
    let minX = 1.2;
    let maxX = 8.8;
    let minY = 1.4;
    let maxY = 8.6;
    const pathEl = m.querySelector('path');
    if (pathEl) {
      const b = toBox(pathEl);
      if (b && b.w > 0 && b.h > 0) {
        minX = b.x;
        maxX = b.x + b.w;
        minY = b.y;
        maxY = b.y + b.h;
        tipX = maxX;
        tipY = b.y + b.h / 2;
      }
    }
    markers[m.id] = {
      id: m.id,
      refX: Number(m.getAttribute('refX') ?? '8.2'),
      refY: Number(m.getAttribute('refY') ?? '5'),
      viewBoxW: mVb?.width || 10,
      viewBoxH: mVb?.height || 10,
      markerWidth: Number(m.getAttribute('markerWidth') ?? '6.5'),
      markerHeight: Number(m.getAttribute('markerHeight') ?? '6.5'),
      markerUnits: m.getAttribute('markerUnits') || 'strokeWidth',
      tipX, tipY, minX, maxX, minY, maxY,
    };
  }

  const cards = [...svg.querySelectorAll('g.node-group')].map(g => {
    const bg = g.querySelector('rect.card-bg');
    const b = toBox(bg);
    return {
      id: g.getAttribute('data-node-id') ?? '',
      itemId: g.getAttribute('data-item-id') ?? '',
      rx: Number(bg?.getAttribute('rx') ?? '12'),
      rect: b,
    };
  });

  const zoneEls = [...svg.querySelectorAll('g.zone')].map(g => {
    const pill = g.querySelector('rect.zone-pill');
    return {
      id: g.getAttribute('data-zone-id') ?? '',
      rect: {
        x: Number(g.getAttribute('data-logic-x') ?? '0'),
        y: Number(g.getAttribute('data-logic-y') ?? '0'),
        w: Number(g.getAttribute('data-logic-w') ?? '0'),
        h: Number(g.getAttribute('data-logic-h') ?? '0'),
      },
      pillRect: toBox(pill),
    };
  });

  const zoneSegments = [...svg.querySelectorAll('line.zone-border-seg')].map(l => ({
    zoneId: l.getAttribute('data-zone-id') ?? '',
    x1: Number(l.getAttribute('x1') ?? '0'),
    y1: Number(l.getAttribute('y1') ?? '0'),
    x2: Number(l.getAttribute('x2') ?? '0'),
    y2: Number(l.getAttribute('y2') ?? '0'),
  }));

  const routes = [];
  const activeCapsules = [];
  const capsuleColors = [];
  for (const g of svg.querySelectorAll('g.edge-group')) {
    const edgeId = g.getAttribute('data-edge-id') ?? '';
    const isActive = g.classList.contains('is-active');
    const track = g.querySelector('path.edge-track') || g.querySelector('path.edge-base');
    const dAttr = track?.getAttribute('d') ?? '';
    const cs = track ? getComputedStyle(track) : null;
    const strokeWidth = cs ? (parseFloat(cs.strokeWidth) || 2) : 2;
    const markerAttr = track?.getAttribute('marker-end') ?? '';
    const mMatch = /url\\(["']?#([^"')]+)["']?\\)/.exec(markerAttr);
    routes.push({
      edgeId,
      from: g.getAttribute('data-from') ?? '',
      to: g.getAttribute('data-to') ?? '',
      dAttr,
      strokeWidth,
      active: isActive,
      hasArrow: isActive && Boolean(mMatch),
      markerId: mMatch ? mMatch[1] : null,
    });
    if (isActive) {
      const capG = g.querySelector('.msg-capsule');
      const pill = capG?.querySelector('rect.capsule-pill');
      const txt = capG?.querySelector('text.capsule-text');
      const pillCs = pill ? getComputedStyle(pill) : null;
      const txtCs = txt ? getComputedStyle(txt) : null;
      activeCapsules.push({
        edgeId,
        hopId: capG?.getAttribute('data-hop-id') ?? '',
        ownerId: capG?.getAttribute('data-owner-id') ?? '',
        text: (txt?.textContent ?? '').trim(),
        rect: toBox(pill),
        textRect: toBox(txt),
        intraZoneId: g.getAttribute('data-intra-zone') || null,
      });
      capsuleColors.push({
        edgeId,
        fillRgb: parseRgb(pillCs?.fill),
        textRgb: parseRgb(txtCs?.fill),
      });
    }
  }

  const textBoxes = [...svg.querySelectorAll('text[data-avail-x]')].map((el, idx) => {
    const content = (el.textContent ?? '').trim();
    if (!content) return null;
    const actual = toBox(el);
    return {
      id: (el.getAttribute('class') || 'text') + '#' + idx + ':' + content.slice(0, 18),
      actualRect: actual,
      availRect: {
        x: Number(el.getAttribute('data-avail-x')),
        y: Number(el.getAttribute('data-avail-y')),
        w: Number(el.getAttribute('data-avail-w')),
        h: Number(el.getAttribute('data-avail-h')),
      },
    };
  }).filter(Boolean);

  // DOM state projection check (fields, head badges, tracks)
  const domFields = [...svg.querySelectorAll('.field-item[data-field-key]')].map(el => ({
    nodeId: el.closest('g.node-group')?.getAttribute('data-node-id') ?? '',
    key: el.getAttribute('data-field-key'),
    text: (el.querySelector('.field-val')?.textContent ?? '').trim(),
    tone: el.getAttribute('data-tone') ?? '',
    changed: el.classList.contains('is-changed'),
  }));
  const domBadges = [...svg.querySelectorAll('.head-badge[data-field-key]')].map(el => ({
    nodeId: el.closest('g.node-group')?.getAttribute('data-node-id') ?? '',
    key: el.getAttribute('data-field-key'),
    text: (el.querySelector('.status-pill-text')?.textContent ?? '').trim(),
    tone: el.getAttribute('data-tone') ?? '',
  }));
  const domTracks = {};
  for (const el of svg.querySelectorAll('.exec-slot[data-track-key]')) {
    const tk = el.getAttribute('data-track-key');
    const si = Number(el.getAttribute('data-slot-index'));
    if (!domTracks[tk]) domTracks[tk] = { domCount: 0, slotsByIndex: {} };
    domTracks[tk].domCount += 1;
    domTracks[tk].slotsByIndex[si] = {
      kind: el.getAttribute('data-kind') ?? '',
      tone: el.getAttribute('data-tone') ?? '',
      tag: (el.querySelector('.exec-slot-tag')?.textContent ?? '').trim(),
      text: (el.querySelector('.exec-slot-text')?.textContent ?? '').trim(),
      sub: (el.querySelector('.exec-slot-sub')?.textContent ?? '').trim(),
    };
  }

  const activeStepBtn = document.querySelector('.step-jump[aria-pressed="true"]');
  const activeMechBtn = document.getElementById('active-mech-btn');

  return {
    viewBox,
    markers,
    cards,
    zoneEls,
    zoneSegments,
    routes,
    activeCapsules,
    capsuleColors,
    textBoxes,
    domFields,
    domBadges,
    domTracks,
    currentStepId: activeStepBtn?.getAttribute('data-step-id') ?? null,
    currentStepIndex: Number(activeStepBtn?.getAttribute('data-step-index') ?? '-1'),
    activeMechOwner: activeMechBtn?.getAttribute('data-popover-ref') ?? null,
  };
})()`;

const EXTRACT_INDEX_EXPR = `(() => {
  const articles = [...document.querySelectorAll('#diagram-source-index article.idx-item[data-item-id]')];
  return articles.map(art => {
    const anchors = [...art.querySelectorAll('.idx-cites a.cite, .idx-cites a.ref-link')];
    const links = anchors.map(a => ({
      kind: a.classList.contains('cite') ? 'cite' : 'ref',
      href: a.getAttribute('href') || '',
      label: (a.textContent || '').trim(),
    }));
    return {
      itemId: art.getAttribute('data-item-id'),
      ownerKind: art.getAttribute('data-owner-kind') || '',
      links,
      citeCount: links.filter(l => l.kind === 'cite').length,
      refCount: links.filter(l => l.kind === 'ref').length,
    };
  });
})()`;

const EXTRACT_MOTION_SAMPLE_EXPR = `(() => {
  const svg = document.querySelector('svg.arch-svg');
  const playingAttr = document.documentElement.getAttribute('data-playing');
  const toggleBtn = document.getElementById('toggle-motion');
  const pausedBySvg = svg && typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null;
  const activeEdges = [...(svg ? svg.querySelectorAll('g.edge-group.is-active') : [])].map(g => {
    const track = g.querySelector('path.edge-track');
    const cs = track ? getComputedStyle(track) : null;
    const core = g.querySelector('.particle-core');
    const pr = core ? core.getBoundingClientRect() : null;
    const pWrap = g.querySelector('.edge-particle');
    const pVis = pWrap ? getComputedStyle(pWrap).display !== 'none' : false;
    return {
      edgeId: g.getAttribute('data-edge-id') ?? '',
      strokeDashoffset: cs ? (parseFloat(cs.strokeDashoffset) || 0) : 0,
      strokeDasharray: cs?.strokeDasharray ?? 'none',
      animationName: cs?.animationName ?? 'none',
      particleVisible: pVis,
      particleCenter: pr && pr.width > 0 ? { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 } : null,
    };
  });
  const activeStepBtn = document.querySelector('.step-jump[aria-pressed="true"]');
  return {
    playingAttr,
    pressed: toggleBtn?.getAttribute('aria-pressed') ?? null,
    pausedBySvg,
    currentStepIndex: Number(activeStepBtn?.getAttribute('data-step-index') ?? '-1'),
    activeEdges,
  };
})()`;

function buildSharedGeometryFromExtracted(raw, meta) {
  const metaZoneById = new Map((meta.logicZones ?? []).map(z => [z.id, z]));
  const logicZones = (raw.zoneEls ?? []).map(ze => {
    const mz = metaZoneById.get(ze.id);
    return {
      id: ze.id,
      rect: ze.rect,
      pillRect: ze.pillRect ?? mz?.pillRect ?? null,
      memberNodeIds: mz?.memberNodeIds ?? [],
      cutouts: mz?.cutouts ?? [],
    };
  });

  const routes = (raw.routes ?? []).map(r => {
    const pts = parsePathVertices(r.dAttr);
    let arrowTip = null;
    let arrowEnvelope = null;
    if (r.hasArrow && pts.length >= 2) {
      const endPt = pts[pts.length - 1];
      const prevPt = pts[pts.length - 2];
      const tangentDir = [endPt[0] - prevPt[0], endPt[1] - prevPt[1]];
      const mMeta = raw.markers?.[r.markerId] ?? {};
      arrowTip = computeMarkerArrowTip(endPt, tangentDir, mMeta, r.strokeWidth);
      arrowEnvelope = computeMarkerArrowEnvelope(endPt, tangentDir, mMeta, r.strokeWidth);
    }
    return {
      edgeId: r.edgeId,
      from: r.from,
      to: r.to,
      pts,
      strokeWidth: r.strokeWidth,
      active: r.active,
      hasArrow: r.hasArrow,
      arrowTip,
      arrowEnvelope,
    };
  });

  return {
    viewBox: raw.viewBox,
    cards: raw.cards ?? [],
    logicZones,
    zoneSegments: raw.zoneSegments ?? [],
    routes,
    activeCapsules: raw.activeCapsules ?? [],
    textBoxes: raw.textBoxes ?? [],
  };
}

async function runNoJsCheck(absPath, meta, host, browserPath) {
  const errors = [];
  const res = await evalInBrowser(absPath, null, {
    host, browserPath,
    viewport: { width: 1280, height: 900 },
    beforeNavigate: async (session, sessionId) => {
      await session.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId);
    },
    run: async (session, sessionId) => {
      return await session.eval(`(() => {
        const idx = document.getElementById('diagram-source-index');
        const trackWrap = document.querySelector('.step-track-wrap');
        const svg = document.querySelector('svg.arch-svg');
        const steps = [...document.querySelectorAll('#diagram-source-index .reader-step')].map(li => ({
          id: li.getAttribute('data-reader-step-id'),
          fullText: (li.textContent || '').trim(),
          captionText: (li.querySelector('.reader-caption')?.textContent || '').trim(),
          mechHrefs: [...li.querySelectorAll('a.reader-mech-link')].map(a => a.getAttribute('href') || ''),
          hopsText: [...li.querySelectorAll('.reader-hops li')].map(x => (x.textContent || '').trim()).join('\\n'),
          hasEmptyHopsNote: Boolean(li.querySelector('.reader-empty')),
          fieldDeltaItems: [...li.querySelectorAll('.reader-field-delta')].map(x => (x.textContent || '').trim()),
          trackUpdateItems: [...li.querySelectorAll('.reader-track-update')].map(x => (x.textContent || '').trim()),
          deltasText: [...li.querySelectorAll('.reader-deltas')].map(x => (x.textContent || '').trim()).join('\\n'),
        }));
        const activeEdges = [...document.querySelectorAll('g.edge-group.is-active')].map(g => g.getAttribute('data-edge-id'));
        return {
          dataJs: document.documentElement.getAttribute('data-js'),
          svgPresent: Boolean(svg && svg.getBoundingClientRect().width > 100),
          toolbarHidden: trackWrap ? getComputedStyle(trackWrap).display === 'none' : true,
          indexOpen: Boolean(idx?.open),
          steps,
          activeEdges,
        };
      })()`, sessionId);
    },
  });

  if (res.dataJs === '1') errors.push('script ran unexpectedly while JS was disabled');
  if (!res.svgPresent) errors.push('no-JS mode failed to render visible SVG canvas');
  if (!res.toolbarHidden) errors.push('no-JS mode should hide JS-only .step-track-wrap toolbar');
  if (!res.indexOpen) errors.push('no-JS mode did not leave #diagram-source-index open by default');
  const expectedSteps = meta.steps ?? [];
  if (res.steps.length !== expectedSteps.length) {
    errors.push(`no-JS reader step count mismatch: got ${res.steps.length}, expected ${expectedSteps.length}`);
  } else {
    for (let i = 0; i < expectedSteps.length; i += 1) {
      const exp = expectedSteps[i];
      const act = res.steps[i];
      if (act.id !== exp.id) {
        errors.push(`no-JS reader step ${i} id mismatch: got "${act.id}", expected "${exp.id}"`);
        continue;
      }
      if (exp.title && !act.fullText.includes(exp.title)) {
        errors.push(`no-JS reader step "${exp.id}" missing title "${exp.title}"`);
      }
      if (exp.caption && !act.captionText.includes(exp.caption)) {
        errors.push(`no-JS reader step "${exp.id}" missing caption "${exp.caption}"`);
      }
      for (const mid of exp.mechanismIds ?? []) {
        const expectedHref = `#idx-${safeDomId(`mech:${mid}`)}`;
        if (!act.mechHrefs.includes(expectedHref)) {
          errors.push(`no-JS reader step "${exp.id}" missing mechanism link "${expectedHref}"`);
        }
      }
      const expHops = exp.hops ?? [];
      if (expHops.length === 0) {
        if (!act.hasEmptyHopsNote) {
          errors.push(`no-JS reader step "${exp.id}" (0 hops) missing .reader-empty note`);
        }
      } else {
        for (const h of expHops) {
          if (!act.hopsText.includes(h.capsule)) {
            errors.push(`no-JS reader step "${exp.id}" missing hop capsule "${h.capsule}"`);
          }
          if (h.handle && !act.hopsText.includes(h.handle)) {
            errors.push(`no-JS reader step "${exp.id}" missing hop handle "${h.handle}"`);
          }
          if (h.payload && !act.hopsText.includes(h.payload)) {
            errors.push(`no-JS reader step "${exp.id}" missing hop payload "${h.payload}"`);
          }
        }
      }
      const expFieldDeltas = exp.fieldDeltas ?? [];
      const actFieldItems = act.fieldDeltaItems ?? [];
      if (actFieldItems.length !== expFieldDeltas.length) {
        errors.push(`no-JS reader step "${exp.id}" fieldDelta item count mismatch: got ${actFieldItems.length}, expected ${expFieldDeltas.length}`);
      } else {
        for (let fi = 0; fi < expFieldDeltas.length; fi += 1) {
          const fd = expFieldDeltas[fi];
          const expectedFieldLine = `${fd.key} = ${fd.text}`;
          if (actFieldItems[fi] !== expectedFieldLine) {
            errors.push(`no-JS reader step "${exp.id}" fieldDelta[${fi}] mismatch: got "${actFieldItems[fi]}", expected "${expectedFieldLine}"`);
          }
        }
      }
      const nodeTitles = meta.nodeTitles ?? {};
      const expTrackUpdates = exp.trackUpdates ?? [];
      const actTrackItems = act.trackUpdateItems ?? [];
      if (actTrackItems.length !== expTrackUpdates.length) {
        errors.push(`no-JS reader step "${exp.id}" trackUpdate item count mismatch: got ${actTrackItems.length}, expected ${expTrackUpdates.length}`);
      } else {
        for (let ti = 0; ti < expTrackUpdates.length; ti += 1) {
          const tu = expTrackUpdates[ti];
          const nodeLabel = nodeTitles[tu.nodeId] ?? tu.nodeId;
          const expectedSlotsStr = (tu.slots ?? []).map(sl => `${sl.tag}: ${sl.text}`).join(' | ');
          const expectedTrackLine = `${nodeLabel}[${tu.blockId}] → ${expectedSlotsStr}`;
          if (actTrackItems[ti] !== expectedTrackLine) {
            errors.push(`no-JS reader step "${exp.id}" trackUpdate[${ti}] mismatch: got "${actTrackItems[ti]}", expected "${expectedTrackLine}"`);
          }
        }
      }
    }
  }
  const entryStep = expectedSteps[meta.entryStepIndex ?? 0];
  const expectedEntryEdges = (entryStep?.hops ?? []).map(h => h.edgeId).sort();
  const actualEntryEdges = [...(res.activeEdges ?? [])].sort();
  if (JSON.stringify(expectedEntryEdges) !== JSON.stringify(actualEntryEdges)) {
    errors.push(`no-JS initial SVG active edges mismatch (got ${JSON.stringify(actualEntryEdges)} vs ${JSON.stringify(expectedEntryEdges)})`);
  }
  return errors;
}

async function runEmbeddedHostChecks(absPath, expectedDiagramId, host, browserPath) {
  const hostDir = mkdtempSync(join(tmpdir(), 'live-diagram-scen-host-'));
  const hostHtmlPath = join(hostDir, 'host.html');
  const diagramUrl = pathToFileURL(absPath).href;
  const hostHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Scenario Embedded Host Fixture</title>
  <style>
    body { margin: 0; padding: 12px; background: #f8fafc; }
    #wrap { width: 960px; margin: 0 auto; }
    iframe { display: block; width: 100%; height: 600px; border: 0; }
  </style>
</head>
<body>
  <script>
    window.__expectedDiagramId = ${JSON.stringify(expectedDiagramId)};
    window.__validEvents = [];
    window.__rejectedWrongId = 0;
    window.__rejectedWrongSrc = 0;
    window.__appliedHeight = 600;
    window.addEventListener('message', (ev) => {
      const frame = document.getElementById('scen-frame');
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.type !== 'rpr-diagram-ready' && d.type !== 'rpr-diagram-resize') return;
      if (ev.source !== frame.contentWindow) {
        window.__rejectedWrongSrc += 1;
        return;
      }
      if (d.diagramId !== window.__expectedDiagramId) {
        window.__rejectedWrongId += 1;
        return;
      }
      if (d.type === 'rpr-diagram-resize' && typeof d.height === 'number' && Number.isFinite(d.height)) {
        frame.style.height = Math.min(d.height, 2400) + 'px';
        window.__appliedHeight = d.height;
      }
      window.__validEvents.push({ type: d.type, diagramId: d.diagramId, height: d.height ?? null, ts: performance.now() });
    });
  </script>
  <div id="wrap"><iframe id="scen-frame" src="${diagramUrl}"></iframe></div>
</body>
</html>`;
  writeFileSync(hostHtmlPath, hostHtml, 'utf8');

  try {
    return await evalInBrowser(hostHtmlPath, null, {
      host, browserPath,
      viewport: { width: 1200, height: 1000 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        }, sessionId, 5000);
      },
      run: async (session, sessionId) => {
        const errors = [];
        await waitForPageCondition(session, sessionId, `window.__validEvents.some(e => e.type === 'rpr-diagram-ready')
          && window.__validEvents.some(e => e.type === 'rpr-diagram-resize')`, 1800);
        const events = await session.eval('window.__validEvents', sessionId);
        if (!events.some(e => e.type === 'rpr-diagram-ready')) {
          errors.push('missing valid rpr-diagram-ready from expected source & diagramId');
        }
        const firstResize = [...events].reverse().find(e => e.type === 'rpr-diagram-resize');
        if (!firstResize || !Number.isFinite(firstResize.height) || firstResize.height <= 80) {
          errors.push(`missing or invalid initial rpr-diagram-resize (${JSON.stringify(firstResize)})`);
        }

        // Verify host rejects wrong diagramId and wrong event.source
        const hostRejectCheck = await session.eval(`(async () => {
          const frame = document.getElementById('scen-frame');
          const beforeH = window.__appliedHeight;
          const wrongIdBefore = window.__rejectedWrongId;
          const wrongSrcBefore = window.__rejectedWrongSrc;
          frame.contentWindow.eval('window.parent.postMessage({ type: "rpr-diagram-resize", diagramId: "wrong-id", height: 9999 }, "*")');
          window.postMessage({ type: 'rpr-diagram-resize', diagramId: window.__expectedDiagramId, height: 9999 }, '*');
          await new Promise(r => setTimeout(r, 80));
          return {
            beforeH,
            afterH: window.__appliedHeight,
            wrongIdDelta: window.__rejectedWrongId - wrongIdBefore,
            wrongSrcDelta: window.__rejectedWrongSrc - wrongSrcBefore,
          };
        })()`, sessionId);
        if (hostRejectCheck.wrongIdDelta < 1 || hostRejectCheck.wrongSrcDelta < 1 || hostRejectCheck.afterH !== hostRejectCheck.beforeH) {
          errors.push(`host failed to reject spoofed rpr-diagram-resize (${JSON.stringify(hostRejectCheck)})`);
        }

        // Verify inbound parent messages + child rejects wrong event.source + never auto-opens index or starts playback
        const parentCmdResult = await session.eval(`(async () => {
          const frame = document.getElementById('scen-frame');
          const doc = frame.contentDocument;
          const standaloneBtnVisible = getComputedStyle(doc.getElementById('toggle-theme')).display !== 'none';
          frame.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'dark' }, '*');
          await (${pollPageCondition})(() => doc.documentElement.dataset.theme === 'dark', 1000);
          const themeFromParent = doc.documentElement.getAttribute('data-theme');
          const playingAfterTheme = doc.documentElement.getAttribute('data-playing');

          frame.contentWindow.eval("window.postMessage({ type: 'rpr-theme-change', theme: 'light' }, '*')");
          await new Promise(r => setTimeout(r, 60));
          const themeAfterSelfSpoof = doc.documentElement.getAttribute('data-theme');

          const indexOpenBeforeAudit = Boolean(doc.getElementById('diagram-source-index')?.open);
          const heightBeforeAudit = window.__appliedHeight;
          frame.contentWindow.postMessage({ type: 'rpr-view-change', view: 'audit' }, '*');
          await (${pollPageCondition})(() => doc.documentElement.dataset.view === 'audit' && Boolean(doc.getElementById('diagram-source-index')?.open) === indexOpenBeforeAudit && window.__appliedHeight === heightBeforeAudit, 1000);
          const viewAfterAudit = doc.documentElement.getAttribute('data-view');
          const indexOpenInAudit = Boolean(doc.getElementById('diagram-source-index')?.open);
          const heightInAudit = window.__appliedHeight;
          const playingAfterAudit = doc.documentElement.getAttribute('data-playing');

          frame.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'light' }, '*');
          frame.contentWindow.postMessage({ type: 'rpr-view-change', view: 'read' }, '*');
          await (${pollPageCondition})(() => doc.documentElement.dataset.theme === 'light' && doc.documentElement.dataset.view === 'read' && Boolean(doc.getElementById('diagram-source-index')?.open) === indexOpenBeforeAudit && window.__appliedHeight === heightBeforeAudit, 1000);
          const viewAfterRead = doc.documentElement.getAttribute('data-view');
          const indexOpenAfterRead = Boolean(doc.getElementById('diagram-source-index')?.open);
          const heightAfterRead = window.__appliedHeight;
          const playingAfterRead = doc.documentElement.getAttribute('data-playing');
          return {
            standaloneBtnVisible,
            themeFromParent,
            playingAfterTheme,
            themeAfterSelfSpoof,
            indexOpenBeforeAudit,
            heightBeforeAudit,
            viewAfterAudit,
            indexOpenInAudit,
            heightInAudit,
            playingAfterAudit,
            viewAfterRead,
            indexOpenAfterRead,
            heightAfterRead,
            playingAfterRead,
          };
        })()`, sessionId);

        if (parentCmdResult.standaloneBtnVisible) errors.push('standalone #toggle-theme button remained visible inside iframe');
        if (parentCmdResult.themeFromParent !== 'dark') errors.push(`rpr-theme-change failed (got ${parentCmdResult.themeFromParent})`);
        if (parentCmdResult.themeAfterSelfSpoof !== 'dark') errors.push(`child failed to reject non-parent rpr-theme-change (flipped to ${parentCmdResult.themeAfterSelfSpoof})`);
        if (parentCmdResult.indexOpenBeforeAudit) errors.push(`#diagram-source-index unexpectedly open before audit (${JSON.stringify(parentCmdResult)})`);
        if (parentCmdResult.viewAfterAudit !== 'audit' || parentCmdResult.indexOpenInAudit) errors.push(`rpr-view-change audit failed or auto-opened #diagram-source-index (${JSON.stringify(parentCmdResult)})`);
        if (Math.abs((parentCmdResult.heightInAudit ?? 0) - (parentCmdResult.heightBeforeAudit ?? 0)) > 4) errors.push(`rpr-view-change audit unexpectedly altered iframe height (${JSON.stringify(parentCmdResult)})`);
        if (parentCmdResult.viewAfterRead !== 'read' || parentCmdResult.indexOpenAfterRead) errors.push(`rpr-view-change read restore failed (${JSON.stringify(parentCmdResult)})`);
        if (Math.abs((parentCmdResult.heightAfterRead ?? 0) - (parentCmdResult.heightBeforeAudit ?? 0)) > 4) errors.push(`rpr-view-change read height drifted (${JSON.stringify(parentCmdResult)})`);
        if (parentCmdResult.playingAfterTheme === '1' || parentCmdResult.playingAfterAudit === '1' || parentCmdResult.playingAfterRead === '1') errors.push('embedded theme/view messages unexpectedly started autoplay');

        // 960 -> 390 -> 960 height shrink + <=2400px & >2400px scroll branches
        const flushCompositor = async () => {
          try { await flushFrame(session, sessionId); } catch {}
        };
        const waitReceiptHost = async (triggerExpr, preSettleMs = 40) => {
          const prevCount = await session.eval(`window.__validEvents.filter(e => e.type === 'rpr-diagram-resize').length`, sessionId);
          await session.eval(triggerExpr, sessionId);
          await flushCompositor();
          const hasFreshResize = `window.__validEvents.filter(e => e.type === 'rpr-diagram-resize').length > ${prevCount}`;
          if (preSettleMs > 0) await waitForPageCondition(session, sessionId, hasFreshResize, preSettleMs);
          // The resize budget is shared across the retries so missing receipts do not multiply the timeout.
          for (let k = 0; k < 20; k += 1) {
            const snap = await session.eval(`(() => {
              const frame = document.getElementById('scen-frame');
              const docEl = frame.contentDocument?.documentElement;
              const shell = frame.contentDocument?.querySelector('.diagram-shell');
              let shellH = null;
              if (docEl && shell) {
                const prevOv = docEl.style.overflow;
                docEl.style.overflow = 'hidden';
                shellH = Math.ceil(shell.getBoundingClientRect().height);
                docEl.style.overflow = prevOv;
              }
              const evs = window.__validEvents.filter(e => e.type === 'rpr-diagram-resize');
              const frameW = Math.round(frame.getBoundingClientRect().width);
              if (evs.length > ${prevCount}) {
                return { frameW, h: evs[evs.length - 1].height, shellH, freshReceipt: true };
              }
              return { frameW, h: null, shellH, freshReceipt: false };
            })()`, sessionId);
            if (snap.freshReceipt) return snap;
            if (k === 5 || k === 12) await flushCompositor();
            await waitForPageCondition(session, sessionId, hasFreshResize, 75);
          }
          return await session.eval(`(() => {
            const frame = document.getElementById('scen-frame');
            const docEl = frame.contentDocument?.documentElement;
            const shell = frame.contentDocument?.querySelector('.diagram-shell');
            let shellH = null;
            if (docEl && shell) {
              const prevOv = docEl.style.overflow;
              docEl.style.overflow = 'hidden';
              shellH = Math.ceil(shell.getBoundingClientRect().height);
              docEl.style.overflow = prevOv;
            }
            const evs = window.__validEvents.filter(e => e.type === 'rpr-diagram-resize');
            return { frameW: Math.round(frame.getBoundingClientRect().width), h: evs[evs.length - 1]?.height ?? null, shellH, freshReceipt: false };
          })()`, sessionId);
        };

        const r960a = await session.eval(`(() => {
          const frame = document.getElementById('scen-frame');
          const docEl = frame.contentDocument?.documentElement;
          const shell = frame.contentDocument?.querySelector('.diagram-shell');
          let shellH = null;
          if (docEl && shell) {
            const prevOv = docEl.style.overflow;
            docEl.style.overflow = 'hidden';
            shellH = Math.ceil(shell.getBoundingClientRect().height);
            docEl.style.overflow = prevOv;
          }
          const ev = [...window.__validEvents].reverse().find(e => e.type === 'rpr-diagram-resize');
          return { frameW: Math.round(frame.getBoundingClientRect().width), h: ev?.height ?? null, shellH, freshReceipt: Boolean(ev && Number.isFinite(ev.height)) };
        })()`, sessionId);

        const r390 = await waitReceiptHost(`document.getElementById('wrap').style.width = '390px';`);
        const r960b = await waitReceiptHost(`document.getElementById('wrap').style.width = '960px';`);

        const heightParityOk = r => r && Number.isFinite(r.h) && Number.isFinite(r.shellH) && Math.abs(r.h - r.shellH) <= 28;
        if (!heightParityOk(r960a) || !heightParityOk(r390) || !heightParityOk(r960b)) {
          errors.push(`resize events missing accurate heights (${JSON.stringify({ r960a, r390, r960b })})`);
        } else if (Math.abs(r960b.h - r960a.h) > 48) {
          errors.push(`iframe 960->390->960 shrink-back failed (${r960a.h} -> ${r390.h} -> ${r960b.h})`);
        }

        // Under-2400px no scrollbar gutter & >2400px capped scrollability
        const underCap = await session.eval(`(() => {
          const frame = document.getElementById('scen-frame');
          const docEl = frame.contentDocument.documentElement;
          const win = frame.contentWindow;
          return {
            noVScroll: docEl.scrollHeight <= win.innerHeight + 2,
            noHOverflow: docEl.scrollWidth <= win.innerWidth + 1,
            vGutter: win.innerWidth - docEl.clientWidth,
          };
        })()`, sessionId);
        if ((r960b.h ?? 0) <= 2400 && (!underCap.noVScroll || !underCap.noHOverflow || underCap.vGutter > 1)) {
          errors.push(`under-2400px embedded state failed (${JSON.stringify(underCap)})`);
        }

        const rTall = await waitReceiptHost(`(() => {
          const frame = document.getElementById('scen-frame');
          const spacer = frame.contentDocument.createElement('div');
          spacer.id = '__rpr_host_spacer';
          spacer.style.height = '2500px';
          frame.contentDocument.querySelector('.diagram-shell').appendChild(spacer);
        })()`, 40);
        await waitForPageCondition(session, sessionId, `(() => {
          const frame = document.getElementById('scen-frame');
          const root = frame?.contentDocument?.documentElement;
          return frame?.contentWindow?.innerHeight === 2400 && root?.scrollHeight > root?.clientHeight;
        })()`, 1500);
        const tallScroll = await session.eval(`(() => {
          const frame = document.getElementById('scen-frame');
          const docEl = frame.contentDocument.documentElement;
          const win = frame.contentWindow;
          const hasVOverflow = docEl.scrollHeight > win.innerHeight;
          win.scrollTo(0, docEl.scrollHeight);
          const scrolled = win.scrollY > 10;
          const atBottom = (win.scrollY + win.innerHeight) >= docEl.scrollHeight - 4;
          return { hasVOverflow, scrolled, atBottom };
        })()`, sessionId);
        if (!(rTall.h > 2400) || !tallScroll.hasVOverflow || !tallScroll.scrolled || !tallScroll.atBottom) {
          errors.push(`>2400px embedded capped scroll failed (${JSON.stringify({ rTall, tallScroll })})`);
        }

        const rRestored = await waitReceiptHost(`(() => {
          const frame = document.getElementById('scen-frame');
          frame.contentDocument.getElementById('__rpr_host_spacer')?.remove();
          frame.contentWindow.scrollTo(0, 0);
        })()`, 40);
        if (!heightParityOk(rRestored) || rRestored.h > 2400) {
          errors.push(`failed to shrink back <=2400px after spacer removal (${JSON.stringify(rRestored)})`);
        }

        return errors;
      },
    });
  } finally {
    try { rmSync(hostDir, { recursive: true, force: true }); } catch {}
  }
}

export async function verifyScenarioDiagram(diagramPath, opts = {}) {
  const absPath = resolve(diagramPath);
  if (!existsSync(absPath)) {
    return {
      verdict: 'UNVERIFIED',
      status: 'UNVERIFIED',
      exitCode: 2,
      summary: `Input diagram does not exist: ${absPath}`,
      checks: [],
      violations: [{ stepId: 'global', check: 'input-exists', detail: `missing file: ${absPath}` }],
      warnings: [],
      steps: [],
      url: null,
    };
  }

  let overview = null;
  const allViolations = [];
  const allWarnings = [];
  const stepReports = [];

  const check = async host => {
    const mainReport = await evalInBrowser(absPath, null, {
      host, browserPath: opts.browserPath ?? null,
      viewport: { width: 1440, height: 900 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        }, sessionId, 5000);
      },
      run: async (session, sessionId) => {
        overview = await session.eval(EXTRACT_OVERVIEW_EXPR, sessionId);
        if (
          !overview?.hasShell
          || overview.diagramKind !== 'interactive-scenario'
          || overview.geometryContract !== '1'
          || !overview.hasMeta
          || overview.meta?.contractVersion !== 1
          || !overview.hasIndex
          || !overview.hasPopover
          || !overview.hasSvg
        ) {
          return {
            unverified: true,
            reason: `Missing required scenario diagram contract (#scenario-meta v1, data-diagram-kind="interactive-scenario", data-geometry-contract="1"): kind=${overview?.diagramKind}, contract=${overview?.geometryContract}, hasMeta=${overview?.hasMeta}`,
          };
        }

        const meta = overview.meta;
        const expectedSteps = meta.steps ?? [];
        const expectedSnapshots = rederiveSnapshotsFromMeta(meta);
        const expectedOwnerIds = meta.expectedOwnerIds ?? [];
        const expectedLinksByOwner = meta.expectedLinksByOwner ?? {};

        // 1. Single play control & corner cleanliness
        if (overview.allPlayLikeBtns.length !== 1 || !overview.allPlayLikeBtns[0].inToolbar || overview.allPlayLikeBtns[0].inCorner) {
          allViolations.push({
            stepId: 'global',
            check: 'single-play-control',
            detail: `expected exactly 1 unified play/motion button inside #step-toolbar and 0 in corner controls (got ${JSON.stringify(overview.allPlayLikeBtns)})`,
          });
        }
        if (overview.cornerBtns.some(b => b.id !== 'toggle-theme')) {
          allViolations.push({
            stepId: 'global',
            check: 'single-play-control',
            detail: `unexpected button(s) in .corner-controls: ${JSON.stringify(overview.cornerBtns)}`,
          });
        }

        // 2. Single-row toolbar check at 960px and 728px
        for (const w of [960, 728]) {
          await setViewport(session, sessionId, w, 900);
          await waitRaf2(session, sessionId);
          const tbCheck = await session.eval(`(() => {
            const bar = document.getElementById('step-toolbar');
            if (!bar) return { ok: false, reason: 'missing #step-toolbar' };
            const btns = [...bar.querySelectorAll('button')];
            if (btns.length === 0) return { ok: false, reason: 'no buttons in toolbar' };
            const tops = btns.map(b => Math.round(b.getBoundingClientRect().top));
            const maxDiff = Math.max(...tops) - Math.min(...tops);
            const sep = bar.querySelector('.track-sep');
            const sepTop = sep ? Math.round(sep.getBoundingClientRect().top) : tops[0];
            const barRect = bar.getBoundingClientRect();
            const sepInRow = Math.abs(sepTop - tops[0]) <= 12;
            return { ok: maxDiff <= 2 && sepInRow, maxDiff, sepInRow, barH: Math.round(barRect.height) };
          })()`, sessionId);
          if (!tbCheck.ok) {
            allViolations.push({
              stepId: 'global',
              check: 'toolbar-layout',
              detail: `toolbar wrapped or separator misaligned at ${w}px (${JSON.stringify(tbCheck)})`,
            });
          }
        }
        await setViewport(session, sessionId, 1440, 900);
        await waitRaf2(session, sessionId);

        // 3. #diagram-source-index uniqueness, completeness & v3-strict citation parity
        const indexArticles = await session.eval(EXTRACT_INDEX_EXPR, sessionId);
        const artCounts = new Map();
        const artById = new Map();
        for (const art of indexArticles) {
          artCounts.set(art.itemId, (artCounts.get(art.itemId) ?? 0) + 1);
          artById.set(art.itemId, art);
        }
        for (const [aid, cnt] of artCounts.entries()) {
          if (cnt > 1) {
            allViolations.push({ stepId: 'global', check: 'completeness', detail: `duplicate article "${aid}" (${cnt}x) in #diagram-source-index` });
          }
          if (!expectedOwnerIds.includes(aid)) {
            allViolations.push({ stepId: 'global', check: 'completeness', detail: `extra article "${aid}" in #diagram-source-index` });
          }
        }
        for (const oid of expectedOwnerIds) {
          const art = artById.get(oid);
          if (!art) {
            allViolations.push({ stepId: 'global', check: 'completeness', detail: `missing article "${oid}" in #diagram-source-index` });
            continue;
          }
          if (!sameLinks(art.links, expectedLinksByOwner[oid] ?? [])) {
            allViolations.push({
              stepId: 'global',
              check: 'citation-parity',
              detail: `#diagram-source-index links mismatch for "${oid}"`,
            });
          }
          if (overview.citationMode === 'v3-strict') {
            if (art.refCount > 0) {
              allViolations.push({ stepId: 'global', check: 'citation-parity', detail: `v3-strict forbids ref-link in "${oid}"` });
            }
            if ((oid.startsWith('node:') || oid.startsWith('mech:')) && art.citeCount === 0) {
              allViolations.push({ stepId: 'global', check: 'citation-parity', detail: `v3-strict owner "${oid}" has 0 citations` });
            }
          }
        }

        // 4. Traverse ALL steps 0..N-1 (forward, backward, direct jump): geometry, card-invariance, state projection, contrast, per-step popover parity
        let baselineCardRects = null;
        const seenCapsulesByStep = new Map();
        const contrastTestedSteps = new Set();

        for (let si = 0; si < expectedSteps.length; si += 1) {
          const stepMeta = expectedSteps[si];
          const expectedSnap = expectedSnapshots[si];

          await session.eval(`document.querySelector('.step-jump[data-step-index="${si}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);

          const raw = await session.eval(EXTRACT_STEP_STATE_AND_GEOM_EXPR, sessionId);
          if (raw?.error) {
            allViolations.push({ stepId: stepMeta.id, check: 'completeness', detail: raw.error });
            continue;
          }
          if (raw.currentStepIndex !== si || raw.currentStepId !== stepMeta.id) {
            allViolations.push({ stepId: stepMeta.id, check: 'completeness', detail: `step jump to index ${si} landed on ${raw.currentStepIndex} (${raw.currentStepId})` });
          }

          // Card invariance across all steps
          if (!baselineCardRects) {
            baselineCardRects = new Map(raw.cards.map(c => [c.id, c.rect]));
          } else {
            for (const c of raw.cards) {
              const base = baselineCardRects.get(c.id);
              if (!base || !c.rect) continue;
              const drift = Math.max(
                Math.abs(c.rect.x - base.x),
                Math.abs(c.rect.y - base.y),
                Math.abs(c.rect.w - base.w),
                Math.abs(c.rect.h - base.h),
              );
              if (drift > 0.5) {
                allViolations.push({
                  stepId: stepMeta.id,
                  check: 'card-invariance',
                  detail: `card "${c.id}" geometry drifted by ${drift.toFixed(2)}u on step "${stepMeta.id}"`,
                });
              }
            }
          }

          // Shared geometry predicate on real Chromium coordinates
          const geom = buildSharedGeometryFromExtracted(raw, meta);
          const geomViolations = checkScenarioLayoutGeometry(stepMeta.id, geom);
          allViolations.push(...geomViolations);

          // Independently verify field, badge, track, and capsule owner projection (forward-driven from #scenario-meta)
          for (const ef of meta.expectedFieldNodes ?? []) {
            const list = ef.kind === 'badge' ? raw.domBadges : raw.domFields;
            const found = list.find(x => x.nodeId === ef.nodeId && x.key === ef.key);
            if (!found) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'completeness',
                detail: `missing rendered ${ef.kind} "${ef.key}" on node "${ef.nodeId}" at step "${stepMeta.id}"`,
              });
            }
          }
          for (const df of raw.domFields) {
            const exp = expectedSnap.fields[df.key];
            if (!exp || df.text !== exp.text || df.tone !== exp.tone) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'completeness',
                detail: `field "${df.key}" mismatch on step "${stepMeta.id}" (got ${JSON.stringify(df)} vs ${JSON.stringify(exp)})`,
              });
            }
          }
          for (const db of raw.domBadges) {
            const exp = expectedSnap.fields[db.key];
            if (!exp || db.text !== exp.text || db.tone !== exp.tone) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'completeness',
                detail: `headBadge "${db.key}" mismatch on step "${stepMeta.id}" (got ${JSON.stringify(db)} vs ${JSON.stringify(exp)})`,
              });
            }
          }
          for (const [tk, expTr] of Object.entries(expectedSnap.tracks ?? {})) {
            const domTr = raw.domTracks[tk];
            if (!domTr || domTr.domCount !== expTr.slots.length) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'completeness',
                detail: `track "${tk}" missing or slot count mismatch on step "${stepMeta.id}" (got ${domTr?.domCount ?? 0}, expected ${expTr.slots.length})`,
              });
            } else {
              for (let k = 0; k < expTr.slots.length; k += 1) {
                const ds = domTr.slotsByIndex[k];
                const es = expTr.slots[k];
                if (!ds || ds.kind !== es.kind || ds.tag !== es.tag || ds.text !== es.text) {
                  allViolations.push({
                    stepId: stepMeta.id,
                    check: 'completeness',
                    detail: `track "${tk}[${k}]" mismatch on step "${stepMeta.id}" (got ${JSON.stringify(ds)} vs ${JSON.stringify(es)})`,
                  });
                }
              }
            }
          }
          for (const tk of Object.keys(raw.domTracks)) {
            if (!Object.hasOwn(expectedSnap.tracks ?? {}, tk)) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'completeness',
                detail: `unexpected undeclared track "${tk}" in DOM on step "${stepMeta.id}"`,
              });
            }
          }

          const expectedHops = stepMeta.hops ?? [];
          if (raw.activeCapsules.length !== expectedHops.length) {
            allViolations.push({
              stepId: stepMeta.id,
              check: 'completeness',
              detail: `active capsule count mismatch on step "${stepMeta.id}": got ${raw.activeCapsules.length}, expected ${expectedHops.length}`,
            });
          } else {
            for (const eh of expectedHops) {
              const ac = raw.activeCapsules.find(c => c.edgeId === eh.edgeId);
              if (!ac || ac.ownerId !== eh.ownerId || ac.text !== eh.capsule) {
                allViolations.push({
                  stepId: stepMeta.id,
                  check: 'citation-parity',
                  detail: `active capsule for edge "${eh.edgeId}" mismatch on step "${stepMeta.id}" (got ${JSON.stringify(ac)} vs owner=${eh.ownerId})`,
                });
              }
            }
          }
          seenCapsulesByStep.set(si, raw.activeCapsules);

          // Capsule contrast in light & dark themes (check first active step of each tone / at least every step with capsules)
          if (raw.capsuleColors.length > 0 && contrastTestedSteps.size < 4) {
            contrastTestedSteps.add(si);
            for (const cc of raw.capsuleColors) {
              const ratio = contrastRatio(cc.fillRgb, cc.textRgb);
              if (ratio < 4.5) {
                allViolations.push({
                  stepId: stepMeta.id,
                  check: 'capsule-contrast',
                  detail: `light theme capsule "${cc.edgeId}" contrast ${ratio.toFixed(2)}:1 < 4.5:1`,
                });
              }
            }
            await session.eval(`document.documentElement.setAttribute('data-theme', 'dark')`, sessionId);
            await waitRaf2(session, sessionId);
            const darkRaw = await session.eval(EXTRACT_STEP_STATE_AND_GEOM_EXPR, sessionId);
            for (const cc of darkRaw.capsuleColors ?? []) {
              const ratio = contrastRatio(cc.fillRgb, cc.textRgb);
              if (ratio < 4.5) {
                allViolations.push({
                  stepId: stepMeta.id,
                  check: 'capsule-contrast',
                  detail: `dark theme capsule "${cc.edgeId}" contrast ${ratio.toFixed(2)}:1 < 4.5:1`,
                });
              }
            }
            await session.eval(`document.documentElement.setAttribute('data-theme', 'light')`, sessionId);
            await waitRaf2(session, sessionId);
          }

          // Per-step popover link parity for active capsules & active mechanism button
          const stepPopRes = await session.eval(`(async () => {
            const pop = document.getElementById('node-popover');
            const targets = [
              ...document.querySelectorAll('g.edge-group.is-active .msg-capsule'),
              document.getElementById('active-mech-btn'),
              ...(Number(${si}) === 0 ? [...document.querySelectorAll('.node-head-trigger, .slot-item[data-owner-id]')] : []),
            ].filter(Boolean);
            const out = [];
            for (const el of targets) {
              const ownerId = el.getAttribute('data-owner-id') || el.getAttribute('data-popover-ref');
              el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
              await (${pollPageCondition})(() => !pop?.hidden && pop?.dataset.ownerId === ownerId, 300);
              const links = (pop && !pop.hidden)
                ? [...pop.querySelectorAll('a.pop-source-link')].map(a => ({
                    kind: a.classList.contains('cite') ? 'cite' : 'ref',
                    href: a.getAttribute('href') || '',
                    label: (a.classList.contains('cite') ? (a.title || a.textContent) : (a.textContent || '').replace(/\\s*↗$/, '')).trim(),
                  }))
                : [];
              out.push({ ownerId, open: Boolean(pop && !pop.hidden), popOwner: pop?.dataset?.ownerId ?? null, links });
            }
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return out;
          })()`, sessionId);
          for (const pr of stepPopRes) {
            if (!pr.open || pr.popOwner !== pr.ownerId) {
              allViolations.push({ stepId: stepMeta.id, check: 'popover-usability', detail: `clicking trigger "${pr.ownerId}" failed to open popover on step "${stepMeta.id}"` });
            } else if (!sameLinks(pr.links, expectedLinksByOwner[pr.ownerId] ?? [])) {
              allViolations.push({
                stepId: stepMeta.id,
                check: 'citation-parity',
                detail: `popover links mismatch for "${pr.ownerId}" on step "${stepMeta.id}" (got ${JSON.stringify(pr.links)} vs ${JSON.stringify(expectedLinksByOwner[pr.ownerId] ?? [])})`,
              });
            }
          }

          stepReports.push({
            stepId: stepMeta.id,
            activeCapsules: raw.activeCapsules.length,
            geomViolations: geomViolations.length,
          });
        }

        // Verify prev / next stepping buttons
        await session.eval(`document.getElementById('btn-prev')?.click()`, sessionId);
        await waitRaf2(session, sessionId);
        const afterPrev = await session.eval(`Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1')`, sessionId);
        if (afterPrev !== expectedSteps.length - 2) {
          allViolations.push({ stepId: 'global', check: 'controls', detail: `btn-prev from last step expected ${expectedSteps.length - 2}, got ${afterPrev}` });
        }
        await session.eval(`document.getElementById('btn-next')?.click()`, sessionId);
        await waitRaf2(session, sessionId);
        const afterNext = await session.eval(`Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1')`, sessionId);
        if (afterNext !== expectedSteps.length - 1) {
          allViolations.push({ stepId: 'global', check: 'controls', detail: `btn-next expected ${expectedSteps.length - 1}, got ${afterNext}` });
        }

        // 5. Motion parity (paused vs playing), end-stop & restart, popover-pause, reduced-motion, visibilitychange, rapid-jump
        const motionStepIdx = expectedSteps.findIndex((st, idx) => idx < expectedSteps.length - 1 && (st.hops?.length ?? 0) > 0);
        const anyHopStepIdx = expectedSteps.findIndex(st => (st.hops?.length ?? 0) > 0);

        if (anyHopStepIdx >= 0) {
          // Paused check on any step with hops
          await session.eval(`document.querySelector('.step-jump[data-step-index="${anyHopStepIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          const p1 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR, sessionId);
          await sleep(160);
          const p2 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR, sessionId);
          if (p1.playingAttr !== '0' || p1.pausedBySvg !== true) {
            allViolations.push({ stepId: expectedSteps[anyHopStepIdx].id, check: 'animation-parity', detail: `paused state invariant failed (${JSON.stringify({ playingAttr: p1.playingAttr, pausedBySvg: p1.pausedBySvg })})` });
          }
          for (const e1 of p1.activeEdges) {
            const e2 = p2.activeEdges.find(x => x.edgeId === e1.edgeId);
            if (!e2) continue;
            if (Math.abs(e2.strokeDashoffset - e1.strokeDashoffset) > 0.05) {
              allViolations.push({ stepId: expectedSteps[anyHopStepIdx].id, check: 'animation-parity', detail: `edge "${e1.edgeId}" strokeDashoffset moved while paused` });
            }
            if (e1.particleCenter && e2.particleCenter) {
              const dist = Math.hypot(e2.particleCenter.x - e1.particleCenter.x, e2.particleCenter.y - e1.particleCenter.y);
              if (dist > 0.25) {
                allViolations.push({ stepId: expectedSteps[anyHopStepIdx].id, check: 'animation-parity', detail: `edge "${e1.edgeId}" particle moved ${dist.toFixed(2)}px while paused` });
              }
            }
          }
        }

        if (motionStepIdx >= 0) {
          // Playing motion displacement check on a non-terminal step with active hops
          await session.eval(`document.querySelector('.step-jump[data-step-index="${motionStepIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          const samples = [];
          for (let s = 0; s < 3; s += 1) {
            samples.push(await session.eval(EXTRACT_MOTION_SAMPLE_EXPR, sessionId));
            if (s < 2) await sleep(150);
          }
          const sFirst = samples[0];
          const sLast = samples[samples.length - 1];
          if (sFirst.playingAttr !== '1' || sFirst.pressed !== 'true' || sFirst.pausedBySvg !== false) {
            allViolations.push({ stepId: expectedSteps[motionStepIdx].id, check: 'animation-parity', detail: `playing state failed to activate (${JSON.stringify({ playingAttr: sFirst.playingAttr, pressed: sFirst.pressed, pausedBySvg: sFirst.pausedBySvg })})` });
          } else {
            let maxDashDelta = 0;
            let maxParticleMove = 0;
            let hasValidDash = false;
            for (const e0 of sFirst.activeEdges) {
              if (e0.strokeDasharray && e0.strokeDasharray !== 'none') hasValidDash = true;
              for (let k = 1; k < samples.length; k += 1) {
                const ek = samples[k].activeEdges.find(x => x.edgeId === e0.edgeId);
                if (!ek) continue;
                maxDashDelta = Math.max(maxDashDelta, Math.abs(ek.strokeDashoffset - e0.strokeDashoffset));
                if (e0.particleCenter && ek.particleCenter) {
                  maxParticleMove = Math.max(maxParticleMove, Math.hypot(ek.particleCenter.x - e0.particleCenter.x, ek.particleCenter.y - e0.particleCenter.y));
                }
              }
            }
            if (!hasValidDash || maxDashDelta <= 0.5) {
              allViolations.push({ stepId: expectedSteps[motionStepIdx].id, check: 'animation-parity', detail: `playing edge strokeDashoffset delta ${maxDashDelta.toFixed(2)} <= 0.5 (dasharray valid=${hasValidDash})` });
            }
            if (maxParticleMove <= 1.0) {
              allViolations.push({ stepId: expectedSteps[motionStepIdx].id, check: 'animation-parity', detail: `playing particle displacement ${maxParticleMove.toFixed(2)}px <= 1px` });
            }
          }

          // Popover pin must pause playback
          await session.eval(`document.querySelector('.node-head-trigger')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`, sessionId);
          await waitForPageCondition(session, sessionId, `document.documentElement.dataset.playing === '0'`, 1000);
          const playingAfterPin = await session.eval(`document.documentElement.getAttribute('data-playing')`, sessionId);
          if (playingAfterPin !== '0') {
            allViolations.push({ stepId: expectedSteps[motionStepIdx].id, check: 'motion-interrupt', detail: 'pinning popover did not pause active playback' });
          }
          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden)`, 1000);
        }

        // Real timed auto-advance to terminal step + auto-stop at end + restart-from-0 (works for ALL fixtures including 2-step zero-hop-first-step)
        const penultIdx = Math.max(0, expectedSteps.length - 2);
        const lastIdx = expectedSteps.length - 1;
        await session.eval(`document.querySelector('.step-jump[data-step-index="${penultIdx}"]')?.click()`, sessionId);
        await waitRaf2(session, sessionId);
        await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
        let autoAdvancedEnd = false;
        let lastAutoSnap = null;
        const deadline = Date.now() + 4200;
        await waitForPageCondition(session, sessionId, `Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1') === ${lastIdx}
          && document.documentElement.dataset.playing === '0'
          && document.getElementById('toggle-motion')?.getAttribute('aria-pressed') === 'false'`, Math.max(0, deadline - Date.now()));
        lastAutoSnap = await session.eval(`({
          idx: Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1'),
          playing: document.documentElement.getAttribute('data-playing'),
          pressed: document.getElementById('toggle-motion')?.getAttribute('aria-pressed'),
        })`, sessionId);
        if (lastAutoSnap.idx === lastIdx && lastAutoSnap.playing === '0' && lastAutoSnap.pressed === 'false') {
          autoAdvancedEnd = true;
        }
        if (!autoAdvancedEnd) {
          allViolations.push({
            stepId: 'global',
            check: 'motion-interrupt',
            detail: `autoplay from step ${penultIdx} failed to auto-advance to terminal step ${lastIdx} and auto-stop within 4.2s (${JSON.stringify(lastAutoSnap)})`,
          });
          // Ensure stopped & at last step before restart check
          await session.eval(`if (document.documentElement.getAttribute('data-playing') === '1') document.getElementById('toggle-motion')?.click()`, sessionId);
          await session.eval(`document.querySelector('.step-jump[data-step-index="${lastIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
        }

        await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
        await waitRaf2(session, sessionId);
        const afterRestart = await session.eval(`({
          idx: Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1'),
          playing: document.documentElement.getAttribute('data-playing'),
        })`, sessionId);
        if (afterRestart.idx !== 0 || afterRestart.playing !== '1') {
          allViolations.push({ stepId: 'global', check: 'motion-interrupt', detail: `clicking Play on last step failed to restart from step 0 (${JSON.stringify(afterRestart)})` });
        }

        // Test prefers-reduced-motion: reduce immediately stops playback while manual stepping still works
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        }, sessionId);
        // The media-query change is delivered during a rendering update.
        const stoppedDuringFrameWait = await session.eval(`new Promise(resolve => {
          const preference = matchMedia('(prefers-reduced-motion: reduce)');
          const deadline = performance.now() + 500;
          let frame;
          const timeout = setTimeout(() => finish(false), 500);
          function finish(stopped) {
            clearTimeout(timeout);
            cancelAnimationFrame(frame);
            resolve(stopped);
          }
          function sample() {
            if (performance.now() >= deadline) finish(false);
            else if (preference.matches && document.documentElement.dataset.playing === '0') finish(true);
            else frame = requestAnimationFrame(sample);
          }
          frame = requestAnimationFrame(sample);
        })`, sessionId);
        const reducedRes = await session.eval(`(async () => {
          const root = document.documentElement;
          const stoppedNow = ${stoppedDuringFrameWait === true} && root.dataset.playing === '0';
          const before = Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1');
          document.getElementById('btn-next')?.click();
          const after = Number(document.querySelector('.step-jump[aria-pressed="true"]')?.dataset.stepIndex ?? '-1');
          const manualStepPaused = root.dataset.playing === '0';
          const motionStep = ${motionStepIdx};
          if (motionStep >= 0) document.querySelectorAll('.step-jump')[motionStep]?.click();
          const play = document.getElementById('toggle-motion');
          play?.click();
          await new Promise(resolve => requestAnimationFrame(resolve));
          const resumed = root.dataset.playing === '1';
          const edge = document.querySelector('.edge-group.is-active');
          const particle = edge?.querySelector('.edge-particle');
          const track = edge?.querySelector('.edge-track');
          const particleVisible = !!particle && getComputedStyle(particle).display !== 'none';
          const dashAnimated = !!track && getComputedStyle(track).animationName !== 'none';
          play?.click();
          const pausedAgain = root.dataset.playing === '0';
          return { stoppedNow, manualStepPaused, before, after, resumed, particleVisible, dashAnimated, pausedAgain };
        })()`, sessionId);
        if (!reducedRes.stoppedNow || !reducedRes.manualStepPaused || reducedRes.after !== reducedRes.before + 1
          || !reducedRes.resumed || !reducedRes.pausedAgain
          || (motionStepIdx >= 0 && (!reducedRes.particleVisible || !reducedRes.dashAnimated))) {
          allViolations.push({ stepId: 'global', check: 'motion-interrupt', detail: `prefers-reduced-motion contract failed (${JSON.stringify(reducedRes)})` });
        }
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        }, sessionId);
        await waitForPageCondition(session, sessionId, `matchMedia('(prefers-reduced-motion: no-preference)').matches`, 1000);

        // Test visibilitychange hidden stops playback
        await session.eval(`document.querySelector('.step-jump[data-step-index="0"]')?.click()`, sessionId);
        await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
        await waitRaf2(session, sessionId);
        const visStopped = await session.eval(`(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          document.dispatchEvent(new Event('visibilitychange'));
          const p = document.documentElement.getAttribute('data-playing');
          delete document.hidden;
          return p === '0';
        })()`, sessionId);
        if (!visStopped) {
          allViolations.push({ stepId: 'global', check: 'motion-interrupt', detail: 'visibilitychange (hidden) did not stop playback' });
        }

        // Test rapid multi-step jumps leave zero stale .just-entered on inactive edges
        const rapidClean = await session.eval(`(() => {
          const btns = [...document.querySelectorAll('.step-jump')];
          for (let i = 0; i < btns.length; i += 1) btns[i].click();
          btns[0].click();
          const stale = [...document.querySelectorAll('g.edge-group:not(.is-active).just-entered')].length;
          return stale === 0;
        })()`, sessionId);
        if (!rapidClean) {
          allViolations.push({ stepId: 'global', check: 'motion-interrupt', detail: 'rapid step jumps left stale .just-entered on inactive edge(s)' });
        }

        // 6. Real CDP 3-anchor WCAG 1.4.13 popover flow (hover -> enter -> pin -> Escape -> suppressedEl)
        const popStepIdx = anyHopStepIdx >= 0 ? anyHopStepIdx : 0;
        await session.eval(`document.querySelector('.step-jump[data-step-index="${popStepIdx}"]')?.click()`, sessionId);
        await session.eval(`document.activeElement?.blur?.()`, sessionId);
        await dispatchMouseMove(session, sessionId, 4, 4);
        await waitRaf2(session, sessionId);

        const sampleTriggers = await session.eval(`(() => {
          const pick = (sel, kind) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            return {
              kind,
              sel,
              ownerId: el.getAttribute('data-owner-id') || el.getAttribute('data-popover-ref'),
            };
          };
          return [
            pick('.node-head-trigger', 'node'),
            pick('.slot-item[data-owner-id]', 'slot') || pick('#active-mech-btn', 'mech-btn'),
            pick('g.edge-group.is-active .msg-capsule', 'capsule'),
          ].filter(Boolean);
        })()`, sessionId);

        for (const tr of sampleTriggers) {
          const pt = await session.eval(`(() => {
            const el = document.querySelector(${JSON.stringify(tr.sel)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          })()`, sessionId);
          if (!pt) continue;
          await dispatchMouseMove(session, sessionId, pt.cx, pt.cy);
          await waitForPageCondition(session, sessionId, popoverReady(tr.ownerId), 1000);
          const popHover = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            if (!p || p.hidden) return { open: false };
            const r = p.getBoundingClientRect();
            return { open: true, ownerId: p.dataset.ownerId, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          })()`, sessionId);
          if (!popHover.open || popHover.ownerId !== tr.ownerId) {
            allViolations.push({ stepId: 'global', check: 'popover-usability', detail: `hovering ${tr.kind} "${tr.ownerId}" failed to open popover` });
          } else {
            // Move into popover & hold past closeTimer
            await dispatchMouseMove(session, sessionId, popHover.cx, popHover.cy);
            await sleep(220);
            const stillOpen = await session.eval(`(() => { const p = document.getElementById('node-popover'); return Boolean(p && !p.hidden && p.dataset.ownerId === ${JSON.stringify(tr.ownerId)}); })()`, sessionId);
            if (!stillOpen) {
              allViolations.push({ stepId: 'global', check: 'popover-usability', detail: `popover closed when moving pointer inside for ${tr.kind} "${tr.ownerId}"` });
            }
          }

          await dispatchMouseClick(session, sessionId, pt.cx, pt.cy);
          await waitForPageCondition(session, sessionId, popoverReady(tr.ownerId, { pinned: true }), 1000);
          await dispatchMouseMove(session, sessionId, 8, 8);
          await sleep(220);
          const popPinned = await session.eval(`(() => { const p = document.getElementById('node-popover'); return Boolean(p && !p.hidden && p.dataset.pinned === '1'); })()`, sessionId);
          if (!popPinned) {
            allViolations.push({ stepId: 'global', check: 'popover-usability', detail: `clicking ${tr.kind} "${tr.ownerId}" failed to pin popover` });
          }

          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && (document.activeElement?.dataset.ownerId ?? document.activeElement?.dataset.popoverRef) === ${JSON.stringify(tr.ownerId)}`, 1000);
          const afterEsc = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const a = document.activeElement;
            return { closed: Boolean(!p || p.hidden), activeOwner: a?.getAttribute?.('data-owner-id') || a?.getAttribute?.('data-popover-ref') || null };
          })()`, sessionId);
          if (!afterEsc.closed || afterEsc.activeOwner !== tr.ownerId) {
            allViolations.push({ stepId: 'global', check: 'popover-usability', detail: `Escape failed to close/restore focus for ${tr.kind} "${tr.ownerId}" (${JSON.stringify(afterEsc)})` });
          }

          // SuppressedEl: hovering right after Escape on still-focused trigger must NOT reopen
          await dispatchMouseMove(session, sessionId, pt.cx, pt.cy);
          await sleep(160);
          const reopened = await session.eval(`Boolean(!document.getElementById('node-popover')?.hidden)`, sessionId);
          if (reopened) {
            allViolations.push({ stepId: 'global', check: 'popover-usability', detail: `popover reopened immediately after Escape on ${tr.kind} "${tr.ownerId}"` });
          }
          await dispatchMouseMove(session, sessionId, 4, 4);
          await session.eval(`document.activeElement?.blur?.()`, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);
        }

        // 6b. Cross-step keyboard transition on pinned message capsule:
        //   (a) If same edge remains active on next step with new owner/capsule -> popover refreshes live
        //   (b) If edge becomes inactive on next step -> popover closes & focus falls back to current step button
        let reuseTransition = null;
        let deactivateTransition = null;
        for (let si = 0; si < expectedSteps.length - 1; si += 1) {
          const curHops = expectedSteps[si].hops ?? [];
          const nextHops = expectedSteps[si + 1].hops ?? [];
          const nextByEdge = new Map(nextHops.map(h => [h.edgeId, h]));
          for (const ch of curHops) {
            const nh = nextByEdge.get(ch.edgeId);
            if (nh && !reuseTransition && (nh.ownerId !== ch.ownerId || nh.capsule !== ch.capsule || nh.handle !== ch.handle || nh.payload !== ch.payload)) {
              reuseTransition = { stepIdx: si, edgeId: ch.edgeId, curHop: ch, nextHop: nh };
            }
            if (!nh && !deactivateTransition) {
              deactivateTransition = { stepIdx: si, edgeId: ch.edgeId, curHop: ch };
            }
          }
        }

        if (reuseTransition) {
          const expectedOwnerTitles = meta.expectedOwnerTitles ?? {};
          const nextTitle = expectedOwnerTitles[reuseTransition.nextHop.ownerId] ?? '';
          await session.eval(`document.querySelector('.step-jump[data-step-index="${reuseTransition.stepIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          await session.eval(`document.querySelector('g.edge-group[data-edge-id="' + ${JSON.stringify(reuseTransition.edgeId)} + '"] .msg-capsule')?.focus()`, sessionId);
          await dispatchEnterKey(session, sessionId);
          await waitForPageCondition(session, sessionId, popoverReady(reuseTransition.curHop.ownerId, { pinned: true }), 1000);
          await dispatchArrowRightKey(session, sessionId);
          await waitRaf2(session, sessionId);
          const afterReuse = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const ex = p?.querySelector('#pop-example');
            const titleEl = p?.querySelector('#pop-title');
            const titleCs = titleEl ? getComputedStyle(titleEl) : null;
            const titleRect = titleEl ? titleEl.getBoundingClientRect() : null;
            const titleVisible = Boolean(
              titleEl
              && !titleEl.hidden
              && titleCs
              && titleCs.display !== 'none'
              && titleCs.visibility !== 'hidden'
              && parseFloat(titleCs.opacity || '1') > 0
              && titleRect
              && titleRect.width > 0
              && titleRect.height > 0
            );
            const links = (p && !p.hidden)
              ? [...p.querySelectorAll('a.pop-source-link')].map(a => ({
                  kind: a.classList.contains('cite') ? 'cite' : 'ref',
                  href: a.getAttribute('href') || '',
                  label: (a.classList.contains('cite') ? (a.title || a.textContent) : (a.textContent || '').replace(/\\s*↗$/, '')).trim(),
                }))
              : [];
            return {
              open: Boolean(p && !p.hidden),
              popOwner: p?.dataset?.ownerId ?? null,
              title: (titleEl?.textContent ?? '').trim(),
              titleVisible,
              exampleHidden: Boolean(!ex || ex.hidden),
              example: (ex?.textContent ?? '').trim(),
              links,
            };
          })()`, sessionId);
          if (!afterReuse.open || afterReuse.popOwner !== reuseTransition.nextHop.ownerId) {
            allViolations.push({
              stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
              check: 'popover-usability',
              detail: `cross-step pinned capsule "${reuseTransition.edgeId}" showed stale owner "${afterReuse.popOwner}" instead of "${reuseTransition.nextHop.ownerId}"`,
            });
          } else {
            if (!afterReuse.titleVisible || (nextTitle && afterReuse.title !== nextTitle)) {
              allViolations.push({
                stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
                check: 'popover-usability',
                detail: `cross-step refreshed popover title "${afterReuse.title}" (visible=${afterReuse.titleVisible}) !== "${nextTitle}"`,
              });
            }
            const expHandle = reuseTransition.nextHop.handle || '';
            const expPayload = reuseTransition.nextHop.payload || '';
            if (expHandle || expPayload) {
              if (afterReuse.exampleHidden || (expHandle && !afterReuse.example.includes(expHandle)) || (expPayload && !afterReuse.example.includes(expPayload))) {
                allViolations.push({
                  stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
                  check: 'popover-usability',
                  detail: `cross-step refreshed popover example "${afterReuse.example}" missing handle="${expHandle}" / payload="${expPayload}"`,
                });
              }
            } else if (!afterReuse.exampleHidden) {
              allViolations.push({
                stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
                check: 'popover-usability',
                detail: `cross-step refreshed popover kept stale example "${afterReuse.example}" when next hop has no handle/payload`,
              });
            }
            if (!sameLinks(afterReuse.links, expectedLinksByOwner[reuseTransition.nextHop.ownerId] ?? [])) {
              allViolations.push({
                stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
                check: 'citation-parity',
                detail: `cross-step refreshed popover links mismatch for "${reuseTransition.nextHop.ownerId}"`,
              });
            }
          }
          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden)`, 1000);

          // If current hop owner has source links, verify Enter -> Tab (focus on link) -> ArrowRight preserves focus inside refreshed link (or active capsule if next has no links), never BODY
          const curHasLinks = (expectedLinksByOwner[reuseTransition.curHop.ownerId] ?? []).length > 0;
          const nextHasLinks = (expectedLinksByOwner[reuseTransition.nextHop.ownerId] ?? []).length > 0;
          if (curHasLinks) {
            await session.eval(`document.querySelector('.step-jump[data-step-index="${reuseTransition.stepIdx}"]')?.click()`, sessionId);
            await waitRaf2(session, sessionId);
            await session.eval(`document.querySelector('g.edge-group[data-edge-id="' + ${JSON.stringify(reuseTransition.edgeId)} + '"] .msg-capsule')?.focus()`, sessionId);
            await dispatchEnterKey(session, sessionId);
            await waitForPageCondition(session, sessionId, popoverReady(reuseTransition.curHop.ownerId, { pinned: true }), 1000);
            await dispatchTabKey(session, sessionId);
            await waitForPageCondition(session, sessionId, `Boolean(document.activeElement?.matches('#node-popover a.pop-source-link'))`, 1000);
            const focusedLinkBefore = await session.eval(`Boolean(document.activeElement?.classList?.contains('pop-source-link'))`, sessionId);
            if (!focusedLinkBefore) {
              allViolations.push({
                stepId: expectedSteps[reuseTransition.stepIdx].id,
                check: 'popover-usability',
                detail: `Enter -> Tab on linked capsule "${reuseTransition.edgeId}" failed to focus a.pop-source-link`,
              });
            } else {
              await dispatchArrowRightKey(session, sessionId);
              await waitRaf2(session, sessionId);
              const afterLinkRefresh = await session.eval(`(() => {
                const p = document.getElementById('node-popover');
                const a = document.activeElement;
                return {
                  open: Boolean(p && !p.hidden),
                  popOwner: p?.dataset?.ownerId ?? null,
                  tag: a?.tagName ?? null,
                  isPopLink: Boolean(a && p && p.contains(a) && a.classList?.contains('pop-source-link')),
                  isActiveCap: Boolean(a?.classList?.contains('msg-capsule') && a.dataset.edgeId === ${JSON.stringify(reuseTransition.edgeId)}),
                };
              })()`, sessionId);
              const focusOk = nextHasLinks ? afterLinkRefresh.isPopLink : afterLinkRefresh.isActiveCap;
              if (!afterLinkRefresh.open || afterLinkRefresh.popOwner !== reuseTransition.nextHop.ownerId || !focusOk) {
                allViolations.push({
                  stepId: expectedSteps[reuseTransition.stepIdx + 1].id,
                  check: 'popover-usability',
                  detail: `Enter -> Tab -> ArrowRight lost focus or stale owner during popover refresh (${JSON.stringify(afterLinkRefresh)}, nextHasLinks=${nextHasLinks})`,
                });
              }
            }
            await dispatchEscapeKey(session, sessionId);
            await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden)`, 1000);
          }
        }

        if (deactivateTransition) {
          // Path A: pinned popover open -> ArrowRight deactivates capsule -> popover closes & focus moves to next step button
          await session.eval(`document.querySelector('.step-jump[data-step-index="${deactivateTransition.stepIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          await session.eval(`document.querySelector('g.edge-group[data-edge-id="' + ${JSON.stringify(deactivateTransition.edgeId)} + '"] .msg-capsule')?.focus()`, sessionId);
          await dispatchEnterKey(session, sessionId);
          await waitForPageCondition(session, sessionId, popoverReady(deactivateTransition.curHop.ownerId, { pinned: true }), 1000);
          await dispatchArrowRightKey(session, sessionId);
          await waitRaf2(session, sessionId);
          const afterDeact = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const a = document.activeElement;
            return {
              closed: Boolean(!p || p.hidden),
              activeIsStepBtn: Boolean(a?.classList?.contains('step-jump')),
              activeStepIdx: a?.dataset?.stepIndex ?? null,
              activeTag: a?.tagName ?? null,
              activeCls: a?.getAttribute?.('class') ?? '',
            };
          })()`, sessionId);
          if (!afterDeact.closed || !afterDeact.activeIsStepBtn || Number(afterDeact.activeStepIdx) !== deactivateTransition.stepIdx + 1) {
            allViolations.push({
              stepId: expectedSteps[deactivateTransition.stepIdx + 1].id,
              check: 'popover-usability',
              detail: `deactivated capsule "${deactivateTransition.edgeId}" failed to close popover and move focus to step ${deactivateTransition.stepIdx + 1} button (${JSON.stringify(afterDeact)})`,
            });
          }

          // Path B: popover already closed via Escape (focus remains on capsule) -> ArrowRight deactivates capsule -> focus moves to next step button
          await session.eval(`document.querySelector('.step-jump[data-step-index="${deactivateTransition.stepIdx}"]')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          await session.eval(`document.querySelector('g.edge-group[data-edge-id="' + ${JSON.stringify(deactivateTransition.edgeId)} + '"] .msg-capsule')?.focus()`, sessionId);
          await dispatchEnterKey(session, sessionId);
          await waitForPageCondition(session, sessionId, popoverReady(deactivateTransition.curHop.ownerId, { pinned: true }), 1000);
          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && (document.activeElement?.dataset.ownerId ?? document.activeElement?.dataset.popoverRef) === ${JSON.stringify(deactivateTransition.curHop.ownerId)}`, 1000);
          await dispatchArrowRightKey(session, sessionId);
          await waitRaf2(session, sessionId);
          const afterClosedDeact = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const a = document.activeElement;
            return {
              closed: Boolean(!p || p.hidden),
              activeIsStepBtn: Boolean(a?.classList?.contains('step-jump')),
              activeStepIdx: a?.dataset?.stepIndex ?? null,
              activeCls: a?.getAttribute?.('class') ?? '',
            };
          })()`, sessionId);
          if (!afterClosedDeact.closed || !afterClosedDeact.activeIsStepBtn || Number(afterClosedDeact.activeStepIdx) !== deactivateTransition.stepIdx + 1) {
            allViolations.push({
              stepId: expectedSteps[deactivateTransition.stepIdx + 1].id,
              check: 'popover-usability',
              detail: `closed-popover deactivated capsule "${deactivateTransition.edgeId}" (Enter -> Escape -> ArrowRight) failed to move focus to step ${deactivateTransition.stepIdx + 1} button (${JSON.stringify(afterClosedDeact)})`,
            });
          }
          await session.eval(`document.activeElement?.blur?.()`, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);
        }

        // 7. Narrow viewport (390x844): no page overflow, minReadableWidth, scroll hint, card invariance, Escape scroll-back
        await setViewport(session, sessionId, 390, 844);
        await waitForPageCondition(session, sessionId, `(() => {
          const stage = document.getElementById('scenario-svg-stage');
          const panel = document.getElementById('stage-panel');
          return stage?.clientWidth > 0 && document.fonts?.status !== 'loading'
            && panel?.dataset.scrollable === String(Number(stage.scrollWidth - stage.clientWidth > 4));
        })()`, 1000);
        const narrowInfo = await session.eval(`(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          const stage = document.getElementById('scenario-svg-stage');
          const svg = document.querySelector('svg.arch-svg');
          const hint = document.querySelector('.stage-scroll-hint');
          const minW = Number(svg?.getAttribute('data-min-readable-width') ?? '0');
          const svgW = svg?.getBoundingClientRect().width ?? 0;
          const scrollRange = stage ? (stage.scrollWidth - stage.clientWidth) : 0;
          const hintVisible = hint ? getComputedStyle(hint).display !== 'none' : false;
          const expectedLinks = ${JSON.stringify(expectedLinksByOwner)};
          const heads = [...document.querySelectorAll('.node-head-trigger')];
          const picked = heads.find(el => (expectedLinks[el.getAttribute('data-owner-id')] ?? []).length > 0) || heads[heads.length - 1];
          return {
            docOverflow,
            minW,
            svgW,
            scrollRange,
            hintVisible,
            targetOwner: picked?.getAttribute('data-owner-id') ?? null,
            targetHasLinks: picked ? (expectedLinks[picked.getAttribute('data-owner-id')] ?? []).length > 0 : false,
          };
        })()`, sessionId);

        if (narrowInfo.docOverflow) {
          allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: 'document horizontally overflows 390px viewport' });
        }
        if (narrowInfo.minW > 0 && narrowInfo.svgW + 2 < narrowInfo.minW) {
          allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: `SVG width ${narrowInfo.svgW.toFixed(1)}px < data-min-readable-width ${narrowInfo.minW}px` });
        }
        if (narrowInfo.scrollRange > 32 && !narrowInfo.hintVisible) {
          allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: `.stage-scroll-hint hidden when scrollRange=${narrowInfo.scrollRange.toFixed(1)}px` });
        }

        if (narrowInfo.targetOwner) {
          await session.eval(`(() => {
            const stage = document.getElementById('scenario-svg-stage');
            const el = document.querySelector('.node-head-trigger[data-owner-id="' + ${JSON.stringify(narrowInfo.targetOwner)} + '"]');
            if (!el) return;
            stage.scrollLeft = 0;
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
            el.focus();
          })()`, sessionId);
          await dispatchEnterKey(session, sessionId);
          await waitForPageCondition(session, sessionId, popoverReady(narrowInfo.targetOwner), 1000);
          const narrowPop = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const r = p ? p.getBoundingClientRect() : null;
            return { open: Boolean(p && !p.hidden), rect: r ? { x: r.left, right: r.right } : null, innerW: window.innerWidth };
          })()`, sessionId);
          if (!narrowPop.open || (narrowPop.rect && (narrowPop.rect.x < 4 || narrowPop.rect.right > narrowPop.innerW - 4))) {
            allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: `narrow popover failed or clipped (${JSON.stringify(narrowPop)})` });
          }

          if (narrowInfo.targetHasLinks && narrowPop.open) {
            await dispatchTabKey(session, sessionId);
            await waitForPageCondition(session, sessionId, `Boolean(document.activeElement?.matches('#node-popover a.pop-source-link'))`, 1000);
            const tabOk = await session.eval(`(() => {
              const p = document.getElementById('node-popover');
              const a = document.activeElement;
              const href = a?.getAttribute?.('href') || '';
              return Boolean(p && a && p.contains(a) && a.classList.contains('pop-source-link') && href && !href.startsWith('javascript:'));
            })()`, sessionId);
            if (!tabOk) {
              allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: 'narrow Tab failed to enter popover interactive element' });
            }
          }

          // Force trigger offscreen if scrollable, then Escape -> must scroll back into view and restore focus
          let forcedOff = false;
          if (narrowInfo.scrollRange > 32) {
            forcedOff = await session.eval(`(() => {
              const stage = document.getElementById('scenario-svg-stage');
              const el = document.querySelector('.node-head-trigger[data-owner-id="' + ${JSON.stringify(narrowInfo.targetOwner)} + '"]');
              const sr = stage.getBoundingClientRect();
              const maxLeft = Math.max(0, stage.scrollWidth - stage.clientWidth);
              stage.scrollLeft = 0;
              let r = el.getBoundingClientRect();
              if (!(r.right < sr.left + 2 || r.left > sr.right - 2)) {
                stage.scrollLeft = maxLeft;
                r = el.getBoundingClientRect();
              }
              return r.right < sr.left + 2 || r.left > sr.right - 2;
            })()`, sessionId);
          }
          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `(() => {
            const active = document.activeElement;
            if (!document.getElementById('node-popover')?.hidden || active?.dataset.ownerId !== ${JSON.stringify(narrowInfo.targetOwner)}) return false;
            if (!${forcedOff}) return true;
            const stage = document.querySelector('#scenario-svg-stage');
            if (!stage) return false;
            const r = active.getBoundingClientRect();
            const s = stage.getBoundingClientRect();
            return r.right >= s.left - 2 && r.left <= s.right + 2;
          })()`, 1000);
          const narrowEsc = await session.eval(`(() => {
            const stage = document.getElementById('scenario-svg-stage');
            const sr = stage.getBoundingClientRect();
            const p = document.getElementById('node-popover');
            const a = document.activeElement;
            const ar = a?.getBoundingClientRect?.();
            return {
              closed: Boolean(!p || p.hidden),
              activeOwner: a?.getAttribute?.('data-owner-id') ?? null,
              visibleInStage: Boolean(ar && ar.right >= sr.left - 2 && ar.left <= sr.right + 2),
            };
          })()`, sessionId);
          if (!narrowEsc.closed || narrowEsc.activeOwner !== narrowInfo.targetOwner || (forcedOff && !narrowEsc.visibleInStage)) {
            allViolations.push({ stepId: 'narrow-390', check: 'narrow-viewport', detail: `narrow Escape focus/scroll-back failed (forcedOff=${forcedOff}, res=${JSON.stringify(narrowEsc)})` });
          }
        }

        // Theme toggle sanity check
        await setViewport(session, sessionId, 1440, 900);
        const toggleRes = await session.eval(`(() => {
          const h = document.documentElement;
          const t0 = h.getAttribute('data-theme');
          document.getElementById('toggle-theme')?.click();
          const t1 = h.getAttribute('data-theme');
          document.getElementById('toggle-theme')?.click();
          const t2 = h.getAttribute('data-theme');
          return { t0, t1, t2 };
        })()`, sessionId);
        if (toggleRes.t0 === toggleRes.t1 || toggleRes.t2 !== toggleRes.t0) {
          allViolations.push({ stepId: 'global', check: 'controls', detail: `theme toggle malfunction (${JSON.stringify(toggleRes)})` });
        }

        return { unverified: false, meta };
      },
    });

    if (mainReport?.unverified) {
      return {
        verdict: 'UNVERIFIED',
        status: 'UNVERIFIED',
        exitCode: 2,
        summary: mainReport.reason,
        checks: [],
        violations: [{ stepId: 'global', check: 'contract-present', detail: mainReport.reason }],
        warnings: [],
        steps: [],
        url: pathToFileURL(absPath).href,
      };
    }

    // 8. No-JS mode verification
    const noJsErrors = await runNoJsCheck(absPath, mainReport.meta, host, opts.browserPath ?? null);
    for (const err of noJsErrors) {
      allViolations.push({ stepId: 'no-js', check: 'no-js', detail: err });
    }

    // 9. #diagram-source-index hash auto-open verification
    const idxOpenWithHash = await evalInBrowser(
      absPath,
      `Boolean(document.getElementById('diagram-source-index')?.open)`,
      { host, browserPath: opts.browserPath ?? null, hash: '#diagram-source-index' },
    );
    if (!idxOpenWithHash) {
      allViolations.push({ stepId: 'global', check: 'index-anchor', detail: 'navigating with #diagram-source-index did not open #diagram-source-index' });
    }

    // 10. Embedded rpr-* iframe host protocol verification
    const rprErrors = await runEmbeddedHostChecks(absPath, overview.diagramId, host, opts.browserPath ?? null);
    for (const err of rprErrors) {
      allViolations.push({ stepId: 'embedded', check: 'embedded-rpr', detail: err });
    }
  };
  try {
    const unverified = await withBrowser(opts, check);
    if (unverified) return unverified;
  } catch (err) {
    const msg = err?.message || String(err);
    if (msg.includes('browser-not-found') || msg.includes('node-websocket-unavailable')
        || msg === 'browser-crashed' || msg.startsWith('browser-host-') || err.browserLeaseDisconnected) {
      return {
        verdict: 'UNVERIFIED',
        status: 'UNVERIFIED',
        exitCode: 2,
        summary: msg,
        checks: [],
        violations: [{ stepId: 'global', check: 'environment', detail: msg }],
        warnings: [],
        steps: [],
        url: pathToFileURL(absPath).href,
      };
    }
    allViolations.push({ stepId: 'global', check: 'runtime-error', detail: msg });
  }

  const checkNames = [
    'canvas-bounds',
    'node-overlap',
    'zone-containment',
    'route-clearance',
    'capsule-clearance',
    'content-fit',
    'card-invariance',
    'capsule-contrast',
    'single-play-control',
    'toolbar-layout',
    'animation-parity',
    'motion-interrupt',
    'completeness',
    'citation-parity',
    'popover-usability',
    'narrow-viewport',
    'no-js',
    'embedded-rpr',
  ];

  const passed = allViolations.length === 0;
  const verdict = passed ? 'PASS' : 'FAIL';
  const exitCode = passed ? 0 : 1;

  return {
    verdict,
    status: verdict,
    exitCode,
    summary: passed
      ? `PASS: ${stepReports.length} scenario step(s) verified cleanly across layout geometry, card invariance, motion/interrupts, popovers, 390px readability, no-JS reader, and rpr-* protocol.`
      : `FAIL: ${allViolations.length} violation(s) found (${allViolations.map(v => v.check).slice(0, 6).join(', ')}).`,
    diagramPath: absPath,
    sha256: sha256File(absPath),
    checks: checkNames.map(name => ({ name, passed: !allViolations.some(v => v.check === name) })),
    violations: allViolations,
    warnings: allWarnings,
    steps: stepReports,
    url: pathToFileURL(absPath).href,
  };
}

if (isMainModule(import.meta.url)) {
  const cli = parseCheckCli(
    process.argv.slice(2),
    'Usage: node scripts/check-scenario.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]',
  );
  if (cli.error) {
    const out = formatUnverifiedCliReceipt(cli.reason || 'invalid-cli-args', cli.error);
    console.log(JSON.stringify(out, null, 2));
    process.exit(2);
  }
  let report;
  try {
    report = await verifyScenarioDiagram(cli.diagramPath, { browserPath: cli.browserPath });
  } catch (err) {
    report = formatUnverifiedCliReceipt('runtime-error', err?.message || String(err));
  }
  if (cli.outPath) {
    const written = writeReceiptSafe(report, cli.outPath, cli.diagramPath);
    if (!written?.ok) {
      console.log(JSON.stringify(written?.receipt ?? formatUnverifiedCliReceipt('invalid-out-path', 'failed writing receipt'), null, 2));
      process.exit(2);
    }
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.exitCode ?? (report.status === 'PASS' ? 0 : (report.status === 'UNVERIFIED' ? 2 : 1)));
}
