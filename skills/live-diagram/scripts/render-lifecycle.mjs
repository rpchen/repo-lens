#!/usr/bin/env node
/**
 * Deterministic single-file Interactive Lifecycle / State-Guard Diagram renderer.
 * Zero external dependencies. Produces a self-contained offline HTML file with:
 *   - Explicit state roles ("initial" | "regular" | "terminal" | "observation")
 *     where terminal double-ring is strictly driven by role (never inferred from zero out-degree)
 *   - 4-side self-loops (top/bottom/left/right) with outer-contour separated ports,
 *     aligned marker arrowTip, size-aware label placement & shared clearance checks
 *   - Dual-attached WCAG 1.4.13 popover (states + interactive transitions) with
 *     closed/preview/pinned state machine, anti-diagonal hover buffer, trigFocus guard,
 *     and Escape visible focus restoration
 *   - Dual citation mode ("optional" vs "v3-strict"), 390px narrow-viewport readable
 *     scaling + @container no-JS hint, and file:// safe rpr-* postMessage protocol
 *
 * CLI: node scripts/render-lifecycle.mjs <spec.json> <output.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { isSameFileIdentity } from './lib/cdp-browser.mjs';
import {
  SELF_LOOP_MIN_PORT_SPAN,
  SELF_LOOP_CORNER_MARGIN,
  SELF_LOOP_MIN_BULGE,
  SELF_LOOP_SAMPLE_EPS,
  nodeVisibleRect,
  formatRoundedOrthogonalPath,
  sampleRoundedOrthogonalPath,
  checkEdgesCrossNodes,
  checkCollinearEdgeOverlaps,
  checkSelfLoopLabelClearance,
  computeMarkerArrowTip,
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
const VALID_STATE_ROLES = new Set(['initial', 'regular', 'terminal', 'observation']);
const VALID_CERTAINTIES = new Set(['verified', 'unverified']);
const VALID_LAYOUT_MODES = new Set(['tabs', 'responsive']);
const VALID_SELF_LOOP_SIDES = new Set(['top', 'bottom', 'left', 'right']);
const RESERVED_DOM_IDS = new Set([
  'diagram-source-index', 'node-popover', 'hero-title', 'hero-subtitle',
  'toggle-motion', 'toggle-theme', 'pop-title', 'pop-pills', 'pop-body', 'pop-sources',
  'pop-pin-tag', 'lifecycle-meta',
]);

// Aligned arrow tip (tipX === refX === 8.8) so arrow tip lands cleanly at P_end on V.
export const DEFAULT_MARKER_META = Object.freeze({
  refX: 8.8,
  refY: 5,
  tipX: 8.8,
  viewBoxW: 10,
  markerWidth: 6.5,
  markerHeight: 6.5,
  markerUnits: 'strokeWidth',
});

function safeId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '_');
}

function safeJsonScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function textDisplayUnits(text) {
  let units = 0;
  for (const ch of String(text ?? '')) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1.85 : 1.0;
  }
  return units;
}

function measurePillWidth(text, charPx = 7.1, pad = 24) {
  return Math.max(46, Math.ceil(textDisplayUnits(text) * charPx + pad));
}

function getRoleBadgeLabel(role) {
  return role === 'terminal'
    ? 'Terminal'
    : role === 'initial'
      ? 'Initial'
      : role === 'observation'
        ? 'Observation'
        : '';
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
      let salt = idx;
      do {
        candidate = `view-${cleaned}-v${salt}`;
        salt += 1;
      } while (used.has(candidate));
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

function buildStatePills(state) {
  const tone = state.tone ?? 'blue';
  const pop = state.popover ?? {};
  if (Array.isArray(pop.pills) && pop.pills.length > 0) {
    return pop.pills.map(p => (typeof p === 'string'
      ? { text: p, tone }
      : { text: String(p.text ?? ''), tone: p.tone ?? tone }));
  }
  const pills = [];
  if (state.role && state.role !== 'regular') {
    const roleTone = state.role === 'terminal' ? tone : (state.role === 'observation' ? 'purple' : 'blue');
    pills.push({ text: `role: ${state.role}`, tone: roleTone });
  }
  if (state.code) pills.push({ text: String(state.code), tone });
  return pills;
}

function buildTransitionPills(tr) {
  const tone = tr.tone ?? 'blue';
  const pop = tr.popover ?? {};
  if (Array.isArray(pop.pills) && pop.pills.length > 0) {
    return pop.pills.map(p => (typeof p === 'string'
      ? { text: p, tone }
      : { text: String(p.text ?? ''), tone: p.tone ?? tone }));
  }
  const pills = [];
  if (tr.trigger) pills.push({ text: `trigger: ${String(tr.trigger).trim()}`, tone });
  if (tr.guard) pills.push({ text: `guard: ${String(tr.guard).trim()}`, tone: 'amber' });
  if (tr.effect) pills.push({ text: `effect: ${String(tr.effect).trim()}`, tone: 'green' });
  if (tr.certainty === 'unverified') pills.push({ text: 'certainty: unverified', tone: 'amber' });
  return pills;
}

function canonicalStateSemantics(state, normCites) {
  const role = state.role ?? 'regular';
  const tone = state.tone ?? 'blue';
  const pop = state.popover ?? {};
  return {
    itemType: 'state',
    role,
    title: String(state.title),
    code: String(state.code ?? ''),
    summary: String(state.summary ?? ''),
    tone,
    popover: {
      title: String(pop.title ?? state.title),
      pills: buildStatePills({ ...state, role, tone }),
      body: String(pop.body ?? state.summary ?? ''),
    },
    citations: normCites.map(c => c.html),
    citeEntries: normCites,
  };
}

function resolveTransitionLabel(tr, viewId) {
  const certainty = tr.certainty ?? 'verified';
  const rawExplicit = typeof tr.label === 'string' ? tr.label.trim() : '';
  if (tr.label !== undefined && tr.label !== null && typeof tr.label !== 'string') {
    throw new Error(`View "${viewId}" transition "${tr.id ?? ''}": label must be a string`);
  }
  const trigger = typeof tr.trigger === 'string' ? tr.trigger.trim() : '';
  const guard = typeof tr.guard === 'string' ? tr.guard.trim() : '';
  const effect = typeof tr.effect === 'string' ? tr.effect.trim() : '';
  const hasPopoverObj = Boolean(
    tr.popover
    && typeof tr.popover === 'object'
    && (
      (typeof tr.popover.title === 'string' && tr.popover.title.trim())
      || (typeof tr.popover.body === 'string' && tr.popover.body.trim())
      || (Array.isArray(tr.popover.pills) && tr.popover.pills.length > 0)
    ),
  );
  const hasCitations = Array.isArray(tr.citations) && tr.citations.length > 0;
  const hasMeta = Boolean(trigger || guard || effect || hasPopoverObj || hasCitations);

  const fallbackLabel = trigger || (guard ? `[${guard}]` : '') || effect;

  if (certainty === 'unverified') {
    if (!rawExplicit) {
      throw new Error(`View "${viewId}" transition "${tr.id ?? ''}": unverified transition requires an explicit non-empty label`);
    }
    const displayLabel = rawExplicit.includes('未证实') ? rawExplicit : `未证实 · ${rawExplicit}`;
    return { rawLabel: rawExplicit, displayLabel, hasMeta, trigger, guard, effect };
  }

  const rawLabel = rawExplicit || fallbackLabel;
  if (hasMeta && !rawLabel) {
    throw new Error(
      `View "${viewId}" transition "${tr.id ?? ''}": transition with popover/citations requires non-empty label or trigger/guard/effect`,
    );
  }
  return { rawLabel, displayLabel: rawLabel, hasMeta, trigger, guard, effect };
}

function canonicalTransitionSemantics(tr, labelInfo, normCites) {
  const certainty = tr.certainty ?? 'verified';
  const tone = tr.tone ?? 'blue';
  const pop = tr.popover ?? {};
  const defaultBodyParts = [];
  if (labelInfo.trigger) defaultBodyParts.push(`触发：${labelInfo.trigger}`);
  if (labelInfo.guard) defaultBodyParts.push(`守卫：${labelInfo.guard}`);
  if (labelInfo.effect) defaultBodyParts.push(`效果：${labelInfo.effect}`);
  const fallbackBody = defaultBodyParts.join('；') || labelInfo.displayLabel;
  return {
    itemType: 'transition',
    from: String(tr.from),
    to: String(tr.to),
    certainty,
    guard: labelInfo.guard,
    trigger: labelInfo.trigger,
    effect: labelInfo.effect,
    label: labelInfo.rawLabel,
    tone,
    popover: {
      title: String(pop.title ?? labelInfo.displayLabel),
      pills: buildTransitionPills({ ...tr, certainty, tone, ...labelInfo }),
      body: String(pop.body ?? fallbackBody),
    },
    citations: normCites.map(c => c.html),
    citeEntries: normCites,
  };
}

function buildSelfLoopGeometry(stateNode, tr, displayLabel, viewId) {
  const tid = tr.id ?? `${tr.from}->${tr.to}`;
  let side = 'top';
  let bulge = 38;
  let requestedSpan = null;
  if (tr.selfLoop === undefined || tr.selfLoop === true) {
    side = 'top';
  } else if (tr.selfLoop && typeof tr.selfLoop === 'object' && !Array.isArray(tr.selfLoop)) {
    side = tr.selfLoop.side ?? 'top';
    if (!VALID_SELF_LOOP_SIDES.has(side)) {
      throw new Error(`View "${viewId}" self-loop "${tid}": invalid side "${side}"`);
    }
    if (tr.selfLoop.bulge !== undefined) {
      bulge = Number(tr.selfLoop.bulge);
      if (!Number.isFinite(bulge) || bulge < SELF_LOOP_MIN_BULGE) {
        throw new Error(`View "${viewId}" self-loop "${tid}": bulge must be >= ${SELF_LOOP_MIN_BULGE}u (got ${tr.selfLoop.bulge})`);
      }
    }
    if (tr.selfLoop.span !== undefined) {
      requestedSpan = Number(tr.selfLoop.span);
      if (!Number.isFinite(requestedSpan) || requestedSpan < SELF_LOOP_MIN_PORT_SPAN) {
        throw new Error(`View "${viewId}" self-loop "${tid}": span must be >= ${SELF_LOOP_MIN_PORT_SPAN}u (got ${tr.selfLoop.span})`);
      }
    }
  } else {
    throw new Error(`View "${viewId}" self-loop "${tid}": selfLoop must be true or an object { side, bulge?, span? }`);
  }

  const vr = nodeVisibleRect(stateNode);
  const isTopBottom = side === 'top' || side === 'bottom';
  const usableLen = (isTopBottom ? vr.w : vr.h) - 2 * (vr.rx + SELF_LOOP_CORNER_MARGIN);
  if (usableLen < SELF_LOOP_MIN_PORT_SPAN) {
    throw new Error(
      `View "${viewId}" self-loop "${tid}": state "${stateNode.id}" ${side} edge usable straight length ${usableLen.toFixed(1)}u < ${SELF_LOOP_MIN_PORT_SPAN}u`,
    );
  }
  const span = requestedSpan !== null
    ? requestedSpan
    : Math.min(84, Math.max(SELF_LOOP_MIN_PORT_SPAN, Math.floor(usableLen * 0.55)));
  if (span > usableLen + 1e-6) {
    throw new Error(
      `View "${viewId}" self-loop "${tid}": span ${span}u exceeds usable ${side} straight length ${usableLen.toFixed(1)}u`,
    );
  }

  const cx = vr.x + vr.w / 2;
  const cy = vr.y + vr.h / 2;
  const half = span / 2;
  let points;
  let outerArcCoord;
  if (side === 'top') {
    outerArcCoord = vr.y - bulge;
    points = [[cx - half, vr.y], [cx - half, outerArcCoord], [cx + half, outerArcCoord], [cx + half, vr.y]];
  } else if (side === 'bottom') {
    outerArcCoord = vr.y + vr.h + bulge;
    points = [[cx + half, vr.y + vr.h], [cx + half, outerArcCoord], [cx - half, outerArcCoord], [cx - half, vr.y + vr.h]];
  } else if (side === 'left') {
    outerArcCoord = vr.x - bulge;
    points = [[vr.x, cy + half], [outerArcCoord, cy + half], [outerArcCoord, cy - half], [vr.x, cy - half]];
  } else {
    outerArcCoord = vr.x + vr.w + bulge;
    points = [[vr.x + vr.w, cy - half], [outerArcCoord, cy - half], [outerArcCoord, cy + half], [vr.x + vr.w, cy + half]];
  }

  const sw = tr.certainty === 'unverified' ? 1.5 : 1.75;
  const radius = Math.min(12, Math.floor(span / 2) - 2, Math.floor(bulge / 2) - 2);
  let labelPos = null;
  if (displayLabel) {
    if (Array.isArray(tr.labelPos) && tr.labelPos.length === 2 && tr.labelPos.every(v => typeof v === 'number' && Number.isFinite(v))) {
      labelPos = tr.labelPos.map(Number);
    } else if (tr.labelPos !== undefined) {
      throw new Error(`View "${viewId}" self-loop "${tid}": labelPos must be [x, y] finite numbers`);
    } else {
      const pw = measurePillWidth(displayLabel, 7.1, 24);
      const ph = 22;
      const targetClearance = 8;
      const halfSpanDim = (side === 'left' || side === 'right') ? pw / 2 : ph / 2;
      const offset = Math.ceil(halfSpanDim + sw / 2 + SELF_LOOP_SAMPLE_EPS + targetClearance);
      if (side === 'top') labelPos = [cx, outerArcCoord - offset];
      else if (side === 'bottom') labelPos = [cx, outerArcCoord + offset];
      else if (side === 'left') labelPos = [outerArcCoord - offset, cy];
      else labelPos = [outerArcCoord + offset, cy];
    }
  }

  return { side, bulge, span, points, radius, labelPos, strokeWidth: sw };
}

function validateLifecycleSpec(spec, opts = {}) {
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

  const globalItems = new Map();
  const seenTransitions = new Map();
  const seenViewIds = new Set();
  const renderedViews = [];
  let baselineStateIdSet = null;
  let baselineTransitionKeys = null;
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
    if (!Array.isArray(view.states) || view.states.length < 2) {
      throw new Error(`View ${view.id} requires at least 2 states`);
    }

    const xs = new Set(view.states.map(s => Math.round(Number(s.x) / 40)));
    if (!isNarrowResponsiveVariant && !spec.compactLinear && view.states.length >= 4 && xs.size < 2) {
      throw new Error(`View ${view.id} appears to be a 1D single-column vertical list. Use a 2D lifecycle layout.`);
    }

    const tonesUsed = new Set();
    const stateMap = new Map();
    const geomNodes = [];
    const expectedPanelItems = [];

    for (const st of view.states) {
      if (!st || typeof st !== 'object') throw new Error(`View ${view.id}: each state must be an object`);
      if (!st.id || !st.title) throw new Error(`View ${view.id}: every state requires id and title`);
      if (stateMap.has(st.id)) throw new Error(`View ${view.id}: duplicate state id "${st.id}"`);
      const role = st.role ?? 'regular';
      if (!VALID_STATE_ROLES.has(role)) {
        throw new Error(`State ${st.id}: invalid role "${role}" (expected initial|regular|terminal|observation)`);
      }
      const tone = st.tone ?? 'blue';
      if (!VALID_TONES.has(tone)) throw new Error(`State ${st.id}: invalid tone "${tone}"`);
      const x = Number(st.x);
      const y = Number(st.y);
      const w = Number(st.w ?? 180);
      const h = Number(st.h ?? 88);
      if (![x, y, w, h].every(Number.isFinite) || w < 60 || h < 48) {
        throw new Error(`State ${st.id}: requires finite numeric x, y and w >= 60, h >= 48`);
      }
      const roleBadgeLabel = getRoleBadgeLabel(role);
      const roleBadgeW = roleBadgeLabel ? measurePillWidth(roleBadgeLabel, 5.6, 16) : 0;
      const titleStartOffset = role === 'initial' ? 25 : 14;
      const estTitleW = Math.ceil(textDisplayUnits(st.title) * 7.8);
      if (roleBadgeW > 0) {
        const badgeLeftOffset = w - roleBadgeW - 10;
        if (titleStartOffset + estTitleW > badgeLeftOffset - 2) {
          const minW = Math.ceil(titleStartOffset + estTitleW + 2 + roleBadgeW + 10);
          throw new Error(
            `View "${view.id}" state "${st.id}": title "${st.title}" collides with "${roleBadgeLabel}" role badge at w=${w} (need w >= ${minW} or shorter title)`,
          );
        }
      } else if (titleStartOffset + estTitleW > w - 10) {
        const minW = Math.ceil(titleStartOffset + estTitleW + 10);
        throw new Error(
          `View "${view.id}" state "${st.id}": title "${st.title}" overflows card width w=${w} (need w >= ${minW} or shorter title)`,
        );
      }
      tonesUsed.add(tone);

      const normCites = normalizeCitationList(st.citations, `State ${st.id}.citations`, citeOpts);
      if (citationMode === 'v3-strict' && normCites.length === 0) {
        throw new Error(`State ${st.id}: v3-strict mode requires at least 1 valid v3 citation in citations[]`);
      }

      const itemId = `state:${st.id}`;
      const sem = canonicalStateSemantics({ ...st, role, tone }, normCites);
      if (!globalItems.has(itemId)) {
        globalItems.set(itemId, { itemId, ...sem });
      } else {
        const prev = globalItems.get(itemId);
        const diff = ['role', 'title', 'code', 'summary', 'tone', 'popover', 'citations'].filter(
          k => JSON.stringify(prev[k]) !== JSON.stringify(sem[k]),
        );
        if (diff.length > 0) {
          throw new Error(
            `View "${view.id}": shared state id "${st.id}" conflicts with earlier view on field(s): ${diff.join(', ')}`,
          );
        }
      }

      const shape = role === 'terminal' ? 'double' : 'card';
      const stateNode = { ...st, role, tone, shape, x, y, w, h, itemId };
      stateMap.set(st.id, stateNode);
      geomNodes.push({ id: st.id, shape, x, y, w, h });
      expectedPanelItems.push(itemId);
    }

    if (!spec.compactLinear && view.states.length >= 4 && tonesUsed.size < 2) {
      throw new Error(`View ${view.id} uses only 1 color tone across ${view.states.length} states; use semantic color coding.`);
    }

    for (const zone of view.zones ?? []) {
      const zt = zone.tone ?? 'slate';
      if (!VALID_ZONE_TONES.has(zt)) throw new Error(`Zone "${zone.label}": invalid tone "${zt}"`);
    }

    const seenTrIds = new Set();
    const transitionItems = [];
    const viewTransitionKeys = [];
    const geomEdges = [];
    const selfLoopChecks = [];

    for (let tIdx = 0; tIdx < (view.transitions ?? []).length; tIdx += 1) {
      const tr = view.transitions[tIdx];
      if (!tr || typeof tr !== 'object') throw new Error(`View ${view.id}: each transition must be an object`);
      const tid = tr.id ? String(tr.id) : `${tr.from}->${tr.to}#${tIdx}`;
      if (tr.id !== undefined) {
        if (typeof tr.id !== 'string' || !tr.id.trim()) {
          throw new Error(`View ${view.id}: transition id must be a non-empty string when provided`);
        }
        if (seenTrIds.has(tr.id)) {
          throw new Error(`View ${view.id}: duplicate transition id "${tr.id}"`);
        }
        seenTrIds.add(tr.id);
      }

      if (typeof tr.from !== 'string' || !stateMap.has(tr.from)) {
        throw new Error(`View "${view.id}" transition "${tid}": invalid or missing from state "${tr.from ?? ''}"`);
      }
      if (typeof tr.to !== 'string' || !stateMap.has(tr.to)) {
        throw new Error(`View "${view.id}" transition "${tid}": invalid or missing to state "${tr.to ?? ''}"`);
      }
      const tone = tr.tone ?? 'blue';
      if (!VALID_TONES.has(tone)) throw new Error(`Transition ${tid}: invalid tone "${tone}"`);
      const certainty = tr.certainty === undefined ? 'verified' : tr.certainty;
      if (!VALID_CERTAINTIES.has(certainty)) {
        throw new Error(`Transition ${tid}: invalid certainty "${tr.certainty}"`);
      }

      const isSelfLoop = tr.from === tr.to;
      if (!isSelfLoop && tr.selfLoop !== undefined && tr.selfLoop !== false) {
        throw new Error(`View "${view.id}" transition "${tid}": selfLoop is only valid when from === to`);
      }

      const labelInfo = resolveTransitionLabel(tr, view.id);
      const normCites = normalizeCitationList(tr.citations, `Transition ${tid}.citations`, citeOpts);
      if (citationMode === 'v3-strict' && certainty !== 'unverified' && labelInfo.hasMeta && normCites.length === 0) {
        throw new Error(
          `Transition ${tid}: v3-strict mode requires at least 1 valid v3 citation for verified transitions carrying guard/trigger/effect/popover`,
        );
      }

      const isInteractive = labelInfo.hasMeta;
      const itemId = isInteractive ? `tr:${tid}` : null;
      const sem = canonicalTransitionSemantics({ ...tr, tone, certainty }, labelInfo, normCites);

      if (tr.id) {
        const currentEntry = { isInteractive, ...sem };
        const prev = seenTransitions.get(tr.id);
        if (!prev) {
          seenTransitions.set(tr.id, currentEntry);
          if (isInteractive) globalItems.set(itemId, { itemId, ...sem });
        } else {
          const diff = ['isInteractive', 'from', 'to', 'certainty', 'guard', 'trigger', 'effect', 'label', 'tone', 'popover', 'citations'].filter(
            k => JSON.stringify(prev[k]) !== JSON.stringify(currentEntry[k]),
          );
          if (diff.length > 0) {
            throw new Error(
              `View "${view.id}": shared transition id "${tr.id}" conflicts with earlier view on field(s): ${diff.join(', ')}`,
            );
          }
        }
      } else if (isInteractive) {
        globalItems.set(itemId, { itemId, ...sem });
      }

      if (isInteractive) expectedPanelItems.push(itemId);

      let points;
      let radius;
      let labelPos = null;
      let selfLoopSide = null;
      const sw = certainty === 'unverified' ? 1.5 : 1.75;

      if (isSelfLoop) {
        const sl = buildSelfLoopGeometry(stateMap.get(tr.from), { ...tr, id: tid, certainty }, labelInfo.displayLabel, view.id);
        points = sl.points;
        radius = sl.radius;
        labelPos = sl.labelPos;
        selfLoopSide = sl.side;
      } else {
        if (!Array.isArray(tr.points) || tr.points.length < 2) {
          throw new Error(`Transition ${tid}: requires points array with >= 2 waypoints`);
        }
        points = tr.points.map(([px, py]) => [Number(px), Number(py)]);
        radius = Number(tr.radius ?? 11);
        const hasFiniteLabelPos = Array.isArray(tr.labelPos)
          && tr.labelPos.length === 2
          && tr.labelPos.every(v => typeof v === 'number' && Number.isFinite(v));
        if (certainty === 'unverified' && !hasFiniteLabelPos) {
          throw new Error(`Transition ${tid}: unverified transition requires finite [x, y] labelPos`);
        }
        if (isInteractive && labelInfo.displayLabel && !hasFiniteLabelPos) {
          throw new Error(`Transition ${tid}: interactive transition requires finite [x, y] labelPos`);
        }
        if (isResponsive && labelInfo.rawLabel !== '' && !hasFiniteLabelPos) {
          throw new Error(`View "${view.id}" transition "${tid}": responsive layoutMode requires finite [x, y] labelPos whenever label is non-empty`);
        }
        if (hasFiniteLabelPos) labelPos = tr.labelPos.map(Number);
      }

      const sampledPts = sampleRoundedOrthogonalPath(points, radius);
      geomEdges.push({ id: tid, edgeId: tid, from: tr.from, to: tr.to, pts: sampledPts });

      let pillRect = null;
      if (labelInfo.displayLabel && labelPos) {
        const pw = measurePillWidth(labelInfo.displayLabel, 7.1, 24);
        const ph = 22;
        pillRect = { x: labelPos[0] - pw / 2, y: labelPos[1] - ph / 2, w: pw, h: ph };
      }

      if (isSelfLoop) {
        const hasArrow = certainty !== 'unverified';
        const pLast = sampledPts[sampledPts.length - 1];
        const pPrev = sampledPts[sampledPts.length - 2];
        const arrowTip = hasArrow
          ? computeMarkerArrowTip(pLast, [pLast[0] - pPrev[0], pLast[1] - pPrev[1]], DEFAULT_MARKER_META, sw)
          : null;
        selfLoopChecks.push({
          edgeId: tid,
          side: selfLoopSide,
          stateNode: stateMap.get(tr.from),
          hasArrow,
          arrowTip,
          strokeWidth: sw,
          pts: sampledPts,
          pill: pillRect ? { rect: pillRect, rx: 11, text: labelInfo.displayLabel } : null,
        });
      }

      if (isResponsive) {
        viewTransitionKeys.push(JSON.stringify({
          from: tr.from,
          to: tr.to,
          tone,
          certainty,
          label: labelInfo.rawLabel,
          guard: labelInfo.guard,
          trigger: labelInfo.trigger,
          effect: labelInfo.effect,
          isInteractive,
        }));
      }

      transitionItems.push({
        id: tid,
        itemId,
        isInteractive,
        isSelfLoop,
        selfLoopSide,
        from: tr.from,
        to: tr.to,
        tone,
        certainty,
        points,
        radius,
        labelPos,
        displayLabel: labelInfo.displayLabel,
        pillRect,
        dur: tr.dur,
        delay: tr.delay,
      });
    }

    if (isResponsive) {
      viewTransitionKeys.sort();
      const stateIdSet = new Set(stateMap.keys());
      if (!baselineStateIdSet) {
        baselineStateIdSet = stateIdSet;
        baselineTransitionKeys = viewTransitionKeys;
        baselineViewId = view.id;
      } else {
        const missing = [...baselineStateIdSet].filter(id => !stateIdSet.has(id));
        const extra = [...stateIdSet].filter(id => !baselineStateIdSet.has(id));
        if (missing.length > 0 || extra.length > 0) {
          throw new Error(
            `Responsive layoutMode requires identical state sets across variants ("${view.id}" vs "${baselineViewId}")`,
          );
        }
        if (JSON.stringify(viewTransitionKeys) !== JSON.stringify(baselineTransitionKeys)) {
          throw new Error(
            `Responsive layoutMode requires identical normalized transition semantics across variants ("${view.id}" vs "${baselineViewId}")`,
          );
        }
      }
    }

    const geomViolations = [
      ...checkEdgesCrossNodes(view.id, geomEdges, geomNodes),
      ...checkCollinearEdgeOverlaps(view.id, geomEdges),
      ...checkSelfLoopLabelClearance(view.id, selfLoopChecks),
    ];
    if (geomViolations.length > 0) {
      throw new Error(
        `View "${view.id}" geometry violation(s): ${geomViolations.map(v => `[${v.check}] ${v.detail}`).join('; ')}`,
      );
    }

    renderedViews.push({
      view,
      states: [...stateMap.values()],
      transitions: transitionItems,
      expectedPanelItems,
    });
  }

  // Filter out internal placeholder keys used only for non-interactive transition consistency
  const indexItems = [...globalItems.entries()]
    .filter(([k]) => !k.startsWith('__non_interactive_tr__:'))
    .map(([, v]) => v);

  return { citationMode, layoutMode, orderedViews: renderedViews, indexItems };
}

function computeViewMinReadableWidth(view, states, transitions) {
  let hasEdgePill = false;
  for (const tr of transitions) {
    if (tr.displayLabel && tr.labelPos) {
      hasEdgePill = true;
      break;
    }
  }
  let hasCardMeta = false;
  for (const st of states) {
    if (st.code || st.summary) {
      hasCardMeta = true;
      break;
    }
  }
  const hasZones = (view.zones ?? []).length > 0;
  const minFontU = hasEdgePill ? 11 : (hasCardMeta || hasZones) ? 11.5 : 14.5;
  const minTitleU = 14.5;
  const minScale = Math.min(1, Math.max(7.8 / minFontU, 9.2 / minTitleU));
  return Math.ceil(Number(view.width) * minScale);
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

function renderStateNode(state, viewKey, stateIdx) {
  const tone = state.tone ?? 'blue';
  const role = state.role ?? 'regular';
  const shape = role === 'terminal' ? 'double' : 'card';
  const surface = state.surface ?? 'white';
  const x = state.x;
  const y = state.y;
  const w = state.w;
  const h = state.h;
  const sid = esc(state.id);
  const itemId = esc(state.itemId);
  const clipId = `clip-${viewKey}-s${stateIdx}`;
  const ariaLabel = esc(`${state.title}${state.code ? ' · ' + state.code : ''}（${role}）`);
  const geomAttrs = ` data-shape="${shape}" data-geom-x="${x}" data-geom-y="${y}" data-geom-w="${w}" data-geom-h="${h}"`;

  const roleBadgeLabel = getRoleBadgeLabel(role);
  const roleBadgeW = roleBadgeLabel ? measurePillWidth(roleBadgeLabel, 5.6, 16) : 0;
  const summaryLines = String(state.summary ?? '').split('\n').filter(Boolean);
  const titleY = y + 26;
  const codeY = y + 45;
  const sumY = y + 63;

  return [
    `<g class="node state-node node-${tone} shape-${shape} surface-${surface}" data-item-id="${itemId}" data-node-id="${sid}" data-state-role="${esc(role)}"${geomAttrs} role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${ariaLabel}">`,
    `  <defs><clipPath id="${clipId}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12"/></clipPath></defs>`,
    role === 'terminal'
      ? `  <rect class="node-double-ring" x="${x - 4}" y="${y - 4}" width="${w + 8}" height="${h + 8}" rx="15" ry="15"/>`
      : '',
    `  <rect class="node-focus-ring" x="${x - 4.5}" y="${y - 4.5}" width="${w + 9}" height="${h + 9}" rx="15.5" ry="15.5"/>`,
    `  <rect class="card-bg" x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12" filter="url(#card-shadow-${viewKey})"/>`,
    `  <rect class="card-bar" x="${x}" y="${y}" width="${w}" height="4" clip-path="url(#${clipId})"/>`,
    `  <rect class="card-border" x="${x}" y="${y}" width="${w}" height="${h}" rx="12" ry="12"/>`,
    role === 'initial'
      ? `  <circle class="initial-dot" cx="${x + 16}" cy="${titleY - 4.5}" r="4.2"/>`
      : '',
    `  <text class="card-title" x="${x + (role === 'initial' ? 25 : 14)}" y="${titleY}">${esc(state.title)}</text>`,
    roleBadgeLabel
      ? `  <rect class="role-badge-bg" x="${x + w - roleBadgeW - 10}" y="${y + 12}" width="${roleBadgeW}" height="17" rx="8.5"/><text class="role-badge-txt" x="${x + w - roleBadgeW / 2 - 10}" y="${y + 23.5}" text-anchor="middle">${esc(roleBadgeLabel)}</text>`
      : '',
    state.code ? `  <text class="card-code" x="${x + 14}" y="${codeY}">${esc(state.code)}</text>` : '',
    ...summaryLines.slice(0, 2).map((ln, idx) => `  <text class="card-summary" x="${x + 14}" y="${sumY + idx * 15}">${esc(ln)}</text>`),
    `</g>`,
  ].filter(Boolean).join('\n');
}

function renderTransition(tr, viewKey, idx) {
  const tone = tr.tone ?? 'blue';
  const certainty = tr.certainty ?? 'verified';
  const isUnverified = certainty === 'unverified';
  const pathId = `ep-${viewKey}-t${idx}`;
  const d = formatRoundedOrthogonalPath(tr.points, tr.radius ?? 11);
  const start = tr.points[0];
  const dur = Number(tr.dur ?? 2.6).toFixed(2);
  const delay = Number(tr.delay ?? -((idx % 5) * 0.55)).toFixed(2);
  const selfAttrs = tr.isSelfLoop
    ? ` data-self-loop="1" data-self-loop-side="${esc(tr.selfLoopSide)}"`
    : '';
  const commonAttrs = `data-path-id="${pathId}" data-edge-id="${esc(tr.id)}" data-from="${esc(tr.from)}" data-to="${esc(tr.to)}"${selfAttrs}`;

  const edgeSvg = isUnverified
    ? [
        `<g class="edge edge-unverified" data-certainty="unverified" ${commonAttrs}>`,
        `  <path id="${pathId}" class="edge-track" data-path-id="${pathId}" d="${d}"/>`,
        `</g>`,
      ].join('\n')
    : [
        `<g class="edge edge-${tone}" data-certainty="verified" ${commonAttrs}>`,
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
  if (tr.displayLabel && tr.labelPos && tr.pillRect) {
    const { x, y, w, h } = tr.pillRect;
    const [lx, ly] = tr.labelPos;
    const baseClass = isUnverified ? 'edge-label-group edge-unverified' : `edge-label-group edge-${tone}`;
    if (tr.isInteractive && tr.itemId) {
      labelSvg = [
        `<g class="${baseClass} tr-trigger" data-item-id="${esc(tr.itemId)}" data-certainty="${certainty}" ${commonAttrs} role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${esc(tr.displayLabel)}">`,
        `  <rect class="edge-pill-focus" x="${(x - 3).toFixed(1)}" y="${(y - 3).toFixed(1)}" width="${w + 6}" height="${h + 6}" rx="14" ry="14"/>`,
        `  <rect class="edge-pill" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w}" height="${h}" rx="11" ry="11"/>`,
        `  <text class="edge-pill-text" x="${lx}" y="${(ly + 4).toFixed(1)}" text-anchor="middle">${esc(tr.displayLabel)}</text>`,
        `</g>`,
      ].join('\n');
    } else {
      labelSvg = [
        `<g class="${baseClass}" data-certainty="${certainty}" ${commonAttrs}>`,
        `  <rect class="edge-pill" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w}" height="${h}" rx="11" ry="11"/>`,
        `  <text class="edge-pill-text" x="${lx}" y="${(ly + 4).toFixed(1)}" text-anchor="middle">${esc(tr.displayLabel)}</text>`,
        `</g>`,
      ].join('\n');
    }
  }
  return { edgeSvg, labelSvg };
}

function renderSourceArticle(item) {
  const pillHtml = (item.popover.pills ?? [])
    .map(p => `<span class="idx-pill pill-${esc(p.tone ?? item.tone)}" data-tone="${esc(p.tone ?? item.tone)}">${esc(p.text)}</span>`)
    .join('');
  const citesHtml = item.citations.length > 0
    ? `  <div class="idx-cites">${item.citations.join(' ')}</div>`
    : '';
  const extraAttr = item.itemType === 'state'
    ? ` data-node-id="${esc(item.itemId.slice(6))}" data-state-role="${esc(item.role)}"`
    : '';
  return [
    `<article class="idx-item" data-item-id="${esc(item.itemId)}"${extraAttr} data-tone="${esc(item.tone)}">`,
    `  <h3 class="idx-title">${esc(item.popover.title)}</h3>`,
    `  <div class="idx-pills">${pillHtml}</div>`,
    `  <p class="idx-desc">${esc(item.popover.body)}</p>`,
    citesHtml,
    `</article>`,
  ].filter(Boolean).join('\n');
}

export function renderLifecycleDiagram(spec, opts = {}) {
  const { citationMode, layoutMode, orderedViews, indexItems } = validateLifecycleSpec(spec, opts);
  const isResponsive = layoutMode === 'responsive';
  const defaultEntry = isResponsive ? orderedViews[orderedViews.length - 1] : orderedViews[0];
  const heroTitle = isResponsive ? spec.title : (defaultEntry.view.title ?? spec.title);
  const heroSubtitle = isResponsive ? (spec.subtitle ?? '') : (defaultEntry.view.subtitle ?? spec.subtitle ?? '');
  const defaultTheme = spec.defaultTheme === 'dark' ? 'dark' : 'light';
  const diagramId = spec.diagramId;

  const panelIds = allocateViewPanelIds(orderedViews.map(v => v.view));

  let hasAnyCite = false;
  let hasAnyLink = false;
  for (const item of indexItems) {
    if (item.citeEntries.length > 0) hasAnyLink = true;
    if (item.citeEntries.some(c => c.kind === 'cite')) hasAnyCite = true;
  }
  const indexSummaryLabel = (citationMode === 'v3-strict' || hasAnyCite)
    ? '状态与转换守卫源码索引'
    : (hasAnyLink ? '状态与转换说明及参考链接索引（无 JS 降级可读）' : '状态与转换守卫说明索引（无 JS 降级可读）');

  const tabsHtml = (!isResponsive && orderedViews.length > 1)
    ? `<div class="tabs js-only" role="tablist" aria-label="生命周期视角切换">${orderedViews.map((entry, i) =>
        `<button type="button" class="tab-btn${i === 0 ? ' is-selected' : ''}" role="tab" id="tab-v${i}" aria-selected="${i === 0 ? 'true' : 'false'}" aria-controls="${panelIds[i]}" data-view-target="${esc(entry.view.id)}" data-view-title="${esc(entry.view.title ?? spec.title)}" data-view-subtitle="${esc(entry.view.subtitle ?? spec.subtitle ?? '')}">${esc(entry.view.tabLabel)}</button>`
      ).join('')}</div>`
    : '';

  const panelReadableMeta = [];
  const metaPanels = [];
  const panelsHtml = orderedViews.map((entry, idx) => {
    const { view, states, transitions, expectedPanelItems } = entry;
    const vk = `v${idx}`;
    const panelId = panelIds[idx];
    const minReadableWidth = computeViewMinReadableWidth(view, states, transitions);
    panelReadableMeta.push({ panelId, minReadableWidth });
    metaPanels.push({
      panelId,
      viewId: view.id,
      expectedItems: expectedPanelItems,
      stateRoles: Object.fromEntries(states.map(s => [s.itemId, s.role])),
      selfLoops: transitions
        .filter(t => t.isSelfLoop)
        .map(t => ({ edgeId: t.id, side: t.selfLoopSide, from: t.from, certainty: t.certainty })),
    });

    const defsMarkers = [...VALID_TONES].map(tone =>
      `<marker id="arrow-${vk}-${tone}" viewBox="0 0 ${DEFAULT_MARKER_META.viewBoxW} 10" refX="${DEFAULT_MARKER_META.refX}" refY="${DEFAULT_MARKER_META.refY}" markerWidth="${DEFAULT_MARKER_META.markerWidth}" markerHeight="${DEFAULT_MARKER_META.markerHeight}" orient="auto-start-reverse"><path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-${tone}"/></marker>`
    ).join('\n      ');
    const zonesMarkup = (view.zones ?? []).map(renderZone).join('\n');
    const renderedTransitions = transitions.map((tr, i) => renderTransition(tr, vk, i));
    const edgesMarkup = renderedTransitions.map(r => r.edgeSvg).join('\n');
    const labelsMarkup = renderedTransitions.map(r => r.labelSvg).filter(Boolean).join('\n');
    const statesMarkup = states.map((s, si) => renderStateNode(s, vk, si)).join('\n');
    const isInitialActive = isResponsive ? idx === orderedViews.length - 1 : idx === 0;
    const nextMinW = isResponsive && idx < orderedViews.length - 1 ? orderedViews[idx + 1].view.minWidth : null;
    const panelAttrs = isResponsive
      ? `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" data-layout-min-width="${view.minWidth}"${nextMinW !== null ? ` data-layout-next-min-width="${nextMinW}"` : ''}`
      : `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" role="tabpanel"${orderedViews.length > 1 ? ` aria-labelledby="tab-${vk}"` : ''}`;

    return [
      `<section ${panelAttrs}>`,
      (!isResponsive && orderedViews.length > 1) ? `  <h2 class="nojs-view-title">${esc(view.title ?? view.tabLabel)}</h2>` : '',
      `  <p class="stage-scroll-hint">画布较宽，可左右滑动查看完整状态链 ↔</p>`,
      `  <div class="svg-stage">`,
      `    <svg class="arch-svg" viewBox="0 0 ${view.width} ${view.height}" data-view-id="${esc(view.id)}" data-expected-tracks="${transitions.length}" data-min-readable-width="${minReadableWidth}" style="--svg-min-w: ${minReadableWidth}px" role="img" aria-label="${esc(view.title ?? spec.title)}">`,
      `      <defs>`,
      `        <filter id="card-shadow-${vk}" x="-8%" y="-12%" width="116%" height="132%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#0f172a" flood-opacity="0.06"/></filter>`,
      `        ${defsMarkers}`,
      `      </defs>`,
      `      <g class="layer-zones">${zonesMarkup}</g>`,
      `      <g class="layer-edges">${edgesMarkup}</g>`,
      `      <g class="layer-nodes">${statesMarkup}</g>`,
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
        ...orderedViews.slice(1).map(({ view }) => [
          `    @media (min-width: ${view.minWidth}px) {`,
          '      html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width] { display: none; }',
          `      html:not([data-js="1"]) .diagram-shell[data-layout-mode="responsive"] .view-panel[data-layout-min-width="${view.minWidth}"] { display: block; }`,
          '    }',
        ].join('\n')),
      ].join('\n')
    : '';

  const articlesHtml = indexItems.map(renderSourceArticle).join('\n');
  const htmlThemeAttr = defaultTheme === 'dark' ? ' data-theme="dark"' : ' data-theme="light"';
  const lifecycleMeta = {
    expectedIndexIds: indexItems.map(i => i.itemId),
    panels: metaPanels,
  };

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

    .node { cursor: pointer; outline: none; transition: opacity 150ms ease; }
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
    .role-badge-bg { fill: var(--tab-track); stroke: var(--border); stroke-width: 1; }
    .role-badge-txt { font: 600 9.5px/1 var(--font-sans); fill: var(--ink-muted); }
    .initial-dot { fill: var(--blue-accent); }

    .node-blue .card-bar { fill: var(--blue-accent); }
    .node-blue .card-border, .node-blue .node-double-ring, .node-blue .node-focus-ring { stroke: var(--blue-border); }
    .node-blue.shape-double .card-border, .node-blue.shape-double .node-double-ring, .node-blue.is-active .node-focus-ring, .node-blue:focus-visible .node-focus-ring { stroke: var(--blue-accent); }
    .node-blue.surface-tint .card-bg { fill: var(--blue-tint); }
    .node-blue .card-code { fill: var(--blue-code); }

    .node-amber .card-bar { fill: var(--amber-accent); }
    .node-amber .card-border, .node-amber .node-double-ring, .node-amber .node-focus-ring { stroke: var(--amber-border); }
    .node-amber.shape-double .card-border, .node-amber.shape-double .node-double-ring, .node-amber.is-active .node-focus-ring, .node-amber:focus-visible .node-focus-ring { stroke: var(--amber-accent); }
    .node-amber.surface-tint .card-bg { fill: var(--amber-tint); }
    .node-amber .card-code { fill: var(--amber-code); }

    .node-purple .card-bar { fill: var(--purple-accent); }
    .node-purple .card-border, .node-purple .node-double-ring, .node-purple .node-focus-ring { stroke: var(--purple-border); }
    .node-purple.shape-double .card-border, .node-purple.shape-double .node-double-ring, .node-purple.is-active .node-focus-ring, .node-purple:focus-visible .node-focus-ring { stroke: var(--purple-accent); }
    .node-purple.surface-tint .card-bg { fill: var(--purple-tint); }
    .node-purple .card-code { fill: var(--purple-code); }

    .node-green .card-bar { fill: var(--green-accent); }
    .node-green .card-border, .node-green .node-double-ring, .node-green .node-focus-ring { stroke: var(--green-border); }
    .node-green.shape-double .card-border, .node-green.shape-double .node-double-ring, .node-green.is-active .node-focus-ring, .node-green:focus-visible .node-focus-ring { stroke: var(--green-accent); }
    .node-green.surface-tint .card-bg { fill: var(--green-tint); }
    .node-green .card-code { fill: var(--green-code); }

    .node-red .card-bar { fill: var(--red-accent); }
    .node-red .card-border, .node-red .node-double-ring, .node-red .node-focus-ring { stroke: var(--red-border); }
    .node-red.shape-double .card-border, .node-red.shape-double .node-double-ring, .node-red.is-active .node-focus-ring, .node-red:focus-visible .node-focus-ring { stroke: var(--red-accent); }
    .node-red.surface-tint .card-bg { fill: var(--red-tint); }
    .node-red .card-code { fill: var(--red-code); }

    .edge { transition: opacity 160ms ease; }
    .edge-label-group { transition: opacity 160ms ease; }
    .tr-trigger { cursor: pointer; outline: none; }
    .edge-pill-focus { fill: none; stroke: var(--blue-accent); stroke-width: 2; opacity: 0; transition: opacity 120ms ease; }
    .tr-trigger:hover .edge-pill-focus,
    .tr-trigger:focus-visible .edge-pill-focus,
    .tr-trigger.is-active .edge-pill-focus { opacity: 1; }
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
    .pop-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      margin: 0 0 8px;
    }
    .pop-title {
      margin: 0;
      font-size: 15.5px;
      font-weight: 700;
      line-height: 1.3;
      color: var(--ink);
    }
    .pop-pin-tag {
      flex-shrink: 0;
      font: 600 10.5px/1.2 var(--font-sans);
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--blue-pill-bg);
      border: 1px solid var(--blue-pill-border);
      color: var(--blue-pill-ink);
    }
    .pop-pin-tag[hidden] { display: none; }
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
  <div class="diagram-shell" data-diagram-id="${esc(diagramId)}" data-diagram-kind="interactive-lifecycle" data-geometry-contract="1" data-layout-mode="${layoutMode}" data-expected-views="${orderedViews.length}" data-citation-mode="${esc(citationMode)}">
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
      <div class="pop-head">
        <h2 id="pop-title" class="pop-title"></h2>
        <span id="pop-pin-tag" class="pop-pin-tag" hidden>已固定</span>
      </div>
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
  <script id="lifecycle-meta" type="application/json">${safeJsonScript(lifecycleMeta)}</script>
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
      const triggers = [...document.querySelectorAll('[data-item-id].state-node, [data-item-id].tr-trigger')];
      const articles = new Map([...sourceIndex.querySelectorAll('article[data-item-id]')].map(a => [a.dataset.itemId, a]));

      const pop = document.getElementById('node-popover');
      const popTitle = document.getElementById('pop-title');
      const popPinTag = document.getElementById('pop-pin-tag');
      const popPills = document.getElementById('pop-pills');
      const popBody = document.getElementById('pop-body');
      const popSources = document.getElementById('pop-sources');

      const btnMotion = document.getElementById('toggle-motion');
      const btnTheme = document.getElementById('toggle-theme');

      function syncSvgMotion(paused) {
        for (const svg of svgs) {
          if (typeof svg.pauseAnimations === 'function') {
            if (paused) svg.pauseAnimations();
            else {
              svg.unpauseAnimations();
              if (typeof svg.setCurrentTime === 'function') {
                try { svg.setCurrentTime(svg.getCurrentTime()); } catch {}
              }
            }
          }
        }
      }
      function setMotionPaused(paused) {
        root.dataset.motion = paused ? 'paused' : 'running';
        btnMotion.setAttribute('aria-pressed', String(paused));
        btnMotion.textContent = paused ? '恢复动画' : '暂停动画';
        syncSvgMotion(paused);
      }
      const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (motionMq.matches) setMotionPaused(true);
      motionMq.addEventListener('change', e => setMotionPaused(e.matches));
      btnMotion.addEventListener('click', () => setMotionPaused(root.dataset.motion !== 'paused'));

      function setTheme(theme) {
        if (theme === 'system') root.removeAttribute('data-theme');
        else root.dataset.theme = theme;
      }
      btnTheme.addEventListener('click', () => {
        const cur = root.dataset.theme === 'dark' ? 'dark' : 'light';
        setTheme(cur === 'dark' ? 'light' : 'dark');
      });

      const hoverCapable = () => window.matchMedia('(hover: hover)').matches;

      const sm = {
        mode: 'closed',
        activeEl: null,
        hoverTimer: 0,
        closeTimer: 0,
        suppressedEl: null,
      };
      let trigHover = false;
      let trigFocus = false;
      let popHover = false;
      let popFocusWithin = false;

      function clearAllTimers() {
        clearTimeout(sm.hoverTimer);
        clearTimeout(sm.closeTimer);
        sm.hoverTimer = 0;
        sm.closeTimer = 0;
      }

      function clearHighlights() {
        for (const svg of svgs) {
          svg.classList.remove('has-focus');
          for (const el of svg.querySelectorAll('.edge-connected')) el.classList.remove('edge-connected');
        }
      }

      function highlightConnectedEdges(el) {
        clearHighlights();
        const svg = el.closest('.arch-svg');
        if (!svg) return;
        svg.classList.add('has-focus');
        if (el.classList.contains('state-node')) {
          const id = el.dataset.nodeId;
          for (const edge of svg.querySelectorAll('.edge')) {
            if (edge.dataset.from === id || edge.dataset.to === id) {
              edge.classList.add('edge-connected');
              const pid = edge.dataset.pathId;
              if (pid) svg.querySelector('.edge-label-group[data-path-id="' + pid + '"]')?.classList.add('edge-connected');
            }
          }
        } else if (el.classList.contains('tr-trigger')) {
          el.classList.add('edge-connected');
          const pid = el.dataset.pathId;
          if (pid) svg.querySelector('.edge[data-path-id="' + pid + '"]')?.classList.add('edge-connected');
        }
      }

      function positionPopover(el) {
        const nr = el.getBoundingClientRect();
        const vw = root.clientWidth || window.innerWidth;
        const vh = root.clientHeight || window.innerHeight;
        const pw = pop.offsetWidth || 340;
        const ph = pop.offsetHeight || 190;
        let left = nr.left + nr.width / 2 - pw / 2;
        left = Math.max(12, Math.min(vw - pw - 12, left));
        let top = nr.bottom + 12;
        if (top + ph > vh - 12) top = nr.top - ph - 12;
        top = Math.max(12, Math.min(vh - ph - 12, top));
        pop.style.left = Math.round(left) + 'px';
        pop.style.top = Math.round(top) + 'px';
      }

      function closePopover({ suppress = false, restoreFocus = false } = {}) {
        clearAllTimers();
        const prev = sm.activeEl;
        if (suppress && prev) sm.suppressedEl = prev;
        else if (!suppress) sm.suppressedEl = null;

        if (prev) {
          prev.setAttribute('aria-expanded', 'false');
          prev.classList.remove('is-active');
        }
        sm.mode = 'closed';
        sm.activeEl = null;
        trigHover = false;
        trigFocus = false;
        popHover = false;
        popFocusWithin = false;
        pop.hidden = true;
        popPinTag.hidden = true;
        clearHighlights();

        if (restoreFocus && prev && typeof prev.focus === 'function') {
          const stg = prev.closest('.svg-stage');
          if (stg && typeof prev.scrollIntoView === 'function') {
            const nr = prev.getBoundingClientRect();
            const sr = stg.getBoundingClientRect();
            if (nr.right < sr.left + 8 || nr.left > sr.right - 8) {
              prev.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
          }
          prev.focus({ preventScroll: true });
        }
      }

      function populateAndShow(el, targetMode) {
        const art = articles.get(el.dataset.itemId);
        if (!art) return;
        clearAllTimers();
        if (sm.activeEl && sm.activeEl !== el) {
          sm.activeEl.setAttribute('aria-expanded', 'false');
          sm.activeEl.classList.remove('is-active');
        }
        sm.activeEl = el;
        sm.mode = targetMode;
        popPinTag.hidden = targetMode !== 'pinned';

        popTitle.textContent = art.querySelector('.idx-title')?.textContent ?? '';
        const pillSpans = [...art.querySelectorAll('.idx-pill')].map(sp => {
          const span = document.createElement('span');
          span.className = 'pop-pill pill-' + (sp.dataset.tone || 'blue');
          span.textContent = sp.textContent;
          return span;
        });
        popPills.replaceChildren(...pillSpans);
        popPills.hidden = pillSpans.length === 0;
        popBody.textContent = art.querySelector('.idx-desc')?.textContent ?? '';

        const controlledLinks = [...art.querySelectorAll('a.cite, a.ref-link')];
        const citeTotal = controlledLinks.filter(x => x.classList.contains('cite')).length;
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

        el.setAttribute('aria-expanded', 'true');
        el.classList.add('is-active');
        highlightConnectedEdges(el);
        pop.hidden = false;
        positionPopover(el);
      }

      function scheduleClose() {
        clearTimeout(sm.closeTimer);
        sm.closeTimer = 0;
        if (sm.mode !== 'preview' || trigHover || trigFocus || popHover || popFocusWithin) return;
        sm.closeTimer = setTimeout(() => {
          sm.closeTimer = 0;
          const liveFocused = Boolean(sm.activeEl && (document.activeElement === sm.activeEl || pop.contains(document.activeElement)));
          const liveHovered = Boolean(sm.activeEl && (sm.activeEl.matches(':hover') || pop.matches(':hover')));
          if (sm.mode === 'preview' && !trigHover && !trigFocus && !popHover && !popFocusWithin && !liveFocused && !liveHovered) {
            closePopover({ suppress: false });
          }
        }, 180);
      }

      for (const el of triggers) {
        el.addEventListener('pointerenter', e => {
          if (e.pointerType === 'touch' || (e.pointerType !== 'mouse' && !hoverCapable())) return;
          if (el === sm.activeEl) {
            trigHover = true;
            clearTimeout(sm.closeTimer);
            sm.closeTimer = 0;
            return;
          }
          if (sm.mode === 'pinned' || trigFocus || popFocusWithin) return;
          if (sm.suppressedEl === el) return;
          // Clear only pending hoverTimer so swift sweep across another item does not cancel active closeTimer
          clearTimeout(sm.hoverTimer);
          sm.hoverTimer = 0;
          const panel = el.closest('.view-panel');
          sm.hoverTimer = setTimeout(() => {
            sm.hoverTimer = 0;
            if (sm.mode === 'pinned' || trigFocus || popFocusWithin) return;
            if (!panel || !panel.classList.contains('is-active')) return;
            if (!el.matches(':hover')) return;
            trigHover = true;
            populateAndShow(el, 'preview');
          }, 90);
        });

        el.addEventListener('pointerleave', e => {
          if (e.pointerType === 'touch') return;
          clearTimeout(sm.hoverTimer);
          sm.hoverTimer = 0;
          if (sm.suppressedEl === el && document.activeElement !== el) sm.suppressedEl = null;
          if (sm.activeEl === el) {
            trigHover = false;
            scheduleClose();
          }
        });

        el.addEventListener('focusin', () => {
          if (sm.suppressedEl === el) return;
          if (sm.mode === 'pinned' && sm.activeEl !== el) return;
          clearAllTimers();
          trigFocus = true;
          if (sm.mode === 'pinned' && sm.activeEl === el) {
            popPinTag.hidden = false;
            return;
          }
          populateAndShow(el, 'preview');
        });

        el.addEventListener('focusout', () => {
          if (sm.activeEl === el) trigFocus = false;
          if (sm.suppressedEl === el) sm.suppressedEl = null;
          if (sm.activeEl === el) scheduleClose();
        });

        el.addEventListener('click', e => {
          e.stopPropagation();
          clearAllTimers();
          if (sm.mode === 'pinned' && sm.activeEl === el) {
            closePopover({ suppress: true });
          } else {
            sm.suppressedEl = null;
            populateAndShow(el, 'pinned');
          }
        });

        el.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            clearAllTimers();
            if (sm.mode === 'pinned' && sm.activeEl === el) {
              closePopover({ suppress: true });
            } else {
              sm.suppressedEl = null;
              trigFocus = true;
              populateAndShow(el, 'pinned');
            }
          } else if (e.key === 'Tab' && !e.shiftKey && sm.activeEl === el && !pop.hidden) {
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
        clearTimeout(sm.closeTimer);
        sm.closeTimer = 0;
      });
      pop.addEventListener('pointerleave', () => {
        popHover = false;
        scheduleClose();
      });
      pop.addEventListener('focusin', () => {
        popFocusWithin = true;
        clearTimeout(sm.closeTimer);
        sm.closeTimer = 0;
      });
      pop.addEventListener('focusout', e => {
        popFocusWithin = pop.contains(e.relatedTarget);
        if (!popFocusWithin) scheduleClose();
      });
      pop.addEventListener('keydown', e => {
        if (e.key === 'Tab' && sm.activeEl) {
          const links = [...pop.querySelectorAll('a.pop-source-link')];
          if (!links.length) return;
          if (e.shiftKey && document.activeElement === links[0]) {
            e.preventDefault();
            sm.activeEl.focus();
          } else if (!e.shiftKey && document.activeElement === links[links.length - 1]) {
            e.preventDefault();
            const activePanel = sm.activeEl.closest('.view-panel');
            const panelTriggers = activePanel
              ? [...activePanel.querySelectorAll('[data-item-id].state-node, [data-item-id].tr-trigger')]
              : triggers;
            const nextEl = panelTriggers[panelTriggers.indexOf(sm.activeEl) + 1] ?? sourceIndex.querySelector('summary');
            closePopover({ suppress: false });
            if (nextEl) nextEl.focus();
          }
        }
      });

      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && sm.activeEl) {
          e.preventDefault();
          closePopover({ suppress: true, restoreFocus: true });
        }
      });
      document.addEventListener('pointerdown', e => {
        if (sm.activeEl && !e.target.closest('[data-item-id].state-node, [data-item-id].tr-trigger, #node-popover')) {
          closePopover({ suppress: false });
        }
      });
      window.addEventListener('resize', () => { if (sm.activeEl && !pop.hidden) positionPopover(sm.activeEl); });
      window.addEventListener('scroll', () => { if (sm.activeEl && !pop.hidden) positionPopover(sm.activeEl); }, { passive: true });
      for (const stage of stages) {
        stage.addEventListener('scroll', () => {
          if (!sm.activeEl || pop.hidden) return;
          if (sm.activeEl.closest('.svg-stage') === stage) {
            const nr = sm.activeEl.getBoundingClientRect();
            const sr = stage.getBoundingClientRect();
            if (sm.mode === 'preview' && !popFocusWithin && (nr.right < sr.left + 8 || nr.left > sr.right - 8)) {
              closePopover({ suppress: false });
              return;
            }
          }
          positionPopover(sm.activeEl);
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
            stage.setAttribute('aria-label', '可左右滚动查看状态链画布');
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
        closePopover({ suppress: false });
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

      if (isResponsive) {
        const responsiveEntries = panels
          .map(p => ({ panel: p, minWidth: Number(p.dataset.layoutMinWidth || '0') }))
          .sort((a, b) => a.minWidth - b.minWidth)
          .map(e => ({ ...e, mq: e.minWidth > 0 ? window.matchMedia('(min-width: ' + e.minWidth + 'px)') : null }));

        const applyResponsiveLayout = () => {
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
            closePopover({ suppress: false });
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

export function analyzeLifecycleLayout(spec, opts = {}) {
  const layoutMetrics = [];
  const advisories = [];
  const { layoutMode, orderedViews } = validateLifecycleSpec(spec, opts);
  const isResponsive = layoutMode === 'responsive';
  const desktopView = isResponsive ? selectDesktopEmbeddedView(orderedViews, entry => entry.view.minWidth) : null;
  for (const entry of orderedViews) {
    const { view, states, transitions } = entry;
    const res = computeViewLayoutMetrics(
      view.id,
      { x: 0, y: 0, w: Number(view.width), h: Number(view.height) },
      {
        zones: view.zones ?? [], nodes: states,
        minReadableWidth: computeViewMinReadableWidth(view, states, transitions),
        checkDesktopEmbeddedWidth: !isResponsive || entry === desktopView,
      },
    );
    layoutMetrics.push({ viewId: view.id, ...res.layoutMetrics });
    advisories.push(...res.advisories);
  }
  return { layoutMetrics, advisories };
}

if (isMainModule(import.meta.url)) {
  const [specArg, outArg, ...extra] = process.argv.slice(2);
  if (!specArg || !outArg || extra.length > 0) {
    console.error('Usage: node scripts/render-lifecycle.mjs <spec.json> <output.html>');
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
    const opts = { outputDir: dirname(outPath) };
    html = renderLifecycleDiagram(spec, opts);
    metrics = analyzeLifecycleLayout(spec, opts);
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
    type: 'lifecycle',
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
