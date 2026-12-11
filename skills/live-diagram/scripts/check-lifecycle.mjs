#!/usr/bin/env node
/**
 * Headless Chromium verifier for `interactive-lifecycle` diagrams.
 * Reuses shared browser lifecycle (`lib/cdp-browser.mjs`) and shared
 * geometry primitives (`lib/diagram-geometry.mjs`), including:
 *   - Outer contour attachment (`pointToOuterRectContourDist` <= 2.5u)
 *   - Self-loop designated side, port span, marker arrowTip & shared label clearance
 *   - State-role vs double-ring integrity (`terminal-role-mismatch`)
 *   - Per-panel item count === 1, cross-panel identity consistency & unique index entries
 *   - Dual popover citation parity (`v3-strict` vs `optional`) & WCAG 1.4.13 trajectory
 *   - Tabs / Responsive breakpoint switching, 390px readability & embedded `rpr-*` checks
 *
 * CLI: node scripts/check-lifecycle.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import {
  CdpSession,
  withBrowser,
  evalInBrowser,
  discoverBrowser,
  formatUnverifiedCliReceipt,
  launchBrowser,
  parseCheckCli,
  sha256File,
  terminateBrowserAndCleanProfile,
  writeReceiptSafe,
  pollPageCondition, waitForPageCondition,
} from './lib/cdp-browser.mjs';
import {
  SELF_LOOP_MIN_BULGE,
  checkCollinearEdgeOverlaps,
  checkEdgesCrossNodes,
  checkSelfLoopLabelClearance,
  computeMarkerArrowTip,
  checkDiagramFonts,
  checkZonePillGeometry,
  collectZonePillGeometry,
  computeViewLayoutMetrics,
  selectDesktopEmbeddedView,
  zonePillMeasurementError,
  nodeVisibleRect,
  pointToOuterRectContourDist,
  roundedRectsOverlap,
  segmentToRoundedRectDist,
} from './lib/diagram-geometry.mjs';

const EMBEDDED_MAX_HEIGHT = 2400;

function extractPolylineTangent(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const end = pts[pts.length - 1];
  for (let i = pts.length - 2; i >= 0; i -= 1) {
    const dx = end[0] - pts[i][0];
    const dy = end[1] - pts[i][1];
    const len = Math.hypot(dx, dy);
    if (len > 1e-4) return [dx / len, dy / len];
  }
  return null;
}

function normalizeLinkRow(raw) {
  return {
    kind: raw.kind === 'cite' ? 'cite' : 'ref',
    href: String(raw.href ?? ''),
    label: String(raw.label ?? '').trim(),
    loc: String(raw.loc ?? '').trim(),
  };
}

function verifyLinkParity(indexLinksRaw, popRowsRaw, itemId, citationMode, isUnverifiedTr, viewId) {
  const violations = [];
  const idxLinks = (indexLinksRaw ?? []).map(normalizeLinkRow);
  const popRows = (popRowsRaw ?? []).map(normalizeLinkRow);

  if (citationMode === 'v3-strict' && !isUnverifiedTr) {
    const citeCount = idxLinks.filter(l => l.kind === 'cite').length;
    if (citeCount === 0) {
      violations.push({
        viewId,
        check: 'citation-parity',
        detail: `v3-strict requires >=1 source citation for "${itemId}", found 0`,
      });
    }
  }

  if (idxLinks.length !== popRows.length) {
    violations.push({
      viewId,
      check: 'citation-parity',
      detail: `item "${itemId}" popover link count (${popRows.length}) != source-index link count (${idxLinks.length})`,
    });
    return violations;
  }

  const totalCites = idxLinks.filter(l => l.kind === 'cite').length;
  let citeSeq = 0;
  for (let i = 0; i < idxLinks.length; i += 1) {
    const exp = idxLinks[i];
    const got = popRows[i];
    if (exp.kind !== got.kind || exp.href !== got.href) {
      violations.push({
        viewId,
        check: 'citation-parity',
        detail: `item "${itemId}" link #${i + 1} mismatch (expected ${exp.kind}:${exp.href}, got ${got.kind}:${got.href})`,
      });
      continue;
    }
    if (exp.kind === 'cite') {
      citeSeq += 1;
      const expectedAnchorText = totalCites > 1 ? `查看源码 ${citeSeq} ↗` : '查看源码 ↗';
      if (got.label !== expectedAnchorText || got.loc !== exp.label) {
        violations.push({
          viewId,
          check: 'citation-parity',
          detail: `item "${itemId}" cite #${i + 1} text/loc mismatch (expected "${expectedAnchorText}" / "${exp.label}", got "${got.label}" / "${got.loc}")`,
        });
      }
    } else if (got.label !== exp.label) {
      violations.push({
        viewId,
        check: 'citation-parity',
        detail: `item "${itemId}" ref-link #${i + 1} label mismatch (expected "${exp.label}", got "${got.label}")`,
      });
    }
  }
  return violations;
}

function evaluateLifecycleViewGeometry(viewData, panelMeta, checkDesktopEmbeddedWidth = true) {
  const { viewId, viewBox, expectedTracks, zones, nodes, tracks, pills, markers, textNodes } = viewData;
  const violations = [];
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const trackMap = new Map(tracks.map(t => [t.pathId, t]));
  const metaLoopByEdge = new Map((panelMeta?.selfLoops ?? []).map(s => [s.edgeId, s]));

  // Track completeness
  if (expectedTracks !== null && tracks.length !== expectedTracks) {
    violations.push({
      viewId,
      check: 'completeness',
      detail: `expected ${expectedTracks} path.edge-track elements, observed ${tracks.length}`,
    });
  }

  // Self-loop metadata vs DOM agreement & non-trivial path validation
  for (const [edgeId, metaLoop] of metaLoopByEdge) {
    if (!tracks.some(t => t.edgeId === edgeId)) {
      violations.push({
        viewId,
        check: 'completeness',
        detail: `declared self-loop "${edgeId}" missing from view DOM`,
      });
    } else {
      const tr = tracks.find(t => t.edgeId === edgeId);
      if (!tr.isSelfLoop || tr.selfLoopSide !== metaLoop.side) {
        violations.push({
          viewId,
          check: 'self-loop-label-occlusion',
          detail: `self-loop "${edgeId}" DOM side (${tr.selfLoopSide}) mismatches metadata (${metaLoop.side})`,
        });
      }
    }
  }

  for (const t of tracks) {
    if (!t.validTrack) {
      violations.push({
        viewId,
        check: 'completeness',
        detail: `edge ${t.pathId || t.edgeId || '?'} invalid path: ${t.invalidReason}`,
      });
    }
    if (t.from && t.to && t.from === t.to && !t.isSelfLoop) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `edge ${t.edgeId || t.pathId} has from === to ("${t.from}") without data-self-loop="1"`,
      });
    }
    if (t.isSelfLoop && (!t.from || t.from !== t.to)) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `self-loop ${t.edgeId || t.pathId} must have from === to (got from="${t.from}", to="${t.to}")`,
      });
    }
  }

  // Check 1: Canvas bounds
  const pad = 2;
  const maxX = viewBox.x + viewBox.w + pad;
  const maxY = viewBox.y + viewBox.h + pad;
  const minX = viewBox.x - pad;
  const minY = viewBox.y - pad;
  const checkBoxBounds = (label, r) => {
    if (r.x < minX || r.y < minY || r.x + r.w > maxX || r.y + r.h > maxY) {
      violations.push({
        viewId,
        check: 'canvas-bounds',
        detail: `${label} [${r.x.toFixed(1)}, ${r.y.toFixed(1)}, ${(r.x + r.w).toFixed(1)}, ${(r.y + r.h).toFixed(1)}] outside viewBox [0, 0, ${viewBox.w}, ${viewBox.h}]`,
      });
    }
  };
  for (const z of zones) checkBoxBounds(`zone "${z.label}"`, z.rect);
  for (const n of nodes) checkBoxBounds(`state "${n.id}"`, nodeVisibleRect(n));
  for (const t of tracks) {
    if (t.bbox) checkBoxBounds(`edge ${t.edgeId || t.pathId}`, t.bbox);
  }
  for (const p of pills) checkBoxBounds(`pill "${p.text}"`, p.rect);

  // Check 2: State card text overflow & role vs double-ring integrity
  for (const n of nodes) {
    if (n.textOverflow) {
      violations.push({
        viewId,
        check: 'text-overflow',
        detail: `state "${n.id}" text overflows card bounds (${n.textOverflow})`,
      });
    }
    if (n.titleBadgeOverlap) {
      violations.push({
        viewId,
        check: 'title-badge-overlap',
        detail: `state "${n.id}" ${n.titleBadgeOverlap}`,
      });
    }
    const expRole = panelMeta?.stateRoles?.[n.itemId];
    if (expRole && n.role !== expRole) {
      violations.push({
        viewId,
        check: 'terminal-role-mismatch',
        detail: `state "${n.id}" DOM role "${n.role}" mismatches meta role "${expRole}"`,
      });
    }
    if ((n.role === 'terminal') !== n.hasDoubleRing) {
      violations.push({
        viewId,
        check: 'terminal-role-mismatch',
        detail: `state "${n.id}" has role="${n.role}" but hasDoubleRing=${n.hasDoubleRing} (double ring is strictly reserved for role="terminal")`,
      });
    }
    if (n.role === 'terminal' && n.shape !== 'double') {
      violations.push({
        viewId,
        check: 'terminal-role-mismatch',
        detail: `state "${n.id}" has role="terminal" but data-shape="${n.shape}"`,
      });
    }
    if (n.role !== 'terminal' && n.shape === 'double') {
      violations.push({
        viewId,
        check: 'terminal-role-mismatch',
        detail: `state "${n.id}" has non-terminal role="${n.role}" with data-shape="double"`,
      });
    }
  }

  for (const t of textNodes) {
    if (t.exceedsCanvas) {
      violations.push({
        viewId,
        check: 'text-overflow',
        detail: `text "${t.text}" exceeds SVG canvas bounds`,
      });
    }
  }

  // Check 3: Pill text overflow
  for (const p of pills) {
    if (p.textBox && (p.textBox.w > p.rect.w - 4 || p.textBox.x < p.rect.x + 1 || p.textBox.x + p.textBox.w > p.rect.x + p.rect.w - 1)) {
      violations.push({
        viewId,
        check: 'pill-text-overflow',
        detail: `pill "${p.text}" text width ${p.textBox.w.toFixed(1)} exceeds pill width ${p.rect.w.toFixed(1)}`,
      });
    }
  }

  // Check 4: State-state overlap
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodeVisibleRect(nodes[i]);
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodeVisibleRect(nodes[j]);
      if (roundedRectsOverlap(a, b, a.rx, b.rx)) {
        violations.push({
          viewId,
          check: 'node-overlap',
          detail: `state "${nodes[i].id}" overlaps state "${nodes[j].id}"`,
        });
      }
    }
  }

  // Check 5: Pill-pill overlap
  for (let i = 0; i < pills.length; i += 1) {
    for (let j = i + 1; j < pills.length; j += 1) {
      if (roundedRectsOverlap(pills[i].rect, pills[j].rect, pills[i].rx, pills[j].rx)) {
        violations.push({
          viewId,
          check: 'pill-overlap',
          detail: `pill "${pills[i].text}" overlaps pill "${pills[j].text}"`,
        });
      }
    }
  }

  // Check 6: Pill-state overlap
  for (const p of pills) {
    for (const n of nodes) {
      const nr = nodeVisibleRect(n);
      if (roundedRectsOverlap(p.rect, nr, p.rx, nr.rx)) {
        violations.push({
          viewId,
          check: 'pill-overlaps-node',
          detail: `pill "${p.text}" overlaps state "${n.id}"`,
        });
      }
    }
  }

  // Check 7: Pill own-edge attachment (non-self-loops) & unrelated-edge occlusion (ALL pills incl. self-loops)
  for (const p of pills) {
    const ownTrack = trackMap.get(p.pathId);
    if (ownTrack && ownTrack.validTrack && ownTrack.pts.length >= 2 && !ownTrack.isSelfLoop) {
      let ownMin = Infinity;
      for (let i = 0; i < ownTrack.pts.length - 1; i += 1) {
        const [x1, y1] = ownTrack.pts[i];
        const [x2, y2] = ownTrack.pts[i + 1];
        const d = segmentToRoundedRectDist(x1, y1, x2, y2, p.rect, p.rx);
        if (d < ownMin) ownMin = d;
      }
      if (ownMin > 18) {
        violations.push({
          viewId,
          check: 'pill-far-from-own-edge',
          detail: `pill "${p.text}" is ${ownMin.toFixed(1)}u from own edge ${p.edgeId || p.pathId} (> 18u)`,
        });
      }
    }

    for (const t of tracks) {
      if (!t.validTrack || t.pts.length < 2) continue;
      if (p.pathId && t.pathId === p.pathId) continue;
      let otherMin = Infinity;
      for (let i = 0; i < t.pts.length - 1; i += 1) {
        const [x1, y1] = t.pts[i];
        const [x2, y2] = t.pts[i + 1];
        const d = segmentToRoundedRectDist(x1, y1, x2, y2, p.rect, p.rx);
        if (d < otherMin) otherMin = d;
      }
      if (otherMin < 2.0) {
        violations.push({
          viewId,
          check: 'pill-obscures-unrelated-edge',
          detail: `pill "${p.text}" overlaps/obscures unrelated edge ${t.edgeId || t.pathId} (dist=${otherMin.toFixed(1)}u)`,
        });
      }
    }
  }

  // Check 8: Endpoint attachment & self-loop shared verification
  let unboundEndpoints = 0;
  const selfLoopInputs = [];
  for (const t of tracks) {
    if (!t.validTrack || !t.startPt || !t.endPt) continue;
    if (!t.from || !t.to) {
      unboundEndpoints += 1;
      violations.push({
        viewId,
        check: 'endpoint-unbound',
        detail: `edge ${t.edgeId || t.pathId} missing data-from/data-to`,
      });
      continue;
    }
    const fn = nodeMap.get(t.from);
    const tn = nodeMap.get(t.to);
    if (!fn || !tn) {
      violations.push({
        viewId,
        check: 'endpoint-attachment',
        detail: `edge ${t.edgeId || t.pathId} references unknown state (from="${t.from}", to="${t.to}")`,
      });
      continue;
    }

    if (t.isSelfLoop) {
      const vr = nodeVisibleRect(fn);
      const side = t.selfLoopSide;
      let bulge = 0;
      for (const [px, py] of t.pts) {
        if (side === 'top') bulge = Math.max(bulge, vr.y - py);
        else if (side === 'bottom') bulge = Math.max(bulge, py - (vr.y + vr.h));
        else if (side === 'left') bulge = Math.max(bulge, vr.x - px);
        else if (side === 'right') bulge = Math.max(bulge, px - (vr.x + vr.w));
      }
      if (bulge < SELF_LOOP_MIN_BULGE - 0.5) {
        violations.push({
          viewId,
          check: 'self-loop-label-occlusion',
          detail: `self-loop ${t.edgeId || t.pathId} bulge ${bulge.toFixed(1)}u < ${SELF_LOOP_MIN_BULGE}u on side "${side}"`,
        });
      }

      const isUnverified = t.certainty === 'unverified';
      if (!isUnverified && !t.markerEndId) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `verified self-loop ${t.edgeId || t.pathId} missing marker-end`,
        });
      }
      if (isUnverified && t.markerEndId) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `unverified self-loop ${t.edgeId || t.pathId} must not draw arrowhead marker-end`,
        });
      }

      let arrowTip = null;
      if (!isUnverified && t.markerEndId) {
        const markerMeta = markers[t.markerEndId];
        if (!markerMeta) {
          violations.push({
            viewId,
            check: 'endpoint-attachment',
            detail: `self-loop ${t.edgeId || t.pathId} references missing <marker id="${t.markerEndId}">`,
          });
        } else {
          const tangent = extractPolylineTangent(t.pts);
          arrowTip = tangent ? computeMarkerArrowTip(t.endPt, tangent, markerMeta, t.strokeWidth) : null;
        }
      }

      const ownPill = pills.find(p => p.pathId === t.pathId) ?? null;
      selfLoopInputs.push({
        edgeId: t.edgeId || t.pathId,
        side,
        stateNode: fn,
        hasArrow: !isUnverified,
        arrowTip,
        strokeWidth: t.strokeWidth,
        pts: t.pts,
        pill: ownPill ? { rect: ownPill.rect, rx: ownPill.rx, text: ownPill.text } : null,
      });
    } else {
      const isUnverified = t.certainty === 'unverified';
      const markerMeta = t.markerEndId ? markers[t.markerEndId] : null;
      if (!isUnverified && (!markerMeta || markerMeta.invalidShape)) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `verified edge ${t.edgeId || t.pathId} missing valid arrowhead <marker id="${t.markerEndId}">`,
        });
      }
      const sd = pointToOuterRectContourDist(t.startPt[0], t.startPt[1], fn);
      const ed = pointToOuterRectContourDist(t.endPt[0], t.endPt[1], tn);
      if (sd > 2.5) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `edge ${t.edgeId || t.pathId} start (${t.startPt[0].toFixed(1)}, ${t.startPt[1].toFixed(1)}) is ${sd.toFixed(1)}u from "${t.from}" outer contour (> 2.5u)`,
        });
      }
      if (ed > 2.5) {
        violations.push({
          viewId,
          check: 'endpoint-attachment',
          detail: `edge ${t.edgeId || t.pathId} end (${t.endPt[0].toFixed(1)}, ${t.endPt[1].toFixed(1)}) is ${ed.toFixed(1)}u from "${t.to}" outer contour (> 2.5u)`,
        });
      }
    }
  }

  if (selfLoopInputs.length > 0) {
    violations.push(...checkSelfLoopLabelClearance(viewId, selfLoopInputs));
  }

  // Check 9 & 10: Edge crosses node & Collinear overlaps
  const validEdges = tracks.filter(t => t.validTrack && t.pts.length >= 2);
  violations.push(...checkEdgesCrossNodes(viewId, validEdges, nodes));
  violations.push(...checkCollinearEdgeOverlaps(viewId, validEdges));

  violations.push(...checkZonePillGeometry(viewId, { viewBox, zones, nodes, pills }));

  const { layoutMetrics, advisories } = computeViewLayoutMetrics(viewId, viewBox, {
    minReadableWidth: viewData.minReadableWidth,
    checkDesktopEmbeddedWidth,
    zones,
    nodes,
    edges: validEdges,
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
    violations,
    advisories,
  };
}

async function extractLifecycleShellOverview(session, sessionId) {
  return session.eval(`(() => {
    const shell = document.querySelector('.diagram-shell[data-diagram-kind="interactive-lifecycle"]');
    if (!shell) return { error: 'missing-lifecycle-shell' };
    if (shell.dataset.geometryContract !== '1') return { error: 'invalid-geometry-contract' };
    const diagramId = shell.dataset.diagramId || '';
    const layoutMode = shell.dataset.layoutMode || 'tabs';
    const expectedViews = parseInt(shell.dataset.expectedViews || '0', 10);
    const citationMode = shell.dataset.citationMode || 'optional';

    const metaEl = document.getElementById('lifecycle-meta');
    if (!metaEl) return { error: 'missing-lifecycle-meta' };
    let meta = null;
    try { meta = JSON.parse(metaEl.textContent || 'null'); } catch { return { error: 'invalid-lifecycle-meta-json' }; }
    if (!meta || !Array.isArray(meta.expectedIndexIds) || !Array.isArray(meta.panels)) {
      return { error: 'invalid-lifecycle-meta-structure' };
    }

    const tabs = [...document.querySelectorAll('.tab-btn')].map(b => ({
      id: b.id,
      controls: b.getAttribute('aria-controls') || '',
      selected: b.getAttribute('aria-selected') === 'true',
      label: (b.textContent || '').trim(),
    }));

    const panels = [...document.querySelectorAll('.view-panel')].map((p, domIndex) => {
      const minWAttr = p.getAttribute('data-layout-min-width');
      const items = [...p.querySelectorAll('[data-item-id].state-node, [data-item-id].tr-trigger')];
      const itemCounts = {};
      for (const el of items) {
        const id = el.getAttribute('data-item-id') || '';
        itemCounts[id] = (itemCounts[id] || 0) + 1;
      }
      const svg = p.querySelector('svg.arch-svg');
      const vb = svg?.viewBox?.baseVal;
      const minRW = parseFloat(svg?.dataset.minReadableWidth || '0') || 0;
      const expectedPanelMeta = meta.panels.find(m => m.panelId === p.id || m.viewId === p.dataset.viewPanel);
      const firstLinkedState = items.find(el => {
        if (!el.classList.contains('state-node')) return false;
        const art = [...document.querySelectorAll('#diagram-source-index article.idx-item')].find(a => a.dataset.itemId === el.dataset.itemId);
        return Boolean(art && art.querySelector('a.cite, a.ref-link'));
      }) || items.find(el => el.classList.contains('state-node'));
      const firstLinkedTr = items.find(el => {
        if (!el.classList.contains('tr-trigger')) return false;
        const art = [...document.querySelectorAll('#diagram-source-index article.idx-item')].find(a => a.dataset.itemId === el.dataset.itemId);
        return Boolean(art && art.querySelector('a.cite, a.ref-link'));
      }) || items.find(el => el.classList.contains('tr-trigger'));

      return {
        domIndex,
        id: p.id,
        viewId: p.dataset.viewPanel || '',
        isActive: p.classList.contains('is-active'),
        minWidth: minWAttr === null ? null : Number(minWAttr),
        svgWidth: vb ? vb.width : 0,
        minReadableWidth: minRW,
        itemCounts,
        expectedItems: expectedPanelMeta?.expectedItems ?? [],
        firstLinkedStateId: firstLinkedState?.getAttribute('data-item-id') || '',
        firstLinkedTrId: firstLinkedTr?.getAttribute('data-item-id') || '',
        triggerIds: items.map(el => el.getAttribute('data-item-id') || ''),
      };
    });

    const indexArticles = [...document.querySelectorAll('#diagram-source-index article.idx-item')].map(art => ({
      itemId: art.dataset.itemId || '',
      title: (art.querySelector('.idx-title')?.textContent || '').trim(),
      body: (art.querySelector('.idx-desc')?.textContent || '').trim(),
      links: [...art.querySelectorAll('a.cite, a.ref-link')].map(a => ({
        kind: a.classList.contains('cite') ? 'cite' : 'ref',
        href: a.getAttribute('href') || '',
        label: (a.textContent || '').trim(),
        loc: '',
      })),
    }));

    return {
      diagramId,
      layoutMode,
      expectedViews,
      citationMode,
      meta,
      tabs,
      panels,
      indexArticles,
    };
  })()`, sessionId, 15000);
}

async function extractActiveLifecycleViewData(session, sessionId, panelIndex) {
  const data = await session.eval(`(() => {
    const panels = [...document.querySelectorAll('.view-panel')];
    const panel = panels[${panelIndex}];
    if (!panel) return { error: 'missing-panel' };
    const svg = panel.querySelector('svg.arch-svg');
    if (!svg) return { error: 'missing-svg' };
    const viewId = svg.dataset.viewId || panel.dataset.viewPanel || ('view-' + ${panelIndex});
    const vb = svg.viewBox.baseVal;
    if (!vb || !(vb.width > 0 && vb.height > 0)) return { error: 'invalid-viewbox' };
    const expectedAttr = svg.getAttribute('data-expected-tracks');
    const expectedTracks = expectedAttr !== null ? parseInt(expectedAttr, 10) : null;

    const markers = {};
    for (const m of svg.querySelectorAll('defs marker[id]')) {
      const mVb = (m.getAttribute('viewBox') || '').trim().split(/\\s+/).map(Number);
      const viewBoxW = (mVb.length === 4 && mVb[2] > 0) ? mVb[2] : 10;
      const viewBoxH = (mVb.length === 4 && mVb[3] > 0) ? mVb[3] : 10;
      const refX = parseFloat(m.getAttribute('refX') || '0');
      const refY = parseFloat(m.getAttribute('refY') || '0');
      const markerWidth = parseFloat(m.getAttribute('markerWidth') || '0');
      const markerHeight = parseFloat(m.getAttribute('markerHeight') || '0');
      const markerUnits = m.getAttribute('markerUnits') || 'strokeWidth';
      let tipX = null;
      let tipY = null;
      const mcs = getComputedStyle(m);
      let invalidShape = !(markerWidth > 0 && markerHeight > 0)
        || mcs.display === 'none'
        || mcs.visibility === 'hidden'
        || parseFloat(mcs.opacity || '1') <= 0;
      const shapeEl = m.querySelector('path, polygon, polyline');
      if (!shapeEl) {
        invalidShape = true;
      } else {
        const cs = getComputedStyle(shapeEl);
        const sb = shapeEl.getBBox();
        const isInvisiblePaint = val => !val || val === 'none' || val === 'transparent' || /^rgba\\([^)]*,\\s*0(?:\\.0+)?\\)$/.test(val.trim());
        const filled = !isInvisiblePaint(cs.fill) && parseFloat(cs.fillOpacity || '1') > 0;
        const stroked = !isInvisiblePaint(cs.stroke) && parseFloat(cs.strokeWidth || '0') > 0 && parseFloat(cs.strokeOpacity || '1') > 0;
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0 || !(filled || stroked) || (sb.width <= 0.5 && sb.height <= 0.5)) {
          invalidShape = true;
        }
        const rawCoords = shapeEl.tagName.toLowerCase() === 'path'
          ? (shapeEl.getAttribute('d') || '')
          : (shapeEl.getAttribute('points') || '');
        const nums = (rawCoords.match(/-?\\d+(?:\\.\\d+)?/g) || []).map(Number).filter(Number.isFinite);
        if (nums.length < 4) {
          invalidShape = true;
        } else {
          let maxX = -Infinity;
          const pts2 = [];
          for (let k = 0; k + 1 < nums.length; k += 2) {
            const xv = nums[k];
            const yv = nums[k + 1];
            pts2.push([xv, yv]);
            if (xv > maxX) {
              maxX = xv;
              tipX = xv;
              tipY = yv;
            }
          }
          // Reject degenerate zero-area unstroked shapes such as "M 0 0 L 10 5 Z"
          if (!stroked) {
            let area2 = 0;
            for (let k = 0; k < pts2.length; k += 1) {
              const [x1, y1] = pts2[k];
              const [x2, y2] = pts2[(k + 1) % pts2.length];
              area2 += x1 * y2 - x2 * y1;
            }
            if (Math.abs(area2) * 0.5 <= 0.25) invalidShape = true;
          }
          if (!Number.isFinite(tipX) || !Number.isFinite(tipY)) invalidShape = true;
        }
      }
      markers[m.id] = { refX, refY, tipX, tipY, viewBoxW, viewBoxH, markerWidth, markerHeight, markerUnits, invalidShape };
    }

    const zones = (${collectZonePillGeometry.toString()})(svg, true);

    const nodes = [...svg.querySelectorAll('g.node.state-node')].map(g => {
      const id = g.dataset.nodeId || '';
      const itemId = g.dataset.itemId || '';
      const role = g.dataset.stateRole || '';
      const shape = g.dataset.shape || 'card';
      const gx = parseFloat(g.dataset.geomX || 'NaN');
      const gy = parseFloat(g.dataset.geomY || 'NaN');
      const gw = parseFloat(g.dataset.geomW || 'NaN');
      const gh = parseFloat(g.dataset.geomH || 'NaN');
      const cardRect = g.querySelector('rect.card-bg, rect.card-border');
      const bb = cardRect ? cardRect.getBBox() : g.getBBox();
      const x = Number.isFinite(gx) ? gx : bb.x;
      const y = Number.isFinite(gy) ? gy : bb.y;
      const w = Number.isFinite(gw) ? gw : bb.width;
      const h = Number.isFinite(gh) ? gh : bb.height;
      const hasDoubleRing = Boolean(g.querySelector('rect.node-double-ring'));
      let textOverflow = null;
      let titleBadgeOverlap = null;
      const badgeRectEl = g.querySelector('rect.role-badge-bg');
      const badgeTxtEl = g.querySelector('text.role-badge-txt');
      const badgeBox = badgeRectEl ? badgeRectEl.getBBox() : null;
      if (badgeBox && badgeTxtEl) {
        const btb = badgeTxtEl.getBBox();
        if (btb.x < badgeBox.x + 0.5 || btb.x + btb.width > badgeBox.x + badgeBox.width - 0.5) {
          textOverflow = '"' + badgeTxtEl.textContent.trim() + '" overflows role badge';
        }
      }
      for (const tx of g.querySelectorAll('text')) {
        const tb = tx.getBBox();
        if (!textOverflow && (tb.x < x + 1 || tb.x + tb.width > x + w - 1 || tb.y + tb.height > y + h + 1)) {
          textOverflow = '"' + tx.textContent.trim() + '" width/height exceeds card';
        }
        if (
          !titleBadgeOverlap
          && badgeBox
          && !tx.classList.contains('role-badge-txt')
          && tb.y < badgeBox.y + badgeBox.height
          && tb.y + tb.height > badgeBox.y
          && tb.x < badgeBox.x + badgeBox.width + 2
          && tb.x + tb.width > badgeBox.x - 2
        ) {
          const gap = (badgeBox.x - (tb.x + tb.width)).toFixed(1);
          titleBadgeOverlap = '"' + tx.textContent.trim() + '" overlaps or clears role badge by ' + gap + 'u (< 2u)';
        }
      }
      return { id, itemId, role, shape, x, y, w, h, hasDoubleRing, textOverflow, titleBadgeOverlap };
    });

    const textNodes = [...svg.querySelectorAll('g.zone text, g.node text')].map(t => {
      const tb = t.getBBox();
      return {
        text: t.textContent.trim(),
        exceedsCanvas: tb.x < vb.x - 2 || tb.y < vb.y - 2 || tb.x + tb.width > vb.x + vb.width + 2 || tb.y + tb.height > vb.y + vb.height + 2,
      };
    });

    const tracks = [...svg.querySelectorAll('path.edge-track')].map(p => {
      const g = p.closest('g.edge');
      const pathId = p.getAttribute('data-path-id') || (g && g.getAttribute('data-path-id')) || p.id || '';
      const edgeId = (g && g.getAttribute('data-edge-id')) || '';
      const from = (g && g.getAttribute('data-from')) || '';
      const to = (g && g.getAttribute('data-to')) || '';
      const certainty = (g && g.getAttribute('data-certainty')) || 'verified';
      const isSelfLoop = Boolean(g && g.getAttribute('data-self-loop') === '1');
      const selfLoopSide = (g && g.getAttribute('data-self-loop-side')) || '';
      const meAttr = p.getAttribute('marker-end') || '';
      const meMatch = meAttr.match(/url\\(#([^)]+)\\)/);
      const markerEndId = meMatch ? meMatch[1] : '';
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
        const count = Math.max(4, Math.ceil(total / 2));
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
      const sw = parseFloat(getComputedStyle(p).strokeWidth || '1.75') || 1.75;
      let bbox = null;
      if (validTrack) {
        const bb = p.getBBox();
        bbox = { x: bb.x, y: bb.y, w: bb.width, h: bb.height };
      }
      return {
        pathId,
        edgeId,
        from,
        to,
        certainty,
        isSelfLoop,
        selfLoopSide,
        markerEndId,
        strokeWidth: sw,
        validTrack,
        invalidReason,
        pts,
        startPt: pts.length ? pts[0] : null,
        endPt: pts.length ? pts[pts.length - 1] : null,
        bbox,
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
      markers,
      zones,
      nodes,
      textNodes,
      tracks,
      pills,
    };
  })()`, sessionId, 15000);
  const detail = data?.zones && zonePillMeasurementError(data.zones);
  return detail ? { error: 'zone-pill-unmeasurable', detail } : data;
}

async function verifyAllPanelTriggersAndParity(session, sessionId, panelOverview, articleMap, citationMode) {
  const violations = [];
  const itemsById = new Map(Object.entries(panelOverview.itemCounts));

  for (const expId of panelOverview.expectedItems) {
    const cnt = itemsById.get(expId) ?? 0;
    if (cnt !== 1) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'completeness',
        detail: `panel "${panelOverview.id}" expected count===1 for "${expId}", observed ${cnt}`,
      });
    }
  }
  const expSet = new Set(panelOverview.expectedItems);
  for (const [obsId, cnt] of itemsById) {
    if (!expSet.has(obsId)) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'completeness',
        detail: `panel "${panelOverview.id}" has unexpected interactive item "${obsId}" (count=${cnt})`,
      });
    }
  }

  for (const itemId of panelOverview.expectedItems) {
    const art = articleMap.get(itemId);
    if (!art) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'completeness',
        detail: `panel item "${itemId}" missing from #diagram-source-index`,
      });
      continue;
    }

    const popSnap = await session.eval(`(() => {
      const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
      const el = panel?.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(itemId)}) + ']');
      if (!el) return { found: false };
      if (el.getAttribute('role') !== 'button' || el.getAttribute('tabindex') !== '0') {
        return { found: true, badRole: el.getAttribute('role') + '/' + el.getAttribute('tabindex') };
      }
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const pop = document.getElementById('node-popover');
      const sourcesEl = document.getElementById('pop-sources');
      const rows = [...(sourcesEl?.querySelectorAll('.pop-source-row') ?? [])].map(r => {
        const a = r.querySelector('a.pop-source-link');
        const loc = r.querySelector('.pop-source-loc');
        return {
          kind: a?.classList.contains('cite') ? 'cite' : 'ref',
          href: a?.getAttribute('href') || '',
          label: (a?.textContent || '').trim(),
          loc: (loc?.textContent || '').trim(),
        };
      });
      const out = {
        found: true,
        open: Boolean(pop && !pop.hidden),
        expanded: el.getAttribute('aria-expanded') === 'true',
        certainty: el.getAttribute('data-certainty') || '',
        title: (document.getElementById('pop-title')?.textContent || '').trim(),
        body: (document.getElementById('pop-body')?.textContent || '').trim(),
        sourcesHidden: Boolean(sourcesEl?.hidden),
        rows,
      };
      // Second click toggles pinned popover off cleanly
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      out.closedOnSecondClick = Boolean(pop && pop.hidden) && el.getAttribute('aria-expanded') === 'false';
      return out;
    })()`, sessionId, 10000);

    if (!popSnap?.found) continue;
    if (popSnap.badRole) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'popover-usability',
        detail: `item "${itemId}" interactive attributes invalid: ${popSnap.badRole}`,
      });
      continue;
    }
    if (!popSnap.open || !popSnap.expanded || !popSnap.closedOnSecondClick) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'popover-usability',
        detail: `item "${itemId}" click toggle failed (open=${popSnap.open}, expanded=${popSnap.expanded}, closed=${popSnap.closedOnSecondClick})`,
      });
    }
    if (popSnap.title !== art.title || popSnap.body !== art.body) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'citation-parity',
        detail: `item "${itemId}" popover title/body diverges from #diagram-source-index`,
      });
    }
    if ((art.links.length === 0) !== popSnap.sourcesHidden) {
      violations.push({
        viewId: panelOverview.viewId,
        check: 'citation-parity',
        detail: `item "${itemId}" #pop-sources.hidden=${popSnap.sourcesHidden} disagrees with ${art.links.length} index links`,
      });
    }
    const isUnverifiedTr = itemId.startsWith('tr:') && popSnap.certainty === 'unverified';
    violations.push(...verifyLinkParity(art.links, popSnap.rows, itemId, citationMode, isUnverifiedTr, panelOverview.viewId));
  }

  return violations;
}

async function getElementClientCenter(session, sessionId, panelId, itemId) {
  return session.eval(`(() => {
    const panel = document.getElementById(${JSON.stringify(panelId)});
    const el = panel?.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(itemId)}) + ']');
    if (!el) return null;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const shape = el.querySelector('rect.card-bg, rect.edge-pill') || el;
    const r = shape.getBoundingClientRect();
    return {
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  })()`, sessionId, 10000);
}

async function verifyDualPopoverTrajectory(session, sessionId, panelOverview) {
  const violations = [];
  const viewId = panelOverview.viewId;
  const triggerIds = panelOverview.triggerIds;
  if (triggerIds.length < 2) return violations;

  const anchorCandidates = [
    panelOverview.firstLinkedStateId,
    panelOverview.firstLinkedTrId,
  ].filter(Boolean);

  for (const idA of anchorCandidates) {
    const idB = triggerIds.find(id => id !== idA);
    if (!idB) continue;

    // Reset clean closed state & scroll top/left
    await session.eval(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const stg = document.querySelector('#${panelOverview.id} .svg-stage');
      if (stg) stg.scrollLeft = 0;
      document.activeElement?.blur?.();
    })()`, sessionId, 5000);
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 }, sessionId, 5000);
    await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body && document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('.svg-stage')?.scrollLeft === 0`, 1000);

    const boxA = await getElementClientCenter(session, sessionId, panelOverview.id, idA);
    const boxB = await getElementClientCenter(session, sessionId, panelOverview.id, idB);
    if (!boxA || !boxB) continue;

    // (a) Keyboard focus on A opens preview; mouse hover on B for >120ms MUST NOT steal focus preview;
    //     and pointer leave while A keeps focus must keep A open after >220ms.
    await session.eval(`(() => {
      const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
      const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
      elA.focus();
    })()`, sessionId, 5000);
    await waitForPageCondition(session, sessionId, `Boolean(document.querySelector('#node-popover:not([hidden])')) && document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(idA))} + ']')?.getAttribute('aria-expanded') === 'true' && document.activeElement === document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(idA))} + ']')`, 1000);
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxB.cx, y: boxB.cy }, sessionId, 5000);
    await new Promise(r => setTimeout(r, 150));
    const focusGuardObs = await session.eval(`(() => {
      const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
      const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
      const elB = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idB)}) + ']');
      const pop = document.getElementById('node-popover');
      return {
        open: Boolean(pop && !pop.hidden),
        aExp: elA.getAttribute('aria-expanded'),
        bExp: elB.getAttribute('aria-expanded'),
        activeIsA: document.activeElement === elA,
      };
    })()`, sessionId, 5000);
    if (!focusGuardObs?.open || focusGuardObs.aExp !== 'true' || focusGuardObs.bExp !== 'false') {
      violations.push({
        viewId,
        check: 'popover-usability',
        detail: `keyboard focus on "${idA}" stolen by hover over "${idB}" (${JSON.stringify(focusGuardObs)})`,
      });
    }

    // Move pointer into A then off A while A keeps focus; verify still open after 230ms
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxA.cx, y: boxA.cy }, sessionId, 5000);
    await new Promise(r => setTimeout(r, 20));
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6 }, sessionId, 5000);
    await new Promise(r => setTimeout(r, 230));
    const focusLeaveRetained = await session.eval(`(() => {
      const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
      const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
      const pop = document.getElementById('node-popover');
      return Boolean(pop && !pop.hidden && elA.getAttribute('aria-expanded') === 'true');
    })()`, sessionId, 5000);
    if (!focusLeaveRetained) {
      violations.push({
        viewId,
        check: 'popover-usability',
        detail: `focused preview "${idA}" closed unexpectedly after pointer leave`,
      });
    }

    // Clear focus & close popover before testing fast sweep + hover-into-popover
    await session.eval(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.activeElement?.blur?.();
    })()`, sessionId, 5000);
    await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);

    const previewAOpen = `Boolean(document.querySelector('#node-popover:not([hidden])')) && document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(idA))} + ']')?.getAttribute('aria-expanded') === 'true'`;

    async function resetSweep() {
      await session.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.activeElement?.blur?.();`, sessionId, 5000);
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6 }, sessionId, 5000);
      return waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);
    }

    async function observeSweep(enteredKey, run) {
      const maxDwellMs = 75;
      const maxAttempts = 3;
      const finishSweep = () => session.eval(`(() => {
        const finish = globalThis.__ldLifecycleSweep;
        delete globalThis.__ldLifecycleSweep;
        return finish?.();
      })()`, sessionId, 5000);
      for (let attempts = 1; ; attempts++) {
        try {
          await run();
        } catch (error) {
          // A disconnected session can also reject cleanup. Preserve the first error.
          await finishSweep().catch(() => {});
          throw error;
        }
        const observation = await finishSweep();
        const dwellMs = observation?.[enteredKey] && observation.enterAt !== null && observation.leaveAt !== null
          ? observation.leaveAt - observation.enterAt
          : null;
        const stimulusValid = dwellMs !== null && dwellMs >= 0 && dwellMs < maxDwellMs;
        // Retry only a measured dwell stretched toward the renderer's 90ms debounce.
        if (!(dwellMs >= maxDwellMs) || attempts === maxAttempts || !await resetSweep()) {
          return { ...observation, dwellMs, attempts, stimulusValid };
        }
      }
    }

    // (b) Fast <35ms sweep across A onto blank background -> A aria-expanded stays 'false' throughout
    const boxA2 = await getElementClientCenter(session, sessionId, panelOverview.id, idA);
    if (boxA2) {
      const sweepObs = await observeSweep('enteredA', async () => {
        await session.eval(`(() => {
          const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
          const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
          let enterAt = null;
          let leaveAt = null;
          let everExpanded = elA.getAttribute('aria-expanded') === 'true';
          const onEnter = () => { enterAt = performance.now(); };
          const onLeave = () => { leaveAt = performance.now(); };
          // Old values also catch an open and close delivered in the same mutation batch.
          const observeExpansion = changes => {
            everExpanded ||= elA.getAttribute('aria-expanded') === 'true'
              || changes.some(change => change.oldValue === 'true');
          };
          const observer = new MutationObserver(observeExpansion);
          observer.observe(elA, { attributes: true, attributeFilter: ['aria-expanded'], attributeOldValue: true });
          elA.addEventListener('pointerenter', onEnter);
          elA.addEventListener('pointerleave', onLeave);
          globalThis.__ldLifecycleSweep = () => {
            observeExpansion(observer.takeRecords());
            observer.disconnect();
            elA.removeEventListener('pointerenter', onEnter);
            elA.removeEventListener('pointerleave', onLeave);
            return { enteredA: enterAt !== null, everExpanded, postExpanded: elA.getAttribute('aria-expanded'), enterAt, leaveAt };
          };
        })()`, sessionId, 5000);
        // Keep CDP reads outside the hover window.
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxA2.cx, y: boxA2.cy }, sessionId, 5000);
        await new Promise(r => setTimeout(r, 15));
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6 }, sessionId, 5000);
        await new Promise(r => setTimeout(r, 120));
      });
      if (!sweepObs.stimulusValid || !sweepObs.enteredA || sweepObs.everExpanded || sweepObs.postExpanded !== 'false') {
        violations.push({
          viewId,
          check: 'popover-usability',
          detail: `fast <35ms sweep across "${idA}" triggered preview unexpectedly (${JSON.stringify(sweepObs)})`,
        });
      }

      // (b2) Active preview on A -> leave A -> fast <35ms sweep across uncovered neighbor B -> exit to blank -> wait 260ms -> MUST close cleanly
      let sweepSetup;
      const sweepCloseObs = await observeSweep('enteredB', async () => {
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxA2.cx, y: boxA2.cy }, sessionId, 5000);
        await waitForPageCondition(session, sessionId, previewAOpen, 1000);
        sweepSetup = await session.eval(`(() => {
          const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
          const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
          const pop = document.getElementById('node-popover');
          const openedA = Boolean(pop && !pop.hidden && elA?.getAttribute('aria-expanded') === 'true');
          const candidates = [...panel.querySelectorAll('[data-item-id].state-node, [data-item-id].tr-trigger')].filter(el => el !== elA);
          for (const cand of candidates) {
            const shp = cand.querySelector('rect.card-bg, rect.edge-pill') || cand;
            const r = shp.getBoundingClientRect();
            const tx = r.left + r.width / 2;
            const ty = r.top + r.height / 2;
            if (tx >= 4 && tx <= window.innerWidth - 4 && ty >= 4 && ty <= window.innerHeight - 4) {
              const hit = document.elementFromPoint(tx, ty);
              if (hit && cand.contains(hit)) {
                let enterAt = null;
                let leaveAt = null;
                let hoveredBOnEnter = false;
                const onEnter = () => {
                  enterAt = performance.now();
                  hoveredBOnEnter = cand.matches(':hover');
                };
                const onLeave = () => { leaveAt = performance.now(); };
                cand.addEventListener('pointerenter', onEnter);
                cand.addEventListener('pointerleave', onLeave);
                globalThis.__ldLifecycleSweep = () => {
                  cand.removeEventListener('pointerenter', onEnter);
                  cand.removeEventListener('pointerleave', onLeave);
                  return {
                    hidden: Boolean(document.getElementById('node-popover')?.hidden),
                    aExp: elA?.getAttribute('aria-expanded'),
                    bExp: cand.getAttribute('aria-expanded'),
                    enteredB: enterAt !== null,
                    hoveredBOnEnter,
                    enterAt,
                    leaveAt,
                  };
                };
                return { openedA, targetId: cand.getAttribute('data-item-id'), cx: tx, cy: ty };
              }
            }
          }
          return { openedA, targetId: null };
        })()`, sessionId, 5000);
        if (sweepSetup?.targetId) {
          await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sweepSetup.cx, y: sweepSetup.cy }, sessionId, 5000);
          await new Promise(r => setTimeout(r, 15));
          await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6 }, sessionId, 5000);
          await new Promise(r => setTimeout(r, 260));
        }
      });
      if (sweepSetup?.targetId) {
        if (!sweepSetup.openedA || !sweepCloseObs.stimulusValid || !sweepCloseObs.enteredB || !sweepCloseObs.hoveredBOnEnter
            || !sweepCloseObs.hidden || sweepCloseObs.aExp !== 'false' || sweepCloseObs.bExp !== 'false') {
          violations.push({
            viewId,
            check: 'popover-usability',
            detail: `fast <35ms sweep across neighbor "${sweepSetup.targetId}" stranded previous preview "${idA}" (${JSON.stringify({ openedA: sweepSetup.openedA, sweepCloseObs })})`,
          });
        }
      } else {
        violations.push({
          viewId,
          check: 'popover-usability',
          detail: `could not locate uncovered neighbor trigger while preview "${idA}" was open for fast-sweep check (${JSON.stringify(sweepCloseObs)})`,
        });
      }
    }

    // (c) Hover A > 120ms to open preview, then move pointer into #node-popover and wait > 220ms -> stays open
    if (boxA2) {
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: boxA2.cx, y: boxA2.cy }, sessionId, 5000);
      const openedA = await waitForPageCondition(session, sessionId, previewAOpen, 800);
      const popCenter = await session.eval(`(() => {
        const pop = document.getElementById('node-popover');
        if (!pop || pop.hidden) return null;
        const r = pop.getBoundingClientRect();
        return { cx: r.left + Math.min(r.width / 2, 40), cy: r.top + Math.min(r.height / 2, 30) };
      })()`, sessionId, 5000);
      if (!openedA || !popCenter) {
        violations.push({
          viewId,
          check: 'popover-usability',
          detail: `hover >120ms on "${idA}" did not open preview popover`,
        });
      } else {
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: popCenter.cx, y: popCenter.cy }, sessionId, 5000);
        await new Promise(r => setTimeout(r, 240));
        const stillOpen = await session.eval(`!document.getElementById('node-popover')?.hidden`, sessionId, 5000);
        if (!stillOpen) {
          violations.push({
            viewId,
            check: 'popover-usability',
            detail: `popover for "${idA}" closed within 240ms while pointer rested inside #node-popover`,
          });
        }
      }
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6 }, sessionId, 5000);
      await session.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.activeElement?.blur?.();`, sessionId, 5000);
      await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);
    }

    // (d) Click A to pin -> verify pinned tag -> Tab away & Shift+Tab back preserves pinned -> pointerleave >220ms keeps open -> second click closes
    const boxA3 = await getElementClientCenter(session, sessionId, panelOverview.id, idA);
    if (boxA3) {
      await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: boxA3.cx, y: boxA3.cy, button: 'left', clickCount: 1 }, sessionId, 5000);
      await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: boxA3.cx, y: boxA3.cy, button: 'left', clickCount: 1 }, sessionId, 5000);
      await waitForPageCondition(session, sessionId, `Boolean(document.querySelector('#node-popover:not([hidden])')) && document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(idA))} + ']')?.getAttribute('aria-expanded') === 'true' && document.getElementById('pop-pin-tag')?.hidden === false`, 1000);

      const pinCheck = await session.eval(`(() => {
        const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
        const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
        const elB = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idB)}) + ']');
        const pop = document.getElementById('node-popover');
        const pinTag = document.getElementById('pop-pin-tag');
        elB.focus();
        elA.focus();
        return {
          openAfterRefocus: Boolean(pop && !pop.hidden),
          pinTagVisibleAfterRefocus: Boolean(pinTag && !pinTag.hidden),
        };
      })()`, sessionId, 5000);
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 }, sessionId, 5000);
      await new Promise(r => setTimeout(r, 230));
      const pinnedAfterLeave = await session.eval(`(() => {
        const pop = document.getElementById('node-popover');
        const pinTag = document.getElementById('pop-pin-tag');
        return Boolean(pop && !pop.hidden && pinTag && !pinTag.hidden);
      })()`, sessionId, 5000);
      if (!pinCheck?.openAfterRefocus || !pinCheck?.pinTagVisibleAfterRefocus || !pinnedAfterLeave) {
        violations.push({
          viewId,
          check: 'popover-usability',
          detail: `pinned retention failed on "${idA}" (${JSON.stringify({ pinCheck, pinnedAfterLeave })})`,
        });
      }

      // If A has popover links, verify Tab into popover link -> Escape stays closed across macrotask (suppressedEl)
      await session.eval(`(() => {
        const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
        const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
        const link = document.querySelector('#node-popover a.pop-source-link');
        if (link) link.focus();
        else elA.focus();
      })()`, sessionId, 5000);
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sessionId, 5000);
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sessionId, 5000);
      await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.getElementById(${JSON.stringify(panelOverview.id)})?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(idA))} + ']')`, 1000);
      const escObs = await session.eval(`(() => {
        const panel = document.getElementById(${JSON.stringify(panelOverview.id)});
        const elA = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(idA)}) + ']');
        const pop = document.getElementById('node-popover');
        return {
          hidden: Boolean(pop && pop.hidden),
          expanded: elA.getAttribute('aria-expanded'),
          focusRestored: document.activeElement === elA,
        };
      })()`, sessionId, 5000);
      if (!escObs?.hidden || escObs.expanded !== 'false' || !escObs.focusRestored) {
        violations.push({
          viewId,
          check: 'popover-usability',
          detail: `Escape from popover failed on "${idA}" (${JSON.stringify(escObs)})`,
        });
      }
    }
  }
  return violations;
}

async function inspectNarrowReadabilityAndEscape(session, sessionId, label, panelOverview, { inIframe = false } = {}) {
  const violations = [];
  const setup = await session.eval(`(async () => {
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const panel = [...document.querySelectorAll('.view-panel')].find(p => {
      const cs = getComputedStyle(p);
      const pr = p.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && pr.width > 0 && pr.height > 0;
    });
    if (!panel) return { error: 'no-visible-panel' };
    const stage = panel.querySelector('.svg-stage');
    const svg = panel.querySelector('svg.arch-svg');
    if (!stage || !svg) return { error: 'missing-stage-or-svg' };
    const sRect = svg.getBoundingClientRect();
    const stgRect = stage.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    const scale = sRect.width / vb.width;
    const minReadableWidth = parseFloat(svg.dataset.minReadableWidth || '0') || 0;
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
    const needsScroll = stgRect.width + 2 < minReadableWidth;
    const scrollRange = stage.scrollWidth - stage.clientWidth;
    return {
      panelId: panel.id,
      viewId: panel.dataset.viewPanel || '*',
      svgWidth: Number(sRect.width.toFixed(1)),
      minFontPx: Number((11 * scale).toFixed(2)),
      minTitlePx: Number((14.5 * scale).toFixed(2)),
      needsScroll,
      scrollRange,
      docOverflow,
    };
  })()`, sessionId, 10000);

  if (!setup || setup.error) {
    violations.push({
      viewId: '*',
      check: 'narrow-viewport-unreadable',
      detail: `${label}: ${setup?.error || 'failed to inspect narrow viewport'}`,
    });
    return { obs: setup, violations };
  }

  if (setup.docOverflow && !inIframe) {
    violations.push({
      viewId: setup.viewId,
      check: 'narrow-viewport-overflow',
      detail: `${label}: document horizontal overflow at narrow viewport`,
    });
  }
  if (setup.minFontPx < 7.8 - 0.1 || setup.minTitlePx < 9.2 - 0.1) {
    violations.push({
      viewId: setup.viewId,
      check: 'narrow-viewport-unreadable',
      detail: `${label}: rendered text too small (minFontPx=${setup.minFontPx}, minTitlePx=${setup.minTitlePx})`,
    });
  }

  // Wide horizontal canvas offscreen Escape test on BOTH linked state card & transition pill (mandatory whenever scrollRange > 32px)
  if (setup.scrollRange > 32) {
    const targetPairs = [
      panelOverview?.firstLinkedStateId ? { kind: 'state', id: panelOverview.firstLinkedStateId } : null,
      panelOverview?.firstLinkedTrId ? { kind: 'tr', id: panelOverview.firstLinkedTrId } : null,
    ].filter(Boolean);

    let clippedVerifiedCount = 0;
    let linkedTargetCount = 0;
    for (const target of targetPairs) {
      const offscreenAnchor = await session.eval(`(async () => {
        const panel = document.getElementById(${JSON.stringify(setup.panelId)});
        const stage = panel.querySelector('.svg-stage');
        const pick = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(target.id)}) + ']');
        if (!pick) return { found: false };
        const art = [...document.querySelectorAll('#diagram-source-index article.idx-item')].find(a => a.dataset.itemId === pick.dataset.itemId);
        const expectedHrefs = [...(art?.querySelectorAll('a.cite, a.ref-link') ?? [])].map(a => a.getAttribute('href') || '');
        const indexHasLink = expectedHrefs.length > 0;
        stage.scrollLeft = 0;
        pick.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        pick.focus();
        const pop = document.getElementById('node-popover');
        const link = pop?.querySelector('a.pop-source-link');
        if (link) {
          link.focus();
        } else if (!indexHasLink) {
          // Unlinked previews close on scroll unless the trigger pins them first.
          pick.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }
        const maxScroll = stage.scrollWidth - stage.clientWidth;
        stage.scrollLeft = maxScroll;
        let sr = stage.getBoundingClientRect();
        let pr = pick.getBoundingClientRect();
        if (!(pr.right < sr.left + 8 || pr.left > sr.right - 8)) {
          stage.scrollLeft = 0;
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        pr = pick.getBoundingClientRect();
        sr = stage.getBoundingClientRect();
        const clippedBeforeEsc = pr.right < sr.left + 8 || pr.left > sr.right - 8;
        const linkHref = link?.getAttribute('href') || '';
        const hasValidLinkHref = Boolean(link && link.hasAttribute('href') && linkHref.trim().length > 0 && expectedHrefs.includes(linkHref));
        const linkStillFocused = link ? document.activeElement === link : false;
        const triggerStillFocused = document.activeElement === pick;
        return {
          found: true,
          itemId: pick.getAttribute('data-item-id'),
          indexHasLink,
          hasRenderedLink: Boolean(link),
          hasValidLinkHref,
          clippedBeforeEsc,
          openBeforeEsc: Boolean(pop && !pop.hidden),
          linkStillFocused,
          triggerStillFocused,
        };
      })()`, sessionId, 10000);

      if (offscreenAnchor?.found && offscreenAnchor.indexHasLink) {
        linkedTargetCount += 1;
        if (!offscreenAnchor.hasRenderedLink || !offscreenAnchor.hasValidLinkHref) {
          violations.push({
            viewId: setup.viewId,
            check: 'popover-usability',
            detail: `${label}: index item "${target.id}" rendered link missing or invalid href at narrow viewport (${JSON.stringify(offscreenAnchor)})`,
          });
        }
      }

      if (offscreenAnchor?.found && offscreenAnchor.clippedBeforeEsc) {
        clippedVerifiedCount += 1;
        const focusOkBeforeEsc = offscreenAnchor.indexHasLink
          ? offscreenAnchor.linkStillFocused
          : (offscreenAnchor.linkStillFocused || offscreenAnchor.triggerStillFocused);
        if (!offscreenAnchor.openBeforeEsc || !focusOkBeforeEsc) {
          violations.push({
            viewId: setup.viewId,
            check: 'popover-usability',
            detail: `${label}: offscreen scroll broke popover/link focus before Escape on "${target.id}" (${JSON.stringify(offscreenAnchor)})`,
          });
        }
        await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sessionId, 5000);
        await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, sessionId, 5000);
        await waitForPageCondition(session, sessionId, `(() => {
          const panel = document.getElementById(${JSON.stringify(setup.panelId)});
          const stage = panel?.querySelector('.svg-stage');
          const trigger = panel?.querySelector('[data-item-id=' + ${JSON.stringify(JSON.stringify(offscreenAnchor.itemId))} + ']');
          if (!stage || !trigger || document.activeElement !== trigger || !document.getElementById('node-popover')?.hidden) return false;
          const r = trigger.getBoundingClientRect();
          const s = stage.getBoundingClientRect();
          return r.right >= Math.max(s.left + 4, 0) && r.left <= Math.min(s.right - 4, innerWidth);
        })()`, 1000);

        const afterEsc = await session.eval(`(() => {
          const panel = document.getElementById(${JSON.stringify(setup.panelId)});
          const stage = panel.querySelector('.svg-stage');
          const pick = panel.querySelector('[data-item-id=' + JSON.stringify(${JSON.stringify(offscreenAnchor.itemId)}) + ']');
          const pop = document.getElementById('node-popover');
          const pr = pick.getBoundingClientRect();
          const sr = stage.getBoundingClientRect();
          const visibleInStage = pr.right >= sr.left + 4 && pr.left <= sr.right - 4;
          const visibleInViewport = pr.right >= 0 && pr.left <= window.innerWidth;
          return {
            hidden: Boolean(pop && pop.hidden),
            expanded: pick.getAttribute('aria-expanded'),
            focusRestored: document.activeElement === pick,
            visibleInStage,
            visibleInViewport,
          };
        })()`, sessionId, 5000);

        if (!afterEsc?.hidden || afterEsc.expanded !== 'false' || !afterEsc.focusRestored || !afterEsc.visibleInStage || !afterEsc.visibleInViewport) {
          violations.push({
            viewId: setup.viewId,
            check: 'popover-usability',
            detail: `${label}: offscreen Escape failed on "${target.id}" (${JSON.stringify(afterEsc)})`,
          });
        }
      }
      await session.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.activeElement?.blur?.();`, sessionId, 5000);
      await waitForPageCondition(session, sessionId, `Boolean(document.getElementById('node-popover')?.hidden) && document.activeElement === document.body`, 1000);
    }

    if (setup.scrollRange > 200 && (clippedVerifiedCount < targetPairs.length || (linkedTargetCount > 0 && clippedVerifiedCount < linkedTargetCount))) {
      violations.push({
        viewId: setup.viewId,
        check: 'popover-usability',
        detail: `${label}: wide horizontal stage (scrollRange=${setup.scrollRange}px) only verified ${clippedVerifiedCount}/${targetPairs.length} offscreen anchors`,
      });
    }
  }

  return { obs: setup, violations };
}

function buildEmbeddedHostHtml(diagramUrl, diagramId, initialWidth = 960) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; background: #fff; font-family: system-ui, sans-serif; }
  #wrap { width: ${initialWidth}px; margin: 16px auto; }
  iframe { width: 100%; height: 320px; border: 0; display: block; overflow: hidden; }
</style></head>
<body>
  <script>
    window.__rprReadies = [];
    window.__rprResizes = [];
    window.__expectedDiagramId = ${JSON.stringify(diagramId)};
    window.addEventListener('message', function(ev) {
      const f = document.getElementById('f');
      if (!ev.data || typeof ev.data !== 'object') return;
      if (ev.source !== f.contentWindow) return;
      if (ev.data.diagramId !== window.__expectedDiagramId) return;
      if (ev.data.type === 'rpr-diagram-ready') {
        window.__rprReadies.push(ev.data.diagramId);
        return;
      }
      if (ev.data.type !== 'rpr-diagram-resize') return;
      const h = Number(ev.data.height);
      if (!Number.isFinite(h) || h <= 0) return;
      window.__rprResizes.push(h);
      f.style.height = Math.min(2400, Math.ceil(h)) + 'px';
      f.style.overflow = h > 2400 ? 'auto' : 'hidden';
    });
  </script>
  <div id="wrap"><iframe id="f" src="${diagramUrl}"></iframe></div>
</body>
</html>`;
}

// The 90 ms popover sweep is sensitive to CPU contention. Keep positive browser
// regressions serial and serialize lifecycle/sequence checks in check-batch.
export async function verifyLifecycleDiagram(diagramPath, opts = {}) {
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
    return { status: 'UNVERIFIED', reason: 'node-websocket-unavailable', diagramPath: absPath, diagramSha256, violations: [] };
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

    const runtimeErrors = [];
    session.onEvent('Runtime.exceptionThrown', (params, sId) => {
      if (sId === sessionId) runtimeErrors.push(params.exceptionDetails?.text || 'uncaught exception');
    });

    await navigate(pathToFileURL(absPath).href);
    const fontTimeoutMs = Number.isFinite(opts.fontTimeoutMs) ? opts.fontTimeoutMs : 5000;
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

    const overview = await extractLifecycleShellOverview(session, sessionId);
    if (!overview || overview.error) {
      return {
        status: 'UNVERIFIED',
        reason: overview?.error || 'metadata-invalid',
        diagramPath: absPath,
        diagramSha256,
        browserPath: browserExe,
        violations: [],
      };
    }

    const allViolations = [];
    const allAdvisories = [];
    const viewSummaries = [];
    const narrowResults = [];
    const embeddedStates = [];

    // Global source index bidirectional set parity + exact uniqueness === 1 check
    const expectedIndexIds = overview.meta.expectedIndexIds;
    const expectedIndexSet = new Set(expectedIndexIds);
    const articleCounts = new Map();
    const articleMap = new Map();
    for (const art of overview.indexArticles) {
      articleCounts.set(art.itemId, (articleCounts.get(art.itemId) ?? 0) + 1);
      if (!articleMap.has(art.itemId)) articleMap.set(art.itemId, art);
    }
    for (const expId of expectedIndexIds) {
      const cnt = articleCounts.get(expId) ?? 0;
      if (cnt !== 1) {
        allViolations.push({
          viewId: '*',
          check: 'completeness',
          detail: `#diagram-source-index expected count===1 for "${expId}", observed ${cnt}`,
        });
      }
    }
    for (const [obsId, cnt] of articleCounts) {
      if (!expectedIndexSet.has(obsId)) {
        allViolations.push({
          viewId: '*',
          check: 'completeness',
          detail: `#diagram-source-index contains unexpected article "${obsId}" (count=${cnt})`,
        });
      }
    }

    // Panel count parity
    if (overview.panels.length !== overview.expectedViews || overview.panels.length !== overview.meta.panels.length) {
      allViolations.push({
        viewId: '*',
        check: 'completeness',
        detail: `panel count mismatch (dom=${overview.panels.length}, attr=${overview.expectedViews}, meta=${overview.meta.panels.length})`,
      });
    }

    // Per-view inspection (tabs vs responsive)
    const isResponsive = overview.layoutMode === 'responsive';
    const seenViewIds = new Set();
    const extractionFailure = viewData => ({
      status: 'UNVERIFIED',
      reason: viewData?.error || 'svg-extraction-failed',
      detail: viewData?.detail,
      diagramPath: absPath,
      diagramSha256,
      browserPath: browserExe,
      violations: allViolations,
    });

    if (!isResponsive) {
      for (let i = 0; i < overview.panels.length; i += 1) {
        const panelOv = overview.panels[i];
        const panelMeta = overview.meta.panels.find(m => m.panelId === panelOv.id || m.viewId === panelOv.viewId);
        if (overview.tabs.length > 1) {
          await session.eval(`(() => {
            const btn = document.querySelector('.tab-btn[aria-controls=' + JSON.stringify(${JSON.stringify(panelOv.id)}) + ']');
            if (btn) btn.click();
          })()`, sessionId, 5000);
          await waitForPageCondition(session, sessionId, `document.getElementById(${JSON.stringify(panelOv.id)})?.classList.contains('is-active')`, 1000);
        }

        const viewData = await extractActiveLifecycleViewData(session, sessionId, panelOv.domIndex);
        if (!viewData || viewData.error) return extractionFailure(viewData);
        if (seenViewIds.has(viewData.viewId)) {
          allViolations.push({ viewId: viewData.viewId, check: 'completeness', detail: `duplicate viewId "${viewData.viewId}"` });
        }
        seenViewIds.add(viewData.viewId);

        const summary = evaluateLifecycleViewGeometry(viewData, panelMeta);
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

        allViolations.push(...(await verifyAllPanelTriggersAndParity(session, sessionId, panelOv, articleMap, overview.citationMode)));
        allViolations.push(...(await verifyDualPopoverTrajectory(session, sessionId, panelOv)));
      }

      // Tabs: standalone 390px readability + wide offscreen Escape
      if (overview.tabs.length > 1) {
        await session.eval(`document.querySelector('.tab-btn')?.click?.()`, sessionId, 5000);
      }
      await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
      const narrowTabs = await inspectNarrowReadabilityAndEscape(session, sessionId, 'tabs-390px', overview.panels[0], { inIframe: false });
      narrowResults.push({ ...narrowTabs.obs, label: 'tabs-390px', violations: narrowTabs.violations.length });
      allViolations.push(...narrowTabs.violations);
    } else {
      // Responsive mode: sort panels by minWidth and verify breakpoints + JS & No-JS @media
      const sortedPanels = [...overview.panels].sort((a, b) => (a.minWidth ?? 0) - (b.minWidth ?? 0));
      const desktopPanel = selectDesktopEmbeddedView(sortedPanels);
      const breakpoints = sortedPanels.map(p => p.minWidth ?? 0);
      const repWidths = sortedPanels.map((p, idx) =>
        idx < sortedPanels.length - 1
          ? Math.max(p.minWidth ?? 0, sortedPanels[idx + 1].minWidth - 20)
          : Math.max((p.minWidth ?? 0) + 120, 1280)
      );

      for (let i = 0; i < sortedPanels.length; i += 1) {
        const panelOv = sortedPanels[i];
        const panelMeta = overview.meta.panels.find(m => m.panelId === panelOv.id || m.viewId === panelOv.viewId);
        const w = repWidths[i];
        await session.send('Emulation.setDeviceMetricsOverride', { width: w, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
        const activeOk = await session.eval(`(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const visible = [...document.querySelectorAll('.view-panel')].filter(p => getComputedStyle(p).display !== 'none');
          return visible.length === 1 && visible[0].id === ${JSON.stringify(panelOv.id)} && visible[0].classList.contains('is-active');
        })()`, sessionId, 5000);
        if (!activeOk) {
          allViolations.push({
            viewId: panelOv.viewId,
            check: 'responsive-breakpoint-switch',
            detail: `expected sole active panel "${panelOv.id}" at ${w}px`,
          });
        }
        const viewData = await extractActiveLifecycleViewData(session, sessionId, panelOv.domIndex);
        if (!viewData || viewData.error) return extractionFailure(viewData);
        const summary = evaluateLifecycleViewGeometry(viewData, panelMeta, panelOv === desktopPanel);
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
        allViolations.push(...(await verifyAllPanelTriggersAndParity(session, sessionId, panelOv, articleMap, overview.citationMode)));
        allViolations.push(...(await verifyDualPopoverTrajectory(session, sessionId, panelOv)));
      }

      // Narrow 390px standalone
      await session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
      const narrowResp = await inspectNarrowReadabilityAndEscape(session, sessionId, 'responsive-390px', sortedPanels[0], { inIframe: false });
      narrowResults.push({ ...narrowResp.obs, label: 'responsive-390px', violations: narrowResp.violations.length });
      allViolations.push(...narrowResp.violations);

      // No-JS responsive cold load across boundary widths
      const inspectNoJs = async (noJsSession, noJsSid, noJsLease) => {
        const testWidths = [];
        for (const bp of breakpoints) {
          if (bp > 0) testWidths.push(bp - 1, bp);
          else testWidths.push(390);
        }
        for (const w of testWidths) {
          await noJsSession.send('Emulation.setDeviceMetricsOverride', { width: w, height: 960, deviceScaleFactor: 1, mobile: false }, noJsSid, 10000);
          if (noJsLease) {
            await noJsLease.navigate(noJsSid, pathToFileURL(absPath).href);
          } else {
            const loaded = noJsSession.waitForEvent('Page.loadEventFired', 15000);
            await Promise.all([
              loaded,
              noJsSession.send('Page.navigate', { url: pathToFileURL(absPath).href }, noJsSid, 15000),
            ]);
          }
          let expIdx = 0;
          for (let b = 0; b < breakpoints.length; b += 1) {
            if (w >= breakpoints[b]) expIdx = b;
          }
          const expId = sortedPanels[expIdx].id;
          const obs = await noJsSession.eval(`(() => {
            const visible = [...document.querySelectorAll('.view-panel')].filter(p => getComputedStyle(p).display !== 'none').map(p => p.id);
            return { hasDataJs: document.documentElement.hasAttribute('data-js'), visible };
          })()`, noJsSid, 5000);
          if (!obs || obs.hasDataJs || obs.visible.length !== 1 || obs.visible[0] !== expId) {
            allViolations.push({
              viewId: sortedPanels[expIdx].viewId,
              check: 'responsive-nojs-media',
              detail: `no-JS width ${w}px expected sole "${expId}", got ${JSON.stringify(obs)}`,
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
        const { targetId: noJsId } = await session.send('Target.createTarget', { url: 'about:blank' }, undefined, 10000);
        try {
          const { sessionId: noJsSid } = await session.send('Target.attachToTarget', { targetId: noJsId, flatten: true }, undefined, 10000);
          await session.send('Page.enable', {}, noJsSid, 10000);
          await session.send('Runtime.enable', {}, noJsSid, 10000);
          await disableScripts(session, noJsSid);
          await inspectNoJs(session, noJsSid);
        } finally {
          try { await session.send('Target.closeTarget', { targetId: noJsId }, undefined, 5000); } catch {}
        }
      }
    }

    // Embedded iframe lifecycle check across 960 / 500 / 390px + rpr-set-theme / rpr-set-motion
    {
      const hostHtmlPath = join(profileDir, '__embedded-lifecycle-host.html');
      writeFileSync(hostHtmlPath, buildEmbeddedHostHtml(pathToFileURL(absPath).href, overview.diagramId, 960), 'utf8');
      await session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);
      await navigate(pathToFileURL(hostHtmlPath).href);
      for (const ew of [960, 500, 390, 960]) {
        const embState = await session.eval(`(async () => {
          const wrap = document.getElementById('wrap');
          const f = document.getElementById('f');
          wrap.style.width = '${ew}px';
          await (${pollPageCondition})(() => {
            const shell = f.contentDocument?.querySelector('.diagram-shell');
            const lastHeight = window.__rprResizes.at(-1);
            if (!shell || !lastHeight || f.contentWindow.innerWidth !== ${ew}) return false;
            const height = f.getBoundingClientRect().height;
            return Math.abs(lastHeight - shell.getBoundingClientRect().height) <= 4
              && Math.abs(height - Math.min(lastHeight, ${EMBEDDED_MAX_HEIGHT})) <= 1;
          }, 1500);
          const doc = f.contentDocument;
          if (!doc) return { error: 'no-frame-doc' };
          const shell = doc.querySelector('.diagram-shell');
          const frameRect = f.getBoundingClientRect();
          const naturalShellH = Math.ceil(shell.getBoundingClientRect().height);
          const docScrollW = doc.documentElement.scrollWidth;
          const docClientW = doc.documentElement.clientWidth;
          const sbW = f.contentWindow.innerWidth - docClientW;
          const lastReported = window.__rprResizes[window.__rprResizes.length - 1] || 0;
          const readyOk = window.__rprReadies.length >= 1;
          let heightContractOk = true;
          let bottomScrollOk = true;
          let noScrollbarGutter = true;
          if (lastReported <= ${EMBEDDED_MAX_HEIGHT}) {
            heightContractOk = Math.abs(frameRect.height - Math.ceil(lastReported)) <= 0.5
              && Math.abs(lastReported - naturalShellH) <= 4
              && doc.documentElement.scrollHeight <= frameRect.height + 1;
            noScrollbarGutter = sbW <= 1;
          } else {
            heightContractOk = Math.abs(frameRect.height - ${EMBEDDED_MAX_HEIGHT}) <= 0.5
              && Math.abs(lastReported - naturalShellH) <= 4
              && doc.documentElement.scrollHeight > frameRect.height + 2;
            doc.documentElement.scrollTop = doc.documentElement.scrollHeight;
            bottomScrollOk = doc.documentElement.scrollTop > 0
              && Math.abs((doc.documentElement.scrollTop + doc.documentElement.clientHeight) - doc.documentElement.scrollHeight) <= 4;
          }
          // Verify rpr-theme-change & rpr-view-change honoring (parent -> child)
          f.contentWindow.postMessage({ type: 'rpr-theme-change', theme: 'dark' }, '*');
          f.contentWindow.postMessage({ type: 'rpr-view-change', view: 'audit' }, '*');
          await (${pollPageCondition})(() => doc.documentElement.dataset.theme === 'dark' && doc.documentElement.dataset.view === 'audit', 1000);
          const themeOk = doc.documentElement.dataset.theme === 'dark';
          const viewOk = doc.documentElement.dataset.view === 'audit';
          return {
            width: ${ew},
            frameHeight: Number(frameRect.height.toFixed(1)),
            naturalShellH,
            lastReported,
            sbW,
            readyOk,
            heightContractOk,
            noScrollbarGutter,
            embedded: !doc.documentElement.hasAttribute('data-standalone'),
            noDocHorizScroll: docScrollW <= docClientW + 2,
            bottomScrollOk,
            themeOk,
            viewOk,
          };
        })()`, sessionId, 10000);
        embeddedStates.push(embState);
        if (!embState || embState.error || !embState.readyOk || !embState.embedded || !embState.heightContractOk || !embState.noScrollbarGutter || !embState.noDocHorizScroll || !embState.bottomScrollOk || !embState.themeOk || !embState.viewOk) {
          allViolations.push({
            viewId: '*',
            check: 'embedded-height-sync',
            detail: `embedded check at ${ew}px failed: ${JSON.stringify(embState)}`,
          });
        }
      }
      // Verify 960 -> 390 -> 960 shrinks back to original desktop reported/frame height
      if (embeddedStates.length === 4) {
        const first960 = embeddedStates[0];
        const returned960 = embeddedStates[3];
        if (Math.abs(returned960.lastReported - first960.lastReported) > 2 || Math.abs(returned960.frameHeight - first960.frameHeight) > 2) {
          allViolations.push({
            viewId: '*',
            check: 'embedded-height-sync',
            detail: `embedded height failed to shrink back from 390px to 960px (initial=${first960.lastReported}/${first960.frameHeight}, returned=${returned960.lastReported}/${returned960.frameHeight})`,
          });
        }
      }
    }

    if (runtimeErrors.length > 0) {
      allViolations.push({
        viewId: '*',
        check: 'runtime-error',
        detail: `page runtime error(s): ${runtimeErrors.join('; ')}`,
      });
    }

    const status = allViolations.length === 0 ? 'PASS' : 'FAIL';
    return {
      status,
      diagramKind: 'interactive-lifecycle',
      diagramPath: absPath,
      diagramSha256,
      browserPath: browserExe,
      layoutMode: overview.layoutMode,
      citationMode: overview.citationMode,
      expectedViews: overview.expectedViews,
      observedViews: viewSummaries.length,
      views: viewSummaries,
      narrowCheck: narrowResults,
      embeddedCheck: embeddedStates,
      violations: allViolations,
      advisories: allAdvisories,
    };
  };

  const runCold = async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'live-diagram-lifecycle-profile-'));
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
      await session.send('Emulation.setDeviceMetricsOverride', { width: 1680, height: 1080, deviceScaleFactor: 1, mobile: false }, sessionId, 10000);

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
        const { sessionId } = await lease.newPage({ viewport: { width: 1680, height: 1080 }, enableNetwork: true });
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
    'usage: node scripts/check-lifecycle.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]',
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
  const receipt = await verifyLifecycleDiagram(parsed.diagramPath, { browserPath: parsed.browserPath });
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
