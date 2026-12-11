#!/usr/bin/env node
/**
 * Deterministic single-file Interactive Architecture Flow Diagram renderer.
 * Zero external dependencies. Produces a self-contained offline HTML file with:
 *   - 1-3 perspective tabs + deterministic #view-<id> deep links
 *   - 2D domain zones, cards / double-ring cards / decision diamonds, 5 semantic tones
 *   - Flowing dash tracks & glowing particles with pause toggle + prefers-reduced-motion
 *   - Dual citation mode: "optional" (default: no citations or { label, href } refs
 *     or v3 citations, including mixed) and "v3-strict" (100% RPR-compatible)
 *   - WCAG 1.4.13 popover sourced strictly from #diagram-source-index
 *   - file:// safe postMessage protocol (rpr-diagram-ready / resize / theme / view)
 *   - Render-time fast-fail on edge-crosses-node & edge-collinear-overlap
 *
 * CLI: node scripts/render-flow.mjs <spec.json> <output.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { isSameFileIdentity } from './lib/cdp-browser.mjs';
import {
  formatRoundedOrthogonalPath,
  sampleRoundedOrthogonalPath,
  checkEdgesCrossNodes,
  checkCollinearEdgeOverlaps,
  computeViewLayoutMetrics,
  selectDesktopEmbeddedView,
} from './lib/diagram-geometry.mjs';
import {
  escHtml as esc,
  resolveCitationMode,
  normalizeCitationList,
} from './lib/citation.mjs';

const VALID_TONES = new Set(['blue', 'amber', 'purple', 'green', 'red']);
const VALID_ZONE_TONES = new Set(['blue', 'slate', 'amber', 'purple', 'green', 'red']);
const VALID_SHAPES = new Set(['card', 'double', 'diamond']);
const VALID_CERTAINTIES = new Set(['verified', 'unverified']);
const VALID_LAYOUT_MODES = new Set(['tabs', 'responsive']);
const RESERVED_DOM_IDS = new Set([
  'diagram-source-index', 'node-popover', 'hero-title', 'hero-subtitle',
  'toggle-motion', 'toggle-theme', 'pop-title', 'pop-pills', 'pop-body', 'pop-sources',
]);

function safeId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '_');
}

function textDisplayUnits(text) {
  let units = 0;
  for (const ch of String(text ?? '')) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1.85 : 1.0;
  }
  return units;
}

function measurePillWidth(text, charPx = 6.9, pad = 22) {
  return Math.max(46, Math.ceil(textDisplayUnits(text) * charPx + pad));
}

function roundedOrthogonalPath(points, radius = 11) {
  return formatRoundedOrthogonalPath(points, radius);
}

function canonicalNodeSemantics(node, normCites) {
  const tone = node.tone ?? 'blue';
  const pop = node.popover ?? {};
  const rawPills = Array.isArray(pop.pills) && pop.pills.length > 0
    ? pop.pills
    : (node.code ? [{ text: node.code, tone }] : []);
  return {
    title: String(node.title),
    code: String(node.code ?? ''),
    summary: String(node.summary ?? ''),
    tone,
    popover: {
      title: String(pop.title ?? node.title),
      pills: rawPills.map(p => (typeof p === 'string'
        ? { text: p, tone }
        : { text: String(p.text ?? ''), tone: p.tone ?? tone })),
      body: String(pop.body ?? node.summary ?? ''),
    },
    citations: normCites.map(c => c.html),
  };
}

function allocateViewPanelIds(views) {
  const used = new Set(RESERVED_DOM_IDS);
  const out = new Array(views.length);
  for (let idx = 0; idx < views.length; idx += 1) {
    const raw = String(views[idx].id);
    if (safeId(raw) === raw) {
      const canonical = `view-${raw}`;
      if (!used.has(canonical)) {
        used.add(canonical);
        out[idx] = canonical;
      }
    }
  }
  for (let idx = 0; idx < views.length; idx += 1) {
    if (out[idx]) continue;
    const cleaned = safeId(views[idx].id);
    let candidate = `view-${cleaned}`;
    if (used.has(candidate)) {
      candidate = `view-${cleaned}-v${idx}`;
      let salt = idx;
      while (used.has(candidate)) {
        salt += 1;
        candidate = `view-${cleaned}-v${salt}`;
      }
    }
    used.add(candidate);
    out[idx] = candidate;
  }
  return out;
}

function resolveLayoutMode(rawMode) {
  if (rawMode === undefined) return 'tabs';
  if (typeof rawMode !== 'string' || !VALID_LAYOUT_MODES.has(rawMode)) {
    throw new Error(`Spec layoutMode must be "tabs" or "responsive" (got ${JSON.stringify(rawMode)})`);
  }
  return rawMode;
}

function normalizeResponsiveEdgeLabel(edge, viewId) {
  if (edge.label === undefined || edge.label === null) return '';
  if (typeof edge.label !== 'string') {
    throw new Error(`View "${viewId}" edge "${edge.id ?? ''}": responsive layoutMode requires edge.label to be a string when provided (got ${typeof edge.label})`);
  }
  return edge.label.trim();
}

function validateSpec(spec, opts = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Spec must be a JSON object');
  }
  if (!spec.diagramId || typeof spec.diagramId !== 'string') {
    throw new Error('Spec requires non-empty string diagramId');
  }
  if (!spec.title || typeof spec.title !== 'string') {
    throw new Error('Spec requires non-empty string title');
  }
  const citationMode = resolveCitationMode(spec.citationMode);
  const layoutMode = resolveLayoutMode(spec.layoutMode);
  const isResponsive = layoutMode === 'responsive';
  if (!Array.isArray(spec.views) || spec.views.length < 1 || spec.views.length > 3) {
    throw new Error('Spec requires views array with 1 to 3 perspectives');
  }
  if (isResponsive && (spec.views.length < 2 || spec.views.length > 3)) {
    throw new Error('Responsive layoutMode requires views array with 2 to 3 breakpoint variants');
  }

  let orderedViews = spec.views;
  if (isResponsive) {
    const seenBreakpoints = new Set();
    for (const view of spec.views) {
      if (!view || typeof view !== 'object') throw new Error('Each view must be an object');
      if (!Number.isInteger(view.minWidth) || view.minWidth < 0) {
        throw new Error(`View "${view.id ?? ''}": responsive layoutMode requires non-negative integer minWidth`);
      }
      if (seenBreakpoints.has(view.minWidth)) {
        throw new Error(`Duplicate responsive minWidth ${view.minWidth}`);
      }
      seenBreakpoints.add(view.minWidth);
    }
    orderedViews = [...spec.views].sort((a, b) => a.minWidth - b.minWidth);
    if (orderedViews[0].minWidth !== 0) {
      throw new Error(`Responsive layoutMode requires a fallback variant with minWidth: 0 (smallest observed: ${orderedViews[0].minWidth})`);
    }
    for (let i = 1; i < orderedViews.length; i += 1) {
      if (orderedViews[i].minWidth < 320) {
        throw new Error(`View "${orderedViews[i].id ?? ''}": positive responsive minWidth must be >= 320 (got ${orderedViews[i].minWidth})`);
      }
    }
  }

  const citeOpts = {
    mode: citationMode,
    outputDir: opts.outputDir ?? null,
    base: opts.base,
  };

  const globalNodes = new Map();
  const globalSemantics = new Map();
  const seenViewIds = new Set();
  let baselineNodeIdSet = null;
  let baselineEdgeKeys = null;
  let baselineViewId = null;

  for (let vIdx = 0; vIdx < orderedViews.length; vIdx += 1) {
    const view = orderedViews[vIdx];
    const isNarrowResponsiveVariant = isResponsive && vIdx < orderedViews.length - 1;
    if (!view || typeof view !== 'object') throw new Error('Each view must be an object');
    if (!view.id || (!isResponsive && !view.tabLabel)) {
      throw new Error(isResponsive ? 'Each responsive view requires id' : 'Each view requires id and tabLabel');
    }
    if (seenViewIds.has(view.id)) throw new Error(`Duplicate view id "${view.id}"`);
    seenViewIds.add(view.id);
    const minCanvasW = isNarrowResponsiveVariant ? 320 : 480;
    if (!(view.width >= minCanvasW) || !(view.height >= 220)) {
      throw new Error(`View ${view.id} requires numeric width >= ${minCanvasW} and height >= 220`);
    }
    if (!Array.isArray(view.nodes) || view.nodes.length < 2) {
      throw new Error(`View ${view.id} requires at least 2 nodes`);
    }
    const xs = new Set(view.nodes.map(n => Math.round(Number(n.x) / 40)));
    if (!isNarrowResponsiveVariant && !spec.compactLinear && view.nodes.length >= 4 && xs.size < 2) {
      throw new Error(`View ${view.id} appears to be a 1D single-column vertical list (all ${view.nodes.length} nodes aligned in one X column). Use a 2D architecture layout.`);
    }
    const tonesUsed = new Set();
    const viewNodeIds = new Set();
    for (const node of view.nodes) {
      if (!node || typeof node !== 'object') throw new Error(`View ${view.id}: each node must be an object`);
      if (!node.id || !node.title) throw new Error(`View ${view.id}: every node requires id and title`);
      if (viewNodeIds.has(node.id)) throw new Error(`View ${view.id}: duplicate node id "${node.id}"`);
      viewNodeIds.add(node.id);
      const tone = node.tone ?? 'blue';
      if (!VALID_TONES.has(tone)) throw new Error(`Node ${node.id}: invalid tone "${tone}"`);
      tonesUsed.add(tone);
      const shape = node.shape ?? 'card';
      if (!VALID_SHAPES.has(shape)) throw new Error(`Node ${node.id}: invalid shape "${shape}"`);

      const normCites = normalizeCitationList(node.citations, `Node ${node.id}.citations`, citeOpts);
      if (citationMode === 'v3-strict' && normCites.length === 0) {
        throw new Error(`Node ${node.id}: v3-strict mode requires at least 1 valid v3 citation in citations[]`);
      }

      const sem = canonicalNodeSemantics(node, normCites);
      if (!globalNodes.has(node.id)) {
        globalNodes.set(node.id, { node, normCites });
        globalSemantics.set(node.id, sem);
      } else {
        const prevSem = globalSemantics.get(node.id);
        const diffFields = ['title', 'code', 'summary', 'tone', 'popover', 'citations'].filter(
          k => JSON.stringify(prevSem[k]) !== JSON.stringify(sem[k]),
        );
        if (diffFields.length > 0) {
          throw new Error(
            `View "${view.id}": shared node id "${node.id}" conflicts with earlier view on semantic field(s): ${diffFields.join(', ')}. Use distinct node ids or align semantics.`,
          );
        }
      }
    }
    if (!spec.compactLinear && view.nodes.length >= 4 && tonesUsed.size < 2) {
      throw new Error(`View ${view.id} uses only 1 color tone across ${view.nodes.length} nodes; use semantic color coding across roles/boundaries.`);
    }
    for (const zone of view.zones ?? []) {
      const zt = zone.tone ?? 'slate';
      if (!VALID_ZONE_TONES.has(zt)) throw new Error(`Zone "${zone.label}": invalid tone "${zt}"`);
    }
    const viewEdgeKeys = [];
    for (const edge of view.edges ?? []) {
      const et = edge.tone ?? 'blue';
      if (!VALID_TONES.has(et)) throw new Error(`Edge ${edge.id}: invalid tone "${et}"`);
      const certainty = edge.certainty === undefined ? 'verified' : edge.certainty;
      if (!VALID_CERTAINTIES.has(certainty)) {
        throw new Error(`Edge ${edge.id ?? ''}: invalid certainty "${edge.certainty}" (expected "verified" or "unverified")`);
      }
      if (!Array.isArray(edge.points) || edge.points.length < 2) {
        throw new Error(`Edge ${edge.id}: requires points array with >= 2 waypoints`);
      }
      const hasFiniteLabelPos = Array.isArray(edge.labelPos)
        && edge.labelPos.length === 2
        && edge.labelPos.every(v => typeof v === 'number' && Number.isFinite(v));
      if (certainty === 'unverified') {
        if (typeof edge.label !== 'string' || !edge.label.trim()) {
          throw new Error(`Edge ${edge.id ?? ''}: unverified edge requires non-empty visible label`);
        }
        if (!hasFiniteLabelPos) {
          throw new Error(`Edge ${edge.id ?? ''}: unverified edge requires finite [x, y] labelPos`);
        }
      }
      if (isResponsive) {
        if (typeof edge.from !== 'string' || !edge.from || !viewNodeIds.has(edge.from)) {
          throw new Error(`View "${view.id}" edge "${edge.id ?? ''}": responsive layoutMode requires valid from node id`);
        }
        if (typeof edge.to !== 'string' || !edge.to || !viewNodeIds.has(edge.to)) {
          throw new Error(`View "${view.id}" edge "${edge.id ?? ''}": responsive layoutMode requires valid to node id`);
        }
        const normLabel = normalizeResponsiveEdgeLabel(edge, view.id);
        if (normLabel !== '' && !hasFiniteLabelPos) {
          throw new Error(`View "${view.id}" edge "${edge.id ?? ''}": responsive layoutMode requires finite [x, y] labelPos whenever label is non-empty`);
        }
        viewEdgeKeys.push(JSON.stringify({ from: edge.from, to: edge.to, tone: et, certainty, label: normLabel }));
      } else {
        if (edge.from !== undefined && edge.from !== null && edge.from !== '' && !viewNodeIds.has(edge.from)) {
          throw new Error(`Edge ${edge.id ?? ''}: from node "${edge.from}" does not exist in view "${view.id}"`);
        }
        if (edge.to !== undefined && edge.to !== null && edge.to !== '' && !viewNodeIds.has(edge.to)) {
          throw new Error(`Edge ${edge.id ?? ''}: to node "${edge.to}" does not exist in view "${view.id}"`);
        }
      }
    }

    if (isResponsive) {
      viewEdgeKeys.sort();
      if (!baselineNodeIdSet) {
        baselineNodeIdSet = viewNodeIds;
        baselineEdgeKeys = viewEdgeKeys;
        baselineViewId = view.id;
      } else {
        const missingNodes = [...baselineNodeIdSet].filter(id => !viewNodeIds.has(id));
        const extraNodes = [...viewNodeIds].filter(id => !baselineNodeIdSet.has(id));
        if (missingNodes.length > 0 || extraNodes.length > 0) {
          throw new Error(
            `Responsive layoutMode requires identical node sets across variants ("${view.id}" vs "${baselineViewId}": missing=[${missingNodes.join(',')}], extra=[${extraNodes.join(',')}])`,
          );
        }
        if (JSON.stringify(viewEdgeKeys) !== JSON.stringify(baselineEdgeKeys)) {
          throw new Error(
            `Responsive layoutMode requires identical normalized edge semantics across variants ("${view.id}" vs "${baselineViewId}")`,
          );
        }
      }
    }

    const geomNodes = view.nodes.map(n => ({
      id: n.id,
      shape: n.shape ?? 'card',
      x: Number(n.x),
      y: Number(n.y),
      w: Number(n.w),
      h: Number(n.h),
    }));
    const geomEdges = (view.edges ?? []).map((e, idx) => ({
      id: e.id ?? `e${idx}`,
      edgeId: e.id ?? `e${idx}`,
      from: e.from ?? '',
      to: e.to ?? '',
      pts: sampleRoundedOrthogonalPath(e.points, e.radius ?? 11),
    }));
    const geomViolations = [
      ...checkEdgesCrossNodes(view.id, geomEdges, geomNodes),
      ...checkCollinearEdgeOverlaps(view.id, geomEdges),
    ];
    if (geomViolations.length > 0) {
      throw new Error(
        `View "${view.id}" geometry violation(s): ${geomViolations.map(v => `[${v.check}] ${v.detail}`).join('; ')}`,
      );
    }
  }
  return { citationMode, layoutMode, orderedViews, globalNodes };
}

export function analyzeFlowLayout(spec) {
  const isResponsive = spec?.layoutMode === 'responsive';
  const layoutMetrics = [];
  const advisories = [];
  const views = spec.views ?? [];
  const desktopView = isResponsive ? selectDesktopEmbeddedView(views) : null;
  for (const view of views) {
    const pills = [];
    for (const edge of view.edges ?? []) {
      const rawLabel = isResponsive
        ? (typeof edge.label === 'string' ? edge.label.trim() : '')
        : (edge.label ? String(edge.label).trim() : '');
      if (rawLabel && Array.isArray(edge.labelPos) && edge.labelPos.length === 2) {
        const [lx, ly] = edge.labelPos.map(Number);
        const displayLabel = (edge.certainty === 'unverified') && !rawLabel.includes('未证实') ? `未证实 · ${rawLabel}` : rawLabel;
        const pw = measurePillWidth(displayLabel, 7.1, 24);
        const ph = 22;
        pills.push({ rect: { x: lx - pw / 2, y: ly - ph / 2, w: pw, h: ph } });
      }
    }
    const edges = (view.edges ?? []).map(e => ({ pts: (e.points ?? []).map(([x, y]) => [Number(x), Number(y)]) }));
    const res = computeViewLayoutMetrics(
      view.id,
      { x: 0, y: 0, w: Number(view.width), h: Number(view.height) },
      {
        zones: view.zones ?? [], nodes: view.nodes ?? [], edges, pills,
        minReadableWidth: computeViewMinReadableWidth(view, { responsive: isResponsive }),
        checkDesktopEmbeddedWidth: !isResponsive || view === desktopView,
      },
    );
    layoutMetrics.push({ viewId: view.id, ...res.layoutMetrics });
    advisories.push(...res.advisories);
  }
  return { layoutMetrics, advisories };
}

function renderZone(zone) {
  const tone = zone.tone ?? 'slate';
  const x = Number(zone.x);
  const y = Number(zone.y);
  const w = Number(zone.w);
  const h = Number(zone.h);
  const pillW = measurePillWidth(zone.label, 6.7, 24);
  const pillX = x + 16;
  const pillY = y - 12;
  return [
    `<g class="zone zone-${tone}">`,
    `  <rect class="zone-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="16" ry="16"/>`,
    `  <rect class="zone-pill" x="${pillX}" y="${pillY}" width="${pillW}" height="24" rx="12" ry="12"/>`,
    `  <text class="zone-label" x="${pillX + pillW / 2}" y="${pillY + 15.5}" text-anchor="middle">${esc(zone.label)}</text>`,
    `</g>`,
  ].join('\n');
}

function renderNode(node, viewKey, nodeIdx) {
  const tone = node.tone ?? 'blue';
  const shape = node.shape ?? 'card';
  const surface = node.surface ?? (shape === 'diamond' ? 'tint' : 'white');
  const x = Number(node.x);
  const y = Number(node.y);
  const w = Number(node.w);
  const h = Number(node.h);
  const nid = esc(node.id);
  const clipId = `clip-${viewKey}-n${nodeIdx}`;
  const ariaLabel = esc(`${node.title}${node.code ? ' · ' + node.code : ''}`);
  const geomAttrs = ` data-shape="${shape}" data-geom-x="${x}" data-geom-y="${y}" data-geom-w="${w}" data-geom-h="${h}"`;

  if (shape === 'diamond') {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const pts = `${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}`;
    const outerPts = `${cx},${y - 5} ${x + w + 6},${cy} ${cx},${y + h + 5} ${x - 6},${cy}`;
    const titleLines = String(node.title).split('\n');
    const titleY = titleLines.length > 1 ? cy - 10 : cy - 3;
    return [
      `<g class="node node-${tone} shape-diamond surface-${surface}" data-node-id="${nid}"${geomAttrs} role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${ariaLabel}">`,
      `  <polygon class="node-focus-ring" points="${outerPts}"/>`,
      `  <polygon class="diamond-bg" points="${pts}" filter="url(#card-shadow-${viewKey})"/>`,
      ...titleLines.map((ln, idx) => `  <text class="diamond-title" x="${cx}" y="${titleY + idx * 16}" text-anchor="middle">${esc(ln)}</text>`),
      node.code ? `  <text class="diamond-code" x="${cx}" y="${cy + (titleLines.length > 1 ? 22 : 16)}" text-anchor="middle">${esc(node.code)}</text>` : '',
      `</g>`,
    ].filter(Boolean).join('\n');
  }

  const summaryLines = String(node.summary ?? '').split('\n').filter(Boolean);
  const titleY = y + 28;
  const codeY = y + 48;
  const sumY = y + 66;
  return [
    `<g class="node node-${tone} shape-${shape} surface-${surface}" data-node-id="${nid}"${geomAttrs} role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${ariaLabel}">`,
    `  <defs><clipPath id="${clipId}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12"/></clipPath></defs>`,
    shape === 'double'
      ? `  <rect class="node-double-ring" x="${x - 4}" y="${y - 4}" width="${w + 8}" height="${h + 8}" rx="15" ry="15"/>`
      : '',
    `  <rect class="node-focus-ring" x="${x - 4.5}" y="${y - 4.5}" width="${w + 9}" height="${h + 9}" rx="15.5" ry="15.5"/>`,
    `  <rect class="card-bg" x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12" filter="url(#card-shadow-${viewKey})"/>`,
    `  <rect class="card-bar" x="${x}" y="${y}" width="${w}" height="4" clip-path="url(#${clipId})"/>`,
    `  <rect class="card-border" x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12"/>`,
    `  <text class="card-title" x="${x + 15}" y="${titleY}">${esc(node.title)}</text>`,
    node.code ? `  <text class="card-code" x="${x + 15}" y="${codeY}">${esc(node.code)}</text>` : '',
    ...summaryLines.slice(0, 2).map((ln, idx) => `  <text class="card-summary" x="${x + 15}" y="${sumY + idx * 16}">${esc(ln)}</text>`),
    `</g>`,
  ].filter(Boolean).join('\n');
}

function renderEdge(edge, viewKey, idx, opts = {}) {
  const isResponsive = Boolean(opts.responsive);
  const tone = edge.tone ?? 'blue';
  const certainty = edge.certainty ?? 'verified';
  const isUnverified = certainty === 'unverified';
  const pathId = `ep-${viewKey}-e${idx}`;
  const d = roundedOrthogonalPath(edge.points, edge.radius ?? 11);
  const start = edge.points[0];
  const dur = Number(edge.dur ?? 2.8).toFixed(2);
  const delay = Number(edge.delay ?? -((idx % 5) * 0.55)).toFixed(2);
  const fromAttr = edge.from ? ` data-from="${esc(edge.from)}"` : '';
  const toAttr = edge.to ? ` data-to="${esc(edge.to)}"` : '';
  const edgeIdAttr = edge.id !== undefined ? ` data-edge-id="${esc(edge.id)}"` : '';
  const edgeSvg = isUnverified
    ? [
        `<g class="edge edge-unverified" data-certainty="unverified" data-path-id="${pathId}"${edgeIdAttr}${fromAttr}${toAttr}>`,
        `  <path id="${pathId}" class="edge-track" data-path-id="${pathId}" d="${d}"/>`,
        `</g>`,
      ].join('\n')
    : [
        `<g class="edge edge-${tone}" data-certainty="verified" data-path-id="${pathId}"${edgeIdAttr}${fromAttr}${toAttr}>`,
        `  <path id="${pathId}" class="edge-track edge-flow" data-path-id="${pathId}" d="${d}" marker-end="url(#arrow-${viewKey}-${tone})"/>`,
        `  <circle class="edge-start" cx="${start[0]}" cy="${start[1]}" r="3.2"/>`,
        `  <g class="edge-particle">`,
        `    <circle class="particle-halo" r="6.5"/>`,
        `    <circle class="particle-core" r="3.2"/>`,
        `    <animateMotion dur="${dur}s" begin="${delay}s" repeatCount="indefinite" calcMode="linear"><mpath href="#${pathId}"/></animateMotion>`,
        `  </g>`,
        `</g>`,
      ].join('\n');

  let labelSvg = '';
  const rawLabel = isResponsive
    ? (typeof edge.label === 'string' ? edge.label.trim() : '')
    : (edge.label ? String(edge.label).trim() : '');
  if (rawLabel && Array.isArray(edge.labelPos) && edge.labelPos.length === 2) {
    const [lx, ly] = edge.labelPos.map(Number);
    const displayLabel = isUnverified && !rawLabel.includes('未证实') ? `未证实 · ${rawLabel}` : rawLabel;
    const pw = measurePillWidth(displayLabel, 7.1, 24);
    const ph = 22;
    const labelClass = isUnverified ? 'edge-label-group edge-unverified' : `edge-label-group edge-${tone}`;
    labelSvg = [
      `<g class="${labelClass}" data-certainty="${certainty}" data-path-id="${pathId}"${edgeIdAttr}${fromAttr}${toAttr}>`,
      `  <rect class="edge-pill" x="${(lx - pw / 2).toFixed(1)}" y="${(ly - ph / 2).toFixed(1)}" width="${pw}" height="${ph}" rx="11" ry="11"/>`,
      `  <text class="edge-pill-text" x="${lx}" y="${(ly + 4).toFixed(1)}" text-anchor="middle">${esc(displayLabel)}</text>`,
      `</g>`,
    ].join('\n');
  }
  return { edgeSvg, labelSvg };
}

function renderSourceArticle(node, normCites) {
  const tone = node.tone ?? 'blue';
  const pop = node.popover ?? {};
  const popTitle = pop.title ?? node.title;
  const pills = Array.isArray(pop.pills) && pop.pills.length > 0
    ? pop.pills
    : (node.code ? [{ text: node.code, tone }] : []);
  const body = pop.body ?? node.summary ?? '';
  const pillHtml = pills
    .map(p => `<span class="idx-pill pill-${esc(p.tone ?? tone)}" data-tone="${esc(p.tone ?? tone)}">${esc(typeof p === 'string' ? p : p.text)}</span>`)
    .join('');
  const citesHtml = normCites.length > 0
    ? `  <div class="idx-cites">${normCites.map(c => c.html).join(' ')}</div>`
    : '';
  return [
    `<article class="idx-item" data-node-id="${esc(node.id)}" data-tone="${esc(tone)}">`,
    `  <h3 class="idx-title">${esc(popTitle)}</h3>`,
    `  <div class="idx-pills">${pillHtml}</div>`,
    `  <p class="idx-desc">${esc(body)}</p>`,
    citesHtml,
    `</article>`,
  ].filter(Boolean).join('\n');
}

function computeViewMinReadableWidth(view, opts = {}) {
  const isResponsive = Boolean(opts.responsive);
  let hasEdgePill = false;
  for (const e of view.edges ?? []) {
    const rawLabel = isResponsive
      ? (typeof e.label === 'string' ? e.label.trim() : '')
      : (e.label ? String(e.label).trim() : '');
    if (rawLabel && Array.isArray(e.labelPos) && e.labelPos.length === 2) {
      hasEdgePill = true;
      break;
    }
  }
  let hasDiamond = false;
  let hasDiamondCode = false;
  let hasCardMeta = false;
  for (const n of view.nodes ?? []) {
    const shape = n.shape ?? 'card';
    if (shape === 'diamond') {
      hasDiamond = true;
      if (n.code) hasDiamondCode = true;
    } else if (n.code || n.summary) {
      hasCardMeta = true;
    }
  }
  const hasZones = (view.zones ?? []).length > 0;
  const minFontU = (hasEdgePill || hasDiamondCode) ? 11
    : (hasCardMeta || hasZones) ? 11.5
    : hasDiamond ? 13
    : 14.5;
  const minTitleU = hasDiamond ? 13 : 14.5;
  const minScale = Math.min(1, Math.max(7.8 / minFontU, 9.2 / minTitleU));
  return Math.ceil(Number(view.width) * minScale);
}

export function renderFlowDiagram(spec, opts = {}) {
  const { citationMode, layoutMode, orderedViews, globalNodes } = validateSpec(spec, opts);
  const isResponsive = layoutMode === 'responsive';
  const views = orderedViews;
  const defaultView = isResponsive ? views[views.length - 1] : views[0];
  const heroTitle = isResponsive ? spec.title : (defaultView.title ?? spec.title);
  const heroSubtitle = isResponsive ? (spec.subtitle ?? '') : (defaultView.subtitle ?? spec.subtitle ?? '');
  const defaultTheme = spec.defaultTheme === 'dark' ? 'dark' : 'light';
  const diagramId = spec.diagramId;

  const panelIds = allocateViewPanelIds(views);

  let hasAnyCite = false;
  let hasAnyLink = false;
  for (const { normCites } of globalNodes.values()) {
    if (normCites.length > 0) hasAnyLink = true;
    if (normCites.some(c => c.kind === 'cite')) hasAnyCite = true;
  }
  const indexSummaryLabel = (citationMode === 'v3-strict' || hasAnyCite)
    ? '节点说明与固定版本源码索引'
    : (hasAnyLink ? '节点说明与参考链接索引（无 JS 降级可读）' : '节点说明索引（无 JS 降级可读）');

  const tabsHtml = (!isResponsive && views.length > 1)
    ? `<div class="tabs js-only" role="tablist" aria-label="流程视角切换">${views.map((v, i) =>
        `<button type="button" class="tab-btn${i === 0 ? ' is-selected' : ''}" role="tab" id="tab-v${i}" aria-selected="${i === 0 ? 'true' : 'false'}" aria-controls="${panelIds[i]}" data-view-target="${esc(v.id)}" data-view-title="${esc(v.title ?? spec.title)}" data-view-subtitle="${esc(v.subtitle ?? spec.subtitle ?? '')}">${esc(v.tabLabel)}</button>`
      ).join('')}</div>`
    : '';

  const panelReadableMeta = [];
  const panelsHtml = views.map((view, idx) => {
    const vk = `v${idx}`;
    const panelId = panelIds[idx];
    const minReadableWidth = computeViewMinReadableWidth(view, { responsive: isResponsive });
    panelReadableMeta.push({ panelId, minReadableWidth });
    const defsMarkers = [...VALID_TONES].map(tone =>
      `<marker id="arrow-${vk}-${tone}" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-${tone}"/></marker>`
    ).join('\n      ');
    const zonesMarkup = (view.zones ?? []).map(renderZone).join('\n');
    const renderedEdges = (view.edges ?? []).map((e, i) => renderEdge(e, vk, i, { responsive: isResponsive }));
    const edgesMarkup = renderedEdges.map(r => r.edgeSvg).join('\n');
    const labelsMarkup = renderedEdges.map(r => r.labelSvg).filter(Boolean).join('\n');
    const nodesMarkup = view.nodes.map((n, ni) => renderNode(n, vk, ni)).join('\n');
    const isInitialActive = isResponsive ? idx === views.length - 1 : idx === 0;
    const nextMinW = isResponsive && idx < views.length - 1 ? views[idx + 1].minWidth : null;
    const panelAttrs = isResponsive
      ? `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" data-layout-min-width="${view.minWidth}"${nextMinW !== null ? ` data-layout-next-min-width="${nextMinW}"` : ''}`
      : `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" role="tabpanel"${views.length > 1 ? ` aria-labelledby="tab-${vk}"` : ''}`;
    return [
      `<section ${panelAttrs}>`,
      (!isResponsive && views.length > 1) ? `  <h2 class="nojs-view-title">${esc(view.title ?? view.tabLabel)}</h2>` : '',
      `  <p class="stage-scroll-hint">画布较宽，可左右滑动查看完整链路 ↔</p>`,
      `  <div class="svg-stage">`,
      `    <svg class="arch-svg" viewBox="0 0 ${view.width} ${view.height}" data-view-id="${esc(view.id)}" data-expected-tracks="${(view.edges ?? []).length}" data-min-readable-width="${minReadableWidth}" style="--svg-min-w: ${minReadableWidth}px" role="img" aria-label="${esc(view.title ?? spec.title)}">`,
      `      <defs>`,
      `        <filter id="card-shadow-${vk}" x="-8%" y="-12%" width="116%" height="132%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#0f172a" flood-opacity="0.06"/></filter>`,
      `        ${defsMarkers}`,
      `      </defs>`,
      `      <g class="layer-zones">${zonesMarkup}</g>`,
      `      <g class="layer-edges">${edgesMarkup}</g>`,
      `      <g class="layer-nodes">${nodesMarkup}</g>`,
      `      <g class="layer-edge-labels">${labelsMarkup}</g>`,
      `    </svg>`,
      `  </div>`,
      `</section>`,
    ].filter(Boolean).join('\n');
  }).join('\n');

  const noJsScrollHintCss = panelReadableMeta
    .filter(m => m.minReadableWidth >= 2)
    .map(m => [
      `    @container (max-width: ${m.minReadableWidth - 2}px) {`,
      `      html:not([data-js="1"]) #${m.panelId} .stage-scroll-hint { display: flex; }`,
      '    }',
    ].join('\n'))
    .join('\n');

  const responsiveNoJsCss = isResponsive
    ? [
        '    html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width] { display: none; }',
        '    html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width="0"] { display: block; }',
        ...views.slice(1).map(v => [
          `    @media (min-width: ${v.minWidth}px) {`,
          '      html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width] { display: none; }',
          `      html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width="${v.minWidth}"] { display: block; }`,
          '    }',
        ].join('\n')),
      ].join('\n')
    : '';

  const articlesHtml = [...globalNodes.values()]
    .map(({ node, normCites }) => renderSourceArticle(node, normCites))
    .join('\n');
  const htmlThemeAttr = defaultTheme === 'dark' ? ' data-theme="dark"' : ' data-theme="light"';

  return `<!doctype html>
<html lang="zh-CN"${htmlThemeAttr}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${esc(heroTitle)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --font-sans: "Aptos", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      --font-mono: "JetBrains Mono", "Cascadia Code", "SFMono-Regular", Consolas, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", monospace;

      --canvas-bg: light-dark(#f7f9fc, #0b1120);
      --canvas-dot: light-dark(#cbd5e1, #1e293b);
      --ink: light-dark(#0f172a, #f1f5f9);
      --ink-muted: light-dark(#475569, #94a3b8);
      --ink-subtle: light-dark(#64748b, #94a3b8);
      --surface: light-dark(#ffffff, #111c32);
      --surface-elevated: light-dark(#ffffff, #15223b);
      --border: light-dark(#e2e8f0, #253451);
      --tab-track: light-dark(#e9eef5, #142038);
      --tab-active-bg: light-dark(#ffffff, #1e2f50);
      --tab-active-ink: light-dark(#1d4ed8, #93c5fd);

      --blue-accent: light-dark(#2563eb, #60a5fa);
      --blue-border: light-dark(#93c5fd, #1e40af);
      --blue-tint: light-dark(#eff6ff, #0f1d38);
      --blue-code: light-dark(#1d4ed8, #93c5fd);
      --blue-pill-bg: light-dark(#eff6ff, #14264a);
      --blue-pill-border: light-dark(#bfdbfe, #1d4ed8);
      --blue-pill-ink: light-dark(#1d4ed8, #bfdbfe);
      --blue-zone-bg: light-dark(rgba(239, 246, 255, 0.58), rgba(30, 58, 138, 0.16));
      --blue-zone-border: light-dark(#93c5fd, #2563eb);

      --amber-accent: light-dark(#d97706, #fbbf24);
      --amber-border: light-dark(#fcd34d, #92400e);
      --amber-tint: light-dark(#fffbeb, #241908);
      --amber-code: light-dark(#b45309, #fcd34d);
      --amber-pill-bg: light-dark(#fffbeb, #2b1d07);
      --amber-pill-border: light-dark(#fde68a, #b45309);
      --amber-pill-ink: light-dark(#b45309, #fde68a);
      --amber-zone-bg: light-dark(rgba(255, 251, 235, 0.62), rgba(120, 53, 15, 0.16));
      --amber-zone-border: light-dark(#f59e0b, #b45309);

      --purple-accent: light-dark(#7c3aed, #a78bfa);
      --purple-border: light-dark(#c4b5fd, #5b21b6);
      --purple-tint: light-dark(#f5f3ff, #1c1233);
      --purple-code: light-dark(#6d28d9, #c4b5fd);
      --purple-pill-bg: light-dark(#f5f3ff, #231642);
      --purple-pill-border: light-dark(#ddd6fe, #6d28d9);
      --purple-pill-ink: light-dark(#6d28d9, #ddd6fe);
      --purple-zone-bg: light-dark(rgba(245, 243, 255, 0.62), rgba(76, 29, 149, 0.18));
      --purple-zone-border: light-dark(#c4b5fd, #7c3aed);

      --green-accent: light-dark(#059669, #34d399);
      --green-border: light-dark(#6ee7b7, #065f46);
      --green-tint: light-dark(#ecfdf5, #08231b);
      --green-code: light-dark(#047857, #6ee7b7);
      --green-pill-bg: light-dark(#ecfdf5, #092b21);
      --green-pill-border: light-dark(#a7f3d0, #059669);
      --green-pill-ink: light-dark(#047857, #a7f3d0);
      --green-zone-bg: light-dark(rgba(236, 253, 245, 0.62), rgba(6, 78, 59, 0.17));
      --green-zone-border: light-dark(#6ee7b7, #059669);

      --red-accent: light-dark(#e11d48, #fb7185);
      --red-border: light-dark(#fda4af, #9f1239);
      --red-tint: light-dark(#fff1f2, #2b0d17);
      --red-code: light-dark(#be123c, #fda4af);
      --red-pill-bg: light-dark(#fff1f2, #330f1b);
      --red-pill-border: light-dark(#fecdd3, #be123c);
      --red-pill-ink: light-dark(#be123c, #fecdd3);
      --red-zone-bg: light-dark(rgba(255, 241, 242, 0.62), rgba(136, 19, 55, 0.16));
      --red-zone-border: light-dark(#fda4af, #e11d48);

      --slate-pill-bg: light-dark(#ffffff, #162238);
      --slate-pill-border: light-dark(#cbd5e1, #334155);
      --slate-pill-ink: light-dark(#475569, #cbd5e1);
      --slate-zone-bg: light-dark(rgba(255, 255, 255, 0.66), rgba(15, 23, 42, 0.48));
      --slate-zone-border: light-dark(#94a3b8, #475569);

      --unverified-stroke: light-dark(#64748b, #94a3b8);
      --unverified-pill-bg: light-dark(#f8fafc, #1e293b);
      --unverified-pill-border: light-dark(#94a3b8, #64748b);
      --unverified-pill-ink: light-dark(#334155, #e2e8f0);
    }

    html[data-theme="light"] { color-scheme: light; }
    html[data-theme="dark"] { color-scheme: dark; }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--font-sans);
      background-color: var(--canvas-bg);
      background-image: radial-gradient(var(--canvas-dot) 1px, transparent 1px);
      background-size: 18px 18px;
      color: var(--ink);
      -webkit-font-smoothing: antialiased;
    }

    .diagram-shell {
      position: relative;
      max-width: 1360px;
      margin: 0 auto;
      padding: 24px 20px 22px;
    }
    @media (min-width: 640px) {
      html[data-embedded="1"] .diagram-shell { padding-inline: 12px; }
    }

    .corner-controls {
      display: none;
      position: absolute;
      top: 16px;
      right: 18px;
      gap: 6px;
      align-items: center;
      z-index: 10;
    }
    html[data-js="1"] .corner-controls { display: inline-flex; }
    .micro-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: color-mix(in srgb, var(--surface) 88%, transparent);
      color: var(--ink-subtle);
      font: 500 12px/1 var(--font-sans);
      padding: 6px 10px;
      border-radius: 999px;
      cursor: pointer;
      transition: border-color 140ms ease, color 140ms ease, background 140ms ease;
    }
    .micro-btn:hover { color: var(--ink); border-color: var(--blue-border); }
    .micro-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }
    .standalone-only { display: none; }
    html[data-standalone="1"] .standalone-only { display: inline-flex; }

    .diagram-head {
      text-align: center;
      margin-bottom: 16px;
      padding: 0 110px;
    }
    .diagram-head h1 {
      margin: 0 0 6px;
      font-size: clamp(22px, 2.7vw, 31px);
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.2;
      color: var(--ink);
    }
    .subtitle {
      margin: 0 auto;
      max-width: 760px;
      font-size: 13.5px;
      line-height: 1.5;
      color: var(--ink-muted);
    }

    .tabs {
      display: none;
      margin: 14px auto 0;
      padding: 4px;
      border-radius: 12px;
      background: var(--tab-track);
      border: 1px solid var(--border);
      gap: 4px;
      align-items: center;
      justify-content: center;
      width: fit-content;
    }
    html[data-js="1"] .tabs { display: inline-flex; }
    .tab-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--ink-muted);
      font: 600 13px/1 var(--font-sans);
      padding: 8px 16px;
      border-radius: 9px;
      cursor: pointer;
      transition: background 150ms ease, color 150ms ease, box-shadow 150ms ease;
    }
    .tab-btn:hover { color: var(--ink); }
    .tab-btn.is-selected {
      background: var(--tab-active-bg);
      color: var(--tab-active-ink);
      box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
    }
    .tab-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }

    .view-panel { display: block; margin-top: 10px; container-type: inline-size; }
    .nojs-view-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--ink-muted);
      margin: 18px 0 8px;
      text-align: center;
    }
    html[data-js="1"] .nojs-view-title { display: none; }
    html[data-js="1"] .view-panel { display: none; }
    html[data-js="1"] .view-panel.is-active { display: block; }
${responsiveNoJsCss}

    .stage-scroll-hint {
      display: none;
      margin: 0 0 8px;
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px dashed var(--border);
      background: color-mix(in srgb, var(--surface) 88%, transparent);
      color: var(--ink-muted);
      font: 600 12px/1.35 var(--font-sans);
      align-items: center;
      justify-content: center;
      text-align: center;
    }
    html[data-js="1"] .view-panel[data-scrollable="1"] .stage-scroll-hint { display: flex; }
${noJsScrollHintCss}

    .svg-stage { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    .svg-stage:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; border-radius: 8px; }
    .arch-svg {
      display: block;
      width: 100%;
      min-width: var(--svg-min-w, 0px);
      height: auto;
      user-select: none;
    }

    .zone-box { stroke-width: 1.3; stroke-dasharray: 5 4; }
    .zone-pill { stroke-width: 1; }
    .zone-label { font: 600 11.5px/1 var(--font-sans); letter-spacing: 0.01em; }

    .zone-blue .zone-box { fill: var(--blue-zone-bg); stroke: var(--blue-zone-border); }
    .zone-blue .zone-pill { fill: var(--blue-pill-bg); stroke: var(--blue-pill-border); }
    .zone-blue .zone-label { fill: var(--blue-pill-ink); }

    .zone-slate .zone-box { fill: var(--slate-zone-bg); stroke: var(--slate-zone-border); }
    .zone-slate .zone-pill { fill: var(--slate-pill-bg); stroke: var(--slate-pill-border); }
    .zone-slate .zone-label { fill: var(--slate-pill-ink); }

    .zone-amber .zone-box { fill: var(--amber-zone-bg); stroke: var(--amber-zone-border); }
    .zone-amber .zone-pill { fill: var(--amber-pill-bg); stroke: var(--amber-pill-border); }
    .zone-amber .zone-label { fill: var(--amber-pill-ink); }

    .zone-purple .zone-box { fill: var(--purple-zone-bg); stroke: var(--purple-zone-border); }
    .zone-purple .zone-pill { fill: var(--purple-pill-bg); stroke: var(--purple-pill-border); }
    .zone-purple .zone-label { fill: var(--purple-pill-ink); }

    .zone-green .zone-box { fill: var(--green-zone-bg); stroke: var(--green-zone-border); }
    .zone-green .zone-pill { fill: var(--green-pill-bg); stroke: var(--green-pill-border); }
    .zone-green .zone-label { fill: var(--green-pill-ink); }

    .zone-red .zone-box { fill: var(--red-zone-bg); stroke: var(--red-zone-border); }
    .zone-red .zone-pill { fill: var(--red-pill-bg); stroke: var(--red-pill-border); }
    .zone-red .zone-label { fill: var(--red-pill-ink); }

    .node { cursor: help; outline: none; transition: opacity 150ms ease; }
    .node-focus-ring { fill: none; stroke-width: 2; opacity: 0; transition: opacity 140ms ease; }
    .node-double-ring { fill: none; stroke-width: 1.5; opacity: 0.72; }
    .node:hover .node-focus-ring,
    .node:focus-visible .node-focus-ring,
    .node.is-active .node-focus-ring { opacity: 1; }

    .card-bg { fill: var(--surface); }
    .card-border { fill: none; stroke-width: 1.2; }
    .shape-double .card-border { stroke-width: 1.85; }
    .card-title { font: 700 14.5px/1 var(--font-sans); fill: var(--ink); }
    .card-code { font: 600 11.5px/1 var(--font-mono); }
    .card-summary { font: 400 11.5px/1 var(--font-sans); fill: var(--ink-muted); }

    .diamond-bg { stroke-width: 2; }
    .diamond-title { font: 700 13px/1 var(--font-sans); fill: var(--ink); }
    .diamond-code { font: 600 11px/1 var(--font-mono); }

    .node-blue .card-bar { fill: var(--blue-accent); }
    .node-blue .card-border, .node-blue .node-double-ring, .node-blue .node-focus-ring { stroke: var(--blue-border); }
    .node-blue.shape-double .card-border, .node-blue.shape-double .node-double-ring, .node-blue.is-active .node-focus-ring, .node-blue:focus-visible .node-focus-ring { stroke: var(--blue-accent); }
    .node-blue.surface-tint .card-bg, .node-blue .diamond-bg { fill: var(--blue-tint); }
    .node-blue .diamond-bg { stroke: var(--blue-accent); }
    .node-blue .card-code, .node-blue .diamond-code { fill: var(--blue-code); }

    .node-amber .card-bar { fill: var(--amber-accent); }
    .node-amber .card-border, .node-amber .node-double-ring, .node-amber .node-focus-ring { stroke: var(--amber-border); }
    .node-amber.shape-double .card-border, .node-amber.shape-double .node-double-ring, .node-amber.is-active .node-focus-ring, .node-amber:focus-visible .node-focus-ring { stroke: var(--amber-accent); }
    .node-amber.surface-tint .card-bg, .node-amber .diamond-bg { fill: var(--amber-tint); }
    .node-amber .diamond-bg { stroke: var(--amber-accent); }
    .node-amber .card-code, .node-amber .diamond-code { fill: var(--amber-code); }

    .node-purple .card-bar { fill: var(--purple-accent); }
    .node-purple .card-border, .node-purple .node-double-ring, .node-purple .node-focus-ring { stroke: var(--purple-border); }
    .node-purple.shape-double .card-border, .node-purple.shape-double .node-double-ring, .node-purple.is-active .node-focus-ring, .node-purple:focus-visible .node-focus-ring { stroke: var(--purple-accent); }
    .node-purple.surface-tint .card-bg, .node-purple .diamond-bg { fill: var(--purple-tint); }
    .node-purple .diamond-bg { stroke: var(--purple-accent); }
    .node-purple .card-code, .node-purple .diamond-code { fill: var(--purple-code); }

    .node-green .card-bar { fill: var(--green-accent); }
    .node-green .card-border, .node-green .node-double-ring, .node-green .node-focus-ring { stroke: var(--green-border); }
    .node-green.shape-double .card-border, .node-green.shape-double .node-double-ring, .node-green.is-active .node-focus-ring, .node-green:focus-visible .node-focus-ring { stroke: var(--green-accent); }
    .node-green.surface-tint .card-bg, .node-green .diamond-bg { fill: var(--green-tint); }
    .node-green .diamond-bg { stroke: var(--green-accent); }
    .node-green .card-code, .node-green .diamond-code { fill: var(--green-code); }

    .node-red .card-bar { fill: var(--red-accent); }
    .node-red .card-border, .node-red .node-double-ring, .node-red .node-focus-ring { stroke: var(--red-border); }
    .node-red.shape-double .card-border, .node-red.shape-double .node-double-ring, .node-red.is-active .node-focus-ring, .node-red:focus-visible .node-focus-ring { stroke: var(--red-accent); }
    .node-red.surface-tint .card-bg, .node-red .diamond-bg { fill: var(--red-tint); }
    .node-red .diamond-bg { stroke: var(--red-accent); }
    .node-red .card-code, .node-red .diamond-code { fill: var(--red-code); }

    .edge { transition: opacity 160ms ease; }
    .edge-label-group { transition: opacity 160ms ease; }
    .edge-track {
      fill: none;
      stroke-width: 1.75;
      stroke-dasharray: 6 4;
      stroke-linecap: round;
      stroke-linejoin: round;
      animation: edgeDashFlow 1.15s linear infinite;
    }
    .edge-pill { stroke-width: 1; }
    .edge-pill-text { font: 600 11px/1 var(--font-sans); }
    .particle-halo { opacity: 0.28; }
    .particle-core { stroke: var(--surface); stroke-width: 1.1; }

    .marker-blue { fill: var(--blue-accent); }
    .edge-blue .edge-track { stroke: var(--blue-accent); }
    .edge-blue .edge-start, .edge-blue .particle-halo, .edge-blue .particle-core { fill: var(--blue-accent); }
    .edge-blue .edge-pill { fill: var(--blue-pill-bg); stroke: var(--blue-pill-border); }
    .edge-blue .edge-pill-text { fill: var(--blue-pill-ink); }

    .marker-amber { fill: var(--amber-accent); }
    .edge-amber .edge-track { stroke: var(--amber-accent); }
    .edge-amber .edge-start, .edge-amber .particle-halo, .edge-amber .particle-core { fill: var(--amber-accent); }
    .edge-amber .edge-pill { fill: var(--amber-pill-bg); stroke: var(--amber-pill-border); }
    .edge-amber .edge-pill-text { fill: var(--amber-pill-ink); }

    .marker-purple { fill: var(--purple-accent); }
    .edge-purple .edge-track { stroke: var(--purple-accent); }
    .edge-purple .edge-start, .edge-purple .particle-halo, .edge-purple .particle-core { fill: var(--purple-accent); }
    .edge-purple .edge-pill { fill: var(--purple-pill-bg); stroke: var(--purple-pill-border); }
    .edge-purple .edge-pill-text { fill: var(--purple-pill-ink); }

    .marker-green { fill: var(--green-accent); }
    .edge-green .edge-track { stroke: var(--green-accent); }
    .edge-green .edge-start, .edge-green .particle-halo, .edge-green .particle-core { fill: var(--green-accent); }
    .edge-green .edge-pill { fill: var(--green-pill-bg); stroke: var(--green-pill-border); }
    .edge-green .edge-pill-text { fill: var(--green-pill-ink); }

    .marker-red { fill: var(--red-accent); }
    .edge-red .edge-track { stroke: var(--red-accent); }
    .edge-red .edge-start, .edge-red .particle-halo, .edge-red .particle-core { fill: var(--red-accent); }
    .edge-red .edge-pill { fill: var(--red-pill-bg); stroke: var(--red-pill-border); }
    .edge-red .edge-pill-text { fill: var(--red-pill-ink); }

    .edge-unverified .edge-track {
      animation: none;
      stroke: var(--unverified-stroke);
      stroke-dasharray: 2 5;
      stroke-width: 1.5;
    }
    .edge-label-group.edge-unverified .edge-pill {
      fill: var(--unverified-pill-bg);
      stroke: var(--unverified-pill-border);
      stroke-dasharray: 3 2;
    }
    .edge-label-group.edge-unverified .edge-pill-text {
      fill: var(--unverified-pill-ink);
    }

    .arch-svg.has-focus .edge:not(.edge-connected):not(.edge-unverified),
    .arch-svg.has-focus .edge-label-group:not(.edge-connected):not(.edge-unverified) { opacity: 0.34; }
    .arch-svg.has-focus .edge.edge-connected:not(.edge-unverified) .edge-track { stroke-width: 2.35; }

    @keyframes edgeDashFlow {
      from { stroke-dashoffset: 20; }
      to { stroke-dashoffset: 0; }
    }
    html[data-motion="paused"] .edge-flow { animation-play-state: paused; }
    @media (prefers-reduced-motion: reduce) {
      html:not([data-motion="running"]) .edge-flow { animation: none !important; }
      html:not([data-motion="running"]) .edge-particle { display: none; }
    }

    .popover {
      position: fixed;
      z-index: 60;
      width: min(356px, calc(100% - 24px));
      max-height: min(440px, calc(100vh - 24px));
      overflow-y: auto;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 15px 17px 14px;
      box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14), 0 3px 10px rgba(15, 23, 42, 0.06);
      color: var(--ink);
    }
    .popover[hidden] { display: none; }
    .pop-title {
      margin: 0 0 8px;
      font-size: 15.5px;
      font-weight: 700;
      line-height: 1.3;
      color: var(--ink);
    }
    .pop-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin: 0 0 10px;
    }
    .pop-pills[hidden] { display: none; }
    .pop-pill {
      display: inline-block;
      font: 600 11.5px/1.25 var(--font-mono);
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid transparent;
      word-break: break-word;
    }
    .pop-pill.pill-blue { background: var(--blue-pill-bg); border-color: var(--blue-pill-border); color: var(--blue-pill-ink); }
    .pop-pill.pill-amber { background: var(--amber-pill-bg); border-color: var(--amber-pill-border); color: var(--amber-pill-ink); }
    .pop-pill.pill-purple { background: var(--purple-pill-bg); border-color: var(--purple-pill-border); color: var(--purple-pill-ink); }
    .pop-pill.pill-green { background: var(--green-pill-bg); border-color: var(--green-pill-border); color: var(--green-pill-ink); }
    .pop-pill.pill-red { background: var(--red-pill-bg); border-color: var(--red-pill-border); color: var(--red-pill-ink); }
    .pop-body {
      margin: 0 0 10px;
      font-size: 13px;
      line-height: 1.62;
      color: var(--ink-muted);
    }
    .pop-sources {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 14px;
    }
    .pop-sources[hidden] { display: none; }
    .pop-source-row {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 4px 8px;
    }
    .pop-source-link {
      font: 600 12.5px/1.3 var(--font-sans);
      color: var(--blue-accent);
      text-decoration: none;
    }
    .pop-source-link:hover { text-decoration: underline; }
    .pop-source-link:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; border-radius: 3px; }
    .pop-source-loc {
      display: none;
      font: 400 11px/1.35 var(--font-mono);
      color: var(--ink-subtle);
      overflow-wrap: anywhere;
    }
    html[data-view="audit"] .pop-sources {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
    }
    html[data-view="audit"] .pop-source-loc { display: inline; }

    #diagram-source-index {
      margin-top: 14px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: color-mix(in srgb, var(--surface) 90%, transparent);
      padding: 10px 14px;
    }
    #diagram-source-index > summary {
      cursor: pointer;
      font: 600 12.5px/1.4 var(--font-sans);
      color: var(--ink-muted);
      list-style-position: inside;
    }
    html[data-view="audit"] #diagram-source-index > summary {
      color: var(--amber-code);
      outline: 2px solid var(--amber-accent);
      outline-offset: 4px;
      border-radius: 6px;
    }
    .idx-grid {
      margin-top: 10px;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 10px;
    }
    .idx-item {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface);
      padding: 10px 12px;
    }
    .idx-title { margin: 0 0 6px; font-size: 13.5px; font-weight: 700; color: var(--ink); }
    .idx-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .idx-pill {
      font: 600 11px/1.2 var(--font-mono);
      padding: 2px 7px;
      border-radius: 5px;
      border: 1px solid var(--border);
      color: var(--ink-muted);
    }
    .idx-desc { margin: 0 0 8px; font-size: 12.5px; line-height: 1.55; color: var(--ink-muted); }
    .idx-cites { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; }
    .idx-cites a.cite, .idx-cites a.ref-link {
      color: var(--blue-accent);
      text-decoration: none;
      font-family: var(--font-mono);
      overflow-wrap: anywhere;
    }
    .idx-cites a.ref-link { font-family: var(--font-sans); }
    .idx-cites a.cite:hover, .idx-cites a.ref-link:hover { text-decoration: underline; }

    @media (max-width: 680px) {
      .diagram-head { padding: 0; }
      .corner-controls { position: static; justify-content: center; margin-bottom: 10px; }
    }
  </style>
</head>
<body>
  <div class="diagram-shell" data-diagram-id="${esc(diagramId)}" data-geometry-contract="1" data-layout-mode="${layoutMode}" data-expected-views="${views.length}" data-citation-mode="${esc(citationMode)}">
    <div class="corner-controls js-only">
      <button type="button" id="toggle-motion" class="micro-btn" aria-pressed="false">暂停动画</button>
      <button type="button" id="toggle-theme" class="micro-btn standalone-only">切换明暗</button>
    </div>
    <header class="diagram-head">
      <h1 id="hero-title">${esc(heroTitle)}</h1>
      <p id="hero-subtitle" class="subtitle">${esc(heroSubtitle)}</p>
      ${tabsHtml}
    </header>
    <main class="diagram-views">
      ${panelsHtml}
    </main>
    <div id="node-popover" class="popover" role="dialog" aria-modal="false" aria-labelledby="pop-title" hidden>
      <h2 id="pop-title" class="pop-title"></h2>
      <div class="pop-pills" id="pop-pills"></div>
      <p class="pop-body" id="pop-body"></p>
      <div class="pop-sources" id="pop-sources" hidden></div>
    </div>
    <details id="diagram-source-index" open>
      <summary>${esc(indexSummaryLabel)}</summary>
      <div class="idx-grid">
        ${articlesHtml}
      </div>
    </details>
  </div>
  <script>
    (() => {
      const root = document.documentElement;
      root.dataset.js = '1';
      const isStandalone = window.self === window.top;
      if (isStandalone) root.dataset.standalone = '1';
      else root.dataset.embedded = '1';

      const shell = document.querySelector('.diagram-shell');
      const diagramId = shell.dataset.diagramId;
      const sourceIndex = document.getElementById('diagram-source-index');
      sourceIndex.open = location.hash === '#diagram-source-index';

      const heroTitle = document.getElementById('hero-title');
      const heroSubtitle = document.getElementById('hero-subtitle');
      const tabBtns = [...document.querySelectorAll('.tab-btn')];
      const panels = [...document.querySelectorAll('.view-panel')];
      const stages = [...document.querySelectorAll('.svg-stage')];
      const svgs = [...document.querySelectorAll('.arch-svg')];
      const nodes = [...document.querySelectorAll('.node[data-node-id]')];
      const articles = new Map([...sourceIndex.querySelectorAll('article[data-node-id]')].map(a => [a.dataset.nodeId, a]));

      const pop = document.getElementById('node-popover');
      const popTitle = document.getElementById('pop-title');
      const popPills = document.getElementById('pop-pills');
      const popBody = document.getElementById('pop-body');
      const popSources = document.getElementById('pop-sources');

      let activeNode = null;
      let suppressedNode = null;
      let closeTimer = null;
      let nodeHover = false;
      let nodeFocus = false;
      let popHover = false;
      let popFocusWithin = false;

      const hoverCapable = () => window.matchMedia('(hover: hover)').matches;
      const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

      function syncSvgMotion(paused) {
        for (const svg of svgs) {
          try {
            if (paused) svg.pauseAnimations();
            else {
              svg.unpauseAnimations();
              if (typeof svg.setCurrentTime === 'function') {
                try { svg.setCurrentTime(svg.getCurrentTime()); } catch {}
              }
            }
          } catch {}
        }
      }

      const motionBtn = document.getElementById('toggle-motion');
      function applyMotion(paused) {
        root.dataset.motion = paused ? 'paused' : 'running';
        motionBtn.setAttribute('aria-pressed', String(paused));
        motionBtn.textContent = paused ? '继续动画' : '暂停动画';
        syncSvgMotion(paused);
      }
      if (reducedMotionQuery.matches) applyMotion(true);
      reducedMotionQuery.addEventListener('change', e => applyMotion(e.matches));
      motionBtn.addEventListener('click', () => {
        applyMotion(root.dataset.motion !== 'paused');
      });

      function setTheme(theme) {
        if (theme === 'system') delete root.dataset.theme;
        else if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
      }
      const themeBtn = document.getElementById('toggle-theme');
      if (themeBtn) {
        themeBtn.addEventListener('click', () => {
          const isDark = root.dataset.theme === 'dark' || (!root.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches);
          setTheme(isDark ? 'light' : 'dark');
        });
      }

      function clearEdgeHighlight() {
        for (const svg of svgs) {
          svg.classList.remove('has-focus');
          svg.querySelectorAll('.edge-connected').forEach(el => el.classList.remove('edge-connected'));
        }
      }

      function highlightConnectedEdges(node) {
        clearEdgeHighlight();
        const svg = node.closest('.arch-svg');
        if (!svg) return;
        const id = node.dataset.nodeId;
        const connected = [...svg.querySelectorAll('[data-from="' + CSS.escape(id) + '"], [data-to="' + CSS.escape(id) + '"]')]
          .filter(el => el.dataset.certainty !== 'unverified' && !el.classList.contains('edge-unverified'));
        if (connected.length > 0) {
          svg.classList.add('has-focus');
          connected.forEach(el => el.classList.add('edge-connected'));
        }
      }

      function positionPopover(node) {
        const rect = node.getBoundingClientRect();
        const vw = root.clientWidth || window.innerWidth;
        const vh = root.clientHeight || window.innerHeight;
        const pw = pop.offsetWidth;
        const ph = pop.offsetHeight;
        const gap = 10;
        let top = rect.bottom + gap;
        if (top + ph > vh - 12 && rect.top - ph - gap >= 12) {
          top = rect.top - ph - gap;
        }
        top = Math.max(12, Math.min(Math.max(12, vh - ph - 12), top));
        let left = rect.left;
        if (left + pw > vw - 12) left = rect.right - pw;
        left = Math.max(12, Math.min(Math.max(12, vw - pw - 12), left));
        pop.style.top = Math.round(top) + 'px';
        pop.style.left = Math.round(left) + 'px';
      }

      function closePopover({ suppress = false, restoreFocus = false } = {}) {
        clearTimeout(closeTimer);
        if (!activeNode) return;
        const prev = activeNode;
        const wasInsidePop = pop.contains(document.activeElement);
        activeNode = null;
        if (suppress) suppressedNode = prev;
        prev.setAttribute('aria-expanded', 'false');
        prev.classList.remove('is-active');
        clearEdgeHighlight();
        pop.hidden = true;
        popHover = false;
        popFocusWithin = false;
        if (restoreFocus && wasInsidePop) {
          const prevStage = prev.closest('.svg-stage');
          const nr = prev.getBoundingClientRect();
          const vw = root.clientWidth || window.innerWidth;
          const vh = root.clientHeight || window.innerHeight;
          const sr = prevStage ? prevStage.getBoundingClientRect() : { left: 0, right: vw, top: 0, bottom: vh };
          const visL = Math.max(0, sr.left);
          const visR = Math.min(vw, sr.right);
          const visT = Math.max(0, sr.top);
          const visB = Math.min(vh, sr.bottom);
          const visible2D = visR > visL && visB > visT
            && nr.right >= visL + 8 && nr.left <= visR - 8
            && nr.bottom >= visT + 8 && nr.top <= visB - 8;
          if (!visible2D) {
            try { prev.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
          }
          prev.focus({ preventScroll: true });
        }
      }

      function openPopover(node) {
        if (!node || node === suppressedNode) return;
        if (activeNode === node && !pop.hidden) {
          positionPopover(node);
          return;
        }
        closePopover();
        const art = articles.get(node.dataset.nodeId);
        if (!art) return;
        activeNode = node;
        popTitle.textContent = art.querySelector('.idx-title')?.textContent ?? '';
        const pillSpans = [...art.querySelectorAll('.idx-pill')].map(sp => {
          const el = document.createElement('span');
          el.className = 'pop-pill pill-' + (sp.dataset.tone || 'blue');
          el.textContent = sp.textContent;
          return el;
        });
        popPills.replaceChildren(...pillSpans);
        popPills.hidden = pillSpans.length === 0;
        popBody.textContent = art.querySelector('.idx-desc')?.textContent ?? '';

        const controlledLinks = [...art.querySelectorAll('a.cite, a.ref-link')];
        const citeTotal = controlledLinks.filter(el => el.classList.contains('cite')).length;
        let citeSeq = 0;
        const linkRows = controlledLinks.map(srcLink => {
          const row = document.createElement('div');
          row.className = 'pop-source-row';
          const a = document.createElement('a');
          a.setAttribute('href', srcLink.getAttribute('href') || '');
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          if (srcLink.classList.contains('cite')) {
            citeSeq += 1;
            const locText = (srcLink.textContent || '').trim();
            a.className = 'cite pop-source-link';
            a.title = locText;
            a.setAttribute('aria-label', '查看源码：' + locText);
            a.textContent = citeTotal > 1 ? ('查看源码 ' + citeSeq + ' ↗') : '查看源码 ↗';
            const loc = document.createElement('span');
            loc.className = 'pop-source-loc';
            loc.textContent = locText;
            row.append(a, loc);
          } else {
            const labelText = (srcLink.textContent || '').trim();
            a.className = 'ref-link pop-source-link';
            a.title = srcLink.getAttribute('href') || labelText;
            a.textContent = labelText;
            row.append(a);
          }
          return row;
        });
        popSources.replaceChildren(...linkRows);
        popSources.hidden = linkRows.length === 0;

        node.setAttribute('aria-expanded', 'true');
        node.classList.add('is-active');
        highlightConnectedEdges(node);
        pop.hidden = false;
        positionPopover(node);
      }

      function scheduleClose() {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
          if (!nodeHover && !nodeFocus && !popHover && !popFocusWithin) {
            closePopover();
          }
        }, 260);
      }

      for (const node of nodes) {
        node.addEventListener('pointerenter', e => {
          if (e.pointerType === 'touch' || (e.pointerType !== 'mouse' && !hoverCapable())) return;
          if (activeNode && activeNode !== node && (nodeFocus || popFocusWithin)) return;
          if (suppressedNode && suppressedNode !== node) suppressedNode = null;
          nodeHover = true;
          openPopover(node);
        });
        node.addEventListener('pointerleave', e => {
          if (e.pointerType === 'touch') return;
          if (suppressedNode === node && document.activeElement !== node) suppressedNode = null;
          if (activeNode === node) {
            nodeHover = false;
            scheduleClose();
          }
        });
        node.addEventListener('focus', () => {
          if (!hoverCapable()) return;
          nodeFocus = true;
          openPopover(node);
        });
        node.addEventListener('blur', () => {
          if (suppressedNode === node) suppressedNode = null;
          if (activeNode === node) {
            nodeFocus = false;
            scheduleClose();
          }
        });
        node.addEventListener('click', e => {
          e.stopPropagation();
          if (activeNode === node) {
            closePopover({ suppress: true });
          } else {
            suppressedNode = null;
            openPopover(node);
          }
        });
        node.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (activeNode === node) {
              closePopover({ suppress: true });
            } else {
              suppressedNode = null;
              nodeFocus = true;
              openPopover(node);
            }
          } else if (e.key === 'Tab' && !e.shiftKey && activeNode === node && !pop.hidden) {
            const firstLink = pop.querySelector('a.pop-source-link');
            if (firstLink) {
              e.preventDefault();
              firstLink.focus();
            }
          }
        });
      }

      pop.addEventListener('pointerenter', () => {
        popHover = true;
        clearTimeout(closeTimer);
      });
      pop.addEventListener('pointerleave', () => {
        popHover = false;
        scheduleClose();
      });
      pop.addEventListener('focusin', () => {
        popFocusWithin = true;
        clearTimeout(closeTimer);
      });
      pop.addEventListener('focusout', e => {
        popFocusWithin = pop.contains(e.relatedTarget);
        if (!popFocusWithin) scheduleClose();
      });
      pop.addEventListener('keydown', e => {
        if (e.key === 'Tab' && activeNode) {
          const links = [...pop.querySelectorAll('a.pop-source-link')];
          if (!links.length) return;
          if (e.shiftKey && document.activeElement === links[0]) {
            e.preventDefault();
            activeNode.focus();
          } else if (!e.shiftKey && document.activeElement === links[links.length - 1]) {
            e.preventDefault();
            const activePanel = activeNode.closest('.view-panel');
            const panelNodes = activePanel ? [...activePanel.querySelectorAll('.node[data-node-id]')] : nodes;
            const nextNode = panelNodes[panelNodes.indexOf(activeNode) + 1] ?? sourceIndex.querySelector('summary');
            closePopover();
            if (nextNode) nextNode.focus();
          }
        }
      });

      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && activeNode) {
          e.preventDefault();
          closePopover({ suppress: true, restoreFocus: true });
        }
      });
      document.addEventListener('pointerdown', e => {
        if (activeNode && !e.target.closest('.node[data-node-id], #node-popover')) {
          closePopover({ suppress: false });
        }
      });
      window.addEventListener('resize', () => { if (activeNode && !pop.hidden) positionPopover(activeNode); });
      window.addEventListener('scroll', () => { if (activeNode && !pop.hidden) positionPopover(activeNode); }, { passive: true });
      for (const stage of stages) {
        stage.addEventListener('scroll', () => {
          if (!activeNode || pop.hidden) return;
          if (activeNode.closest('.svg-stage') === stage) {
            const nr = activeNode.getBoundingClientRect();
            const sr = stage.getBoundingClientRect();
            if (!popFocusWithin && (nr.right < sr.left + 8 || nr.left > sr.right - 8)) {
              closePopover();
              return;
            }
          }
          positionPopover(activeNode);
        }, { passive: true });
      }

      const layoutMode = shell.dataset.layoutMode === 'responsive' ? 'responsive' : 'tabs';
      const isResponsive = layoutMode === 'responsive';

      function syncStageScrollState() {
        for (const p of panels) {
          const stage = p.querySelector('.svg-stage');
          if (!stage) continue;
          if (!p.classList.contains('is-active')) {
            delete p.dataset.scrollable;
            stage.removeAttribute('tabindex');
            stage.removeAttribute('role');
            stage.removeAttribute('aria-label');
            continue;
          }
          const scrollable = stage.scrollWidth > stage.clientWidth + 1;
          if (scrollable) {
            p.dataset.scrollable = '1';
            stage.setAttribute('tabindex', '0');
            stage.setAttribute('role', 'region');
            stage.setAttribute('aria-label', '可左右滚动查看流程图画布');
          } else {
            p.dataset.scrollable = '0';
            stage.removeAttribute('tabindex');
            stage.removeAttribute('role');
            stage.removeAttribute('aria-label');
          }
        }
      }

      let lastReportedHeight = 0;
      let heightRafId = 0;
      function measureNaturalHeight() {
        const prevOverflow = root.style.overflow;
        root.style.overflow = 'hidden';
        let h = 0;
        try {
          syncStageScrollState();
          h = Math.ceil(shell.getBoundingClientRect().height);
        } finally {
          root.style.overflow = prevOverflow;
          syncStageScrollState();
        }
        return h;
      }
      function reportHeightNow() {
        heightRafId = 0;
        if (isStandalone) return;
        const h = measureNaturalHeight();
        if (h > 0 && Math.abs(h - lastReportedHeight) >= 1) {
          lastReportedHeight = h;
          window.parent.postMessage({ type: 'rpr-diagram-resize', diagramId, height: h }, '*');
        }
      }
      function scheduleReportHeight() {
        if (isStandalone) return;
        if (heightRafId) return;
        heightRafId = requestAnimationFrame(reportHeightNow);
      }

      function switchView(targetPanelId) {
        if (isResponsive) return;
        closePopover();
        for (const btn of tabBtns) {
          const sel = btn.getAttribute('aria-controls') === targetPanelId;
          btn.classList.toggle('is-selected', sel);
          btn.setAttribute('aria-selected', String(sel));
          if (sel) {
            if (btn.dataset.viewTitle) heroTitle.textContent = btn.dataset.viewTitle;
            if (btn.dataset.viewSubtitle) heroSubtitle.textContent = btn.dataset.viewSubtitle;
          }
        }
        for (const p of panels) {
          p.classList.toggle('is-active', p.id === targetPanelId);
          if (p.id === targetPanelId) {
            const st = p.querySelector('.svg-stage');
            if (st) st.scrollLeft = 0;
          }
        }
        syncStageScrollState();
        scheduleReportHeight();
      }

      let applyResponsiveLayout = null;
      if (isResponsive) {
        const responsiveEntries = panels
          .map(p => ({ panel: p, minWidth: Number(p.dataset.layoutMinWidth || '0') }))
          .sort((a, b) => a.minWidth - b.minWidth)
          .map(e => ({ ...e, mq: e.minWidth > 0 ? window.matchMedia('(min-width: ' + e.minWidth + 'px)') : null }));

        applyResponsiveLayout = () => {
          let chosen = responsiveEntries[0]?.panel || null;
          for (let i = responsiveEntries.length - 1; i >= 0; i -= 1) {
            const entry = responsiveEntries[i];
            if (entry.minWidth === 0 || (entry.mq && entry.mq.matches)) {
              chosen = entry.panel;
              break;
            }
          }
          if (!chosen) return;
          let changed = false;
          for (const p of panels) {
            const active = p === chosen;
            if (p.classList.contains('is-active') !== active) changed = true;
            p.classList.toggle('is-active', active);
          }
          if (changed) {
            closePopover();
            const st = chosen.querySelector('.svg-stage');
            if (st) st.scrollLeft = 0;
            syncSvgMotion(root.dataset.motion === 'paused');
          }
          syncStageScrollState();
          scheduleReportHeight();
        };

        for (const entry of responsiveEntries) {
          if (entry.mq) entry.mq.addEventListener('change', applyResponsiveLayout);
        }
        window.addEventListener('resize', applyResponsiveLayout);
        applyResponsiveLayout();
      } else {
        for (const btn of tabBtns) {
          btn.addEventListener('click', () => switchView(btn.getAttribute('aria-controls')));
        }
      }

      function resolvePanelByHash(rawHash) {
        if (!rawHash || rawHash === '#' || rawHash === '#diagram-source-index') return null;
        let decoded = rawHash.slice(1);
        try { decoded = decodeURIComponent(decoded); } catch {}
        const byId = panels.find(p => p.id === decoded);
        if (byId) return byId.id;
        const byView = panels.find(p => p.dataset.viewPanel === decoded);
        if (byView) return byView.id;
        if (decoded.startsWith('view-')) {
          const stripped = decoded.slice(5);
          const byStripped = panels.find(p => p.dataset.viewPanel === stripped);
          if (byStripped) return byStripped.id;
        }
        return null;
      }

      function applyLocationHash() {
        if (location.hash === '#diagram-source-index') {
          sourceIndex.open = true;
          syncStageScrollState();
          scheduleReportHeight();
          return;
        }
        if (isResponsive) return;
        const targetPanelId = resolvePanelByHash(location.hash);
        if (targetPanelId) switchView(targetPanelId);
      }
      window.addEventListener('hashchange', applyLocationHash);
      sourceIndex.addEventListener('toggle', () => { syncStageScrollState(); scheduleReportHeight(); });
      window.addEventListener('resize', () => { syncStageScrollState(); scheduleReportHeight(); });

      applyLocationHash();
      syncStageScrollState();
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => { syncStageScrollState(); scheduleReportHeight(); }).observe(shell);
      }

      if (!isStandalone) {
        window.addEventListener('message', event => {
          if (event.source !== window.parent) return;
          const msg = event.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'rpr-theme-change' && (msg.theme === 'light' || msg.theme === 'dark' || msg.theme === 'system')) {
            setTheme(msg.theme);
          } else if (msg.type === 'rpr-view-change' && (msg.view === 'read' || msg.view === 'audit')) {
            root.dataset.view = msg.view;
          } else if (msg.type === 'rpr-drawers-change' && typeof msg.open === 'boolean' && sourceIndex) {
            sourceIndex.open = msg.open;
            scheduleReportHeight();
          }
        });
        window.parent.postMessage({ type: 'rpr-diagram-ready', diagramId }, '*');
        if (document.fonts && document.fonts.ready) {
          document.fonts.ready.then(() => { syncStageScrollState(); scheduleReportHeight(); }).catch(() => {});
        }
        reportHeightNow();
      }
    })();
  </script>
</body>
</html>
`;
}

if (isMainModule(import.meta.url)) {
  const [specArg, outArg, ...extra] = process.argv.slice(2);
  if (!specArg || !outArg || extra.length > 0) {
    console.error('Usage: node scripts/render-flow.mjs <spec.json> <output.html>');
    process.exit(2);
  }
  const specPath = resolve(specArg);
  const outPath = resolve(outArg);
  if (isSameFileIdentity(specPath, outPath)) {
    console.error(`Refusing to overwrite input spec file: output "${outPath}" resolves to the same file identity as input "${specPath}"`);
    process.exit(2);
  }
  let spec;
  try {
    spec = JSON.parse(readFileSync(specPath, 'utf8'));
  } catch (err) {
    console.error(`Failed to read or parse spec: ${err.message}`);
    process.exit(2);
  }
  let html;
  let metrics;
  try {
    html = renderFlowDiagram(spec, { outputDir: dirname(outPath) });
    metrics = analyzeFlowLayout(spec);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, 'utf8');
  } catch (err) {
    console.error(`Failed to write output HTML: ${err.message}`);
    process.exit(2);
  }
  console.log(JSON.stringify({
    status: 'OK',
    type: 'flow',
    diagramId: spec.diagramId,
    citationMode: spec.citationMode ?? 'optional',
    layoutMode: spec.layoutMode ?? 'tabs',
    views: spec.views.length,
    output: outPath,
    bytes: Buffer.byteLength(html, 'utf8'),
    layoutMetrics: metrics.layoutMetrics,
    advisories: metrics.advisories,
  }));
}
