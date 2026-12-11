#!/usr/bin/env node
/**
 * Headless Chromium (CDP) + shared-geometry verifier for `live-diagram` strict sequence diagrams.
 *
 * Usage:
 *   node scripts/check-sequence.mjs <diagram.html> [--strict] [--json] [--receipt <path>] [--browser <path>]
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL (real layout/contract violation in diagram)
 *   2 = UNVERIFIED (missing/unreadable input, missing sequence contract, or browser unavailable)
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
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
  checkSequenceLayoutGeometry,
  computeMarkerArrowEnvelope,
  computeMarkerArrowTip,
  computeViewWidthMetrics,
  rectToRectDist,
  selectDesktopEmbeddedView,
} from './lib/diagram-geometry.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitRaf2 = (session, sessionId) => session.eval(
  'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
  sessionId,
);

function isFiniteRect(r) {
  return r && [r.x, r.y, r.w, r.h].every(n => typeof n === 'number' && Number.isFinite(n));
}

function parseNumList(str) {
  return (String(str).match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi) ?? [])
    .map(Number)
    .filter(Number.isFinite);
}

function polygonArea(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

function parsePathGeometry(dAttr) {
  const tokens = String(dAttr ?? '').match(/[MLHVZmlhvz]|-?\d*\.?\d+(?:e[+-]?\d+)?/g) ?? [];
  const pts = [];
  const drawablePts = [];
  const subpaths = [];
  let curSub = [];
  let cmd = '';
  let x = 0;
  let y = 0;
  let subX = 0;
  let subY = 0;
  let drawableLen = 0;
  let i = 0;
  const pushDrawnSeg = (px, py, nx, ny) => {
    const len = Math.hypot(nx - px, ny - py);
    if (len > 1e-3) {
      drawableLen += len;
      if (drawablePts.length === 0 || Math.hypot(drawablePts[drawablePts.length - 1][0] - px, drawablePts[drawablePts.length - 1][1] - py) > 1e-3) {
        drawablePts.push([px, py]);
      }
      drawablePts.push([nx, ny]);
      if (curSub.length === 0) curSub.push([px, py]);
      curSub.push([nx, ny]);
    }
  };
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[MLHVZmlhvz]$/.test(t)) {
      cmd = t;
      i += 1;
      if (cmd === 'Z' || cmd === 'z') {
        pushDrawnSeg(x, y, subX, subY);
        x = subX;
        y = subY;
        pts.push([x, y]);
        if (curSub.length >= 3) subpaths.push(curSub);
        curSub = [];
        continue;
      }
    }
    if (cmd === 'M' || cmd === 'L') {
      const nx = Number(tokens[i]);
      const ny = Number(tokens[i + 1]);
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        if (cmd === 'L') {
          pushDrawnSeg(x, y, nx, ny);
        } else {
          if (curSub.length >= 3) subpaths.push(curSub);
          curSub = [];
          subX = nx;
          subY = ny;
          cmd = 'L';
        }
        x = nx;
        y = ny;
        pts.push([x, y]);
      }
      i += 2;
    } else if (cmd === 'm' || cmd === 'l') {
      const dx = Number(tokens[i]);
      const dy = Number(tokens[i + 1]);
      if (Number.isFinite(dx) && Number.isFinite(dy)) {
        const nx = x + dx;
        const ny = y + dy;
        if (cmd === 'l') {
          pushDrawnSeg(x, y, nx, ny);
        } else {
          if (curSub.length >= 3) subpaths.push(curSub);
          curSub = [];
          subX = nx;
          subY = ny;
          cmd = 'l';
        }
        x = nx;
        y = ny;
        pts.push([x, y]);
      }
      i += 2;
    } else if (cmd === 'H') {
      const nx = Number(tokens[i]);
      if (Number.isFinite(nx)) { pushDrawnSeg(x, y, nx, y); x = nx; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'h') {
      const dx = Number(tokens[i]);
      if (Number.isFinite(dx)) { const nx = x + dx; pushDrawnSeg(x, y, nx, y); x = nx; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'V') {
      const ny = Number(tokens[i]);
      if (Number.isFinite(ny)) { pushDrawnSeg(x, y, x, ny); y = ny; pts.push([x, y]); }
      i += 1;
    } else if (cmd === 'v') {
      const dy = Number(tokens[i]);
      if (Number.isFinite(dy)) { const ny = y + dy; pushDrawnSeg(x, y, x, ny); y = ny; pts.push([x, y]); }
      i += 1;
    } else {
      i += 1;
    }
  }
  if (curSub.length >= 3) subpaths.push(curSub);
  const fillArea = subpaths.reduce((acc, sp) => acc + polygonArea(sp), 0);
  return { pts, drawablePts, drawableLen, fillArea };
}

function parsePathVertices(dAttr) {
  return parsePathGeometry(dAttr).pts;
}

function extractMarkerGeometry(rawMarker) {
  if (!rawMarker) return null;
  if (rawMarker.markerDisplay === 'none' || rawMarker.markerVisibility === 'hidden' || (typeof rawMarker.markerOpacity === 'number' && rawMarker.markerOpacity <= 0)) {
    return null;
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let tipX = -Infinity;
  let tipY = rawMarker.refY;
  let vertexCount = 0;
  let hasDrawableLength = false;
  const shapeStyles = [];
  for (const shape of rawMarker.shapes ?? []) {
    if (shape.display === 'none' || shape.visibility === 'hidden' || (typeof shape.opacity === 'number' && shape.opacity <= 0)) {
      continue;
    }
    const shapeFillOp = typeof shape.fillOpacity === 'number' ? shape.fillOpacity : 1;
    const shapeStrokeOp = typeof shape.strokeOpacity === 'number' ? shape.strokeOpacity : 1;
    const shapeFillAlpha = typeof shape.fillAlpha === 'number' ? shape.fillAlpha : 1;
    const shapeStrokeAlpha = typeof shape.strokeAlpha === 'number' ? shape.strokeAlpha : 1;
    if (shape.fill !== undefined || shape.stroke !== undefined) {
      const hasAnyVisiblePaint = (isVisiblePaint(shape.fill, shapeFillAlpha) && shapeFillOp > 0)
        || (isVisiblePaint(shape.stroke, shapeStrokeAlpha) && shapeStrokeOp > 0 && (shape.strokeWidth ?? 0) > 0);
      if (!hasAnyVisiblePaint) continue;
    }
    if (shape.bbox && (shape.bbox.w <= 1e-3 || shape.bbox.h <= 1e-3)) {
      continue;
    }
    if (shape.tag === 'path' && shape.d) {
      const { drawablePts, drawableLen, fillArea } = parsePathGeometry(shape.d);
      const domOk = shape.totalLen === null || shape.totalLen === undefined || shape.totalLen > 1e-3;
      if (drawableLen > 1e-3 && domOk && drawablePts.length >= 2) {
        hasDrawableLength = true;
        shapeStyles.push({
          fill: shape.fill ?? null,
          fillAlpha: shapeFillAlpha,
          fillOpacity: shapeFillOp,
          stroke: shape.stroke ?? null,
          strokeAlpha: shapeStrokeAlpha,
          strokeOpacity: shapeStrokeOp,
          strokeWidth: shape.strokeWidth ?? 0,
          hasFillArea: fillArea > 1e-2,
        });
        for (const [px, py] of drawablePts) {
          vertexCount += 1;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
          if (px > tipX) {
            tipX = px;
            tipY = py;
          }
        }
      }
    } else if ((shape.tag === 'polygon' || shape.tag === 'polyline') && shape.points) {
      const nums = parseNumList(shape.points);
      let polyLen = 0;
      const polyPts = [];
      for (let k = 0; k + 1 < nums.length; k += 2) {
        const px = nums[k];
        const py = nums[k + 1];
        if (k >= 2) polyLen += Math.hypot(px - nums[k - 2], py - nums[k - 1]);
        polyPts.push([px, py]);
      }
      if (shape.tag === 'polygon' && nums.length >= 4) {
        polyLen += Math.hypot(nums[0] - nums[nums.length - 2], nums[1] - nums[nums.length - 1]);
      }
      const domOk = shape.totalLen === null || shape.totalLen === undefined || shape.totalLen > 1e-3;
      if (polyLen > 1e-3 && domOk && polyPts.length >= 2) {
        hasDrawableLength = true;
        shapeStyles.push({
          fill: shape.fill ?? null,
          fillAlpha: shapeFillAlpha,
          fillOpacity: shapeFillOp,
          stroke: shape.stroke ?? null,
          strokeAlpha: shapeStrokeAlpha,
          strokeOpacity: shapeStrokeOp,
          strokeWidth: shape.strokeWidth ?? 0,
          hasFillArea: polygonArea(polyPts) > 1e-2,
        });
        for (const [px, py] of polyPts) {
          vertexCount += 1;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
          if (px > tipX) {
            tipX = px;
            tipY = py;
          }
        }
      }
    }
  }
  if (!hasDrawableLength || !Number.isFinite(minX) || !Number.isFinite(tipX) || vertexCount < 2 || (maxX - minX) <= 1e-3 || (maxY - minY) <= 1e-3) {
    return null;
  }
  return {
    id: rawMarker.id,
    refX: rawMarker.refX,
    refY: rawMarker.refY,
    viewBoxW: rawMarker.viewBoxW,
    viewBoxH: rawMarker.viewBoxH,
    markerWidth: rawMarker.markerWidth,
    markerHeight: rawMarker.markerHeight,
    markerUnits: rawMarker.markerUnits,
    tipX,
    tipY,
    minX,
    maxX,
    minY,
    maxY,
    shapeStyles,
  };
}

function checkBoxContainment(outer, inner, pad = 1.5) {
  if (!isFiniteRect(outer) || !isFiniteRect(inner)) return false;
  return (
    inner.x >= outer.x - pad
    && inner.x + inner.w <= outer.x + outer.w + pad
    && inner.y >= outer.y - pad
    && inner.y + inner.h <= outer.y + outer.h + pad
  );
}

function popoverReady(ownerId, { pinned = false } = {}) {
  return `(() => {
    const pop = document.querySelector('#node-popover:not([hidden])');
    return pop && pop.dataset.itemId === ${JSON.stringify(ownerId)}
      && (!${pinned} || document.getElementById('pop-pin-tag')?.hidden === false)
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
  await waitForPageCondition(session, sessionId, `(() => {
    if (!matchMedia('(width: ${width}px) and (height: ${height}px)').matches) return false;
    const shell = document.querySelector('.diagram-shell[data-layout-mode="responsive"]');
    if (!shell) return true;
    // Media-query change handlers can run after CDP has applied the new size.
    const expected = Array.from(shell.querySelectorAll('.view-panel[data-layout-min-width]'))
      .reduce((selected, panel) => {
        const min = Number(panel.dataset.layoutMinWidth);
        return min <= ${width} && (!selected || min > Number(selected.dataset.layoutMinWidth))
          ? panel : selected;
      }, null);
    return expected?.classList.contains('is-active') === true;
  })()`, 1000);
}

async function dispatchMouseMove(session, sessionId, x, y) {
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
  }, sessionId);
}

async function dispatchMouseClick(session, sessionId, x, y) {
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
  }, sessionId);
  await session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  }, sessionId);
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  }, sessionId);
}

async function dispatchKey(session, sessionId, key, code, vk) {
  await session.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  }, sessionId);
  await session.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  }, sessionId);
}

const dispatchEscapeKey = (session, sessionId) => dispatchKey(session, sessionId, 'Escape', 'Escape', 27);
const dispatchTabKey = (session, sessionId) => dispatchKey(session, sessionId, 'Tab', 'Tab', 9);
const dispatchEnterKey = (session, sessionId) => dispatchKey(session, sessionId, 'Enter', 'Enter', 13);

function checkResponsiveFallbackCss(panels) {
  const base = 'html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel';
  const allPanels = base + '[data-layout-min-width]';
  const orderedRulesPresent = (rules, minWidth) => {
    const hide = rules.findIndex(r => r.selectorText === allPanels && r.style.display === 'none');
    const showSelector = base + '[data-layout-min-width="' + minWidth + '"]';
    return hide >= 0 && rules.some((r, i) => i > hide && r.selectorText === showSelector && r.style.display === 'block');
  };
  const rules = [...document.querySelectorAll('style')].flatMap(style => [...(style.sheet?.cssRules ?? [])]);
  return orderedRulesPresent(rules, 0) && panels.every(panel => {
    const bp = Number(panel.getAttribute('data-layout-min-width'));
    return bp === 0 || rules.some(rule => rule instanceof CSSMediaRule
      && rule.conditionText === '(min-width: ' + bp + 'px)'
      && orderedRulesPresent([...rule.cssRules], bp));
  });
}

const EXTRACT_OVERVIEW_EXPR = `(() => {
  const shell = document.querySelector('.diagram-shell');
  const metaEl = document.getElementById('sequence-meta');
  const idxEl = document.getElementById('diagram-source-index');
  const popEl = document.getElementById('node-popover');
  let meta = null;
  let metaParseError = null;
  if (metaEl) {
    try { meta = JSON.parse(metaEl.textContent || 'null'); } catch (e) { metaParseError = String(e); }
  }
  const panels = [...document.querySelectorAll('.view-panel')];
  const tabs = [...document.querySelectorAll('.tab-btn')];
  return {
    hasShell: Boolean(shell),
    diagramKind: shell?.getAttribute('data-diagram-kind') ?? null,
    geometryContract: shell?.getAttribute('data-geometry-contract') ?? null,
    diagramId: shell?.getAttribute('data-diagram-id') ?? null,
    layoutMode: shell?.getAttribute('data-layout-mode') ?? null,
    citationMode: shell?.getAttribute('data-citation-mode') ?? null,
    expectedViews: Number(shell?.getAttribute('data-expected-views') ?? '0'),
    hasMeta: Boolean(meta),
    metaParseError,
    meta,
    hasIndex: Boolean(idxEl),
    indexOpenByDefault: Boolean(idxEl?.open),
    hasPopover: Boolean(popEl),
    panelCount: panels.length,
    tabCount: tabs.length,
    hasResponsiveCssRule: (${checkResponsiveFallbackCss.toString()})(panels),
    hasNoJsHintCss: [...document.querySelectorAll('style')].some(s => /\\.stage-scroll-hint/.test(s.textContent || '')),
    panelDescriptors: panels.map((p, i) => ({
      index: i,
      id: p.id,
      viewId: p.getAttribute('data-view-panel'),
      minWidth: p.hasAttribute('data-layout-min-width') ? Number(p.getAttribute('data-layout-min-width')) : null,
      nextMinWidth: p.hasAttribute('data-layout-next-min-width') ? Number(p.getAttribute('data-layout-next-min-width')) : null,
    })),
  };
})()`;

const EXTRACT_PANEL_GEOM_EXPR = (panelIndex, isResponsive) => `(() => {
  const panels = [...document.querySelectorAll('.view-panel')];
  const panel = panels[${panelIndex}];
  if (!panel) return { error: 'missing-panel' };
  if (${isResponsive}) {
    const visible = panels.filter(p => p.getClientRects().length > 0 && getComputedStyle(p).visibility === 'visible');
    if (visible.length !== 1 || visible[0] !== panel) {
      return {
        error: 'expected sole visible panel "' + panel.id + '" at ' + innerWidth + 'px; visible: '
          + JSON.stringify(visible.map(p => p.id)),
        check: 'responsive-breakpoint-switch',
      };
    }
  }
  const svg = panel.querySelector('svg.arch-svg');
  if (!svg) return { error: 'missing-svg' };
  const vb = svg.viewBox?.baseVal;
  const viewBox = {
    x: vb?.x ?? 0,
    y: vb?.y ?? 0,
    w: vb?.width ?? 0,
    h: vb?.height ?? 0,
  };
  const stage = panel.querySelector('.svg-stage');
  const stageStyle = stage ? getComputedStyle(stage) : null;
  const svgRect = svg.getBoundingClientRect();
  const stageRect = stage ? stage.getBoundingClientRect() : null;

  const toBox = el => {
    if (!el || typeof el.getBBox !== 'function') return null;
    try {
      const b = el.getBBox();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    } catch { return null; }
  };

  const paintCtx = document.createElement('canvas').getContext('2d');
  const readPaintAlpha = (paint) => {
    const s = String(paint ?? '').trim();
    if (!s || s === 'none' || s === 'transparent') return 0;
    if (/^url\\(/i.test(s) || !paintCtx) return 1;
    paintCtx.clearRect(0, 0, 1, 1);
    paintCtx.fillStyle = 'rgba(0, 0, 0, 0)';
    paintCtx.fillStyle = s;
    paintCtx.fillRect(0, 0, 1, 1);
    return paintCtx.getImageData(0, 0, 1, 1).data[3] / 255;
  };

  const markers = {};
  for (const m of svg.querySelectorAll('defs marker[id]')) {
    const mVb = m.viewBox?.baseVal;
    const mCs = getComputedStyle(m);
    markers[m.id] = {
      id: m.id,
      refX: Number(m.getAttribute('refX') ?? '0'),
      refY: Number(m.getAttribute('refY') ?? '0'),
      viewBoxW: mVb?.width || 10,
      viewBoxH: mVb?.height || 10,
      markerWidth: Number(m.getAttribute('markerWidth') ?? '6.5'),
      markerHeight: Number(m.getAttribute('markerHeight') ?? '6.5'),
      markerUnits: m.getAttribute('markerUnits') || 'strokeWidth',
      markerOpacity: parseFloat(mCs?.opacity ?? '1'),
      markerDisplay: mCs?.display ?? 'inline',
      markerVisibility: mCs?.visibility ?? 'visible',
      shapes: [...m.querySelectorAll('path, polygon, polyline')].map(sh => {
        const cs = getComputedStyle(sh);
        const totalLen = typeof sh.getTotalLength === 'function' ? sh.getTotalLength() : null;
        return {
          tag: sh.tagName.toLowerCase(),
          d: sh.getAttribute('d') ?? null,
          points: sh.getAttribute('points') ?? null,
          totalLen: Number.isFinite(totalLen) ? totalLen : null,
          bbox: toBox(sh),
          fill: cs?.fill ?? null,
          fillAlpha: readPaintAlpha(cs?.fill),
          fillOpacity: Number.isFinite(parseFloat(cs?.fillOpacity)) ? parseFloat(cs.fillOpacity) : 1,
          stroke: cs?.stroke ?? null,
          strokeAlpha: readPaintAlpha(cs?.stroke),
          strokeOpacity: Number.isFinite(parseFloat(cs?.strokeOpacity)) ? parseFloat(cs.strokeOpacity) : 1,
          strokeWidth: cs ? (parseFloat(cs.strokeWidth) || 0) : 0,
          opacity: parseFloat(cs?.opacity ?? '1'),
          display: cs?.display ?? 'inline',
          visibility: cs?.visibility ?? 'visible',
        };
      }),
    };
  }

  const participants = [...svg.querySelectorAll('g.part-node')].map(g => {
    const bg = g.querySelector('rect.part-bg');
    const titleEl = g.querySelector('.part-title');
    const subEl = g.querySelector('.part-sub');
    const pillEl = g.querySelector('rect.part-kind-pill');
    const pillTxtEl = g.querySelector('.part-kind-txt');
    const rect = toBox(bg);
    return {
      id: g.getAttribute('data-participant-id') ?? '',
      itemId: g.getAttribute('data-item-id') ?? null,
      kind: g.getAttribute('data-participant-kind') ?? '',
      x: rect?.x ?? 0,
      y: rect?.y ?? 0,
      w: rect?.w ?? 0,
      h: rect?.h ?? 0,
      rect,
      titleRect: toBox(titleEl),
      subRect: toBox(subEl),
      pillRect: toBox(pillEl),
      pillTextRect: toBox(pillTxtEl),
    };
  });

  const mirrors = [...svg.querySelectorAll('g.part-mirror')].map(g => {
    const bg = g.querySelector('rect.mirror-bg');
    const txt = g.querySelector('.mirror-title');
    const rect = toBox(bg);
    return {
      participantId: g.getAttribute('data-participant-id') ?? '',
      x: rect?.x ?? 0,
      y: rect?.y ?? 0,
      w: rect?.w ?? 0,
      h: rect?.h ?? 0,
      rect,
      titleRect: toBox(txt),
    };
  });

  const lifelines = [...svg.querySelectorAll('g.lifeline-group')].map(g => {
    const line = g.querySelector('line.lifeline');
    const dmark = g.querySelector('path.destroy-mark');
    const dmBox = toBox(dmark);
    return {
      participantId: g.getAttribute('data-participant-id') ?? '',
      x: Number(line?.getAttribute('x1') ?? '0'),
      x2: Number(line?.getAttribute('x2') ?? '0'),
      y1: Number(line?.getAttribute('y1') ?? '0'),
      y2: Number(line?.getAttribute('y2') ?? '0'),
      hasDestroyDom: Boolean(dmark),
      destroyMark: dmBox ? { x: dmBox.x + dmBox.w / 2, y: dmBox.y + dmBox.h / 2, box: dmBox } : null,
    };
  });

  const activations = [...svg.querySelectorAll('rect.activation')].map(r => {
    const b = toBox(r);
    return {
      id: r.getAttribute('data-activation-id') ?? '',
      participantId: r.getAttribute('data-participant-id') ?? '',
      level: Number(r.getAttribute('data-level') ?? '0'),
      startStep: Number(r.getAttribute('data-start-step') ?? '0'),
      endStep: Number(r.getAttribute('data-end-step') ?? '0'),
      x: b?.x ?? 0,
      y: b?.y ?? 0,
      w: b?.w ?? 0,
      h: b?.h ?? 0,
    };
  });

  const fragments = [...svg.querySelectorAll('g.fragment-group')].map(g => {
    const fid = g.getAttribute('data-frag-id') ?? '';
    const box = g.querySelector('rect.frag-box');
    const tagHost = (fid ? svg.querySelector('.layer-frag-tags [data-frag-id="' + fid + '"]') : null) || g;
    const tagBg = tagHost.querySelector('.frag-tag-bg');
    const tagTxt = tagHost.querySelector('.frag-tag-txt');
    const tagTrigger = tagHost.matches?.('.frag-tag-trigger') ? tagHost : tagHost.querySelector('.frag-tag-trigger');
    const dividers = [...g.querySelectorAll('line.frag-divider')].map(l => ({
      operandIdx: Number(l.getAttribute('data-operand-idx') ?? '0'),
      x1: Number(l.getAttribute('x1') ?? '0'),
      x2: Number(l.getAttribute('x2') ?? '0'),
      y: Number(l.getAttribute('y1') ?? '0'),
    }));
    return {
      id: fid,
      kind: g.getAttribute('data-frag-kind') ?? '',
      itemId: tagTrigger?.getAttribute('data-item-id') ?? null,
      rect: toBox(box),
      tagRect: toBox(tagBg),
      tagTextRect: toBox(tagTxt),
      dividers,
    };
  });

  const guards = [...svg.querySelectorAll('g.frag-guard-group')].map(g => {
    const pill = g.querySelector('rect.frag-guard-pill');
    const txt = g.querySelector('text.frag-guard-txt');
    return {
      fragId: g.getAttribute('data-frag-id') ?? '',
      operandIdx: Number(g.getAttribute('data-operand-idx') ?? '0'),
      rect: toBox(pill),
      textRect: toBox(txt),
      text: txt?.textContent?.trim() ?? '',
      rx: Number(pill?.getAttribute('rx') ?? '6'),
    };
  });

  const messages = [...svg.querySelectorAll('g.msg-group')].map(g => {
    const line = g.querySelector('path.msg-line');
    const cs = line ? getComputedStyle(line) : null;
    const dAttr = line?.getAttribute('d') ?? '';
    const totalLen = line && typeof line.getTotalLength === 'function' ? line.getTotalLength() : 0;
    const startPt = line && totalLen > 0 ? line.getPointAtLength(0) : null;
    const prevPt = line && totalLen > 0 ? line.getPointAtLength(Math.max(0, totalLen - 1.0)) : null;
    const endPt = line && totalLen > 0 ? line.getPointAtLength(totalLen) : null;
    const attrMarker = line?.getAttribute('marker-end') ?? null;
    const compMarker = cs?.markerEnd ?? 'none';
    const markerMatch = /url\\(["']?#([^"')]+)["']?\\)/.exec(attrMarker || compMarker || '');
    return {
      id: g.getAttribute('data-msg-id') ?? '',
      kind: g.getAttribute('data-msg-kind') ?? '',
      from: g.getAttribute('data-from') ?? '',
      to: g.getAttribute('data-to') ?? '',
      certainty: g.getAttribute('data-certainty') ?? 'verified',
      dAttr,
      totalLen,
      startPt: startPt ? [startPt.x, startPt.y] : null,
      prevPt: prevPt ? [prevPt.x, prevPt.y] : null,
      endPt: endPt ? [endPt.x, endPt.y] : null,
      strokeWidth: cs ? (parseFloat(cs.strokeWidth) || 0) : 0,
      stroke: cs?.stroke ?? null,
      strokeAlpha: readPaintAlpha(cs?.stroke),
      strokeOpacity: Number.isFinite(parseFloat(cs?.strokeOpacity)) ? parseFloat(cs.strokeOpacity) : 1,
      lineOpacity: Number.isFinite(parseFloat(cs?.opacity)) ? parseFloat(cs.opacity) : 1,
      lineDisplay: cs?.display ?? 'inline',
      lineVisibility: cs?.visibility ?? 'visible',
      markerEndAttr: attrMarker,
      markerEndComputed: compMarker,
      markerId: markerMatch ? markerMatch[1] : null,
      hasParticle: Boolean(g.querySelector('.msg-particle')),
      hasAnimateMotion: Boolean(g.querySelector('.msg-particle animateMotion')),
      animationName: cs?.animationName ?? 'none',
      animationPlayState: cs?.animationPlayState ?? 'none',
      strokeDasharray: cs?.strokeDasharray ?? 'none',
    };
  });

  const labels = [...svg.querySelectorAll('g.msg-label-group')].map(g => {
    const cushion = g.querySelector('rect.msg-hit-cushion');
    const badge = g.querySelector('circle.msg-seq-badge');
    const seqTxt = g.querySelector('text.msg-seq-num');
    const lblTxt = g.querySelector('text.msg-label-txt');
    return {
      msgId: g.getAttribute('data-msg-id') ?? '',
      itemId: g.getAttribute('data-item-id') ?? null,
      isInteractive: g.classList.contains('msg-label-trigger'),
      rect: toBox(cushion),
      badgeRect: toBox(badge),
      seqTextRect: toBox(seqTxt),
      labelTextRect: toBox(lblTxt),
      seqText: seqTxt?.textContent?.trim() ?? '',
      text: lblTxt?.textContent?.trim() ?? '',
      rx: Number(cushion?.getAttribute('rx') ?? '8'),
    };
  });

  const triggers = [...panel.querySelectorAll('[data-item-id]')].map(el => ({
    itemId: el.getAttribute('data-item-id'),
    className: el.getAttribute('class') || '',
  }));

  return {
    viewId: svg.getAttribute('data-view-id') ?? panel.getAttribute('data-view-panel') ?? '',
    expectedMessagesAttr: Number(svg.getAttribute('data-expected-messages') ?? '0'),
    minReadableWidth: Number(svg.getAttribute('data-min-readable-width') ?? '0'),
    isVisible: getComputedStyle(panel).display !== 'none',
    viewBox,
    svgRect: { w: svgRect.width, h: svgRect.height },
    stageMetrics: stageRect ? { clientW: stage.clientWidth, scrollW: stage.scrollWidth, overflowX: stageStyle?.overflowX } : null,
    markers,
    participants,
    mirrors,
    lifelines,
    activations,
    fragments,
    guards,
    messages,
    labels,
    triggers,
  };
})()`;

const EXTRACT_MOTION_SAMPLE_EXPR = panelIndex => `(() => {
  const panels = [...document.querySelectorAll('.view-panel')];
  const panel = panels[${panelIndex}];
  const svg = panel?.querySelector('svg.arch-svg');
  if (!svg) return { error: 'missing-svg' };
  const toggleBtn = document.getElementById('toggle-motion');
  const pausedBySvg = typeof svg.animationsPaused === 'function' ? svg.animationsPaused() : null;
  const groups = [...svg.querySelectorAll('g.msg-group')].map(g => {
    const line = g.querySelector('path.msg-line');
    const cs = line ? getComputedStyle(line) : null;
    const particle = g.querySelector('.msg-particle');
    const pr = particle ? particle.getBoundingClientRect() : null;
    return {
      id: g.getAttribute('data-msg-id') ?? '',
      kind: g.getAttribute('data-msg-kind') ?? '',
      certainty: g.getAttribute('data-certainty') ?? 'verified',
      strokeDashoffset: cs ? (parseFloat(cs.strokeDashoffset) || 0) : 0,
      strokeDasharray: cs?.strokeDasharray ?? 'none',
      animationName: cs?.animationName ?? 'none',
      animationPlayState: cs?.animationPlayState ?? 'none',
      particleRect: pr ? { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 } : null,
    };
  });
  return {
    pressed: toggleBtn?.getAttribute('aria-pressed') ?? null,
    pausedBySvg,
    groups,
  };
})()`;

const EXTRACT_INDEX_EXPR = `(() => {
  const articles = [...document.querySelectorAll('#diagram-source-index article.idx-item[data-item-id]')];
  return articles.map(art => {
    const anchors = [...art.querySelectorAll('a.cite, a.ref-link')];
    const links = anchors.map(a => ({
      kind: a.classList.contains('cite') ? 'cite' : 'ref',
      href: a.getAttribute('href') || '',
      label: (a.textContent || '').trim(),
    }));
    return {
      itemId: art.getAttribute('data-item-id'),
      isMessage: art.hasAttribute('data-msg-id'),
      hasPartAttr: art.hasAttribute('data-participant-id'),
      hasFragAttr: art.hasAttribute('data-frag-id'),
      rawCertainty: art.getAttribute('data-certainty'),
      certainty: art.getAttribute('data-certainty') || 'verified',
      links,
      citeCount: links.filter(l => l.kind === 'cite').length,
    };
  });
})()`;

function sameLinks(a, b) {
  const sa = [...(a ?? [])];
  const sb = [...(b ?? [])];
  if (sa.length !== sb.length) return false;
  return sa.every((va, i) => {
    const vb = sb[i];
    if (typeof va === 'string' && typeof vb === 'string') return va === vb;
    if (!va || !vb || typeof va !== 'object' || typeof vb !== 'object') return false;
    return va.kind === vb.kind && va.href === vb.href && va.label === vb.label;
  });
}

function validateExtractedPanel(raw, panelMeta, viewBoxMarginViolations) {
  const viewId = raw.viewId || panelMeta?.viewId || 'unknown';
  const markerLookup = {};
  for (const [id, rm] of Object.entries(raw.markers ?? {})) {
    markerLookup[id] = extractMarkerGeometry(rm);
  }

  const metaPartMap = new Map((panelMeta?.participants ?? []).map(p => [p.id, p]));
  const metaMsgMap = new Map((panelMeta?.messages ?? []).map(m => [m.id, m]));
  const metaFragMap = new Map((panelMeta?.fragments ?? []).map(f => [f.id, f]));

  const lifelines = raw.lifelines.map(ll => {
    const mp = metaPartMap.get(ll.participantId);
    return {
      ...ll,
      hasDestroy: Boolean(mp?.hasDestroy || ll.hasDestroyDom),
    };
  });

  const fragments = raw.fragments.map(f => {
    const mf = metaFragMap.get(f.id);
    return {
      ...f,
      memberMsgIds: mf?.memberMsgIds ?? [],
      childFragIds: mf?.childFragIds ?? [],
      allDescendantIds: mf?.allDescendantIds ?? mf?.childFragIds ?? [],
      relatedParticipantIds: mf?.relatedParticipantIds ?? [],
    };
  });

  const domPartMap = new Map(raw.participants.map(p => [p.id, p]));
  const domLifeMap = new Map(lifelines.map(l => [l.participantId, l]));

  const buildDomTargetRange = (pid, step, isCreateTarget, otherPid, isStart, kind) => {
    if (isCreateTarget) {
      const pr = domPartMap.get(pid)?.rect;
      if (!pr) return null;
      const pidX = domLifeMap.get(pid)?.x ?? (pr.x + pr.w / 2);
      const otherX = domLifeMap.get(otherPid)?.x ?? 0;
      const goingRight = pidX > otherX;
      return {
        isHeaderTarget: true,
        side: goingRight ? 'left' : 'right',
        headerRect: pr,
      };
    }
    const activeBars = raw.activations.filter(
      a => a.participantId === pid && a.startStep <= step && a.endStep >= step,
    );
    const topBar = activeBars.length > 0
      ? activeBars.reduce((best, a) => (a.level >= best.level ? a : best), activeBars[0])
      : null;
    if (topBar) {
      if (kind === 'self') {
        return { x: topBar.x + topBar.w, yMin: topBar.y, yMax: topBar.y + topBar.h };
      }
      const pidX = domLifeMap.get(pid)?.x ?? (topBar.x + topBar.w / 2);
      const otherX = domLifeMap.get(otherPid)?.x ?? pidX;
      const otherRight = otherX > pidX;
      const edgeX = isStart
        ? (otherRight ? topBar.x + topBar.w : topBar.x)
        : (otherRight ? topBar.x + topBar.w : topBar.x);
      return { x: edgeX, yMin: topBar.y, yMax: topBar.y + topBar.h };
    }
    const ll = domLifeMap.get(pid);
    if (!ll) return null;
    return { x: ll.x, yMin: ll.y1, yMax: ll.y2 };
  };

  const messages = raw.messages.map(m => {
    const mm = metaMsgMap.get(m.id);
    const step = mm?.step ?? 0;
    let pts = parsePathVertices(m.dAttr);
    if (pts.length < 2 && m.startPt && m.endPt) {
      pts = [m.startPt, m.endPt];
    }
    const pEnd = m.endPt ?? pts[pts.length - 1];
    const pPrev = m.prevPt ?? pts[Math.max(0, pts.length - 2)];
    const tangentDir = pEnd && pPrev ? [pEnd[0] - pPrev[0], pEnd[1] - pPrev[1]] : [1, 0];
    const markerMeta = m.markerId ? markerLookup[m.markerId] : null;
    const hasArrow = m.certainty !== 'unverified';
    const arrowTip = (hasArrow && markerMeta && pEnd)
      ? computeMarkerArrowTip(pEnd, tangentDir, markerMeta, m.strokeWidth)
      : null;
    const arrowEnvelope = (hasArrow && markerMeta && pEnd)
      ? computeMarkerArrowEnvelope(pEnd, tangentDir, markerMeta, m.strokeWidth)
      : null;

    const expectedStartRange = buildDomTargetRange(m.from, step, false, m.to, true, m.kind);
    const expectedEndRange = buildDomTargetRange(m.to, step, m.kind === 'create', m.from, false, m.kind);

    return {
      ...m,
      step,
      hasArrow,
      pts,
      arrowTip,
      arrowEnvelope,
      expectedStartRange,
      expectedEndRange,
      rightNeighborEdgeX: mm?.rightNeighborEdgeX ?? null,
    };
  });

  const geom = {
    participants: raw.participants,
    mirrors: raw.mirrors,
    lifelines,
    activations: raw.activations,
    messages,
    labels: raw.labels,
    guards: raw.guards,
    fragments,
  };

  const violations = checkSequenceLayoutGeometry(viewId, geom);

  if (panelMeta && raw.messages.length !== panelMeta.expectedMessages) {
    violations.push({
      viewId,
      check: 'completeness',
      detail: `expected ${panelMeta.expectedMessages} messages in DOM, found ${raw.messages.length}`,
    });
  }
  if (raw.expectedMessagesAttr !== raw.messages.length) {
    violations.push({
      viewId,
      check: 'completeness',
      detail: `svg[data-expected-messages]=${raw.expectedMessagesAttr} mismatches rendered count ${raw.messages.length}`,
    });
  }
  if (panelMeta && raw.activations.length !== (panelMeta.activations?.length ?? 0)) {
    violations.push({
      viewId,
      check: 'completeness',
      detail: `expected ${panelMeta.activations?.length ?? 0} activations in DOM, found ${raw.activations.length}`,
    });
  }
  if (panelMeta && raw.fragments.length !== panelMeta.expectedFragments) {
    violations.push({
      viewId,
      check: 'completeness',
      detail: `expected ${panelMeta.expectedFragments} fragments in DOM, found ${raw.fragments.length}`,
    });
  }

  for (const p of raw.participants) {
    const mp = metaPartMap.get(p.id);
    const ll = lifelines.find(l => l.participantId === p.id);
    if (mp?.hasDestroy && !ll?.hasDestroyDom) {
      violations.push({
        viewId,
        check: 'lifeline-alignment',
        detail: `destroyed participant "${p.id}" missing path.destroy-mark in DOM`,
      });
    }
    if (p.rect && p.titleRect && !checkBoxContainment(p.rect, p.titleRect, 1.5)) {
      violations.push({ viewId, check: 'text-overflow', detail: `participant "${p.id}" title overflows header box` });
    }
    if (p.rect && p.subRect && !checkBoxContainment(p.rect, p.subRect, 1.5)) {
      violations.push({ viewId, check: 'text-overflow', detail: `participant "${p.id}" subtitle overflows header box` });
    }
    if (p.pillRect && p.pillTextRect && !checkBoxContainment(p.pillRect, p.pillTextRect, 1.0)) {
      violations.push({ viewId, check: 'pill-text-overflow', detail: `participant "${p.id}" kind pill text overflows pill` });
    }
  }

  for (const mir of raw.mirrors) {
    if (mir.rect && mir.titleRect && !checkBoxContainment(mir.rect, mir.titleRect, 1.5)) {
      violations.push({ viewId, check: 'text-overflow', detail: `mirror "${mir.participantId}" title overflows box` });
    }
  }

  for (const f of raw.fragments) {
    if (f.tagRect && f.tagTextRect && !checkBoxContainment(f.tagRect, f.tagTextRect, 1.5)) {
      violations.push({ viewId, check: 'pill-text-overflow', detail: `fragment "${f.id}" tag text overflows pentagon` });
    }
  }

  for (const g of raw.guards) {
    if (g.rect && g.textRect && !checkBoxContainment(g.rect, g.textRect, 1.2)) {
      violations.push({ viewId, check: 'pill-text-overflow', detail: `guard "${g.text}" overflows pill` });
    }
  }

  for (const lbl of raw.labels) {
    if (lbl.rect && lbl.labelTextRect && !checkBoxContainment(lbl.rect, lbl.labelTextRect, 1.5)) {
      violations.push({ viewId, check: 'text-overflow', detail: `message "${lbl.msgId}" label overflows hit cushion` });
    }
    if (lbl.rect && lbl.badgeRect && !checkBoxContainment(lbl.rect, lbl.badgeRect, 1.0)) {
      violations.push({ viewId, check: 'pill-text-overflow', detail: `message "${lbl.msgId}" seq badge overflows hit cushion` });
    }
    if (lbl.badgeRect && lbl.seqTextRect && !checkBoxContainment(lbl.badgeRect, lbl.seqTextRect, 1.0)) {
      violations.push({ viewId, check: 'pill-text-overflow', detail: `message "${lbl.msgId}" seq number "${lbl.seqText}" overflows badge` });
    }
  }

  // Pairwise header / mirror overlaps
  for (let i = 0; i < raw.participants.length; i += 1) {
    for (let j = i + 1; j < raw.participants.length; j += 1) {
      const a = raw.participants[i].rect;
      const b = raw.participants[j].rect;
      if (a && b && rectToRectDist(a, b) < 2) {
        violations.push({
          viewId,
          check: 'node-overlap',
          detail: `participant headers "${raw.participants[i].id}" and "${raw.participants[j].id}" overlap`,
        });
      }
    }
  }

  // Canvas bounds against svg viewBox
  const vb = raw.viewBox;
  const vbRect = { x: vb.x, y: vb.y, w: vb.w, h: vb.h };
  const inBounds = r => isFiniteRect(r) && r.x >= vbRect.x - 0.5 && r.y >= vbRect.y - 0.5 && r.x + r.w <= vbRect.x + vbRect.w + 0.5 && r.y + r.h <= vbRect.y + vbRect.h + 0.5;
  for (const p of raw.participants) {
    if (p.rect && !inBounds(p.rect)) viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `participant "${p.id}" header outside viewBox` });
  }
  for (const mir of raw.mirrors) {
    if (mir.rect && !inBounds(mir.rect)) viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `mirror "${mir.participantId}" outside viewBox` });
  }
  for (const f of raw.fragments) {
    if (f.rect && !inBounds(f.rect)) viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `fragment "${f.id}" outside viewBox` });
  }
  for (const lbl of raw.labels) {
    if (lbl.rect && !inBounds(lbl.rect)) viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `label "${lbl.msgId}" outside viewBox` });
  }
  for (const m of messages) {
    for (const [px, py] of m.pts) {
      if (px < vbRect.x - 0.5 || px > vbRect.x + vbRect.w + 0.5 || py < vbRect.y - 0.5 || py > vbRect.y + vbRect.h + 0.5) {
        viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `message "${m.id}" path point (${px.toFixed(1)}, ${py.toFixed(1)}) outside viewBox` });
        break;
      }
    }
    if (m.arrowEnvelope && !inBounds(m.arrowEnvelope)) {
      viewBoxMarginViolations.push({ viewId, check: 'canvas-bounds', detail: `message "${m.id}" arrowhead envelope outside viewBox` });
    }
  }

  return violations;
}

function isVisiblePaint(paint, alpha = 1) {
  if (typeof alpha === 'number' && alpha <= 0) return false;
  if (!paint || paint === 'none' || paint === 'transparent') return false;
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)$/i.exec(String(paint).trim());
  if (rgba && Number(rgba[1]) <= 0) return false;
  return true;
}

function isVisibleStroke(obj) {
  return (obj?.strokeWidth ?? 0) > 0
    && isVisiblePaint(obj?.stroke, obj?.strokeAlpha ?? 1)
    && (obj?.strokeOpacity ?? 1) > 0
    && (obj?.lineOpacity ?? 1) > 0
    && obj?.lineDisplay !== 'none'
    && obj?.lineVisibility !== 'hidden';
}

function parseDashNumbers(dash) {
  const s = String(dash ?? '').trim();
  if (!s || s === 'none') return [];
  const parts = s.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const nums = [];
  for (const part of parts) {
    const m = /^(-?\d*\.?\d+(?:e[+-]?\d+)?)(px)?$/i.exec(part);
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) return null;
    nums.push(val);
  }
  return nums;
}

function matchesDashPattern(dash, expected, tol = 0.25) {
  const nums = parseDashNumbers(dash);
  if (!Array.isArray(nums) || nums.length !== expected.length) return false;
  return expected.every((v, idx) => Math.abs(nums[idx] - v) <= tol);
}

function checkMotionAndUnverified(rawPanel, s1, s2, p1, p2, r1, r2, viewId) {
  const violations = [];
  const markerLookup = {};
  for (const [id, rm] of Object.entries(rawPanel.markers ?? {})) {
    markerLookup[id] = extractMarkerGeometry(rm);
  }

  // 1. Structural unverified-contract + animation + line-dash/dot + marker-fill parity
  const labelMap = new Map(rawPanel.labels.map(l => [l.msgId, l]));
  for (const m of rawPanel.messages) {
    const lbl = labelMap.get(m.id);
    if (m.certainty === 'unverified') {
      if (m.markerEndAttr || (m.markerEndComputed && m.markerEndComputed !== 'none')) {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" must not have marker-end` });
      }
      if (m.hasParticle || m.hasAnimateMotion) {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" must not render animated particle` });
      }
      if (m.animationName && m.animationName !== 'none') {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" must have animationName='none', got '${m.animationName}'` });
      }
      if (!matchesDashPattern(m.strokeDasharray, [2, 5])) {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" must keep dotted stroke-dasharray (2 5), got '${m.strokeDasharray}'` });
      }
      if (!isVisibleStroke(m)) {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" must have visible dotted stroke (stroke=${m.stroke}, alpha=${m.strokeAlpha}, strokeOpacity=${m.strokeOpacity}, strokeWidth=${m.strokeWidth})` });
      }
      if (!lbl || !lbl.text.startsWith('未证实 ·')) {
        violations.push({ viewId, check: 'unverified-contract', detail: `unverified message "${m.id}" label must begin with "未证实 ·"` });
      }
    } else {
      if (!m.markerEndAttr || !m.markerEndComputed || m.markerEndComputed === 'none') {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" missing marker-end arrowhead` });
      }
      const mk = m.markerId ? markerLookup[m.markerId] : null;
      if (!mk || !mk.shapeStyles?.length) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" missing valid visible marker "${m.markerId}"` });
      }
      if (!m.hasParticle || !m.hasAnimateMotion) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" missing .msg-particle animateMotion` });
      }
      if (m.kind === 'async' || m.kind === 'reply') {
        const expectedDash = m.kind === 'async' ? [6, 4] : [5, 3];
        if (!matchesDashPattern(m.strokeDasharray, expectedDash)) {
          violations.push({
            viewId,
            check: 'animation-parity',
            detail: `verified "${m.kind}" message "${m.id}" expected dashed stroke-dasharray (${expectedDash.join(' ')}), got '${m.strokeDasharray}'`,
          });
        }
        if (mk?.shapeStyles?.some(sh => (isVisiblePaint(sh.fill, sh.fillAlpha) && sh.fillOpacity > 0) || !isVisiblePaint(sh.stroke, sh.strokeAlpha) || !(sh.strokeOpacity > 0) || !(sh.strokeWidth > 0))) {
          violations.push({
            viewId,
            check: 'animation-parity',
            detail: `verified "${m.kind}" message "${m.id}" open marker "${m.markerId}" must have transparent/none fill and visible opaque stroke`,
          });
        }
        if (!String(m.animationName).includes('seqFlow') || m.animationPlayState !== 'running') {
          violations.push({
            viewId,
            check: 'animation-parity',
            detail: `verified dashed "${m.kind}" message "${m.id}" expected running seqFlow animation (got name=${m.animationName}, state=${m.animationPlayState})`,
          });
        }
      } else {
        const dashNums = parseDashNumbers(m.strokeDasharray);
        if (dashNums === null || dashNums.length > 0) {
          violations.push({
            viewId,
            check: 'animation-parity',
            detail: `verified solid "${m.kind}" message "${m.id}" must have stroke-dasharray='none', got '${m.strokeDasharray}'`,
          });
        }
        if (mk?.shapeStyles?.some(sh => !isVisiblePaint(sh.fill, sh.fillAlpha) || !(sh.fillOpacity > 0) || !sh.hasFillArea)) {
          violations.push({
            viewId,
            check: 'animation-parity',
            detail: `verified "${m.kind}" message "${m.id}" solid marker "${m.markerId}" must have opaque non-empty fill area`,
          });
        }
      }
    }
  }

  // 2. Real Chromium time-sampled motion checks: running -> paused -> resumed
  if (!s1 || !s2 || !p1 || !p2 || !r1 || !r2) {
    violations.push({ viewId, check: 'animation-parity', detail: 'missing motion sampling data' });
    return violations;
  }

  if (s1.pausedBySvg !== false || s2.pausedBySvg !== false) {
    violations.push({ viewId, check: 'animation-parity', detail: 'expected svg.animationsPaused() === false while running initially' });
  }
  if (p1.pressed !== 'true' || p1.pausedBySvg !== true || p2.pausedBySvg !== true) {
    violations.push({ viewId, check: 'animation-parity', detail: 'clicking #toggle-motion failed to pause svg animations' });
  }
  if (r1.pressed !== 'false' || r1.pausedBySvg !== false || r2.pausedBySvg !== false) {
    violations.push({ viewId, check: 'animation-parity', detail: 'clicking #toggle-motion second time failed to resume svg animations' });
  }

  const toMap = s => new Map((s.groups ?? []).map(g => [g.id, g]));
  const mS1 = toMap(s1);
  const mS2 = toMap(s2);
  const mP1 = toMap(p1);
  const mP2 = toMap(p2);
  const mR1 = toMap(r1);
  const mR2 = toMap(r2);

  for (const m of rawPanel.messages) {
    if (m.certainty === 'unverified') continue;
    const gs1 = mS1.get(m.id);
    const gs2 = mS2.get(m.id);
    const gp1 = mP1.get(m.id);
    const gp2 = mP2.get(m.id);
    const gr1 = mR1.get(m.id);
    const gr2 = mR2.get(m.id);
    if (!gs1?.particleRect || !gs2?.particleRect) {
      violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" particle missing bounding box` });
    } else {
      const dRun = Math.hypot(gs2.particleRect.x - gs1.particleRect.x, gs2.particleRect.y - gs1.particleRect.y);
      const dPause = (gp1?.particleRect && gp2?.particleRect)
        ? Math.hypot(gp2.particleRect.x - gp1.particleRect.x, gp2.particleRect.y - gp1.particleRect.y)
        : Infinity;
      const dResume = (gr1?.particleRect && gr2?.particleRect)
        ? Math.hypot(gr2.particleRect.x - gr1.particleRect.x, gr2.particleRect.y - gr1.particleRect.y)
        : 0;
      if (!(dRun > 0.05)) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" particle showed zero displacement (${dRun.toFixed(3)}px) when running` });
      }
      if (dPause > 1e-6) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" particle still moved (${dPause.toFixed(3)}px) when paused` });
      }
      if (!(dResume > 0.05)) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified message "${m.id}" particle failed to resume (${dResume.toFixed(3)}px)` });
      }
    }

    if (m.kind === 'async' || m.kind === 'reply') {
      const dashRun = Math.abs((gs2?.strokeDashoffset ?? 0) - (gs1?.strokeDashoffset ?? 0));
      const dashPause = Math.abs((gp2?.strokeDashoffset ?? 0) - (gp1?.strokeDashoffset ?? 0));
      const dashResume = Math.abs((gr2?.strokeDashoffset ?? 0) - (gr1?.strokeDashoffset ?? 0));
      if (!(dashRun > 0.05)) {
        violations.push({ viewId, check: 'animation-parity', detail: `verified dashed "${m.kind}" message "${m.id}" strokeDashoffset did not advance (${dashRun.toFixed(3)}) when running` });
      }
      if (dashPause > 1e-6 || gp1?.animationPlayState !== 'paused') {
        violations.push({ viewId, check: 'animation-parity', detail: `verified dashed "${m.kind}" message "${m.id}" did not pause cleanly (delta=${dashPause.toFixed(3)}, state=${gp1?.animationPlayState})` });
      }
      if (!(dashResume > 0.05) || gr1?.animationPlayState !== 'running') {
        violations.push({ viewId, check: 'animation-parity', detail: `verified dashed "${m.kind}" message "${m.id}" did not resume strokeDashoffset (${dashResume.toFixed(3)}, state=${gr1?.animationPlayState})` });
      }
    }
  }

  return violations;
}

async function runEmbeddedHostChecks(diagramPath, diagramId, host, browserPath) {
  const hostDir = mkdtempSync(join(tmpdir(), 'live-diagram-rpr-host-'));
  const hostHtmlPath = join(hostDir, 'host.html');
  const diagUrl = pathToFileURL(resolve(diagramPath)).href;
  const hostHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"/><style>body{margin:0}#wrap{width:960px}#seq-frame{width:100%;height:600px;border:0;display:block}#rogue{width:120px;height:40px}</style></head>
<body>
  <script>
    window.__validEvents = [];
    window.__rejectedWrongSrc = 0;
    window.__rejectedWrongId = 0;
    window.__appliedHeight = null;
    window.__expectedDiagramId = ${JSON.stringify(diagramId)};
    window.addEventListener('message', (ev) => {
      const frame = document.getElementById('seq-frame');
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
      if (d.type === 'rpr-diagram-resize' && Number.isFinite(d.height) && d.height > 0) {
        window.__appliedHeight = d.height;
      }
      window.__validEvents.push({
        type: d.type,
        diagramId: d.diagramId,
        height: d.height ?? null,
        ts: performance.now(),
      });
    });
  </script>
  <div id="wrap">
    <iframe id="seq-frame" src="${diagUrl}"></iframe>
  </div>
  <iframe id="rogue" srcdoc="<!doctype html><script>/* sibling frame */</script>"></iframe>
</body>
</html>`;
  writeFileSync(hostHtmlPath, hostHtml, 'utf8');

  try {
    return await evalInBrowser(hostHtmlPath, null, {
      host, browserPath,
      viewport: { width: 1200, height: 1000 },
      run: async (session, sessionId) => {
        const errors = [];
        // Wait for valid rpr-diagram-ready + initial resize (strictly filtered by source & diagramId)
        await waitForPageCondition(session, sessionId, `window.__validEvents.some(e => e.type === 'rpr-diagram-ready')
          && window.__validEvents.some(e => e.type === 'rpr-diagram-resize')`, 1800);
        const events = await session.eval('window.__validEvents', sessionId);
        const readyEv = events.find(e => e.type === 'rpr-diagram-ready');
        if (!readyEv) {
          errors.push('missing valid rpr-diagram-ready from expected source & diagramId');
        }
        const firstResize = [...events].reverse().find(e => e.type === 'rpr-diagram-resize');
        if (!firstResize || !Number.isFinite(firstResize.height) || firstResize.height <= 80) {
          errors.push(`missing or invalid initial rpr-diagram-resize (got ${JSON.stringify(firstResize)})`);
        }

        // Verify host rejects wrong diagramId and wrong event.source while keeping __appliedHeight unchanged
        const hostRejectCheck = await session.eval(`(async () => {
          const frame = document.getElementById('seq-frame');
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

        // Verify valid parent postMessage rpr-theme-change & rpr-view-change + reject non-parent source
        const parentCmdResult = await session.eval(`(async () => {
          const frame = document.getElementById('seq-frame');
          frame.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'dark' }, '*');
          await (${pollPageCondition})(() => frame.contentDocument?.documentElement?.dataset.theme === 'dark', 1000);
          const themeFromParent = frame.contentDocument.documentElement.getAttribute('data-theme');

          frame.contentWindow.eval("window.postMessage({ type: 'rpr-theme-change', theme: 'light' }, '*')");
          await new Promise(r => setTimeout(r, 60));
          const themeAfterSelfSpoof = frame.contentDocument.documentElement.getAttribute('data-theme');

          frame.contentWindow.postMessage({ type: 'rpr-view-change', view: 'audit' }, '*');
          await (${pollPageCondition})(() => frame.contentDocument?.documentElement?.dataset.view === 'audit', 1000);
          const viewAfterAudit = frame.contentDocument.documentElement.getAttribute('data-view');

          frame.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'light' }, '*');
          frame.contentWindow.postMessage({ type: 'rpr-view-change', view: 'read' }, '*');
          await (${pollPageCondition})(() => frame.contentDocument?.documentElement?.dataset.theme === 'light' && frame.contentDocument?.documentElement?.dataset.view === 'read', 1000);
          return { themeFromParent, themeAfterSelfSpoof, viewAfterAudit };
        })()`, sessionId);

        if (parentCmdResult.themeFromParent !== 'dark') {
          errors.push(`rpr-theme-change from parent failed (got ${parentCmdResult.themeFromParent})`);
        }
        if (parentCmdResult.themeAfterSelfSpoof !== 'dark') {
          errors.push(`diagram failed to reject non-parent rpr-theme-change (flipped to ${parentCmdResult.themeAfterSelfSpoof})`);
        }
        if (parentCmdResult.viewAfterAudit !== 'audit') {
          errors.push(`rpr-view-change from parent failed (got ${parentCmdResult.viewAfterAudit})`);
        }

        // 960 (initial) -> 390 -> 960 shrink-back + separate <=2400px vs >2400px embedded branches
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
              const frame = document.getElementById('seq-frame');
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
            const frame = document.getElementById('seq-frame');
            const docEl = frame.contentDocument?.documentElement;
            const shell = frame.contentDocument?.querySelector('.diagram-shell');
            let shellH = null;
            if (docEl && shell) {
              const prevOv = docEl.style.overflow;
              docEl.style.overflow = 'hidden';
              shellH = Math.ceil(shell.getBoundingClientRect().height);
              docEl.style.overflow = prevOv;
            }
            return { frameW: Math.round(frame.getBoundingClientRect().width), h: null, shellH, freshReceipt: false };
          })()`, sessionId);
        };

        const r960a = await session.eval(`(() => {
          const frame = document.getElementById('seq-frame');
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
          return {
            frameW: Math.round(frame.getBoundingClientRect().width),
            h: ev?.height ?? null,
            shellH,
            freshReceipt: Boolean(ev && Number.isFinite(ev.height)),
          };
        })()`, sessionId);

        const r390 = await waitReceiptHost(`document.getElementById('wrap').style.width = '390px';`);
        const r960b = await waitReceiptHost(`document.getElementById('wrap').style.width = '960px';`);

        const verifyTallScrollHost = async () => {
          await flushCompositor();
          return await session.eval(`(async () => {
            const wrap = document.getElementById('wrap');
            const frame = document.getElementById('seq-frame');
            const docEl = frame.contentDocument.documentElement;
            const win = frame.contentWindow;
            const curGutter = Math.max(0, win.innerWidth - docEl.clientWidth);
            if (curGutter > 0) {
              wrap.style.width = (960 + curGutter) + 'px';
              await (${pollPageCondition})(() => win.innerWidth === 960 + curGutter && docEl.clientWidth > 0, 1500);
            } else if (docEl.scrollHeight <= win.innerHeight) {
              const prevOvY = docEl.style.overflowY;
              docEl.style.overflowY = 'scroll';
              const forcedGutter = Math.max(0, win.innerWidth - docEl.clientWidth);
              docEl.style.overflowY = prevOvY;
              if (forcedGutter > 0) {
                wrap.style.width = (960 + forcedGutter) + 'px';
                await (${pollPageCondition})(() => win.innerWidth === 960 + forcedGutter && docEl.clientWidth > 0, 1500);
              }
            }
            const tallMaxScroll = Math.max(0, docEl.scrollHeight - win.innerHeight);
            const tallHasVOverflow = docEl.scrollHeight > win.innerHeight;
            win.scrollTo(0, docEl.scrollHeight);
            const tallScrollY = win.scrollY;
            const minReqScroll = Math.min(10, Math.max(1, tallMaxScroll - 2));
            const tallScrolledDown = tallMaxScroll > 0 && tallScrollY >= minReqScroll;
            const tallAtBottom = (tallScrollY + win.innerHeight) >= docEl.scrollHeight - 4;
            const tallNoHOverflow = docEl.scrollWidth <= win.innerWidth + 1;
            wrap.style.width = '960px';
            return { tallMaxScroll, tallScrollY, tallHasVOverflow, tallScrolledDown, tallAtBottom, tallNoHOverflow };
          })()`, sessionId);
        };

        const actualNaturalH = r960b.shellH ?? r960a.shellH;
        const isNaturallyTall = Number.isFinite(actualNaturalH) && actualNaturalH > 2400;
        let resizeCheck;
        if (isNaturallyTall) {
          await session.eval(`(() => {
            const frame = document.getElementById('seq-frame');
            frame.style.height = Math.min(Number(${JSON.stringify(r960b.h ?? actualNaturalH)}) || 600, 2400) + 'px';
          })()`, sessionId);
          await waitForPageCondition(session, sessionId, `(() => {
            const frame = document.getElementById('seq-frame');
            const expected = Math.min(Number(${JSON.stringify(r960b.h ?? actualNaturalH)}) || 600, 2400);
            return Math.abs((frame?.contentWindow?.innerHeight ?? 0) - expected) <= 1;
          })()`, 1500);
          const tallMetrics = await verifyTallScrollHost();
          resizeCheck = { r960a, r390, r960b, actualNaturalH, isNaturallyTall, ...tallMetrics };
        } else {
          const measureUnderCap = async targetH => {
            await session.eval(`(() => {
              const frame = document.getElementById('seq-frame');
              frame.style.height = Math.min(Number(${JSON.stringify(targetH)}) || 600, 2400) + 'px';
            })()`, sessionId);
            await waitForPageCondition(session, sessionId, `(() => {
            const frame = document.getElementById('seq-frame');
            const expected = Math.min(Number(${JSON.stringify(targetH)}) || 600, 2400);
            return Math.abs((frame?.contentWindow?.innerHeight ?? 0) - expected) <= 1;
          })()`, 1500);
            return await session.eval(`(() => {
              const frame = document.getElementById('seq-frame');
              const docEl = frame.contentDocument.documentElement;
              const win = frame.contentWindow;
              return {
                noVScroll: docEl.scrollHeight <= win.innerHeight + 2,
                noHOverflow: docEl.scrollWidth <= win.innerWidth + 1,
                vGutter: win.innerWidth - docEl.clientWidth,
                frameH: Math.round(frame.getBoundingClientRect().height),
              };
            })()`, sessionId);
          };

          const underCap = await measureUnderCap(r960b.h ?? actualNaturalH);

          const rSpacerTall = await waitReceiptHost(`(() => {
            const frame = document.getElementById('seq-frame');
            const spacer = frame.contentDocument.createElement('div');
            spacer.id = '__rpr_host_spacer';
            spacer.style.height = '2500px';
            frame.contentDocument.querySelector('.diagram-shell').appendChild(spacer);
          })()`, 20);
          await session.eval(`(() => {
            const frame = document.getElementById('seq-frame');
            frame.style.height = Math.min(Number(${JSON.stringify(rSpacerTall.h)}) || 600, 2400) + 'px';
          })()`, sessionId);
          await waitForPageCondition(session, sessionId, `(() => {
            const frame = document.getElementById('seq-frame');
            const expected = Math.min(Number(${JSON.stringify(rSpacerTall.h)}) || 600, 2400);
            return Math.abs((frame?.contentWindow?.innerHeight ?? 0) - expected) <= 1;
          })()`, 1500);
          const spacerTallMetrics = await verifyTallScrollHost();

          const rRestored = await waitReceiptHost(`(() => {
            const frame = document.getElementById('seq-frame');
            frame.contentDocument.getElementById('__rpr_host_spacer')?.remove();
            frame.contentWindow.scrollTo(0, 0);
          })()`, 20);
          const restoredUnderCap = Number.isFinite(rRestored.h)
            ? await measureUnderCap(rRestored.h)
            : { noVScroll: false, noHOverflow: false, vGutter: 0, frameH: null };

          resizeCheck = {
            r960a, r390, r960b, actualNaturalH, isNaturallyTall,
            underCapNoVScroll: underCap.noVScroll,
            underCapNoHOverflow: underCap.noHOverflow,
            underCapVGutter: underCap.vGutter,
            rSpacerTall, ...spacerTallMetrics,
            rRestored,
            restoredFrameH: restoredUnderCap.frameH,
            restoredUnderCap,
          };
        }

        const heightParityOk = r => r && r.freshReceipt && Number.isFinite(r.h) && Number.isFinite(r.shellH) && Math.abs(r.h - r.shellH) <= 24;
        if (!heightParityOk(resizeCheck.r960a) || !heightParityOk(resizeCheck.r390) || !heightParityOk(resizeCheck.r960b)) {
          errors.push(`resize events missing fresh/accurate heights (${JSON.stringify({ r960a: resizeCheck.r960a, r390: resizeCheck.r390, r960b: resizeCheck.r960b })})`);
        } else {
          if (Math.abs(resizeCheck.r960a.frameW - 960) > 2 || Math.abs(resizeCheck.r390.frameW - 390) > 2 || Math.abs(resizeCheck.r960b.frameW - 960) > 2) {
            errors.push(`host iframe widths failed to match 960->390->960 (${JSON.stringify({ w1: resizeCheck.r960a.frameW, w2: resizeCheck.r390.frameW, w3: resizeCheck.r960b.frameW })})`);
          }
          if (Math.abs(resizeCheck.r960b.h - resizeCheck.r960a.h) > 48) {
            errors.push(`iframe 960->390->960 shrink-back failed (${resizeCheck.r960a.h} -> ${resizeCheck.r390.h} -> ${resizeCheck.r960b.h})`);
          }
          if (resizeCheck.isNaturallyTall) {
            if (!(resizeCheck.r960b.h > 2400) || !resizeCheck.tallHasVOverflow || !resizeCheck.tallScrolledDown || !resizeCheck.tallAtBottom || !resizeCheck.tallNoHOverflow) {
              errors.push(`naturally-tall (>2400px) embedded scroll/overflow failed (${JSON.stringify(resizeCheck)})`);
            }
          } else {
            if (resizeCheck.r960b.h > 2400 || !resizeCheck.underCapNoVScroll || !resizeCheck.underCapNoHOverflow || !(resizeCheck.underCapVGutter <= 1)) {
              errors.push(`under-2400px embedded state failed (h=${resizeCheck.r960b.h}, noVScroll=${resizeCheck.underCapNoVScroll}, noHOverflow=${resizeCheck.underCapNoHOverflow}, vGutter=${resizeCheck.underCapVGutter})`);
            }
            if (!heightParityOk(resizeCheck.rSpacerTall) || !(resizeCheck.rSpacerTall.h > 2400) || !resizeCheck.tallHasVOverflow || !resizeCheck.tallScrolledDown || !resizeCheck.tallAtBottom || !resizeCheck.tallNoHOverflow) {
              errors.push(`cross-2400px embedded resize/scroll failed (${JSON.stringify({ rSpacerTall: resizeCheck.rSpacerTall, tallHasVOverflow: resizeCheck.tallHasVOverflow, tallScrolledDown: resizeCheck.tallScrolledDown, tallAtBottom: resizeCheck.tallAtBottom, tallNoHOverflow: resizeCheck.tallNoHOverflow })})`);
            }
            if (
              !heightParityOk(resizeCheck.rRestored)
              || !(resizeCheck.rRestored.h <= 2400)
              || Math.abs(resizeCheck.restoredFrameH - resizeCheck.rRestored.h) > 2
              || Math.abs(resizeCheck.restoredFrameH - resizeCheck.rRestored.shellH) > 24
              || resizeCheck.restoredFrameH > 2400
              || !resizeCheck.restoredUnderCap?.noVScroll
              || !resizeCheck.restoredUnderCap?.noHOverflow
              || !(resizeCheck.restoredUnderCap?.vGutter <= 1)
            ) {
              errors.push(`cross-2400px embedded resize failed to shrink back accurately <= 2400px (${JSON.stringify({ rRestored: resizeCheck.rRestored, restoredFrameH: resizeCheck.restoredFrameH, restoredUnderCap: resizeCheck.restoredUnderCap })})`);
            }
          }
        }
        return errors;
      },
    });
  } finally {
    try { rmSync(hostDir, { recursive: true, force: true }); } catch {}
  }
}

export async function verifySequenceDiagram(diagramPath, opts = {}) {
  const absPath = resolve(diagramPath);
  if (!existsSync(absPath)) {
    return {
      verdict: 'UNVERIFIED',
      status: 'UNVERIFIED',
      exitCode: 2,
      summary: `Input diagram does not exist: ${absPath}`,
      checks: [],
      violations: [{ viewId: 'global', check: 'input-exists', detail: `missing file: ${absPath}` }],
      warnings: [],
      advisories: [],
      panels: [],
      browser: null,
      url: null,
    };
  }

  let overview;
  const allViolations = [];
  const allWarnings = [];
  const allAdvisories = [];
  const panelResults = [];
  const checksPassed = [];
  let browserInfo = null;

  const check = async host => {
    const mainReport = await evalInBrowser(absPath, null, {
      host, browserPath: opts.browserPath ?? null,
      viewport: { width: 1280, height: 900 },
      beforeNavigate: async (session, sessionId) => {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
        }, sessionId, 5000);
      },
      run: async (session, sessionId) => {
        overview = await session.eval(EXTRACT_OVERVIEW_EXPR, sessionId);
        if (
          !overview?.hasShell
          || overview.diagramKind !== 'interactive-sequence'
          || overview.geometryContract !== '1'
          || !overview.hasMeta
          || !overview.hasIndex
          || !overview.hasPopover
        ) {
          return {
            unverified: true,
            reason: `Missing required sequence diagram shell/contract (#sequence-meta, data-diagram-kind="interactive-sequence", data-geometry-contract="1"): kind=${overview?.diagramKind}, contract=${overview?.geometryContract}, hasMeta=${overview?.hasMeta}`,
          };
        }

        const meta = overview.meta;
        const marginViolations = [];
        const domItemTruth = new Map();

        // 1. Verify every view panel's SVG layout & geometry
        const panelReports = [];
        const isResponsive = overview.layoutMode === 'responsive';
        const desktopPanel = isResponsive ? selectDesktopEmbeddedView(overview.panelDescriptors) : null;
        for (let i = 0; i < overview.panelCount; i += 1) {
          const pDesc = overview.panelDescriptors[i];
          if (isResponsive) {
            const minW = pDesc.minWidth;
            const nextW = pDesc.nextMinWidth;
            if (!Number.isInteger(minW) || minW < 0 || (nextW !== null && (!Number.isInteger(nextW) || nextW <= minW))) {
              allViolations.push({ viewId: pDesc.viewId, check: 'responsive-breakpoint-switch', detail: 'invalid responsive panel interval' });
              continue;
            }
            const targetW = nextW !== null
              ? Math.min(nextW - 1, Math.max(minW + 20, 390))
              : Math.max(1280, minW + 100);
            await setViewport(session, sessionId, targetW, 900);
            await waitRaf2(session, sessionId);
          } else if (overview.tabCount > 0) {
            await session.eval(`document.getElementById('tab-v${i}')?.click()`, sessionId);
            await waitForPageCondition(session, sessionId, `(() => { const button = document.getElementById('tab-v${i}'); return document.getElementById(button?.getAttribute('aria-controls'))?.classList.contains('is-active'); })()`, 1000);
          }

          const rawPanel = await session.eval(EXTRACT_PANEL_GEOM_EXPR(i, isResponsive), sessionId);
          if (rawPanel?.error) {
            allViolations.push({ viewId: pDesc.viewId ?? `panel-${i}`, check: rawPanel.check ?? 'completeness', detail: rawPanel.error });
            continue;
          }
          const msgCertaintyById = new Map(rawPanel.messages.map(m => [m.id, m.certainty]));
          const recordDomTruth = (itemId, kind, isUnverifiedMsg) => {
            if (!itemId) return;
            const prev = domItemTruth.get(itemId);
            if (prev && (prev.kind !== kind || prev.isUnverifiedMsg !== isUnverifiedMsg)) {
              allViolations.push({
                viewId: rawPanel.viewId,
                check: 'citation-parity',
                detail: `DOM item "${itemId}" conflicts across panels (${JSON.stringify(prev)} vs ${JSON.stringify({ kind, isUnverifiedMsg })})`,
              });
            } else {
              domItemTruth.set(itemId, { kind, isUnverifiedMsg });
            }
          };
          for (const p of rawPanel.participants) recordDomTruth(p.itemId, 'part', false);
          for (const f of rawPanel.fragments) recordDomTruth(f.itemId, 'frag', false);
          for (const lbl of rawPanel.labels) {
            if (lbl.itemId) {
              recordDomTruth(lbl.itemId, 'msg', msgCertaintyById.get(lbl.msgId) === 'unverified');
            }
          }
          const panelMeta = meta.panels?.[i] ?? meta.panels?.find(pm => pm.viewId === rawPanel.viewId);
          const panelViolations = validateExtractedPanel(rawPanel, panelMeta, marginViolations);

          // Sample real Chromium motion while this panel is active (sync to rAF after state transitions)
          await waitRaf2(session, sessionId);
          const s1 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);
          await sleep(140);
          await waitRaf2(session, sessionId);
          const s2 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);
          await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          const p1 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);
          await sleep(140);
          await waitRaf2(session, sessionId);
          const p2 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);
          await session.eval(`document.getElementById('toggle-motion')?.click()`, sessionId);
          await waitRaf2(session, sessionId);
          const r1 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);
          await sleep(140);
          await waitRaf2(session, sessionId);
          const r2 = await session.eval(EXTRACT_MOTION_SAMPLE_EXPR(i), sessionId);

          const motionViolations = checkMotionAndUnverified(rawPanel, s1, s2, p1, p2, r1, r2, rawPanel.viewId);
          allViolations.push(...panelViolations, ...motionViolations);

          // Per-panel trigger parity check
          if (panelMeta) {
            const triggerCounts = new Map();
            for (const tr of rawPanel.triggers) {
              triggerCounts.set(tr.itemId, (triggerCounts.get(tr.itemId) ?? 0) + 1);
            }
            for (const expectedId of panelMeta.expectedItems ?? []) {
              const cnt = triggerCounts.get(expectedId) ?? 0;
              if (cnt !== 1) {
                allViolations.push({
                  viewId: rawPanel.viewId,
                  check: 'completeness',
                  detail: `expected trigger count === 1 for "${expectedId}", got ${cnt}`,
                });
              }
            }
            for (const [tid] of triggerCounts) {
              if (!(panelMeta.expectedItems ?? []).includes(tid)) {
                allViolations.push({
                  viewId: rawPanel.viewId,
                  check: 'completeness',
                  detail: `unexpected trigger "${tid}" in panel not declared in #sequence-meta`,
                });
              }
            }
            if (overview.citationMode === 'v3-strict') {
              for (const p of rawPanel.participants) {
                if (!p.itemId) allViolations.push({ viewId: rawPanel.viewId, check: 'citation-parity', detail: `participant "${p.id}" missing data-item-id` });
              }
              for (const m of rawPanel.messages) {
                const lbl = rawPanel.labels.find(l => l.msgId === m.id);
                if (m.certainty !== 'unverified' && lbl?.isInteractive && !lbl?.itemId) {
                  allViolations.push({ viewId: rawPanel.viewId, check: 'citation-parity', detail: `verified interactive message "${m.id}" missing data-item-id` });
                }
              }
            }

            // Per-ID popover 3-way link verification for EVERY interactive trigger in this panel
            const panelExpectedLinks = panelMeta.expectedLinks ?? {};
            const allPanelPopRes = await session.eval(`(async () => {
              const panel = document.querySelectorAll('.view-panel')[${i}];
              if (!panel) return [];
              const out = [];
              const pop = document.getElementById('node-popover');
              for (const el of panel.querySelectorAll('[data-item-id]')) {
                const id = el.getAttribute('data-item-id');
                el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await (${pollPageCondition})(() => !pop?.hidden && pop?.dataset.itemId === id, 300);
                const links = (pop && !pop.hidden)
                  ? [...pop.querySelectorAll('a.pop-source-link')].map(a => ({
                      kind: a.classList.contains('cite') ? 'cite' : 'ref',
                      href: a.getAttribute('href') || '',
                      label: (a.classList.contains('cite') ? (a.title || a.textContent) : a.textContent).trim(),
                    }))
                  : [];
                out.push({ id, open: Boolean(pop && !pop.hidden), popId: pop?.getAttribute('data-item-id') ?? null, links });
              }
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              return out;
            })()`, sessionId);
            for (const pr of allPanelPopRes) {
              if (!pr.open || pr.popId !== pr.id) {
                allViolations.push({ viewId: rawPanel.viewId, check: 'popover-usability', detail: `clicking panel item "${pr.id}" failed to open popover` });
              } else if (!sameLinks(pr.links, panelExpectedLinks[pr.id] ?? meta.expectedLinks?.[pr.id] ?? [])) {
                allViolations.push({ viewId: rawPanel.viewId, check: 'citation-parity', detail: `popover links mismatch for "${pr.id}" in panel "${rawPanel.viewId}"` });
              }
            }
          }

          const { layoutMetrics, advisories } = computeViewWidthMetrics(
            rawPanel.viewId, rawPanel.viewBox, rawPanel.minReadableWidth, !isResponsive || pDesc === desktopPanel,
          );
          allAdvisories.push(...advisories);
          panelReports.push({
            viewId: rawPanel.viewId,
            participants: rawPanel.participants.length,
            activations: rawPanel.activations.length,
            messages: rawPanel.messages.length,
            fragments: rawPanel.fragments.length,
            viewBox: rawPanel.viewBox,
            layoutMetrics,
            violations: panelViolations.length + motionViolations.length,
          });
        }
        allViolations.push(...marginViolations);

        // Restore default desktop viewport & first tab
        await setViewport(session, sessionId, 1280, 900);
        if (overview.tabCount > 0) {
          await session.eval(`document.getElementById('tab-v0')?.click()`, sessionId);
          await waitForPageCondition(session, sessionId, `(() => { const button = document.getElementById('tab-v0'); return document.getElementById(button?.getAttribute('aria-controls'))?.classList.contains('is-active'); })()`, 1000);
        }

        // 2. Global index & 3-way link parity (#sequence-meta == #diagram-source-index == #node-popover)
        const indexArticles = await session.eval(EXTRACT_INDEX_EXPR, sessionId);
        const expectedIds = meta.expectedIndexIds ?? [];
        const expectedLinks = meta.expectedLinks ?? {};
        const artCounts = new Map();
        const artMap = new Map();
        for (const art of indexArticles) {
          artCounts.set(art.itemId, (artCounts.get(art.itemId) ?? 0) + 1);
          artMap.set(art.itemId, art);
        }
        for (const eid of expectedIds) {
          const cnt = artCounts.get(eid) ?? 0;
          if (cnt !== 1) {
            allViolations.push({ viewId: 'global', check: 'completeness', detail: `#diagram-source-index expected 1 article for "${eid}", found ${cnt}` });
          } else {
            const art = artMap.get(eid);
            const domTruth = domItemTruth.get(eid);
            if (!sameLinks(art.links, expectedLinks[eid] ?? [])) {
              allViolations.push({ viewId: 'global', check: 'citation-parity', detail: `#diagram-source-index links mismatch for "${eid}": got ${JSON.stringify(art.links)} vs ${JSON.stringify(expectedLinks[eid] ?? [])}` });
            }
            if (domTruth) {
              const expectIsMsg = domTruth.kind === 'msg';
              const expectCertainty = domTruth.isUnverifiedMsg ? 'unverified' : 'verified';
              if (art.isMessage !== expectIsMsg || (expectIsMsg && art.certainty !== expectCertainty) || (!expectIsMsg && art.rawCertainty !== null)) {
                allViolations.push({
                  viewId: 'global',
                  check: 'citation-parity',
                  detail: `#diagram-source-index item "${eid}" metadata mismatch with rendered DOM (dom=${JSON.stringify(domTruth)}, index=${JSON.stringify({ isMessage: art.isMessage, certainty: art.certainty, rawCertainty: art.rawCertainty })})`,
                });
              }
            }
            if (overview.citationMode === 'v3-strict' && !(domTruth?.kind === 'msg' && domTruth?.isUnverifiedMsg) && art.citeCount === 0) {
              allViolations.push({ viewId: 'global', check: 'citation-parity', detail: `v3-strict item "${eid}" has 0 citations in source index` });
            }
          }
        }
        for (const [aid] of artCounts) {
          if (!expectedIds.includes(aid)) {
            allViolations.push({ viewId: 'global', check: 'completeness', detail: `extra article "${aid}" in #diagram-source-index` });
          }
        }

        // 3. Real CDP hover -> popover hold -> click pin -> Escape usability across participant, message, fragment triggers
        const activePanelMeta = meta.panels?.[overview.layoutMode === 'responsive' ? overview.panelCount - 1 : 0];
        const firstActiveSel = '.view-panel.is-active';
        const sampleTriggers = await session.eval(`(() => {
          const panel = document.querySelector('${firstActiveSel}');
          if (!panel) return [];
          const pick = sel => {
            const el = panel.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { itemId: el.getAttribute('data-item-id'), sel, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          };
          return [
            pick('g.part-node[data-item-id]'),
            pick('g.msg-label-trigger[data-item-id]'),
            pick('g.frag-tag-trigger[data-item-id]'),
          ].filter(Boolean);
        })()`, sessionId);

        if (sampleTriggers.length === 0) {
          allViolations.push({ viewId: 'global', check: 'popover-usability', detail: 'no interactive triggers found in active view panel' });
        }

        for (const tr of sampleTriggers) {
          const pt = await session.eval(`(() => {
            const panel = document.querySelector('.view-panel.is-active');
            const el = panel?.querySelector('[data-item-id="' + ${JSON.stringify(tr.itemId)} + '"]');
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          })()`, sessionId);
          const cx = pt?.cx ?? tr.cx;
          const cy = pt?.cy ?? tr.cy;
          await dispatchMouseMove(session, sessionId, cx, cy);
          await waitForPageCondition(session, sessionId, popoverReady(tr.itemId), 1000);
          const popHover = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            if (!p || p.hidden) return { open: false };
            const r = p.getBoundingClientRect();
            const links = [...p.querySelectorAll('a.pop-source-link')].map(a => ({
              kind: a.classList.contains('cite') ? 'cite' : 'ref',
              href: a.getAttribute('href') || '',
              label: (a.classList.contains('cite') ? (a.title || a.textContent) : a.textContent).trim(),
            }));
            return {
              open: true,
              itemId: p.getAttribute('data-item-id'),
              rect: { x: r.left, y: r.top, w: r.width, h: r.height },
              cx: r.left + r.width / 2,
              cy: r.top + r.height / 2,
              links,
            };
          })()`, sessionId);

          if (!popHover.open || popHover.itemId !== tr.itemId) {
            allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `hovering trigger "${tr.itemId}" failed to open matching popover (got ${JSON.stringify(popHover)})` });
          } else {
            if (!sameLinks(popHover.links, expectedLinks[tr.itemId] ?? [])) {
              allViolations.push({ viewId: 'global', check: 'citation-parity', detail: `popover links mismatch for "${tr.itemId}"` });
            }
            // Move across the gap toward popover, pause briefly so closeTimer runs, then enter popover & hold past 180ms grace timer
            const gapY = popHover.rect.y > cy ? popHover.rect.y - 4 : popHover.rect.y + popHover.rect.h + 4;
            await dispatchMouseMove(session, sessionId, popHover.cx, gapY);
            await sleep(30);
            await dispatchMouseMove(session, sessionId, popHover.cx, popHover.cy);
            await sleep(240);
            const popAfterEnter = await session.eval(`(() => {
              const p = document.getElementById('node-popover');
              return { open: Boolean(p && !p.hidden), itemId: p?.getAttribute('data-item-id') };
            })()`, sessionId);
            if (!popAfterEnter.open || popAfterEnter.itemId !== tr.itemId) {
              allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `popover closed when moving pointer into popover for "${tr.itemId}"` });
            }
          }

          // Click trigger to pin -> move mouse away -> hold > 240ms -> press Escape to dismiss
          await dispatchMouseClick(session, sessionId, cx, cy);
          await waitForPageCondition(session, sessionId, popoverReady(tr.itemId, { pinned: true }), 1000);
          await dispatchMouseMove(session, sessionId, 8, 8);
          await sleep(240);
          const popPinned = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const pinTag = document.getElementById('pop-pin-tag');
            return { open: Boolean(p && !p.hidden), pinned: pinTag ? !pinTag.hidden : false, itemId: p?.getAttribute('data-item-id') };
          })()`, sessionId);
          if (!popPinned.open || !popPinned.pinned || popPinned.itemId !== tr.itemId) {
            allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `clicking "${tr.itemId}" failed to pin popover` });
          }

          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && (document.activeElement?.dataset.itemId ?? document.activeElement?.dataset.popoverRef) === ${JSON.stringify(tr.itemId)}`, 1000);
          const afterEsc = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const active = document.activeElement;
            return {
              closed: Boolean(!p || p.hidden),
              activeItemId: active?.getAttribute?.('data-item-id') ?? null,
            };
          })()`, sessionId);
          if (!afterEsc.closed) {
            allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `Escape failed to close pinned popover for "${tr.itemId}"` });
          }
          if (afterEsc.activeItemId !== tr.itemId) {
            allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `Escape failed to restore focus to trigger "${tr.itemId}" (got "${afterEsc.activeItemId}")` });
          }
          // SuppressedEl retention: moving pointer over still-focused trigger must NOT reopen popover right after Escape
          await dispatchMouseMove(session, sessionId, cx, cy);
          await sleep(160);
          const reopened = await session.eval(`(() => { const p = document.getElementById('node-popover'); return Boolean(p && !p.hidden); })()`, sessionId);
          if (reopened) {
            allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `popover reopened unexpectedly after Escape suppression on "${tr.itemId}"` });
          }
        }

        // Verify trigFocus preemption protection: focusing one header prevents hovering sibling header from stealing popover
        {
          await dispatchMouseMove(session, sessionId, 4, 4);
          await waitForPageCondition(session, sessionId, `!document.querySelector('.view-panel.is-active [data-item-id]:hover')`, 1000);
          const pt1 = await session.eval(`(() => {
            const panel = document.querySelector('.view-panel.is-active');
            if (!panel) return null;
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
              document.activeElement.blur();
            }
            const parts = [...panel.querySelectorAll('g.part-node[data-item-id]')];
            const triggersAll = [...panel.querySelectorAll('[data-item-id]')];
            const e0 = parts[0] || triggersAll[0];
            const e1 = parts[1] || triggersAll[triggersAll.length - 1];
            if (!e0 || !e1 || e0 === e1) return null;
            window.scrollTo(0, 0);
            e0.focus();
            const p = document.getElementById('node-popover');
            const r1 = e1.getBoundingClientRect();
            return {
              t0Id: e0.getAttribute('data-item-id'),
              t1Id: e1.getAttribute('data-item-id'),
              openedOnFocus: Boolean(p && !p.hidden && p.getAttribute('data-item-id') === e0.getAttribute('data-item-id')),
              cx1: r1.left + r1.width / 2,
              cy1: r1.top + r1.height / 2,
            };
          })()`, sessionId);
          if (pt1) {
            if (!pt1.openedOnFocus) {
              allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `focusing "${pt1.t0Id}" did not open its preview popover prior to hover preemption check` });
            } else {
              await dispatchMouseMove(session, sessionId, pt1.cx1, pt1.cy1);
              await sleep(160);
              const focusHeld = await session.eval(`(() => {
                const p = document.getElementById('node-popover');
                return { open: Boolean(p && !p.hidden), itemId: p?.getAttribute('data-item-id') };
              })()`, sessionId);
              if (!focusHeld.open || focusHeld.itemId !== pt1.t0Id) {
                allViolations.push({ viewId: 'global', check: 'popover-usability', detail: `hovering "${pt1.t1Id}" stole popover from focused "${pt1.t0Id}" (got ${JSON.stringify(focusHeld)})` });
              }
            }
            await dispatchEscapeKey(session, sessionId);
            await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && (document.activeElement?.dataset.itemId ?? document.activeElement?.dataset.popoverRef) === ${JSON.stringify(pt1.t0Id)}`, 1000);
          }
        }

        // 4. Narrow viewport (390x844) readability + effective font size + per-class offscreen link/Escape cycle
        await setViewport(session, sessionId, 390, 844);
        await waitForPageCondition(session, sessionId, `(() => {
          const panel = document.querySelector('.view-panel.is-active');
          const stage = panel?.querySelector('.svg-stage');
          return stage?.clientWidth > 0 && document.fonts?.status !== 'loading'
            && panel.dataset.scrollable === String(Number(stage.scrollWidth > stage.clientWidth + 1));
        })()`, 1000);
        const narrowCheck = await session.eval(`(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          const panel = document.querySelector('.view-panel.is-active');
          const stage = panel?.querySelector('.svg-stage');
          const svg = panel?.querySelector('svg.arch-svg');
          const hint = panel?.querySelector('.stage-scroll-hint');
          const minW = Number(svg?.getAttribute('data-min-readable-width') ?? '0');
          const svgW = svg?.getBoundingClientRect().width ?? 0;
          const vbW = svg?.viewBox?.baseVal?.width || svgW || 1;
          const pxScale = svgW / vbW;
          const scrollRange = stage ? (stage.scrollWidth - stage.clientWidth) : 0;
          const hintVisible = hint ? getComputedStyle(hint).display !== 'none' : false;

          const minFont = (sel) => {
            const vals = [...panel.querySelectorAll(sel)]
              .map(el => (parseFloat(getComputedStyle(el).fontSize) || 0) * pxScale)
              .filter(n => Number.isFinite(n));
            return vals.length ? Math.min(...vals) : null;
          };
          const minFonts = {
            partTitle: minFont('.part-title'),
            msgLabel: minFont('.msg-label-txt'),
            guardTxt: minFont('.frag-guard-txt'),
          };

          const expectedLinksMap = ${JSON.stringify(expectedLinks)};
          // Prefer linked + offscreen-capable trigger per class (linked triggers NEVER bypassed by unlinked offscreen triggers)
          const origLeft = stage ? stage.scrollLeft : 0;
          const pickTarget = sel => {
            const els = [...panel.querySelectorAll(sel)];
            if (els.length === 0) return null;
            const stRect = stage.getBoundingClientRect();
            const maxLeft = Math.max(0, stage.scrollWidth - stage.clientWidth);
            const hasLinks = el => (expectedLinksMap[el.getAttribute('data-item-id')] ?? []).length > 0;
            const isOffAtCurrent = el => {
              const r = el.getBoundingClientRect();
              return r.right < stRect.left + 2 || r.left > stRect.right - 2;
            };
            const canGoOffscreen = el => {
              if (scrollRange <= 32) return false;
              stage.scrollLeft = 0;
              if (isOffAtCurrent(el)) return true;
              stage.scrollLeft = maxLeft;
              return isOffAtCurrent(el);
            };
            const metas = els.map(el => ({
              el,
              hasLinks: hasLinks(el),
              canOff: canGoOffscreen(el),
            }));
            stage.scrollLeft = origLeft;
            const picked = metas.find(m => m.hasLinks && m.canOff)
              || metas.find(m => m.hasLinks)
              || metas.find(m => m.canOff)
              || metas[metas.length - 1];
            const itemId = picked.el.getAttribute('data-item-id');
            return {
              itemId,
              sel,
              canGoOffscreen: picked.canOff,
              hasLinks: picked.hasLinks,
            };
          };
          const targets = [
            pickTarget('g.part-node[data-item-id]'),
            pickTarget('g.msg-label-trigger[data-item-id]'),
            pickTarget('g.frag-tag-trigger[data-item-id]'),
          ].filter(Boolean);
          return { docOverflow, minW, svgW, scrollRange, hintVisible, minFonts, targets };
        })()`, sessionId);

        if (narrowCheck.docOverflow) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: 'document horizontally overflows 390px viewport' });
        }
        if (narrowCheck.minW > 0 && narrowCheck.svgW + 2 < narrowCheck.minW) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `SVG width ${narrowCheck.svgW.toFixed(1)}px fell below data-min-readable-width ${narrowCheck.minW}px` });
        }
        if (narrowCheck.minFonts.partTitle !== null && narrowCheck.minFonts.partTitle < 8.5) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `.part-title rendered font size ${narrowCheck.minFonts.partTitle.toFixed(2)}px < 8.5px` });
        }
        if (narrowCheck.minFonts.msgLabel !== null && narrowCheck.minFonts.msgLabel < 7.5) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `.msg-label-txt rendered font size ${narrowCheck.minFonts.msgLabel.toFixed(2)}px < 7.5px` });
        }
        if (narrowCheck.minFonts.guardTxt !== null && narrowCheck.minFonts.guardTxt < 7.0) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `.frag-guard-txt rendered font size ${narrowCheck.minFonts.guardTxt.toFixed(2)}px < 7.0px` });
        }
        if (narrowCheck.scrollRange > 32 && !narrowCheck.hintVisible) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `.stage-scroll-hint not visible when scrollRange=${narrowCheck.scrollRange.toFixed(1)}px > 32px` });
        }

        // Scroll each trigger class into view -> real Enter -> Tab onto link -> scroll anchor offscreen -> Escape -> verify visible restoration
        let anyOffscreenVerified = false;
        for (const tgt of narrowCheck.targets) {
          await session.eval(`(() => {
            const panel = document.querySelector('.view-panel.is-active');
            const stage = panel.querySelector('.svg-stage');
            const el = panel.querySelector('[data-item-id="' + ${JSON.stringify(tgt.itemId)} + '"]');
            if (!el) return;
            stage.scrollLeft = 0;
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
            el.focus();
          })()`, sessionId);
          await dispatchEnterKey(session, sessionId);
          await waitForPageCondition(session, sessionId, popoverReady(tgt.itemId), 1000);
          const openRes = await session.eval(`(() => {
            const p = document.getElementById('node-popover');
            const pr = p ? p.getBoundingClientRect() : null;
            return {
              open: Boolean(p && !p.hidden),
              itemId: p?.getAttribute('data-item-id'),
              popRect: pr ? { x: pr.left, y: pr.top, w: pr.width, h: pr.height, right: pr.right, bottom: pr.bottom } : null,
              innerWidth: window.innerWidth,
            };
          })()`, sessionId);
          if (!openRes.open || openRes.itemId !== tgt.itemId) {
            allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `narrow keyboard activation failed for "${tgt.itemId}"` });
          } else if (openRes.popRect && (openRes.popRect.x < 4 || openRes.popRect.right > openRes.innerWidth - 4)) {
            allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `narrow popover "${tgt.itemId}" clipped horizontally [${openRes.popRect.x.toFixed(1)}, ${openRes.popRect.right.toFixed(1)}] in ${openRes.innerWidth}px` });
          }

          if (tgt.hasLinks && openRes.open) {
            await dispatchTabKey(session, sessionId);
            await waitForPageCondition(session, sessionId, `Boolean(document.activeElement?.matches('#node-popover a.pop-source-link'))`, 1000);
            const tabRes = await session.eval(`(() => {
              const p = document.getElementById('node-popover');
              const a = document.activeElement;
              const href = a?.getAttribute?.('href') || '';
              return {
                inPopover: Boolean(p && a && p.contains(a)),
                isLink: Boolean(a?.classList?.contains('pop-source-link')),
                hasValidHref: Boolean(href && !href.startsWith('javascript:')),
              };
            })()`, sessionId);
            if (!tabRes.inPopover || !tabRes.isLink || !tabRes.hasValidHref) {
              allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `narrow Tab into popover link failed for "${tgt.itemId}" (${JSON.stringify(tabRes)})` });
            }
          }

          // When trigger can scroll offscreen, explicitly force it completely offscreen BEFORE Escape and assert that precondition holds
          let forcedOffscreen = false;
          if (narrowCheck.scrollRange > 32 && tgt.canGoOffscreen) {
            const offCheck = await session.eval(`(() => {
              const panel = document.querySelector('.view-panel.is-active');
              const stage = panel.querySelector('.svg-stage');
              const el = panel.querySelector('[data-item-id="' + ${JSON.stringify(tgt.itemId)} + '"]');
              const sr = stage.getBoundingClientRect();
              const maxLeft = Math.max(0, stage.scrollWidth - stage.clientWidth);
              stage.scrollLeft = 0;
              let r = el.getBoundingClientRect();
              if (!(r.right < sr.left + 2 || r.left > sr.right - 2)) {
                stage.scrollLeft = maxLeft;
                r = el.getBoundingClientRect();
              }
              return { offscreen: r.right < sr.left + 2 || r.left > sr.right - 2 };
            })()`, sessionId);
            forcedOffscreen = offCheck.offscreen;
            if (!forcedOffscreen) {
              allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `failed to satisfy offscreen precondition prior to Escape for "${tgt.itemId}"` });
            }
          }

          await dispatchEscapeKey(session, sessionId);
          await waitForPageCondition(session, sessionId, `(() => {
            const active = document.activeElement;
            if (!document.getElementById('node-popover')?.hidden || active?.dataset.itemId !== ${JSON.stringify(tgt.itemId)}) return false;
            if (!${forcedOffscreen}) return true;
            const stage = document.querySelector('.view-panel.is-active .svg-stage');
            if (!stage) return false;
            const r = active.getBoundingClientRect();
            const s = stage.getBoundingClientRect();
            return r.right >= s.left - 2 && r.left <= s.right + 2;
          })()`, 1000);
          const escRes = await session.eval(`(() => {
            const panel = document.querySelector('.view-panel.is-active');
            const stage = panel.querySelector('.svg-stage');
            const sr = stage.getBoundingClientRect();
            const p = document.getElementById('node-popover');
            const active = document.activeElement;
            const ar = active?.getBoundingClientRect?.();
            const visibleInStage = Boolean(ar && ar.right >= sr.left - 2 && ar.left <= sr.right + 2);
            return {
              closed: Boolean(!p || p.hidden),
              activeItemId: active?.getAttribute?.('data-item-id') ?? null,
              visibleInStage,
            };
          })()`, sessionId);
          if (!escRes.closed || escRes.activeItemId !== tgt.itemId || (forcedOffscreen && !escRes.visibleInStage)) {
            allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `narrow Escape focus/visibility restoration failed for "${tgt.itemId}" (forcedOff=${forcedOffscreen}, res=${JSON.stringify(escRes)})` });
          } else if (forcedOffscreen && escRes.visibleInStage) {
            anyOffscreenVerified = true;
          }
        }
        if (narrowCheck.scrollRange > 200 && narrowCheck.targets.length > 0 && !anyOffscreenVerified) {
          allViolations.push({ viewId: 'narrow-390', check: 'narrow-viewport', detail: `wide horizontal scroll stage (scrollRange=${narrowCheck.scrollRange.toFixed(1)}px) did not verify any offscreen Escape scroll-back` });
        }

        // Restore viewport and test theme toggle + no-JS responsive CSS presence
        await setViewport(session, sessionId, 1280, 900);
        const toggleRes = await session.eval(`(() => {
          const html = document.documentElement;
          const t0 = html.getAttribute('data-theme');
          document.getElementById('toggle-theme')?.click();
          const t1 = html.getAttribute('data-theme');
          document.getElementById('toggle-theme')?.click();
          const t2 = html.getAttribute('data-theme');
          return { t0, t1, t2 };
        })()`, sessionId);

        if (toggleRes.t0 === toggleRes.t1 || toggleRes.t2 !== toggleRes.t0) {
          allViolations.push({ viewId: 'global', check: 'controls', detail: `theme toggle malfunction (${JSON.stringify(toggleRes)})` });
        }
        if (overview.layoutMode === 'responsive' && !overview.hasResponsiveCssRule) {
          allViolations.push({ viewId: 'global', check: 'responsive-nojs', detail: 'responsive layoutMode requires a no-JS hide-all rule followed by a show-this-panel rule in the base CSS and each positive breakpoint' });
        }

        return { unverified: false, panelReports, overview };
      },
    });

    if (mainReport?.unverified) {
      return {
        verdict: 'UNVERIFIED',
        status: 'UNVERIFIED',
        exitCode: 2,
        summary: mainReport.reason,
        checks: [],
        violations: [{ viewId: 'global', check: 'contract-present', detail: mainReport.reason }],
        warnings: [],
        advisories: [],
        panels: [],
        browser: browserInfo,
        url: pathToFileURL(absPath).href,
      };
    }

    panelResults.push(...(mainReport?.panelReports ?? []));

    // 5. #diagram-source-index hash auto-open verification
    const idxOpenWithHash = await evalInBrowser(
      absPath,
      `Boolean(document.getElementById('diagram-source-index')?.open)`,
      { host, browserPath: opts.browserPath ?? null, hash: '#diagram-source-index' },
    );
    if (!idxOpenWithHash) {
      allViolations.push({ viewId: 'global', check: 'index-anchor', detail: 'navigating with #diagram-source-index did not auto-open #diagram-source-index' });
    }

    // 6. Embedded rpr-* iframe host protocol check
    const rprErrors = await runEmbeddedHostChecks(absPath, overview.diagramId, host, opts.browserPath ?? null);
    for (const err of rprErrors) {
      allViolations.push({ viewId: 'global', check: 'embedded-rpr', detail: err });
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
        violations: [{ viewId: 'global', check: 'environment', detail: msg }],
        warnings: [],
        advisories: [],
        panels: [],
        browser: null,
        url: pathToFileURL(absPath).href,
      };
    }
    allViolations.push({ viewId: 'global', check: 'runtime-error', detail: msg });
  }

  checksPassed.push(
    'lifeline-alignment',
    'message-order-and-endpoint',
    'label-and-guard-clearance',
    'fragment-containment',
    'canvas-bounds',
    'node-overlap',
    'text-overflow',
    'pill-text-overflow',
    'unverified-contract',
    'animation-parity',
    'completeness',
    'citation-parity',
    'popover-usability',
    'narrow-viewport',
    'embedded-rpr',
  );

  const passed = allViolations.length === 0;
  const verdict = passed ? 'PASS' : 'FAIL';
  const exitCode = passed ? 0 : 1;
  const checks = checksPassed.map(name => ({
    name,
    passed: !allViolations.some(v => v.check === name),
  }));

  return {
    verdict,
    status: verdict,
    exitCode,
    summary: passed
      ? `PASS: ${panelResults.length} sequence view(s) verified cleanly across layout geometry, motion parity, popovers, 390px readability, and rpr-* protocol.`
      : `FAIL: ${allViolations.length} violation(s) found (${allViolations.map(v => v.check).slice(0, 5).join(', ')}).`,
    diagramPath: absPath,
    sha256: sha256File(absPath),
    checks,
    violations: allViolations,
    warnings: allWarnings,
    advisories: allAdvisories,
    panels: panelResults,
    url: pathToFileURL(absPath).href,
  };
}

// CLI entry
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const cli = parseCheckCli(process.argv.slice(2));
  if (cli.error) {
    const out = formatUnverifiedCliReceipt('invalid-cli-args', cli.error);
    console.log(JSON.stringify(out, null, 2));
    process.exit(2);
  }
  if (!cli.diagramPath) {
    const out = formatUnverifiedCliReceipt('usage', 'Usage: node scripts/check-sequence.mjs <diagram.html> [--browser <path>] [--out <receipt.json>]');
    console.log(JSON.stringify(out, null, 2));
    process.exit(2);
  }

  let report;
  try {
    report = await verifySequenceDiagram(cli.diagramPath, cli);
  } catch (err) {
    report = formatUnverifiedCliReceipt('runtime-error', err?.message || String(err));
  }

  if (cli.outPath) {
    const wr = writeReceiptSafe(cli.outPath, report, { diagramPath: cli.diagramPath });
    if (!wr?.ok) {
      report = formatUnverifiedCliReceipt(wr?.reason || 'invalid-out-path', wr?.detail || 'failed writing receipt');
    }
  }

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.exitCode ?? (report.status === 'PASS' ? 0 : (report.status === 'UNVERIFIED' ? 2 : 1)));
}
