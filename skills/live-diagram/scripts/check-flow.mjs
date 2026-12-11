#!/usr/bin/env node
/**
 * Headless Chromium SVG geometry verifier for live-diagram flow
 * diagrams. Zero external npm dependencies (uses lib/cdp-browser.mjs + lib/diagram-geometry.mjs).
 *
 * CLI: node scripts/check-flow.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]
 *
 * Exit codes:
 *   0 = PASS (all geometry criteria clean across all expected views; advisories are INFO only)
 *   1 = FAIL (one or more geometry or completeness violations)
 *   2 = UNVERIFIED (browser/font/WebSocket/tab/metadata/IO failure, alias, or invalid CLI usage)
 */
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import {
  sha256File,
  parseCheckCli,
  writeReceiptSafe,
  formatUnverifiedCliReceipt,
  discoverBrowser,
  CdpSession,
  withBrowser,
  launchBrowser,
  terminateBrowserAndCleanProfile,
  evalInBrowser,
  pollPageCondition,
} from './lib/cdp-browser.mjs';
import {
  pointToRoundedRectSdf,
  segmentToRoundedRectDist,
  segmentIntersectsRoundedRect,
  roundedRectsOverlap,
  pointInDiamond,
  pillOverlapsDiamond,
  nodeVisibleRect,
  pointToNodeContourDist,
  checkEdgesCrossNodes,
  checkCollinearEdgeOverlaps,
  checkDiagramFonts,
  checkZonePillGeometry,
  collectZonePillGeometry,
  computeViewLayoutMetrics,
  selectDesktopEmbeddedView,
  zonePillMeasurementError,
} from './lib/diagram-geometry.mjs';

export { evalInBrowser };

function evaluateViewGeometry(viewData, checkDesktopEmbeddedWidth = true) {
  const violations = [];
  const { viewId, viewBox, expectedTracks, tracks, pills, nodes, zones } = viewData;
  const trackByPathId = new Map();
  const seenPathIds = new Set();

  if (tracks.length !== expectedTracks) {
    violations.push({ viewId, check: 'completeness', detail: `expected ${expectedTracks} edge tracks, observed ${tracks.length}` });
  }
  for (const tr of tracks) {
    if (!tr.pathId) {
      violations.push({ viewId, check: 'completeness', detail: 'edge track missing unique data-path-id' });
      continue;
    }
    if (seenPathIds.has(tr.pathId)) {
      violations.push({ viewId, check: 'completeness', detail: `duplicate data-path-id "${tr.pathId}"` });
      continue;
    }
    seenPathIds.add(tr.pathId);
    if (!tr.validTrack) {
      violations.push({ viewId, check: 'completeness', detail: `edge track ${tr.edgeId || tr.pathId} has zero or invalid path geometry (${tr.invalidReason})` });
      continue;
    }
    trackByPathId.set(tr.pathId, tr);
  }

  // 1. Pill-pill overlap
  for (let i = 0; i < pills.length; i += 1) {
    for (let j = i + 1; j < pills.length; j += 1) {
      if (roundedRectsOverlap(pills[i].rect, pills[j].rect, pills[i].rx, pills[j].rx)) {
        violations.push({
          viewId,
          check: 'pill-overlap',
          detail: `pill "${pills[i].text}" (${pills[i].pathId}) overlaps pill "${pills[j].text}" (${pills[j].pathId})`,
        });
      }
    }
  }

  // 2. Pill obscures unrelated edge
  for (const pill of pills) {
    if (!pill.pathId || !trackByPathId.has(pill.pathId)) {
      violations.push({
        viewId,
        check: 'completeness',
        detail: `pill "${pill.text}" missing unique bound valid data-path-id`,
      });
      continue;
    }
    for (const tr of trackByPathId.values()) {
      if (tr.pathId === pill.pathId) continue;
      const halfStroke = (tr.strokeWidth > 0 ? tr.strokeWidth : 1.75) / 2;
      let hit = false;
      for (let i = 0; i < tr.pts.length - 1; i += 1) {
        const [x1, y1] = tr.pts[i];
        const [x2, y2] = tr.pts[i + 1];
        if (segmentIntersectsRoundedRect(x1, y1, x2, y2, pill.rect, pill.rx, halfStroke)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        violations.push({
          viewId,
          check: 'pill-obscures-unrelated-edge',
          detail: `pill "${pill.text}" (${pill.pathId}) obscures unrelated edge ${tr.edgeId || tr.pathId} (halfStroke=${halfStroke.toFixed(2)})`,
        });
      }
    }
  }

  // 3. Pill proximity to own edge (<= 12 user units)
  for (const pill of pills) {
    const own = trackByPathId.get(pill.pathId);
    if (!own) continue;
    let minDist = Infinity;
    for (let i = 0; i < own.pts.length - 1; i += 1) {
      const [x1, y1] = own.pts[i];
      const [x2, y2] = own.pts[i + 1];
      minDist = Math.min(minDist, segmentToRoundedRectDist(x1, y1, x2, y2, pill.rect, pill.rx));
    }
    if (minDist > 12) {
      violations.push({
        viewId,
        check: 'pill-far-from-own-edge',
        detail: `pill "${pill.text}" (${pill.pathId}) is ${minDist.toFixed(2)} units from own edge (threshold <= 12)`,
      });
    }
  }

  // 4. Pill overlaps node (cards, double rings, diamonds)
  for (const pill of pills) {
    for (const node of nodes) {
      const overlaps = node.shape === 'diamond'
        ? pillOverlapsDiamond(pill.rect, node, pill.rx)
        : roundedRectsOverlap(pill.rect, nodeVisibleRect(node), pill.rx, nodeVisibleRect(node).rx);
      if (overlaps) {
        violations.push({
          viewId,
          check: 'pill-overlaps-node',
          detail: `pill "${pill.text}" (${pill.pathId}) overlaps ${node.shape} node "${node.id}"`,
        });
      }
    }
  }

  // 5. Canvas bounds & node/pill text containment
  const vbLeft = viewBox.x;
  const vbTop = viewBox.y;
  const vbRight = viewBox.x + viewBox.w;
  const vbBottom = viewBox.y + viewBox.h;
  const tol = 0.5;
  const checkInCanvas = (kind, label, r) => {
    if (r.x < vbLeft - tol || r.y < vbTop - tol || r.x + r.w > vbRight + tol || r.y + r.h > vbBottom + tol) {
      violations.push({
        viewId,
        check: 'canvas-bounds',
        detail: `${kind} "${label}" bbox [${r.x.toFixed(1)},${r.y.toFixed(1)},${(r.x + r.w).toFixed(1)},${(r.y + r.h).toFixed(1)}] exceeds viewBox [${vbLeft},${vbTop},${vbRight},${vbBottom}]`,
      });
    }
  };
  for (const z of zones) checkInCanvas('zone', z.label, z.rect);
  for (const n of nodes) {
    const nr = n.shape === 'diamond' ? { x: n.x, y: n.y, w: n.w, h: n.h } : nodeVisibleRect(n);
    checkInCanvas('node', n.id, nr);
    for (const tb of n.texts) {
      if (n.shape === 'diamond') {
        const corners = [
          [tb.x, tb.y],
          [tb.x + tb.w, tb.y],
          [tb.x + tb.w, tb.y + tb.h],
          [tb.x, tb.y + tb.h],
        ];
        if (corners.some(([cx, cy]) => !pointInDiamond(cx, cy, n, 1.5))) {
          violations.push({
            viewId,
            check: 'text-overflow',
            detail: `diamond node "${n.id}" text "${tb.text}" overflows slanted diamond contour`,
          });
        }
      } else if (tb.x < n.x - tol || tb.y < n.y - tol || tb.x + tb.w > n.x + n.w + tol || tb.y + tb.h > n.y + n.h + tol) {
        violations.push({
          viewId,
          check: 'text-overflow',
          detail: `node "${n.id}" text "${tb.text}" overflows card bounds`,
        });
      }
    }
  }
  for (const pill of pills) {
    checkInCanvas('pill', pill.text, pill.rect);
    if (pill.textBox) {
      const tb = pill.textBox;
      const pr = pill.rect;
      const corners = [
        [tb.x, tb.y],
        [tb.x + tb.w, tb.y],
        [tb.x + tb.w, tb.y + tb.h],
        [tb.x, tb.y + tb.h],
      ];
      if (corners.some(([cx, cy]) => pointToRoundedRectSdf(cx, cy, pr, pill.rx) > tol)) {
        violations.push({
          viewId,
          check: 'pill-text-overflow',
          detail: `pill "${pill.text}" (${pill.pathId}) text bbox [${tb.x.toFixed(1)},${tb.y.toFixed(1)},${(tb.x + tb.w).toFixed(1)},${(tb.y + tb.h).toFixed(1)}] overflows rounded pill contour`,
        });
      }
    }
  }
  for (const tr of trackByPathId.values()) {
    if (tr.bbox) checkInCanvas('edge', tr.edgeId || tr.pathId, tr.bbox);
  }

  // 6. Endpoint attachment
  const nodeById = new Map(nodes.map(n => [n.id, n]));
  let unboundEndpoints = 0;
  for (const tr of trackByPathId.values()) {
    for (const [endKind, nodeId, pt] of [
      ['from', tr.from, tr.startPt],
      ['to', tr.to, tr.endPt],
    ]) {
      if (!nodeId) {
        unboundEndpoints += 1;
        continue;
      }
      const target = nodeById.get(nodeId);
      if (!target) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `edge ${tr.edgeId || tr.pathId} ${endKind}="${nodeId}" not found in view`,
        });
        continue;
      }
      const dist = pointToNodeContourDist(pt[0], pt[1], target);
      if (dist > 4.0) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `edge ${tr.edgeId || tr.pathId} ${endKind}="${nodeId}" detached (${dist.toFixed(2)} units from contour; threshold <= 2.5)`,
        });
      } else if (dist > 2.5) {
        violations.push({
          viewId,
          check: 'endpoint-graze',
          detail: `edge ${tr.edgeId || tr.pathId} ${endKind}="${nodeId}" edge-grazes contour (${dist.toFixed(2)} units; must attach cleanly <= 2.5 or inspect)`,
        });
      }
    }
  }

  // 7. Edge crosses unrelated node / cuts deeply through own node interior
  const validTracks = [...trackByPathId.values()];
  violations.push(...checkEdgesCrossNodes(viewId, validTracks, nodes));

  // 8. Positive-length collinear overlap between edges
  violations.push(...checkCollinearEdgeOverlaps(viewId, validTracks));

  violations.push(...checkZonePillGeometry(viewId, { viewBox, zones, nodes, pills }));

  const { layoutMetrics, advisories } = computeViewLayoutMetrics(viewId, viewBox, {
    minReadableWidth: viewData.minReadableWidth,
    checkDesktopEmbeddedWidth,
    zones,
    nodes,
    edges: validTracks,
    pills,
  });

  return {
    viewId,
    expectedTracks,
    observedTracks: tracks.length,
    observedPills: pills.length,
    observedNodes: nodes.length,
    unboundEndpoints,
    layoutMetrics,
    advisories,
    violations,
  };
}

function escHtmlAttr(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function expectedBreakpointPanelIndex(width, breakpoints) {
  let chosen = 0;
  for (let i = breakpoints.length - 1; i >= 0; i -= 1) {
    if (width >= breakpoints[i]) {
      chosen = i;
      break;
    }
  }
  return chosen;
}

function buildEmbeddedHostHtml(diagramUrl, diagramId, initialWidth) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>body{margin:0;padding:16px;}iframe{display:block;border:0;}</style>
</head>
<body>
  <script>
    window.__resizeCount = 0;
    window.__lastClampedHeight = 0;
    window.__lastRawHeight = 0;
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || !msg.diagramId) return;
      const frame = [...document.querySelectorAll('iframe[data-diagram-id]')].find(
        f => f.contentWindow === event.source && f.dataset.diagramId === msg.diagramId,
      );
      if (!frame) return;
      if (msg.type === 'rpr-diagram-resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
        window.__resizeCount += 1;
        window.__lastRawHeight = msg.height;
        const clamped = Math.max(260, Math.min(2400, Math.ceil(msg.height)));
        if (Math.abs(clamped - window.__lastClampedHeight) >= 1) {
          window.__lastClampedHeight = clamped;
          frame.style.height = clamped + 'px';
        }
      } else if (msg.type === 'rpr-diagram-ready') {
        try {
          frame.contentWindow?.postMessage({ type: 'rpr-theme-change', theme: 'light' }, '*');
          frame.contentWindow?.postMessage({ type: 'rpr-view-change', view: 'read' }, '*');
        } catch {}
      }
    });
  </script>
  <iframe id="diag-frame" data-diagram-id="${escHtmlAttr(diagramId)}" src="${escHtmlAttr(diagramUrl)}" style="width:${initialWidth}px;height:420px"></iframe>
</body>
</html>`;
}

async function inspectNarrowPanelReadability(session, sessionId, label, opts = {}) {
  const { inIframe = false, expectedPanelId = null, verifyPopover = false } = opts;
  const violations = [];
  const docPrefix = inIframe
    ? `const frame = document.getElementById('diag-frame');
       const w = frame?.contentWindow;
       const d = frame?.contentDocument;
       if (!frame || !w || !d) return { error: 'iframe-inaccessible' };`
    : `const frame = null;
       const w = window;
       const d = document;`;

  const obs = await session.eval(`(async () => {
    ${docPrefix}
    const raf = () => new Promise(r => w.requestAnimationFrame(() => r()));
    await raf(); await raf();
    const root = d.documentElement;
    const panels = [...d.querySelectorAll('.view-panel')];
    const expId = ${JSON.stringify(expectedPanelId)};
    const panel = expId
      ? panels.find(p => p.id === expId)
      : panels.find(p => {
          const cs = w.getComputedStyle(p);
          const pr = p.getBoundingClientRect();
          return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
        });
    if (!panel) return { error: 'missing-active-panel' };
    const stage = panel.querySelector('.svg-stage');
    const svg = panel.querySelector('svg.arch-svg');
    const hint = panel.querySelector('.stage-scroll-hint');
    if (!stage || !svg) return { error: 'missing-stage-or-svg' };
    const vb = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal : null;
    if (!vb || !(vb.width > 0 && vb.height > 0)) return { error: 'invalid-viewbox' };

    const svgRect = svg.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const scale = svgRect.width / vb.width;
    const textEls = [...svg.querySelectorAll('text')].filter(t => (t.textContent || '').trim().length > 0);
    let minAllFontPx = Infinity;
    let minTitleFontPx = Infinity;
    for (const t of textEls) {
      const cs = w.getComputedStyle(t);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const fs = parseFloat(cs.fontSize);
      const rendered = Number.isFinite(fs) && fs > 0 ? fs * scale : 0;
      if (rendered < minAllFontPx) minAllFontPx = rendered;
      if (t.classList.contains('card-title') || t.classList.contains('diamond-title')) {
        if (rendered < minTitleFontPx) minTitleFontPx = rendered;
      }
    }
    const minWAttrRaw = svg.getAttribute('data-min-readable-width');
    const hasMinWAttr = minWAttrRaw !== null;
    const minWAttrVal = hasMinWAttr && /^\\d+(\\.\\d+)?$/.test(minWAttrRaw.trim()) ? Number(minWAttrRaw.trim()) : NaN;
    const hintStyle = hint ? w.getComputedStyle(hint) : null;
    const hintVisible = Boolean(hint && !hint.hidden && hintStyle && hintStyle.display !== 'none' && hintStyle.visibility !== 'hidden' && hint.getBoundingClientRect().height > 0);
    const stageStyle = w.getComputedStyle(stage);
    const tabIdxAttr = stage.getAttribute('tabindex');
    const stageTabIndex = tabIdxAttr !== null && /^-?\\d+$/.test(tabIdxAttr.trim()) ? Number(tabIdxAttr.trim()) : -1;

    return {
      panelId: panel.id,
      viewId: svg.getAttribute('data-view-id') || panel.getAttribute('data-view-panel') || '*',
      rootScrollW: root.scrollWidth,
      rootClientW: root.clientWidth,
      rootClientH: root.clientHeight,
      stageClientW: stage.clientWidth,
      stageScrollW: stage.scrollWidth,
      stageOverflowX: stageStyle.overflowX,
      stageTabIndex,
      svgWidth: svgRect.width,
      vbWidth: vb.width,
      scale,
      minAllFontPx: Number.isFinite(minAllFontPx) ? minAllFontPx : null,
      minTitleFontPx: Number.isFinite(minTitleFontPx) ? minTitleFontPx : null,
      hasMinWAttr,
      minWAttrRaw,
      minWAttrVal: Number.isFinite(minWAttrVal) ? minWAttrVal : null,
      hintExists: Boolean(hint),
      hintVisible,
      stageRect: { left: stageRect.left, top: stageRect.top, right: stageRect.right, bottom: stageRect.bottom, width: stageRect.width, height: stageRect.height },
    };
  })()`, sessionId, 15000);

  if (!obs || obs.error) {
    violations.push({ viewId: '*', check: 'narrow-probe-failed', detail: `${label}: ${obs?.error || 'narrow probe failed'}` });
    return { label, obs, violations, activationPath: null };
  }

  const vid = obs.viewId || '*';
  if (obs.rootScrollW > obs.rootClientW + 1) {
    violations.push({
      viewId: vid,
      check: 'narrow-root-horizontal-overflow',
      detail: `${label}: root scrollWidth (${obs.rootScrollW}) > clientWidth (${obs.rootClientW})`,
    });
  }
  if (obs.minAllFontPx !== null && obs.minAllFontPx < 7.2) {
    violations.push({
      viewId: vid,
      check: 'narrow-svg-font-too-small',
      detail: `${label}: smallest rendered SVG font ${obs.minAllFontPx.toFixed(2)}px < 7.2px (scale=${obs.scale.toFixed(3)}, svgWidth=${obs.svgWidth.toFixed(1)}, viewBox=${obs.vbWidth})`,
    });
  } else if (obs.minTitleFontPx !== null && obs.minTitleFontPx < 8.8) {
    violations.push({
      viewId: vid,
      check: 'narrow-svg-font-too-small',
      detail: `${label}: primary title rendered SVG font ${obs.minTitleFontPx.toFixed(2)}px < 8.8px (scale=${obs.scale.toFixed(3)}, svgWidth=${obs.svgWidth.toFixed(1)}, viewBox=${obs.vbWidth})`,
    });
  }

  const hasValidMinW = obs.hasMinWAttr && obs.minWAttrVal !== null && obs.minWAttrVal > 0;
  if (obs.hasMinWAttr) {
    if (!hasValidMinW) {
      violations.push({
        viewId: vid,
        check: 'narrow-min-width-mismatch',
        detail: `${label}: invalid data-min-readable-width="${obs.minWAttrRaw}"`,
      });
    } else {
      const expectedRenderedW = Math.max(obs.stageClientW, obs.minWAttrVal);
      if (obs.svgWidth < obs.minWAttrVal - 1 || Math.abs(obs.svgWidth - expectedRenderedW) > 1.5) {
        violations.push({
          viewId: vid,
          check: 'narrow-min-width-mismatch',
          detail: `${label}: rendered svgWidth (${obs.svgWidth.toFixed(1)}) violated lower-bound contract min=${obs.minWAttrVal} / max(stage=${obs.stageClientW}, min)=${expectedRenderedW}`,
        });
      }
    }
  }

  const effectiveMinW = hasValidMinW ? obs.minWAttrVal : Math.ceil(obs.svgWidth);
  const shouldScroll = effectiveMinW > obs.stageClientW + 1 || obs.stageScrollW > obs.stageClientW + 1;
  let activationPath = null;

  if (shouldScroll) {
    const overflowOk = obs.stageOverflowX === 'auto' || obs.stageOverflowX === 'scroll';
    if (!overflowOk || obs.stageTabIndex < 0 || obs.stageScrollW <= obs.stageClientW + 1) {
      violations.push({
        viewId: vid,
        check: 'narrow-stage-not-scrollable',
        detail: `${label}: expected scrollable .svg-stage (overflowX=${obs.stageOverflowX}, tabIndex=${obs.stageTabIndex}, scrollW=${obs.stageScrollW}, clientW=${obs.stageClientW})`,
      });
    }
    if (!obs.hintVisible) {
      violations.push({
        viewId: vid,
        check: 'narrow-scroll-hint-missing',
        detail: `${label}: .stage-scroll-hint must be visible when stage overflows horizontally (scrollW=${obs.stageScrollW}, clientW=${obs.stageClientW})`,
      });
    }

    // Real CDP input scrollability check (catches overflow-x: hidden false greens)
    const wheelCoords = await session.eval(`(async () => {
      ${docPrefix}
      const panel = d.getElementById(${JSON.stringify(obs.panelId)});
      const stage = panel?.querySelector('.svg-stage');
      if (!stage) return null;
      stage.scrollLeft = 0;
      if (frame) {
        frame.scrollIntoView({ block: 'center', inline: 'nearest' });
      } else {
        stage.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const sr = stage.getBoundingClientRect();
      const fr = frame ? frame.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const visL = Math.max(0, fr.left + sr.left);
      const visR = Math.min(window.innerWidth, fr.left + sr.right);
      const visT = Math.max(0, fr.top + sr.top);
      const visB = Math.min(window.innerHeight, fr.top + sr.bottom);
      if (visR - visL < 4 || visB - visT < 4) return null;
      return {
        x: Math.round((visL + visR) / 2),
        y: Math.round((visT + visB) / 2),
        maxScroll: stage.scrollWidth - stage.clientWidth,
      };
    })()`, sessionId, 10000);

    let realInputScrolled = false;
    if (wheelCoords && wheelCoords.maxScroll > 1) {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: wheelCoords.x,
        y: wheelCoords.y,
        deltaX: Math.min(240, Math.max(60, wheelCoords.maxScroll)),
        deltaY: 0,
      }, sessionId, 5000);
      let afterWheel = await session.eval(`(async () => {
        ${docPrefix}
        await (${pollPageCondition})(() => (d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage')?.scrollLeft ?? 0) > 0, 1000);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const stage = d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage');
        return stage ? stage.scrollLeft : 0;
      })()`, sessionId, 5000);
      if (afterWheel > 0) {
        realInputScrolled = true;
      } else {
        await session.eval(`(() => {
          ${docPrefix}
          const stage = d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage');
          if (stage) stage.focus({ preventScroll: true });
        })()`, sessionId, 5000);
        await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, sessionId, 5000);
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, sessionId, 5000);
        afterWheel = await session.eval(`(async () => {
          ${docPrefix}
          await (${pollPageCondition})(() => (d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage')?.scrollLeft ?? 0) > 0, 1000);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const stage = d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage');
          return stage ? stage.scrollLeft : 0;
        })()`, sessionId, 5000);
        realInputScrolled = afterWheel > 0;
      }
    }

    const endScroll = await session.eval(`(async () => {
      ${docPrefix}
      const stage = d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage');
      if (!stage) return null;
      const maxScroll = stage.scrollWidth - stage.clientWidth;
      stage.scrollLeft = maxScroll;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { scrollLeft: stage.scrollLeft, maxScroll };
    })()`, sessionId, 5000);

    if (!realInputScrolled || !endScroll || endScroll.scrollLeft < endScroll.maxScroll - 2) {
      violations.push({
        viewId: vid,
        check: 'narrow-stage-unscrollable',
        detail: `${label}: .svg-stage real-input scroll failed (realInputScrolled=${realInputScrolled}, endScroll=${JSON.stringify(endScroll)})`,
      });
    }

    // Standalone 3-state popover + touch-tap activation + scroll-sync verification
    if (verifyPopover && !inIframe) {
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, sessionId, 5000);
      const targetInfo = await session.eval(`(async () => {
        const panel = document.getElementById(${JSON.stringify(obs.panelId)});
        const stage = panel?.querySelector('.svg-stage');
        const pop = document.getElementById('node-popover');
        if (!panel || !stage || !pop) return { error: 'missing-elements' };
        const nodes = [...panel.querySelectorAll('.node[data-node-id]')];
        if (!nodes.length) return { error: 'no-nodes' };
        let rightmost = nodes[0];
        let bestRight = rightmost.getBoundingClientRect().right;
        for (const n of nodes) {
          const r = n.getBoundingClientRect().right;
          if (r > bestRight) { bestRight = r; rightmost = n; }
        }
        const initialClosed = pop.hidden === true && rightmost.getAttribute('aria-expanded') === 'false';
        rightmost.scrollIntoView({ block: 'center', inline: 'nearest' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const nr = rightmost.getBoundingClientRect();
        const sr = stage.getBoundingClientRect();
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const vh = document.documentElement.clientHeight || window.innerHeight;
        const visL = Math.max(0, sr.left, nr.left);
        const visR = Math.min(vw, sr.right, nr.right);
        const visT = Math.max(0, sr.top, nr.top);
        const visB = Math.min(vh, sr.bottom, nr.bottom);
        if (visR - visL < 4 || visB - visT < 4) {
          return { error: 'rightmost-node-not-visible-in-stage', initialClosed, nr: { l: nr.left, r: nr.right, t: nr.top, b: nr.bottom }, sr: { l: sr.left, r: sr.right, t: sr.top, b: sr.bottom } };
        }
        const cx = Math.round((visL + visR) / 2);
        const cy = Math.round((visT + visB) / 2);
        const hitEl = document.elementFromPoint(cx, cy);
        const hitOk = Boolean(hitEl && (hitEl === rightmost || rightmost.contains(hitEl)));
        return {
          nodeId: rightmost.dataset.nodeId,
          initialClosed,
          hitOk,
          cx,
          cy,
          maxScroll: stage.scrollWidth - stage.clientWidth,
        };
      })()`, sessionId, 10000);

      if (!targetInfo || targetInfo.error || !targetInfo.initialClosed || !targetInfo.hitOk) {
        violations.push({
          viewId: vid,
          check: 'narrow-popover-viewport',
          detail: `${label}: rightmost node touch target preparation failed (${JSON.stringify(targetInfo)})`,
        });
      } else {
        const dispatchTouchTap = async (x, y) => {
          await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }, sessionId, 5000);
          try {
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x, y, radiusX: 2, radiusY: 2, force: 1, id: 1 }],
            }, sessionId, 5000);
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchEnd',
              touchPoints: [],
            }, sessionId, 5000);
          } finally {
            await session.send('Emulation.setTouchEmulationEnabled', { enabled: false }, sessionId, 5000);
          }
        };

        activationPath = 'touch-tap';
        await dispatchTouchTap(targetInfo.cx, targetInfo.cy);

        const openState = await session.eval(`(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const panel = document.getElementById(${JSON.stringify(obs.panelId)});
          const node = panel?.querySelector('.node[data-node-id=' + JSON.stringify(${JSON.stringify(targetInfo.nodeId)}) + ']');
          const pop = document.getElementById('node-popover');
          const vw = document.documentElement.clientWidth || window.innerWidth;
          const vh = document.documentElement.clientHeight || window.innerHeight;
          const pr = pop ? pop.getBoundingClientRect() : null;
          const inViewport = Boolean(pr && pr.width > 0 && pr.height > 0 && pr.left >= -1 && pr.top >= -1 && pr.right <= vw + 1 && pr.bottom <= vh + 1);
          const hasLink = Boolean(pop && pop.querySelector('a.pop-source-link'));
          return {
            opened: Boolean(pop && !pop.hidden),
            expanded: node?.getAttribute('aria-expanded'),
            inViewport,
            hasLink,
            popRect: pr ? { l: pr.left, t: pr.top, r: pr.right, b: pr.bottom } : null,
            vw,
            vh,
          };
        })()`, sessionId, 5000);

        if (!openState?.opened || openState.expanded !== 'true' || !openState.inViewport) {
          violations.push({
            viewId: vid,
            check: 'narrow-popover-viewport',
            detail: `${label}: popover after touch-tap invalid or out of client viewport (${JSON.stringify(openState)})`,
          });
        } else {
          // State 1: Partial horizontal scroll keeping anchor visible -> stays open, in client viewport, tracks anchor if unclamped
          if (targetInfo.maxScroll >= 24) {
            const partialRes = await session.eval(`(async () => {
              const panel = document.getElementById(${JSON.stringify(obs.panelId)});
              const stage = panel.querySelector('.svg-stage');
              const node = panel.querySelector('.node[data-node-id=' + JSON.stringify(${JSON.stringify(targetInfo.nodeId)}) + ']');
              const pop = document.getElementById('node-popover');
              const delta = Math.min(48, Math.floor((stage.scrollWidth - stage.clientWidth) / 2));
              stage.scrollLeft = Math.max(0, stage.scrollLeft - delta);
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              const nr = node.getBoundingClientRect();
              const sr = stage.getBoundingClientRect();
              const visibleInStage = nr.right >= sr.left + 8 && nr.left <= sr.right - 8;
              const vw = document.documentElement.clientWidth || window.innerWidth;
              const vh = document.documentElement.clientHeight || window.innerHeight;
              const pr = pop.getBoundingClientRect();
              const inViewport = !pop.hidden && pr.left >= -1 && pr.top >= -1 && pr.right <= vw + 1 && pr.bottom <= vh + 1;
              let expectedLeft = nr.left;
              if (expectedLeft + pop.offsetWidth > vw - 12) expectedLeft = nr.right - pop.offsetWidth;
              expectedLeft = Math.round(Math.max(12, Math.min(Math.max(12, vw - pop.offsetWidth - 12), expectedLeft)));
              const trackOk = !visibleInStage || Math.abs(pr.left - expectedLeft) <= 2;
              return { visibleInStage, opened: !pop.hidden, inViewport, trackOk, actualLeft: pr.left, expectedLeft };
            })()`, sessionId, 5000);
            if (partialRes?.visibleInStage && (!partialRes.opened || !partialRes.inViewport || !partialRes.trackOk)) {
              violations.push({
                viewId: vid,
                check: 'narrow-popover-scroll-sync',
                detail: `${label}: popover failed partial-scroll reposition (${JSON.stringify(partialRes)})`,
              });
            }
          }

          // State 2: Scroll back to scrollLeft = 0 -> branch on actual post-scroll anchor visibility
          const atZeroRes = await session.eval(`(async () => {
            const panel = document.getElementById(${JSON.stringify(obs.panelId)});
            const stage = panel.querySelector('.svg-stage');
            const node = panel.querySelector('.node[data-node-id=' + JSON.stringify(${JSON.stringify(targetInfo.nodeId)}) + ']');
            const pop = document.getElementById('node-popover');
            stage.scrollLeft = 0;
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const nr = node.getBoundingClientRect();
            const sr = stage.getBoundingClientRect();
            const anchorOffStage = nr.left > sr.right - 8 || nr.right < sr.left + 8;
            const vw = document.documentElement.clientWidth || window.innerWidth;
            const vh = document.documentElement.clientHeight || window.innerHeight;
            const pr = pop.getBoundingClientRect();
            const inViewport = !pop.hidden && pr.left >= -1 && pr.top >= -1 && pr.right <= vw + 1 && pr.bottom <= vh + 1;
            return {
              anchorOffStage,
              hidden: pop.hidden,
              expanded: node.getAttribute('aria-expanded'),
              inViewport,
            };
          })()`, sessionId, 5000);

          if (atZeroRes?.anchorOffStage) {
            if (!atZeroRes.hidden || atZeroRes.expanded !== 'false') {
              violations.push({
                viewId: vid,
                check: 'narrow-popover-scroll-sync',
                detail: `${label}: popover must close and reset aria-expanded="false" when anchor scrolls out of .svg-stage (${JSON.stringify(atZeroRes)})`,
              });
            } else if (openState.hasLink) {
              // State 3: Re-open, move focus inside popover, scroll anchor off-stage -> preserve focus, then Escape restores visible focus
              const reopenCoords = await session.eval(`(async () => {
                const panel = document.getElementById(${JSON.stringify(obs.panelId)});
                const stage = panel.querySelector('.svg-stage');
                const node = panel.querySelector('.node[data-node-id=' + JSON.stringify(${JSON.stringify(targetInfo.nodeId)}) + ']');
                stage.scrollLeft = stage.scrollWidth - stage.clientWidth;
                node.scrollIntoView({ block: 'center', inline: 'nearest' });
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const nr = node.getBoundingClientRect();
                const sr = stage.getBoundingClientRect();
                const vw = document.documentElement.clientWidth || window.innerWidth;
                const vh = document.documentElement.clientHeight || window.innerHeight;
                const visL = Math.max(0, sr.left, nr.left);
                const visR = Math.min(vw, sr.right, nr.right);
                const visT = Math.max(0, sr.top, nr.top);
                const visB = Math.min(vh, sr.bottom, nr.bottom);
                return { cx: Math.round((visL + visR) / 2), cy: Math.round((visT + visB) / 2) };
              })()`, sessionId, 5000);
              await dispatchTouchTap(reopenCoords.cx, reopenCoords.cy);
              const focusKeep = await session.eval(`(async () => {
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const panel = document.getElementById(${JSON.stringify(obs.panelId)});
                const stage = panel.querySelector('.svg-stage');
                const pop = document.getElementById('node-popover');
                const link = pop?.querySelector('a.pop-source-link');
                if (!pop || pop.hidden || !link) return { ok: false, reason: 'missing-reopened-link' };
                link.focus();
                await new Promise(r => requestAnimationFrame(r));
                stage.scrollLeft = 0;
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const vw = document.documentElement.clientWidth || window.innerWidth;
                const vh = document.documentElement.clientHeight || window.innerHeight;
                const pr = pop.getBoundingClientRect();
                return {
                  ok: !pop.hidden && pop.contains(document.activeElement) && pr.left >= -1 && pr.top >= -1 && pr.right <= vw + 1 && pr.bottom <= vh + 1,
                  hidden: pop.hidden,
                  focusInsidePop: pop.contains(document.activeElement),
                };
              })()`, sessionId, 5000);
              if (!focusKeep?.ok) {
                violations.push({
                  viewId: vid,
                  check: 'narrow-popover-scroll-sync',
                  detail: `${label}: popover with focus inside failed to stay open/in-viewport when anchor scrolled off-stage (${JSON.stringify(focusKeep)})`,
                });
              }
              await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
              await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
              const escRes = await session.eval(`(async () => {
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const panel = document.getElementById(${JSON.stringify(obs.panelId)});
                const stage = panel.querySelector('.svg-stage');
                const node = panel.querySelector('.node[data-node-id=' + JSON.stringify(${JSON.stringify(targetInfo.nodeId)}) + ']');
                const pop = document.getElementById('node-popover');
                const ae = document.activeElement;
                const focusIsAnchor = ae === node;
                const focusIsStage = ae === stage;
                const focusIsTarget = focusIsAnchor || focusIsStage;
                const ar = ae ? ae.getBoundingClientRect() : null;
                const sr = stage.getBoundingClientRect();
                const vw = document.documentElement.clientWidth || window.innerWidth;
                const vh = document.documentElement.clientHeight || window.innerHeight;
                const visL = Math.max(0, sr.left);
                const visR = Math.min(vw, sr.right);
                const visT = Math.max(0, sr.top);
                const visB = Math.min(vh, sr.bottom);
                const focusVisible = Boolean(
                  focusIsTarget && ar && ar.width > 0 && ar.height > 0
                  && visR > visL && visB > visT
                  && ar.right >= visL + 2 && ar.left <= visR - 2
                  && ar.bottom >= visT + 2 && ar.top <= visB - 2
                );
                return {
                  hidden: pop.hidden,
                  expanded: node.getAttribute('aria-expanded'),
                  focusIsAnchor,
                  focusIsStage,
                  focusIsTarget,
                  focusVisible,
                  activeTag: ae?.tagName || null,
                };
              })()`, sessionId, 5000);
              if (!escRes?.hidden || escRes.expanded !== 'false' || !escRes.focusIsTarget || !escRes.focusVisible) {
                violations.push({
                  viewId: vid,
                  check: 'narrow-popover-scroll-sync',
                  detail: `${label}: Escape after off-stage focused popover must close and restore visible focus (${JSON.stringify(escRes)})`,
                });
              }
            }
          } else {
            // Minor overflow: anchor stayed visible at both scroll limits -> must stay open & inside viewport, then Escape closes cleanly
            if (atZeroRes?.hidden || atZeroRes?.expanded !== 'true' || !atZeroRes?.inViewport) {
              violations.push({
                viewId: vid,
                check: 'narrow-popover-scroll-sync',
                detail: `${label}: popover closed unexpectedly or left viewport under minor overflow where anchor stayed visible (${JSON.stringify(atZeroRes)})`,
              });
            }
            await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
            await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId, 5000);
          }
        }
      }
    }

    // Restore stage scrollLeft to 0 cleanly
    await session.eval(`(() => {
      ${docPrefix}
      const stage = d.getElementById(${JSON.stringify(obs.panelId)})?.querySelector('.svg-stage');
      if (stage) stage.scrollLeft = 0;
    })()`, sessionId, 5000);
  } else {
    if (obs.stageScrollW > obs.stageClientW + 1) {
      violations.push({
        viewId: vid,
        check: 'narrow-unexpected-stage-scroll',
        detail: `${label}: unexpected .svg-stage horizontal scroll (scrollW=${obs.stageScrollW}, clientW=${obs.stageClientW}, minW=${effectiveMinW})`,
      });
    }
    if (obs.hintVisible) {
      violations.push({
        viewId: vid,
        check: 'narrow-unexpected-scroll-hint',
        detail: `${label}: .stage-scroll-hint should be hidden when stage does not overflow horizontally`,
      });
    }
  }

  return {
    label,
    obs: {
      panelId: obs.panelId,
      viewId: vid,
      minAllFontPx: obs.minAllFontPx,
      minTitleFontPx: obs.minTitleFontPx,
      svgWidth: obs.svgWidth,
      minReadableWidth: obs.minWAttrVal,
      stageClientW: obs.stageClientW,
      stageScrollW: obs.stageScrollW,
      hintVisible: obs.hintVisible,
      shouldScroll,
      activationPath,
    },
    violations,
  };
}

async function inspectEmbeddedFrameState(session, sessionId, label, opts = {}) {
  const expectedPanelId = opts.expectedPanelId ?? null;
  const switchCheckName = opts.switchCheckName || 'responsive-iframe-switch';
  const checkNarrowReadability = Boolean(opts.checkNarrowReadability);
  const waitMs = Math.max(Number.isFinite(opts.waitMs) ? opts.waitMs : 0, 1500);
  const res = await session.eval(`(async () => {
    const raf = () => new Promise(r => requestAnimationFrame(() => r()));
    const naturalHeight = (root, shell, activePanel) => {
      const activeStage = activePanel?.querySelector('.svg-stage') || null;
      const prevOv = root.style.overflow;
      const prevScrollableAttr = activePanel ? activePanel.getAttribute('data-scrollable') : null;
      root.style.overflow = 'hidden';
      let naturalFullWidthHeight = 0;
      try {
        if (activePanel && activeStage) {
          activePanel.dataset.scrollable = (activeStage.scrollWidth > activeStage.clientWidth + 1) ? '1' : '0';
        }
        naturalFullWidthHeight = Math.ceil(shell.getBoundingClientRect().height);
      } finally {
        root.style.overflow = prevOv;
        if (activePanel) {
          if (prevScrollableAttr === null) activePanel.removeAttribute('data-scrollable');
          else activePanel.setAttribute('data-scrollable', prevScrollableAttr);
        }
      }
      return naturalFullWidthHeight;
    };
    await (${pollPageCondition})(() => {
      const frame = document.getElementById('diag-frame');
      const doc = frame?.contentDocument;
      const shell = doc?.querySelector('.diagram-shell');
      if (!shell || doc.fonts?.status === 'loading' || window.__resizeCount < 1) return false;
      const expected = ${JSON.stringify(expectedPanelId)};
      const panel = doc.querySelector('.view-panel.is-active');
      const { width, height } = frame.getBoundingClientRect();
      if ((expected && panel?.id !== expected) || doc.documentElement.clientWidth > width
          || Math.abs(height - window.__lastClampedHeight) > 1) return false;
      const shellHeight = doc.documentElement.clientWidth < width - 1
        ? naturalHeight(doc.documentElement, shell, panel || doc.querySelector('.view-panel'))
        : shell.getBoundingClientRect().height;
      return Math.abs(shellHeight - window.__lastRawHeight) <= 4;
    }, ${waitMs});
    await raf(); await raf(); await raf();
    const frame = document.getElementById('diag-frame');
    if (!frame || !frame.contentWindow || !frame.contentDocument) {
      return { error: 'iframe-inaccessible' };
    }
    const w = frame.contentWindow;
    const d = frame.contentDocument;
    const root = d.documentElement;
    const shell = d.querySelector('.diagram-shell');
    if (!root || !shell) return { error: 'iframe-missing-shell' };

    const scrollH = root.scrollHeight;
    const clientH = root.clientHeight;
    const innerW = w.innerWidth;
    const clientW = root.clientWidth;
    const scrollW = root.scrollWidth;
    const sbW = innerW - clientW;
    const overflowY = w.getComputedStyle(root).overflowY;
    const shellBottomBefore = shell.getBoundingClientRect().bottom;

    const activePanel = d.querySelector('.view-panel.is-active') || d.querySelector('.view-panel');
    const naturalFullWidthHeight = naturalHeight(root, shell, activePanel);

    let scrollCheck = null;
    if (naturalFullWidthHeight > 2400 && scrollH > clientH + 1) {
      root.scrollTop = scrollH;
      w.scrollTo(0, scrollH);
      await raf();
      const atBottomTop = root.scrollTop;
      const bottomRect = shell.getBoundingClientRect().bottom;
      root.scrollTop = 0;
      w.scrollTo(0, 0);
      scrollCheck = {
        atBottomTop,
        maxScroll: scrollH - clientH,
        bottomRect,
        reachedBottom: atBottomTop >= (scrollH - clientH - 2) && bottomRect <= (clientH + 2),
      };
    }

    const visiblePanels = [...d.querySelectorAll('.view-panel')].filter(p => {
      const cs = w.getComputedStyle(p);
      const pr = p.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
    }).map(p => ({ id: p.id, active: p.classList.contains('is-active') }));

    return {
      resizeCount: window.__resizeCount || 0,
      lastRawHeight: window.__lastRawHeight || 0,
      lastClampedHeight: window.__lastClampedHeight || 0,
      iframeWidth: frame.getBoundingClientRect().width,
      scrollH,
      clientH,
      innerW,
      clientW,
      scrollW,
      sbW,
      overflowY,
      shellBottomBefore,
      naturalFullWidthHeight,
      scrollCheck,
      visiblePanels,
    };
  })()`, sessionId, 15000);

  const violations = [];
  if (!res || res.error) {
    violations.push({ viewId: '*', check: 'iframe-probe-failed', detail: `${label}: ${res?.error || 'probe failed'}` });
    return { label, res, violations };
  }
  if (res.resizeCount < 1) {
    violations.push({ viewId: '*', check: 'iframe-resize-missing', detail: `${label}: host received 0 rpr-diagram-resize messages` });
  }
  if (expectedPanelId) {
    if (res.visiblePanels.length !== 1 || res.visiblePanels[0].id !== expectedPanelId || !res.visiblePanels[0].active) {
      violations.push({
        viewId: '*',
        check: switchCheckName,
        detail: `${label}: expected active panel "${expectedPanelId}", observed ${JSON.stringify(res.visiblePanels)}`,
      });
    }
  }

  if (res.naturalFullWidthHeight <= 2400) {
    if (res.scrollH > res.clientH + 1) {
      violations.push({
        viewId: '*',
        check: 'iframe-vertical-overflow',
        detail: `${label}: scrollHeight (${res.scrollH}) > clientHeight (${res.clientH}) under fit-in-host height (${res.naturalFullWidthHeight})`,
      });
    }
    if (res.sbW > 1) {
      violations.push({
        viewId: '*',
        check: 'iframe-scrollbar-gutter',
        detail: `${label}: residual scrollbar gutter innerWidth (${res.innerW}) - clientWidth (${res.clientW}) = ${res.sbW}px (scrollHeight=${res.scrollH}, clientHeight=${res.clientH})`,
      });
    }
    if (res.scrollW > res.clientW + 1) {
      violations.push({
        viewId: '*',
        check: 'iframe-horizontal-overflow',
        detail: `${label}: scrollWidth (${res.scrollW}) > clientWidth (${res.clientW})`,
      });
    }
    const maxExpectedH = Math.max(260, res.naturalFullWidthHeight + 4);
    if (res.clientH > maxExpectedH) {
      violations.push({
        viewId: '*',
        check: 'iframe-shrink-failed',
        detail: `${label}: iframe clientHeight (${res.clientH}) did not shrink to natural content height (${res.naturalFullWidthHeight}, allowed <= ${maxExpectedH})`,
      });
    }
  } else {
    if (Math.abs(res.clientH - 2400) > 1) {
      violations.push({
        viewId: '*',
        check: 'iframe-cap-mismatch',
        detail: `${label}: natural height ${res.naturalFullWidthHeight} > 2400 expected host clamp to 2400px, observed clientHeight=${res.clientH}`,
      });
    }
    if (res.scrollW > res.clientW + 1) {
      violations.push({
        viewId: '*',
        check: 'iframe-horizontal-overflow',
        detail: `${label}: over-cap scrollWidth (${res.scrollW}) > clientWidth (${res.clientW})`,
      });
    }
    if (res.overflowY === 'hidden') {
      violations.push({
        viewId: '*',
        check: 'iframe-scroll-locked',
        detail: `${label}: over-cap root overflowY stuck at hidden`,
      });
    }
    if (res.scrollH > res.clientH + 1) {
      if (!res.scrollCheck?.reachedBottom) {
        violations.push({
          viewId: '*',
          check: 'iframe-overcap-unscrollable',
          detail: `${label}: over-cap content could not scroll cleanly to bottom (${JSON.stringify(res.scrollCheck)})`,
        });
      }
    } else if (res.shellBottomBefore > res.clientH + 2) {
      violations.push({
        viewId: '*',
        check: 'iframe-overcap-clipped',
        detail: `${label}: near-cap shell bottom (${res.shellBottomBefore}) clipped beyond clientHeight (${res.clientH})`,
      });
    }
  }
  let narrowObs = null;
  if (checkNarrowReadability) {
    const narrowChk = await inspectNarrowPanelReadability(session, sessionId, label, {
      inIframe: true,
      expectedPanelId,
      verifyPopover: false,
    });
    narrowObs = narrowChk.obs;
    violations.push(...narrowChk.violations);
  }
  return { label, res, narrowObs, violations };
}

async function extractActiveViewData(session, sessionId, panelIndex, fallbackIdx) {
  const data = await session.eval(`(() => {
    const panels = [...document.querySelectorAll('.view-panel')];
    const panel = panels[${panelIndex}];
    const svg = panel ? panel.querySelector('svg.arch-svg') : null;
    if (!svg) return { error: 'missing-svg' };
    const vb = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal : null;
    if (!vb || !(vb.width > 0 && vb.height > 0) || !Number.isFinite(vb.x) || !Number.isFinite(vb.y)) {
      return { error: 'invalid-viewbox' };
    }
    const expectedTracksAttr = svg.getAttribute('data-expected-tracks');
    if (typeof expectedTracksAttr !== 'string' || !/^\\d+$/.test(expectedTracksAttr.trim())) {
      return { error: 'missing-expected-tracks' };
    }
    const expectedTracks = Number(expectedTracksAttr.trim());
    const viewId = svg.getAttribute('data-view-id') || panel.getAttribute('data-view-panel') || 'v${fallbackIdx}';

    const zones = (${collectZonePillGeometry.toString()})(svg, false);

    const nodes = [...svg.querySelectorAll('g.node[data-node-id]')].map(n => {
      const id = n.getAttribute('data-node-id');
      const shape = n.getAttribute('data-shape') || (n.classList.contains('shape-diamond') ? 'diamond' : n.classList.contains('shape-double') ? 'double' : 'card');
      const gx = Number(n.getAttribute('data-geom-x'));
      const gy = Number(n.getAttribute('data-geom-y'));
      const gw = Number(n.getAttribute('data-geom-w'));
      const gh = Number(n.getAttribute('data-geom-h'));
      const bg = n.querySelector('.card-bg, .diamond-bg');
      const bb = bg ? bg.getBBox() : n.getBBox();
      const bgCs = bg ? getComputedStyle(bg) : null;
      const strokeWidth = bgCs ? (parseFloat(bgCs.strokeWidth) || 0) : 0;
      const strokeLinejoin = bgCs ? (bgCs.strokeLinejoin || 'miter') : 'miter';
      const strokeMiterlimit = bgCs ? (parseFloat(bgCs.strokeMiterlimit) || 4) : 4;
      const x = Number.isFinite(gx) ? gx : bb.x;
      const y = Number.isFinite(gy) ? gy : bb.y;
      const w = Number.isFinite(gw) ? gw : bb.width;
      const h = Number.isFinite(gh) ? gh : bb.height;
      const texts = [...n.querySelectorAll('text.card-title, text.card-code, text.card-summary, text.diamond-title, text.diamond-code')].map(t => {
        const tb = t.getBBox();
        return { text: t.textContent.trim(), x: tb.x, y: tb.y, w: tb.width, h: tb.height };
      });
      return { id, shape, x, y, w, h, strokeWidth, strokeLinejoin, strokeMiterlimit, texts };
    });

    const tracks = [...svg.querySelectorAll('path.edge-track')].map(p => {
      const g = p.closest('g.edge');
      const pathId = p.getAttribute('data-path-id') || (g && g.getAttribute('data-path-id')) || p.id || '';
      const edgeId = (g && g.getAttribute('data-edge-id')) || '';
      const from = (g && g.getAttribute('data-from')) || '';
      const to = (g && g.getAttribute('data-to')) || '';
      const dAttr = p.getAttribute('d') || '';
      let total = 0;
      let validTrack = true;
      let invalidReason = '';
      if (!dAttr.trim() || /\\b(NaN|Infinity|-Infinity)\\b/i.test(dAttr)) {
        validTrack = false;
        invalidReason = 'invalid d attribute';
      }
      if (validTrack) {
        try { total = p.getTotalLength(); } catch { validTrack = false; invalidReason = 'getTotalLength threw'; }
      }
      if (validTrack && (!Number.isFinite(total) || total <= 0.1)) {
        validTrack = false;
        invalidReason = 'non-positive totalLength ' + total;
      }
      const pts = [];
      if (validTrack) {
        const step = 4;
        const count = Math.max(2, Math.ceil(total / step));
        for (let i = 0; i <= count; i += 1) {
          const pt = p.getPointAtLength(Math.min(total, (total * i) / count));
          if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
            validTrack = false;
            invalidReason = 'non-finite sampled point';
            break;
          }
          pts.push([pt.x, pt.y]);
        }
      }
      const startPt = pts.length ? pts[0] : null;
      const endPt = pts.length ? pts[pts.length - 1] : null;
      const sw = parseFloat(getComputedStyle(p).strokeWidth || '1.75') || 1.75;
      let bbox = null;
      if (validTrack) {
        const bb = p.getBBox();
        bbox = { x: bb.x, y: bb.y, w: bb.width, h: bb.height };
      }
      return {
        pathId, edgeId, from, to, strokeWidth: sw,
        validTrack, invalidReason,
        pts, startPt, endPt, bbox,
      };
    });

    const pills = [...svg.querySelectorAll('g.edge-label-group')].map(g => {
      const r = g.querySelector('rect.edge-pill');
      const t = g.querySelector('text.edge-pill-text');
      const rb = r ? r.getBBox() : { x: 0, y: 0, width: 0, height: 0 };
      const rx = r ? (parseFloat(r.getAttribute('rx') || '11') || 11) : 11;
      const tb = t ? t.getBBox() : null;
      return {
        pathId: g.getAttribute('data-path-id') || '',
        edgeId: g.getAttribute('data-edge-id') || '',
        text: t ? t.textContent.trim() : '',
        rx,
        rect: { x: rb.x, y: rb.y, w: rb.width, h: rb.height },
        textBox: tb ? { x: tb.x, y: tb.y, w: tb.width, h: tb.height } : null,
      };
    });

    return {
      viewId,
      viewBox: { x: vb.x, y: vb.y, w: vb.width, h: vb.height },
      expectedTracks,
      minReadableWidth: svg.getAttribute('data-min-readable-width'),
      zones,
      nodes,
      tracks,
      pills,
    };
  })()`, sessionId, 15000);
  const detail = data?.zones && zonePillMeasurementError(data.zones);
  return detail ? { error: 'zone-pill-unmeasurable', detail } : data;
}

export async function verifyFlowGeometry(diagramPath, opts = {}) {
  const absPath = resolve(diagramPath);
  if (!existsSync(absPath)) {
    return { status: 'UNVERIFIED', reason: 'diagram-missing', diagramPath: absPath, violations: [] };
  }
  let diagramSha256;
  try {
    if (!statSync(absPath).isFile()) {
      return { status: 'UNVERIFIED', reason: 'diagram-not-a-file', diagramPath: absPath, violations: [] };
    }
    diagramSha256 = sha256File(absPath);
  } catch (err) {
    return { status: 'UNVERIFIED', reason: 'diagram-unreadable', diagramPath: absPath, detail: err.message, violations: [] };
  }

  if (typeof globalThis.WebSocket !== 'function') {
    return {
      status: 'UNVERIFIED',
      reason: 'node-websocket-unavailable',
      diagramPath: absPath,
      diagramSha256,
      detail: 'Global WebSocket is unavailable; requires Node.js >= 22.4',
      violations: [],
    };
  }

  const browserExe = discoverBrowser(opts.browserPath ?? null);
  if (!browserExe) {
    return {
      status: 'UNVERIFIED',
      reason: 'browser-not-found',
      diagramPath: absPath,
      diagramSha256,
      hint: 'Pass --browser <exe> or set LIVE_DIAGRAM_BROWSER_PATH / CHROME_PATH',
      violations: [],
    };
  }

  const fontTimeoutMs = Number.isFinite(opts.fontTimeoutMs) ? opts.fontTimeoutMs : 5000;
  const run = async (session, sessionId, profileDir, host, lease) => {
    const navigate = async (url, timeoutMs = 15000) => {
      if (lease) return lease.navigate(sessionId, url, { timeoutMs });
      const loaded = session.waitForEvent('Page.loadEventFired', timeoutMs);
      await Promise.all([loaded, session.send('Page.navigate', { url }, sessionId, timeoutMs)]);
    };
    const fontNetworkFailures = [];
    session.onEvent('Network.loadingFailed', (params, sid) => {
      if (sid === sessionId && params?.type === 'Font') {
        fontNetworkFailures.push(params.errorText || 'font network load failed');
      }
    });

    await navigate(pathToFileURL(absPath).href);

    const fontError = await checkDiagramFonts(session, sessionId, fontTimeoutMs, fontNetworkFailures);
    if (fontError) {
      return {
        status: 'UNVERIFIED',
        ...fontError,
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        violations: [],
      };
    }

    const meta = await session.eval(`(() => {
      const shell = document.querySelector('.diagram-shell');
      const panels = [...document.querySelectorAll('.view-panel')];
      const tabs = [...document.querySelectorAll('.tab-btn')];
      const roleTabs = [...document.querySelectorAll('[role="tab"]')];
      const expectedViewsAttr = shell ? shell.getAttribute('data-expected-views') : null;
      const validExpectedViews = typeof expectedViewsAttr === 'string' && /^[1-9]\\d*$/.test(expectedViewsAttr.trim());
      const layoutModeAttr = shell ? shell.getAttribute('data-layout-mode') : null;
      return {
        diagramId: shell ? (shell.getAttribute('data-diagram-id') || '') : '',
        hasContract: shell ? shell.getAttribute('data-geometry-contract') === '1' : false,
        layoutModeAttr,
        expectedViews: validExpectedViews ? Number(expectedViewsAttr.trim()) : null,
        panelCount: panels.length,
        tabCount: tabs.length,
        roleTabCount: roleTabs.length,
        panelsMeta: panels.map((p, idx) => ({
          domIndex: idx,
          id: p.id || '',
          viewId: p.getAttribute('data-view-panel') || '',
          role: p.getAttribute('role'),
          labelledBy: p.getAttribute('aria-labelledby'),
          minWidthAttr: p.getAttribute('data-layout-min-width'),
          nextMinWidthAttr: p.getAttribute('data-layout-next-min-width'),
        })),
      };
    })()`, sessionId, 10000);

    if (!meta || !meta.hasContract || !Number.isInteger(meta.expectedViews) || meta.expectedViews < 1) {
      return {
        status: 'UNVERIFIED',
        reason: 'missing-geometry-contract-metadata',
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        detail: 'Diagram does not declare data-geometry-contract="1" and valid positive integer data-expected-views',
        violations: [],
      };
    }

    const layoutMode = meta.layoutModeAttr === null || meta.layoutModeAttr === '' ? 'tabs' : meta.layoutModeAttr;
    if (layoutMode !== 'tabs' && layoutMode !== 'responsive') {
      return {
        status: 'UNVERIFIED',
        reason: 'invalid-layout-mode',
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        detail: `Unsupported data-layout-mode="${meta.layoutModeAttr}"`,
        violations: [],
      };
    }

    const diagramId = typeof meta.diagramId === 'string' && meta.diagramId.trim() ? meta.diagramId : '';
    if (!diagramId) {
      return {
        status: 'UNVERIFIED',
        reason: 'missing-diagram-id',
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        layoutMode,
        detail: 'Diagram shell does not declare non-empty data-diagram-id required for embedded iframe verification',
        violations: [],
      };
    }

    const summarizeEmbeddedCheck = chk => {
      const r = chk.res;
      const overcapBranch = !r || r.error ? 'error'
        : r.naturalFullWidthHeight <= 2400 ? 'fit'
        : (r.scrollH > r.clientH + 1 ? 'scrollable' : 'near-cap-visible');
      return {
        label: chk.label,
        naturalFullWidthHeight: r?.naturalFullWidthHeight,
        scrollH: r?.scrollH,
        clientH: r?.clientH,
        sbW: r?.sbW,
        shellBottomBefore: r?.shellBottomBefore,
        reachedBottom: r?.scrollCheck?.reachedBottom ?? null,
        overcapBranch,
        activePanels: r?.visiblePanels?.map(p => p.id) ?? [],
        violations: chk.violations.length,
      };
    };

    if (meta.panelCount !== meta.expectedViews) {
      return {
        status: 'FAIL',
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        layoutMode,
        expectedViews: meta.expectedViews,
        observedViews: meta.panelCount,
        views: [],
        violations: [{ viewId: '*', check: 'completeness', detail: `expected ${meta.expectedViews} views, observed ${meta.panelCount} panels` }],
      };
    }

    const viewSummaries = [];
    const allViolations = [];
    const allAdvisories = [];
    const seenViewIds = new Set();
    const embeddedStates = [];
    const narrowResults = [];

    if (layoutMode === 'responsive') {
      if (meta.expectedViews < 2 || meta.expectedViews > 3) {
        allViolations.push({ viewId: '*', check: 'responsive-breakpoints', detail: `responsive layoutMode requires 2 to 3 panels (found ${meta.expectedViews})` });
      }
      if (meta.tabCount > 0 || meta.roleTabCount > 0) {
        allViolations.push({ viewId: '*', check: 'unexpected-responsive-tabs', detail: `responsive layoutMode must render 0 reader-facing tabs (found .tab-btn=${meta.tabCount}, [role="tab"]=${meta.roleTabCount})` });
      }
      for (const pm of meta.panelsMeta) {
        if (pm.role === 'tabpanel' || pm.labelledBy !== null) {
          allViolations.push({ viewId: pm.viewId || '*', check: 'responsive-panel-aria', detail: `responsive panel "${pm.id}" must not declare role="tabpanel" or aria-labelledby` });
        }
      }

      const parsedPanels = [];
      let breakpointsValid = true;
      const seenBps = new Set();
      for (const pm of meta.panelsMeta) {
        if (typeof pm.minWidthAttr !== 'string' || !/^(0|[1-9]\d*)$/.test(pm.minWidthAttr.trim())) {
          breakpointsValid = false;
          allViolations.push({ viewId: pm.viewId || '*', check: 'responsive-breakpoints', detail: `panel "${pm.id}" missing valid non-negative integer data-layout-min-width` });
          continue;
        }
        const minW = Number(pm.minWidthAttr.trim());
        if (seenBps.has(minW)) {
          breakpointsValid = false;
          allViolations.push({ viewId: pm.viewId || '*', check: 'responsive-breakpoints', detail: `duplicate data-layout-min-width=${minW}` });
        }
        seenBps.add(minW);
        parsedPanels.push({ ...pm, minWidth: minW });
      }
      parsedPanels.sort((a, b) => a.minWidth - b.minWidth);
      if (breakpointsValid && parsedPanels.length >= 2) {
        if (parsedPanels[0].minWidth !== 0) {
          breakpointsValid = false;
          allViolations.push({ viewId: '*', check: 'responsive-breakpoints', detail: `responsive breakpoints must start at 0 (smallest observed: ${parsedPanels[0].minWidth})` });
        }
        for (let i = 0; i < parsedPanels.length; i += 1) {
          const p = parsedPanels[i];
          if (i >= 1 && p.minWidth < 320) {
            breakpointsValid = false;
            allViolations.push({ viewId: p.viewId || '*', check: 'responsive-breakpoints', detail: `positive responsive breakpoint must be >= 320 (got ${p.minWidth})` });
          }
          if (i < parsedPanels.length - 1) {
            const expectedNext = parsedPanels[i + 1].minWidth;
            const actualNext = (typeof p.nextMinWidthAttr === 'string' && /^[1-9]\d*$/.test(p.nextMinWidthAttr.trim()))
              ? Number(p.nextMinWidthAttr.trim())
              : null;
            if (actualNext !== expectedNext) {
              breakpointsValid = false;
              allViolations.push({
                viewId: p.viewId || '*',
                check: 'responsive-breakpoints',
                detail: `panel "${p.id}" data-layout-next-min-width="${p.nextMinWidthAttr}" does not match next breakpoint ${expectedNext} (gap or overlap)`,
              });
            }
          } else if (p.nextMinWidthAttr !== null) {
            breakpointsValid = false;
            allViolations.push({
              viewId: p.viewId || '*',
              check: 'responsive-breakpoints',
              detail: `widest panel "${p.id}" must omit data-layout-next-min-width (got "${p.nextMinWidthAttr}")`,
            });
          }
        }
      } else {
        breakpointsValid = false;
      }

      if (breakpointsValid) {
        const desktopPanel = selectDesktopEmbeddedView(parsedPanels);
        const breakpoints = parsedPanels.map(p => p.minWidth);
        const fallbackW = Math.min(390, breakpoints[1] - 1);
        const boundarySet = new Set([fallbackW]);
        for (let i = 1; i < breakpoints.length; i += 1) {
          const b = breakpoints[i];
          boundarySet.add(b - 1);
          boundarySet.add(b);
          boundarySet.add(b + 1);
        }
        const boundaryWidths = [...boundarySet].sort((a, b) => a - b);
        const repWidths = parsedPanels.map((_, i) => {
          if (i === 0) return fallbackW;
          if (i < parsedPanels.length - 1) return Math.floor((breakpoints[i] + breakpoints[i + 1] - 1) / 2);
          return Math.max(breakpoints[breakpoints.length - 1] + 120, 1440);
        });

        // Step R1: Verify JS-enabled breakpoint switching across every boundary width (b_m-1, b_m, b_m+1, fallback)
        for (const w of boundaryWidths) {
          const expIdx = expectedBreakpointPanelIndex(w, breakpoints);
          const expPanel = parsedPanels[expIdx];
          await session.send('Emulation.setDeviceMetricsOverride', { width: w, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          const obs = await session.eval(`(async () => {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const panels = [...document.querySelectorAll('.view-panel')];
            const visible = panels.filter(p => {
              const cs = getComputedStyle(p);
              const pr = p.getBoundingClientRect();
              return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
            }).map(p => ({ id: p.id, active: p.classList.contains('is-active') }));
            const activeIds = panels.filter(p => p.classList.contains('is-active')).map(p => p.id);
            return { visible, activeIds };
          })()`, sessionId, 10000);
          if (!obs || obs.visible.length !== 1 || obs.visible[0].id !== expPanel.id || !obs.visible[0].active || obs.activeIds.length !== 1 || obs.activeIds[0] !== expPanel.id) {
            allViolations.push({
              viewId: expPanel.viewId || '*',
              check: 'responsive-breakpoint-switch',
              detail: `JS width ${w}px expected sole active panel "${expPanel.id}", observed visible=${JSON.stringify(obs?.visible)} active=${JSON.stringify(obs?.activeIds)}`,
            });
          }
        }

        // Step R2: Per-panel 8-criterion SVG geometry check + popover check
        for (let i = 0; i < parsedPanels.length; i += 1) {
          const targetPanel = parsedPanels[i];
          const w = repWidths[i];
          await session.send('Emulation.setDeviceMetricsOverride', { width: w, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          const activation = await session.eval(`(async () => {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const panels = [...document.querySelectorAll('.view-panel')];
            const panel = panels[${targetPanel.domIndex}];
            if (!panel) return { ok: false, reason: 'missing panel' };
            const visible = panels.filter(p => {
              const cs = getComputedStyle(p);
              const pr = p.getBoundingClientRect();
              return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
            });
            if (visible.length !== 1 || visible[0] !== panel || !panel.classList.contains('is-active')) {
              return { ok: false, reason: 'expected sole active panel ' + panel.id + ', found ' + visible.map(x => x.id).join(',') };
            }
            const svg = panel.querySelector('svg.arch-svg');
            if (!svg) return { ok: false, reason: 'missing svg.arch-svg' };
            const sRect = svg.getBoundingClientRect();
            if (!(sRect.width > 0 && sRect.height > 0)) return { ok: false, reason: 'non-positive svg size' };
            // Verify popover open + Escape close on active panel's first node
            const firstNode = panel.querySelector('.node[data-node-id]');
            let popOk = false;
            if (firstNode) {
              firstNode.dispatchEvent(new MouseEvent('click', { bubbles: true }));
              const pop = document.getElementById('node-popover');
              const opened = Boolean(pop && !pop.hidden && (document.getElementById('pop-title')?.textContent?.trim() || ''));
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              popOk = opened && Boolean(pop && pop.hidden);
            }
            return { ok: true, panelIndex: ${targetPanel.domIndex}, popOk };
          })()`, sessionId, 10000);

          if (!activation?.ok) {
            return {
              status: 'UNVERIFIED',
              reason: 'responsive-panel-invalid',
              diagramPath: absPath,
              diagramSha256,
              browserPath: browserExe,
              layoutMode,
              detail: `Responsive panel "${targetPanel.id}" at ${w}px: ${activation?.reason || 'activation failed'}`,
              violations: allViolations,
            };
          }
          if (!activation.popOk) {
            allViolations.push({ viewId: targetPanel.viewId || '*', check: 'responsive-popover', detail: `popover click/Escape check failed on panel "${targetPanel.id}" at ${w}px` });
          }

          const viewData = await extractActiveViewData(session, sessionId, activation.panelIndex, i);
          if (!viewData || viewData.error) {
            return {
              status: 'UNVERIFIED',
              reason: viewData?.error || 'svg-extraction-failed',
              diagramPath: absPath,
              diagramSha256,
              browserPath: browserExe,
              layoutMode,
              detail: `View index ${i}: ${viewData?.detail || viewData?.error || 'Could not extract SVG data'}`,
              violations: allViolations,
            };
          }
          if (seenViewIds.has(viewData.viewId)) {
            allViolations.push({ viewId: viewData.viewId, check: 'completeness', detail: `duplicate viewId "${viewData.viewId}" across panels` });
          }
          seenViewIds.add(viewData.viewId);
          const summary = evaluateViewGeometry(viewData, targetPanel === desktopPanel);
          viewSummaries.push({
            viewId: summary.viewId,
            minWidth: targetPanel.minWidth,
            expectedTracks: summary.expectedTracks,
            observedTracks: summary.observedTracks,
            observedPills: summary.observedPills,
            observedNodes: summary.observedNodes,
            unboundEndpoints: summary.unboundEndpoints,
            layoutMetrics: summary.layoutMetrics,
            violationCount: summary.violations.length,
          });
          allViolations.push(...summary.violations);
          allAdvisories.push(...summary.advisories);
        }

        // Verify pause/resume motion state persists across responsive layout switch (OS prefers-reduced-motion agnostic)
        if (parsedPanels.length >= 2) {
          await session.send('Emulation.setDeviceMetricsOverride', { width: repWidths[0], height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          const toggleStart = await session.eval(`(async () => {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const btn = document.getElementById('toggle-motion');
            if (!btn) return { ok: false };
            const initialPaused = document.documentElement.dataset.motion === 'paused';
            const targetPaused = !initialPaused;
            btn.click();
            const nowPaused = document.documentElement.dataset.motion === 'paused';
            const pressedOk = btn.getAttribute('aria-pressed') === String(targetPaused);
            return { ok: nowPaused === targetPaused && pressedOk, initialPaused, targetPaused };
          })()`, sessionId, 5000);
          await session.send('Emulation.setDeviceMetricsOverride', { width: repWidths[parsedPanels.length - 1], height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          const toggleAfterResize = await session.eval(`(async () => {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const targetPaused = ${JSON.stringify(Boolean(toggleStart?.targetPaused))};
            const initialPaused = ${JSON.stringify(Boolean(toggleStart?.initialPaused))};
            const persisted = (document.documentElement.dataset.motion === 'paused') === targetPaused;
            const btn = document.getElementById('toggle-motion');
            if (btn) btn.click();
            const restored = (document.documentElement.dataset.motion === 'paused') === initialPaused
              && btn?.getAttribute('aria-pressed') === String(initialPaused);
            return persisted && restored;
          })()`, sessionId, 5000);
          if (!toggleStart?.ok || !toggleAfterResize) {
            allViolations.push({ viewId: '*', check: 'responsive-motion-toggle', detail: 'pause/resume motion state failed to persist across responsive layout switch' });
          }
        }

        // Step R2.5: Standalone narrow-viewport readability, scroll & touch-tap popover check (fallbackW if <390 AND exact 390px)
        const narrowRespWidths = fallbackW < 390 ? [fallbackW, 390] : [390];
        for (const nw of narrowRespWidths) {
          const expPanel = parsedPanels[expectedBreakpointPanelIndex(nw, breakpoints)];
          await session.send('Emulation.setDeviceMetricsOverride', { width: nw, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          const nChk = await inspectNarrowPanelReadability(session, sessionId, `responsive-standalone-${nw}px`, {
            inIframe: false,
            expectedPanelId: expPanel.id,
            verifyPopover: true,
          });
          narrowResults.push({ ...nChk.obs, label: nChk.label, violations: nChk.violations.length });
          allViolations.push(...nChk.violations);
        }

        // Step R3: No-JS cold navigation check across every boundary width
        const inspectNoJs = async (noJsSession, noJsSessionId, noJsLease) => {
          const firstW = boundaryWidths[0];
          await noJsSession.send('Emulation.setDeviceMetricsOverride', { width: firstW, height: 960, deviceScaleFactor: 1, mobile: false }, noJsSessionId, 10000);
          if (noJsLease) {
            await noJsLease.navigate(noJsSessionId, pathToFileURL(absPath).href);
          } else {
            const noJsLoaded = noJsSession.waitForEvent('Page.loadEventFired', 15000);
            await Promise.all([
              noJsLoaded,
              noJsSession.send('Page.navigate', { url: pathToFileURL(absPath).href }, noJsSessionId, 15000),
            ]);
          }
          for (const w of boundaryWidths) {
            const expPanel = parsedPanels[expectedBreakpointPanelIndex(w, breakpoints)];
            await noJsSession.send('Emulation.setDeviceMetricsOverride', { width: w, height: 960, deviceScaleFactor: 1, mobile: false }, noJsSessionId, 10000);
            const noJsObs = await noJsSession.eval(`(() => {
              void document.body.offsetWidth;
              const hasDataJs = document.documentElement.hasAttribute('data-js');
              const visible = [...document.querySelectorAll('.view-panel')].filter(p => {
                const cs = getComputedStyle(p);
                const pr = p.getBoundingClientRect();
                return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
              }).map(p => p.id);
              return { hasDataJs, visible };
            })()`, noJsSessionId, 10000);
            if (!noJsObs || noJsObs.hasDataJs || noJsObs.visible.length !== 1 || noJsObs.visible[0] !== expPanel.id) {
              allViolations.push({
                viewId: expPanel.viewId || '*',
                check: 'responsive-nojs-media',
                detail: `no-JS width ${w}px expected hasDataJs=false and sole visible panel "${expPanel.id}", observed ${JSON.stringify(noJsObs)}`,
              });
            }
          }
        };
        const disableScripts = (noJsSession, sid) =>
          noJsSession.send('Emulation.setScriptExecutionDisabled', { value: true }, sid, 10000);
        if (host) {
          // A simultaneously attached No-JS page always has its own transport and context.
          await host.withPage({
            beforeNavigate: disableScripts,
            fallback: () => evalInBrowser(absPath, null, {
              browserPath: browserExe, beforeNavigate: disableScripts,
              run: inspectNoJs,
            }),
          }, inspectNoJs);
        } else {
          const { targetId: noJsTargetId } = await session.send('Target.createTarget', { url: 'about:blank' }, undefined, 10000);
          try {
            const { sessionId: noJsSessionId } = await session.send('Target.attachToTarget', { targetId: noJsTargetId, flatten: true }, undefined, 10000);
            await session.send('Page.enable', {}, noJsSessionId, 10000);
            await session.send('Runtime.enable', {}, noJsSessionId, 10000);
            await disableScripts(session, noJsSessionId);
            await inspectNoJs(session, noJsSessionId);
          } finally {
            try { await session.send('Target.closeTarget', { targetId: noJsTargetId }, undefined, 5000); } catch {}
          }
        }

        // Step R4: Embedded iframe live-resize, shrink, 390px narrow readability & zero-scrollbar check
        {
          const widestEmb = Math.max(breakpoints[breakpoints.length - 1] + 40, 960);
          const midEmbWidths = parsedPanels.slice(1, -1).map((_, idx) => Math.floor((breakpoints[idx + 1] + breakpoints[idx + 2] - 1) / 2));
          const embWidths = [
            widestEmb,
            ...midEmbWidths,
            ...(fallbackW < 390 ? [fallbackW, 390] : [390]),
            widestEmb,
          ];
          const hostHtmlPath = join(profileDir, '__embedded-flow-host.html');
          writeFileSync(hostHtmlPath, buildEmbeddedHostHtml(pathToFileURL(absPath).href, diagramId, widestEmb), 'utf8');
          await session.send('Emulation.setDeviceMetricsOverride', { width: Math.max(1440, widestEmb + 64), height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
          await navigate(pathToFileURL(hostHtmlPath).href);
          for (let stepIdx = 0; stepIdx < embWidths.length; stepIdx += 1) {
            const ew = embWidths[stepIdx];
            if (stepIdx > 0) {
              await session.eval(`(() => { document.getElementById('diag-frame').style.width = '${ew}px'; })()`, sessionId, 5000);
            }
            const expPanel = parsedPanels[expectedBreakpointPanelIndex(ew, breakpoints)];
            const chk = await inspectEmbeddedFrameState(session, sessionId, `responsive-iframe-${ew}px-#${stepIdx}`, {
              expectedPanelId: expPanel.id,
              switchCheckName: 'responsive-iframe-switch',
              checkNarrowReadability: ew <= 390,
            });
            embeddedStates.push({ ...summarizeEmbeddedCheck(chk), ...(chk.narrowObs ? { narrow: chk.narrowObs } : {}) });
            allViolations.push(...chk.violations);
          }
          // Verify #diagram-source-index open -> close shrink inside embedded iframe
          const widestPanelId = parsedPanels[expectedBreakpointPanelIndex(widestEmb, breakpoints)].id;
          await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = true; })()`, sessionId, 5000);
          const idxOpen = await inspectEmbeddedFrameState(session, sessionId, `responsive-iframe-${widestEmb}px-index-open`, {
            expectedPanelId: widestPanelId,
            switchCheckName: 'responsive-iframe-switch',
          });
          embeddedStates.push(summarizeEmbeddedCheck(idxOpen));
          allViolations.push(...idxOpen.violations);
          await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = false; })()`, sessionId, 5000);
          const idxClose = await inspectEmbeddedFrameState(session, sessionId, `responsive-iframe-${widestEmb}px-index-close`, {
            expectedPanelId: widestPanelId,
            switchCheckName: 'responsive-iframe-switch',
          });
          embeddedStates.push(summarizeEmbeddedCheck(idxClose));
          allViolations.push(...idxClose.violations);
        }
      }
    } else {
      if (meta.expectedViews > 1 && meta.tabCount !== meta.expectedViews) {
        return {
          status: 'UNVERIFIED',
          reason: 'tab-switch-failed',
          diagramPath: absPath,
          diagramSha256,
          browserPath: browserExe,
          layoutMode,
          detail: `expected ${meta.expectedViews} tabs, observed ${meta.tabCount}`,
          violations: [],
        };
      }

      const tabPanelIds = [];
      for (let vIdx = 0; vIdx < meta.expectedViews; vIdx += 1) {
        const activation = await session.eval(`(async () => {
          const panels = [...document.querySelectorAll('.view-panel')];
          const tabs = [...document.querySelectorAll('.tab-btn')];
          const isMulti = ${meta.expectedViews} > 1;
          let expectedPanel = panels[${vIdx}];
          if (isMulti) {
            const tab = tabs[${vIdx}];
            if (!tab) return { ok: false, reason: 'missing tab' };
            const tabId = tab.id;
            if (!tabId) return { ok: false, reason: 'tab missing id' };
            const allWithId = [...document.querySelectorAll('[id]')];
            const tabMatches = allWithId.filter(el => el.id === tabId);
            if (tabMatches.length !== 1 || tabMatches[0] !== tab) {
              return { ok: false, reason: 'tab id does not uniquely resolve to current tab in document: ' + tabId };
            }
            const controlsId = tab.getAttribute('aria-controls');
            if (!controlsId) return { ok: false, reason: 'tab missing aria-controls' };
            const controlledAll = allWithId.filter(el => el.id === controlsId);
            const controlledPanels = panels.filter(p => p.id === controlsId);
            if (controlledAll.length !== 1 || controlledPanels.length !== 1 || controlledAll[0] !== controlledPanels[0]) {
              return { ok: false, reason: 'aria-controls does not uniquely resolve to target panel in document: ' + controlsId };
            }
            expectedPanel = controlledPanels[0];
            const labelledBy = expectedPanel.getAttribute('aria-labelledby');
            if (!labelledBy || labelledBy !== tabId) {
              return { ok: false, reason: 'bidirectional tab/panel binding mismatch: tab ' + tabId + ' controls ' + controlsId + ' whose aria-labelledby is ' + String(labelledBy) };
            }
            tab.click();
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const selectedTabs = tabs.filter(t => t.getAttribute('aria-selected') === 'true' || t.classList.contains('is-selected'));
            if (selectedTabs.length !== 1 || selectedTabs[0] !== tab || tab.getAttribute('aria-selected') !== 'true' || !tab.classList.contains('is-selected')) {
              return { ok: false, reason: 'expected unique selected tab matching clicked tab ' + tabId };
            }
          }
          if (!expectedPanel) return { ok: false, reason: 'missing panel' };
          const visiblePanels = panels.filter(p => {
            const cs = getComputedStyle(p);
            const pr = p.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
          });
          if (visiblePanels.length !== 1) {
            return { ok: false, reason: 'expected exactly 1 visible panel with layout area, found ' + visiblePanels.length };
          }
          if (visiblePanels[0] !== expectedPanel || !expectedPanel.classList.contains('is-active')) {
            return { ok: false, reason: 'visible panel does not match active target panel' };
          }
          const activeClassPanels = panels.filter(p => p.classList.contains('is-active'));
          if (activeClassPanels.length !== 1 || activeClassPanels[0] !== expectedPanel) {
            return { ok: false, reason: 'expected exactly 1 panel with is-active class, found ' + activeClassPanels.length };
          }
          const svg = expectedPanel.querySelector('svg.arch-svg');
          if (!svg) return { ok: false, reason: 'active panel missing svg.arch-svg' };
          const sRect = svg.getBoundingClientRect();
          if (!(sRect.width > 0 && sRect.height > 0)) {
            return { ok: false, reason: 'active svg has non-positive rendered size' };
          }
          return { ok: true, panelIndex: panels.indexOf(expectedPanel), panelId: expectedPanel.id };
        })()`, sessionId, 10000);

        if (!activation?.ok) {
          return {
            status: 'UNVERIFIED',
            reason: meta.expectedViews > 1 ? 'tab-switch-failed' : 'active-panel-invalid',
            diagramPath: absPath,
            diagramSha256,
            browserPath: browserExe,
            layoutMode,
            detail: `View index ${vIdx}: ${activation?.reason || 'activation failed'}`,
            violations: allViolations,
          };
        }
        tabPanelIds.push(activation.panelId);

        const viewData = await extractActiveViewData(session, sessionId, activation.panelIndex, vIdx);
        if (!viewData || viewData.error) {
          return {
            status: 'UNVERIFIED',
            reason: viewData?.error || 'svg-extraction-failed',
            diagramPath: absPath,
            diagramSha256,
            browserPath: browserExe,
            layoutMode,
            detail: `View index ${vIdx}: ${viewData?.detail || viewData?.error || 'Could not extract SVG data'}`,
            violations: allViolations,
          };
        }

        if (seenViewIds.has(viewData.viewId)) {
          allViolations.push({
            viewId: viewData.viewId,
            check: 'completeness',
            detail: `duplicate viewId "${viewData.viewId}" across panels`,
          });
        }
        seenViewIds.add(viewData.viewId);

        const summary = evaluateViewGeometry(viewData);
        viewSummaries.push({
          viewId: summary.viewId,
          expectedTracks: summary.expectedTracks,
          observedTracks: summary.observedTracks,
          observedPills: summary.observedPills,
          observedNodes: summary.observedNodes,
          unboundEndpoints: summary.unboundEndpoints,
          layoutMetrics: summary.layoutMetrics,
          violationCount: summary.violations.length,
        });
        allViolations.push(...summary.violations);
        allAdvisories.push(...summary.advisories);
      }

      // Standalone 390px narrow-viewport readability, real-input scroll & touch-tap popover sync across all tabs
      await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
      for (let vIdx = 0; vIdx < meta.expectedViews; vIdx += 1) {
        if (meta.expectedViews > 1) {
          await session.eval(`(() => { const t = document.querySelectorAll('.tab-btn')[${vIdx}]; if (t) t.click(); })()`, sessionId, 5000);
        }
        const nChk = await inspectNarrowPanelReadability(session, sessionId, `tabs-standalone-390px-v${vIdx}`, {
          inIframe: false,
          expectedPanelId: tabPanelIds[vIdx] || null,
          verifyPopover: true,
        });
        narrowResults.push({ ...nChk.obs, label: nChk.label, violations: nChk.violations.length });
        allViolations.push(...nChk.violations);
      }
      await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);

      // Embedded iframe sizing, high->low->high shrink, index open->close shrink, 390px narrow readability & zero-scrollbar check
      {
        const hostHtmlPath = join(profileDir, '__embedded-flow-host.html');
        writeFileSync(hostHtmlPath, buildEmbeddedHostHtml(pathToFileURL(absPath).href, diagramId, 960), 'utf8');
        await navigate(pathToFileURL(hostHtmlPath).href);
        const checkTabsAtWidth = async (ew, checkIndexToggle) => {
          await session.eval(`(() => { document.getElementById('diag-frame').style.width = '${ew}px'; })()`, sessionId, 5000);
          const tabSeq = meta.expectedViews > 1
            ? [...Array.from({ length: meta.expectedViews }, (_, i) => i), 0]
            : [0];
          for (let sIdx = 0; sIdx < tabSeq.length; sIdx += 1) {
            const tIdx = tabSeq[sIdx];
            if (meta.expectedViews > 1) {
              await session.eval(`(() => { const t = document.getElementById('diag-frame').contentDocument?.querySelectorAll('.tab-btn')?.[${tIdx}]; if (t) t.click(); })()`, sessionId, 5000);
            }
            const chk = await inspectEmbeddedFrameState(session, sessionId, `tabs-iframe-${ew}px-v${tIdx}-step${sIdx}`, {
              expectedPanelId: tabPanelIds[tIdx] || null,
              switchCheckName: 'tabs-iframe-switch',
              checkNarrowReadability: ew <= 390,
            });
            embeddedStates.push({ ...summarizeEmbeddedCheck(chk), ...(chk.narrowObs ? { narrow: chk.narrowObs } : {}) });
            allViolations.push(...chk.violations);
          }
          if (checkIndexToggle) {
            const activeAfterSeq = tabPanelIds[tabSeq[tabSeq.length - 1]] || null;
            await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = true; })()`, sessionId, 5000);
            const idxOpen = await inspectEmbeddedFrameState(session, sessionId, `tabs-iframe-${ew}px-index-open`, {
              expectedPanelId: activeAfterSeq,
              switchCheckName: 'tabs-iframe-switch',
            });
            embeddedStates.push(summarizeEmbeddedCheck(idxOpen));
            allViolations.push(...idxOpen.violations);
            await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = false; })()`, sessionId, 5000);
            const idxClose = await inspectEmbeddedFrameState(session, sessionId, `tabs-iframe-${ew}px-index-close`, {
              expectedPanelId: activeAfterSeq,
              switchCheckName: 'tabs-iframe-switch',
            });
            embeddedStates.push(summarizeEmbeddedCheck(idxClose));
            allViolations.push(...idxClose.violations);
          }
        };
        await checkTabsAtWidth(960, true);
        await checkTabsAtWidth(500, true);
        await checkTabsAtWidth(390, false);
      }
    }

    return {
      status: allViolations.length ? 'FAIL' : 'PASS',
      diagramPath: absPath,
      diagramSha256,
      browserPath: browserExe,
      layoutMode,
      expectedViews: meta.expectedViews,
      observedViews: viewSummaries.length,
      views: viewSummaries,
      narrowCheck: narrowResults,
      embeddedCheck: embeddedStates,
      violations: allViolations,
      advisories: allAdvisories,
      limitations: [
        'Geometry checks serve as an approximate visual guardrail in SVG user coordinates and do not replace human screenshot inspection of curved-corner clarity, narrow-viewport legibility, or diagram semantics.',
        'Edges omitting from/to bindings are counted under unboundEndpoints and remain unverified for endpoint attachment.',
      ],
    };
  };

  const runCold = async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'live-diagram-flow-profile-'));
    let child = null;
    let session = null;
    try {
      const launched = await launchBrowser(browserExe, profileDir);
      child = launched.child;

      session = new CdpSession(launched.browserWsUrl);
      await session.connect(10000);
      const { targetId } = await session.send('Target.createTarget', { url: 'about:blank' }, undefined, 10000);
      const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: true }, undefined, 10000);
      await session.send('Page.enable', {}, sessionId, 10000);
      await session.send('Runtime.enable', {}, sessionId, 10000);
      await session.send('Network.enable', {}, sessionId, 10000);
      return await run(session, sessionId, profileDir, null);
    } catch (err) {
      child ??= err?.child;
      throw err;
    } finally {
      await terminateBrowserAndCleanProfile(child, session, profileDir);
    }
  };

  try {
    return await withBrowser({ ...opts, browserPath: browserExe }, host => {
      if (!host) return runCold();
      return host.lease(async lease => {
        const { sessionId } = await lease.newPage({ enableNetwork: true });
        const work = mkdtempSync(join(host.profileDir, 'check-'));
        try {
          return await run(lease.session, sessionId, work, host, lease);
        } finally {
          await rm(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
        }
      }, { fallback: runCold });
    });
  } catch (err) {
    return {
      status: 'UNVERIFIED',
      reason: 'runtime-error',
      diagramPath: absPath,
      diagramSha256,
      browserPath: browserExe,
      detail: err.message,
      violations: [],
    };
  }
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCheckCli(
    process.argv.slice(2),
    'usage: node scripts/check-flow.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]',
  );
  if (parsed.error) {
    console.log(JSON.stringify(
      formatUnverifiedCliReceipt(
        parsed.reason || 'invalid-cli-args',
        parsed.error,
        {
          ...(parsed.diagramPath ? { diagramPath: parsed.diagramPath } : {}),
          ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
        },
      ),
      null,
      2,
    ));
    process.exit(2);
  }
  const receipt = await verifyFlowGeometry(parsed.diagramPath, { browserPath: parsed.browserPath });
  if (parsed.outPath) {
    const written = writeReceiptSafe(receipt, parsed.outPath, parsed.diagramPath);
    if (!written.ok) {
      console.log(JSON.stringify(written.receipt, null, 2));
      process.exit(2);
    }
  }
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(receipt.status === 'PASS' ? 0 : receipt.status === 'FAIL' ? 1 : 2);
}
