#!/usr/bin/env node
/**
 * Deterministic single-file Interactive Strict Sequence Diagram renderer.
 * Zero external dependencies. Produces a self-contained offline HTML file with:
 *   - Deterministic auto-stepped layout (lifelines, tinted-fill activations,
 *     numbered circular-badge borderless message labels, nested combined fragments)
 *   - Lifecycle messages ("create" shifted header / "destroy" X termination) &
 *     per-participant mutually exclusive activation declaration (shortcuts vs activations[])
 *   - Unified verified motion (staggered particles on all verified messages,
 *     flowing dashes on async/reply, static dotted without arrow on unverified)
 *   - Triple-attached WCAG 1.4.13 popover (participants + interactive messages +
 *     interactive fragment tags) with closed/preview/pinned state machine
 *   - Dual citationMode ("optional" vs "v3-strict"), 390px narrow-viewport readable
 *     scaling + @container no-JS hint, and file:// safe rpr-* postMessage protocol
 *
 * CLI: node scripts/render-sequence.mjs <spec.json> <output.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { isSameFileIdentity } from './lib/cdp-browser.mjs';
import {
  SEQ_FRAG_LAYOUT_PAD,
  SEQ_LAYOUT_TARGET_H_MARGIN,
  SEQ_SELF_MIN_BULGE,
  SEQ_SELF_MIN_SPAN,
  checkSequenceLayoutGeometry,
  computeMarkerArrowEnvelope,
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
const VALID_PART_KINDS = new Set(['actor', 'service', 'store', 'queue', 'external']);
const VALID_MSG_KINDS = new Set(['sync', 'async', 'reply', 'self', 'create', 'destroy']);
const VALID_FRAG_KINDS = new Set(['alt', 'opt', 'loop', 'par', 'break', 'critical']);
const VALID_CERTAINTIES = new Set(['verified', 'unverified']);
const VALID_LAYOUT_MODES = new Set(['tabs', 'responsive']);

const RESERVED_DOM_IDS = new Set([
  'diagram-source-index', 'node-popover', 'hero-title', 'hero-subtitle',
  'toggle-motion', 'toggle-theme', 'pop-title', 'pop-pills', 'pop-body', 'pop-sources',
  'pop-pin-tag', 'sequence-meta',
]);

export const DEFAULT_SOLID_MARKER_META = Object.freeze({
  refX: 8.8,
  refY: 5,
  tipX: 8.8,
  tipY: 5,
  minX: 1.2,
  maxX: 8.8,
  minY: 1.4,
  maxY: 8.6,
  viewBoxW: 10,
  viewBoxH: 10,
  markerWidth: 6.5,
  markerHeight: 6.5,
  markerUnits: 'strokeWidth',
});

export const DEFAULT_OPEN_MARKER_META = Object.freeze({
  refX: 8.5,
  refY: 5,
  tipX: 8.5,
  tipY: 5,
  minX: 1.5,
  maxX: 8.5,
  minY: 1.8,
  maxY: 8.2,
  viewBoxW: 10,
  viewBoxH: 10,
  markerWidth: 7,
  markerHeight: 7,
  markerUnits: 'strokeWidth',
});

const KIND_BADGE_TEXT = {
  actor: 'ACTOR',
  service: 'SVC',
  store: 'STORE',
  queue: 'QUEUE',
  external: 'EXT',
};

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

function measureLabelWidth(text, seqLabel) {
  const txtW = Math.ceil(textDisplayUnits(text) * 6.6);
  const seqUnits = textDisplayUnits(seqLabel);
  const badgeW = Math.max(16, Math.ceil(seqUnits * 6.4) + 6);
  return Math.max(68, 6 + badgeW + 6 + txtW + 10);
}

function measureGuardWidth(text) {
  return Math.max(64, Math.ceil(textDisplayUnits(text) * 6.3) + 20);
}

function measureTagWidth(kind) {
  return Math.max(46, Math.ceil(textDisplayUnits(kind) * 6.8) + 24);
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

function hasNonEmptyPopover(pop) {
  return Boolean(
    pop && typeof pop === 'object'
    && (
      (typeof pop.title === 'string' && pop.title.trim())
      || (typeof pop.body === 'string' && pop.body.trim())
      || (Array.isArray(pop.pills) && pop.pills.length > 0)
    ),
  );
}

function normalizeEndpointFlag(rawFlag, defaultTargets, fromId, toId, validSet, ctxLabel) {
  if (rawFlag === undefined || rawFlag === false || rawFlag === null) return [];
  let list;
  if (rawFlag === true) list = defaultTargets;
  else if (rawFlag === 'from') list = [fromId];
  else if (rawFlag === 'to') list = [toId];
  else if (typeof rawFlag === 'string') {
    if (!validSet.has(rawFlag)) throw new Error(`${ctxLabel}: unknown participant "${rawFlag}"`);
    list = [rawFlag];
  } else if (Array.isArray(rawFlag)) {
    list = rawFlag.map(x => {
      if (typeof x !== 'string' || !validSet.has(x)) {
        throw new Error(`${ctxLabel}: invalid participant entry "${x}"`);
      }
      return x;
    });
  } else {
    throw new Error(`${ctxLabel}: must be boolean, "from", "to", or participant id array`);
  }
  const uniq = [...new Set(list)];
  for (const pid of uniq) {
    if (pid !== fromId && pid !== toId) {
      throw new Error(`${ctxLabel}: participant "${pid}" is neither from ("${fromId}") nor to ("${toId}")`);
    }
  }
  return uniq.sort();
}

function buildParticipantPills(p) {
  const tone = p.tone ?? 'blue';
  const pop = p.popover ?? {};
  if (Array.isArray(pop.pills) && pop.pills.length > 0) {
    return pop.pills.map(item => (typeof item === 'string'
      ? { text: item, tone }
      : { text: String(item.text ?? ''), tone: item.tone ?? tone }));
  }
  const pills = [{ text: `kind: ${p.kind}`, tone }];
  if (p.role) pills.push({ text: `role: ${p.role}`, tone });
  if (p.code) pills.push({ text: p.code, tone });
  return pills;
}

export function canonicalParticipantSemantics(p, normCites) {
  const kind = p.kind ?? 'service';
  const tone = p.tone ?? 'blue';
  const code = typeof p.code === 'string' ? p.code.trim() : '';
  const role = typeof p.role === 'string' ? p.role.trim() : '';
  const summary = typeof p.summary === 'string' ? p.summary.trim() : '';
  const pop = p.popover ?? {};
  const subtitleParts = [kind, code, role].filter(Boolean);
  const subtitle = subtitleParts.join(' · ');
  const fallbackBody = summary || (role ? `${p.title}（${role}）` : `${p.title}（${kind}）`);
  return {
    itemType: 'participant',
    id: String(p.id),
    kind,
    title: String(p.title),
    code,
    role,
    summary,
    subtitle,
    tone,
    popover: {
      title: String(pop.title ?? p.title),
      pills: buildParticipantPills({ ...p, kind, code, role, tone }),
      body: String(pop.body ?? fallbackBody),
    },
    citations: normCites.map(c => c.html),
    citeEntries: normCites,
  };
}

function buildMessagePills(m) {
  const tone = m.tone ?? 'blue';
  const pop = m.popover ?? {};
  if (Array.isArray(pop.pills) && pop.pills.length > 0) {
    return pop.pills.map(item => (typeof item === 'string'
      ? { text: item, tone }
      : { text: String(item.text ?? ''), tone: item.tone ?? tone }));
  }
  const pills = [
    { text: `kind: ${m.kind}`, tone },
    { text: `${m.from} -> ${m.to}`, tone },
  ];
  if (m.guard) pills.push({ text: `guard: ${m.guard}`, tone: 'amber' });
  if (m.certainty === 'unverified') pills.push({ text: 'certainty: unverified', tone: 'amber' });
  return pills;
}

export function canonicalMessageSemantics(m, normCites) {
  const certainty = m.certainty ?? 'verified';
  const tone = m.tone ?? (m.kind === 'reply' ? 'green' : (m.kind === 'async' ? 'purple' : (m.kind === 'self' ? 'amber' : 'blue')));
  const pop = m.popover ?? {};
  const bodyParts = [];
  if (m.note) bodyParts.push(m.note);
  if (m.summary && m.summary !== m.note) bodyParts.push(m.summary);
  if (m.guard) bodyParts.push(`守卫：${m.guard}`);
  const fallbackBody = bodyParts.join('；') || m.displayLabel;
  return {
    itemType: 'message',
    id: String(m.id),
    from: String(m.from),
    to: String(m.to),
    kind: m.kind,
    certainty,
    seqLabel: m.seqLabel,
    guard: m.guard,
    label: m.rawLabel,
    displayLabel: m.displayLabel,
    note: m.note,
    summary: m.summary,
    tone,
    activate: m.activateList,
    deactivate: m.deactivateList,
    isInteractive: m.isInteractive,
    popover: {
      title: String(pop.title ?? `${m.seqLabel} · ${m.displayLabel}`),
      pills: buildMessagePills({ ...m, tone, certainty }),
      body: String(pop.body ?? fallbackBody),
    },
    citations: normCites.map(c => c.html),
    citeEntries: normCites,
  };
}

function buildFragmentPills(f) {
  const pop = f.popover ?? {};
  if (Array.isArray(pop.pills) && pop.pills.length > 0) {
    return pop.pills.map(item => (typeof item === 'string'
      ? { text: item, tone: 'amber' }
      : { text: String(item.text ?? ''), tone: item.tone ?? 'amber' }));
  }
  const pills = [
    { text: `kind: ${f.kind}`, tone: 'amber' },
    { text: `operands: ${f.operands.length}`, tone: 'blue' },
  ];
  for (const op of f.operands) {
    if (op.guard) pills.push({ text: op.guard.startsWith('[') ? op.guard : `[${op.guard}]`, tone: 'amber' });
  }
  return pills;
}

export function canonicalFragmentSemantics(f, normCites) {
  const pop = f.popover ?? {};
  const summary = typeof f.summary === 'string' ? f.summary.trim() : '';
  const opDesc = f.operands
    .map((op, i) => `分支 ${i + 1}${op.guard ? ` ${op.guard.startsWith('[') ? op.guard : `[${op.guard}]`}` : ''}：${op.messageIds.join(', ')}`)
    .join('；');
  return {
    itemType: 'fragment',
    id: String(f.id),
    kind: f.kind,
    summary,
    operands: f.operands.map(op => ({ guard: op.guard, messageIds: [...op.messageIds] })),
    isInteractive: f.isInteractive,
    popover: {
      title: String(pop.title ?? `${f.kind} 组合片段（${f.id}）`),
      pills: buildFragmentPills(f),
      body: String(pop.body ?? (summary || opDesc)),
    },
    citations: normCites.map(c => c.html),
    citeEntries: normCites,
  };
}

function buildLinksSummary(citeEntries) {
  return citeEntries.map(c => ({ kind: c.kind, href: c.href, label: c.label }));
}

function validateAndLayoutView(view, viewIdx, opts, sharedState) {
  const {
    citationMode,
    isResponsive,
    citeOpts,
    globalItems,
    seenParticipants,
    seenMessages,
    seenFragments,
  } = sharedState;

  if (!Array.isArray(view.participants) || view.participants.length < 2) {
    throw new Error(`View "${view.id}": requires participants[] with at least 2 participants`);
  }

  const partMap = new Map();
  const partIndex = new Map();
  const tonesUsed = new Set();
  const expectedPanelItems = [];
  const viewParticipants = [];

  for (let pIdx = 0; pIdx < view.participants.length; pIdx += 1) {
    const rawP = view.participants[pIdx];
    if (!rawP || typeof rawP !== 'object') {
      throw new Error(`View "${view.id}": participants[${pIdx}] must be an object`);
    }
    if (typeof rawP.id !== 'string' || !rawP.id.trim()) {
      throw new Error(`View "${view.id}": participants[${pIdx}] requires non-empty id`);
    }
    if (typeof rawP.title !== 'string' || !rawP.title.trim()) {
      throw new Error(`View "${view.id}": participant "${rawP.id}" requires non-empty title`);
    }
    if (partMap.has(rawP.id)) {
      throw new Error(`View "${view.id}": duplicate participant id "${rawP.id}"`);
    }
    const kind = rawP.kind ?? 'service';
    if (!VALID_PART_KINDS.has(kind)) {
      throw new Error(`View "${view.id}" participant "${rawP.id}": invalid kind "${kind}"`);
    }
    const tone = rawP.tone ?? 'blue';
    if (!VALID_TONES.has(tone)) {
      throw new Error(`View "${view.id}" participant "${rawP.id}": invalid tone "${tone}"`);
    }
    tonesUsed.add(tone);

    const normCites = normalizeCitationList(rawP.citations, `Participant ${rawP.id}.citations`, citeOpts);
    if (citationMode === 'v3-strict' && normCites.length === 0) {
      throw new Error(`View "${view.id}" participant "${rawP.id}": v3-strict requires at least 1 valid v3 citation`);
    }

    const itemId = `part:${rawP.id}`;
    const sem = canonicalParticipantSemantics({ ...rawP, kind, tone }, normCites);
    const prev = seenParticipants.get(rawP.id);
    if (!prev) {
      seenParticipants.set(rawP.id, sem);
      globalItems.set(itemId, { itemId, ...sem });
    } else {
      const diff = ['kind', 'title', 'code', 'role', 'summary', 'tone', 'popover', 'citations'].filter(
        k => JSON.stringify(prev[k]) !== JSON.stringify(sem[k]),
      );
      if (diff.length > 0) {
        throw new Error(`View "${view.id}": shared participant "${rawP.id}" conflicts with earlier view on field(s): ${diff.join(', ')}`);
      }
    }

    const pObj = {
      ...sem,
      itemId,
      colIndex: pIdx,
      showBottomMirror: rawP.showBottomMirror !== false,
    };
    partMap.set(rawP.id, pObj);
    partIndex.set(rawP.id, pIdx);
    expectedPanelItems.push(itemId);
    viewParticipants.push(pObj);
  }

  if (!opts.compactMonochrome && viewParticipants.length >= 4 && tonesUsed.size < 2) {
    throw new Error(`View "${view.id}" uses only 1 color tone across ${viewParticipants.length} participants; use semantic color coding`);
  }

  if (!Array.isArray(view.messages) || view.messages.length < 1) {
    throw new Error(`View "${view.id}": requires messages[] with at least 1 message`);
  }

  const msgMap = new Map();
  const msgStepMap = new Map();
  const parsedMessages = [];
  const createStep = new Map();
  const destroyStep = new Map();
  const shortcutParticipants = new Set();

  for (let mIdx = 0; mIdx < view.messages.length; mIdx += 1) {
    const rawM = view.messages[mIdx];
    if (!rawM || typeof rawM !== 'object') {
      throw new Error(`View "${view.id}": messages[${mIdx}] must be an object`);
    }
    const explicitId = rawM.id !== undefined;
    if (explicitId && (typeof rawM.id !== 'string' || !rawM.id.trim())) {
      throw new Error(`View "${view.id}": messages[${mIdx}].id must be a non-empty string when provided`);
    }
    const mid = explicitId ? rawM.id.trim() : `m${mIdx + 1}`;
    if (msgMap.has(mid)) {
      throw new Error(`View "${view.id}": duplicate message id "${mid}"`);
    }
    if (typeof rawM.from !== 'string' || !partMap.has(rawM.from)) {
      throw new Error(`View "${view.id}" message "${mid}": unknown from participant "${rawM.from ?? ''}"`);
    }
    if (typeof rawM.to !== 'string' || !partMap.has(rawM.to)) {
      throw new Error(`View "${view.id}" message "${mid}": unknown to participant "${rawM.to ?? ''}"`);
    }

    const defaultKind = rawM.from === rawM.to ? 'self' : 'sync';
    const kind = rawM.kind ?? defaultKind;
    if (!VALID_MSG_KINDS.has(kind)) {
      throw new Error(`View "${view.id}" message "${mid}": invalid kind "${kind}"`);
    }
    if (rawM.from === rawM.to && kind !== 'self') {
      throw new Error(`View "${view.id}" message "${mid}": from === to ("${rawM.from}") requires kind="self" (got "${kind}")`);
    }
    if (rawM.from !== rawM.to && kind === 'self') {
      throw new Error(`View "${view.id}" message "${mid}": kind="self" requires from === to`);
    }

    const certainty = rawM.certainty === undefined ? 'verified' : rawM.certainty;
    if (!VALID_CERTAINTIES.has(certainty)) {
      throw new Error(`View "${view.id}" message "${mid}": invalid certainty "${rawM.certainty}"`);
    }
    if (certainty === 'unverified' && (kind === 'create' || kind === 'destroy')) {
      throw new Error(`View "${view.id}" message "${mid}": unverified message cannot be kind="${kind}"`);
    }

    // Lifecycle sequence validation
    if (destroyStep.has(rawM.from)) {
      throw new Error(`View "${view.id}" message "${mid}": destroyed participant "${rawM.from}" cannot send messages after step ${destroyStep.get(rawM.from) + 1}`);
    }
    if (destroyStep.has(rawM.to)) {
      throw new Error(`View "${view.id}" message "${mid}": destroyed participant "${rawM.to}" cannot receive messages after step ${destroyStep.get(rawM.to) + 1}`);
    }
    if (kind === 'create') {
      if (createStep.has(rawM.to)) {
        throw new Error(`View "${view.id}" message "${mid}": participant "${rawM.to}" cannot be created multiple times`);
      }
      const usedBefore = parsedMessages.some(pm => pm.from === rawM.to || pm.to === rawM.to);
      if (usedBefore) {
        throw new Error(`View "${view.id}" message "${mid}": created participant "${rawM.to}" already participated in earlier messages`);
      }
      createStep.set(rawM.to, mIdx);
    }
    if (kind === 'destroy') {
      if (destroyStep.has(rawM.to)) {
        throw new Error(`View "${view.id}" message "${mid}": participant "${rawM.to}" cannot be destroyed multiple times`);
      }
      destroyStep.set(rawM.to, mIdx);
    }

    if (rawM.label !== undefined && rawM.label !== null && typeof rawM.label !== 'string') {
      throw new Error(`View "${view.id}" message "${mid}": label must be a string`);
    }
    const rawLabel = typeof rawM.label === 'string' ? rawM.label.trim() : '';
    if (certainty === 'unverified' && !rawLabel) {
      throw new Error(`View "${view.id}" message "${mid}": unverified message requires a non-empty label`);
    }
    const seqLabel = rawM.seqLabel !== undefined
      ? String(rawM.seqLabel).trim()
      : String(mIdx + 1);
    if (!seqLabel) {
      throw new Error(`View "${view.id}" message "${mid}": seqLabel cannot be empty when specified`);
    }
    const guard = typeof rawM.guard === 'string' ? rawM.guard.trim() : '';
    const note = typeof rawM.note === 'string' ? rawM.note.trim() : '';
    const summary = typeof rawM.summary === 'string' ? rawM.summary.trim() : '';
    const fallbackLabel = rawLabel || guard || note || summary || `${rawM.from} -> ${rawM.to}`;
    const displayLabel = certainty === 'unverified'
      ? (rawLabel.startsWith('未证实 ·') ? rawLabel : `未证实 · ${rawLabel}`)
      : fallbackLabel;

    const tone = rawM.tone ?? (kind === 'reply' ? 'green' : (kind === 'async' ? 'purple' : (kind === 'self' ? 'amber' : 'blue')));
    if (!VALID_TONES.has(tone)) {
      throw new Error(`View "${view.id}" message "${mid}": invalid tone "${tone}"`);
    }

    const activateDefault = rawM.from === rawM.to ? [rawM.from] : [rawM.to];
    const deactivateDefault = [rawM.from];
    const activateList = normalizeEndpointFlag(rawM.activate, activateDefault, rawM.from, rawM.to, partMap, `View "${view.id}" message "${mid}".activate`);
    const deactivateList = normalizeEndpointFlag(rawM.deactivate, deactivateDefault, rawM.from, rawM.to, partMap, `View "${view.id}" message "${mid}".deactivate`);
    if (certainty === 'unverified' && (activateList.length > 0 || deactivateList.length > 0)) {
      throw new Error(`View "${view.id}" message "${mid}": unverified message cannot alter activation via activate/deactivate`);
    }
    for (const p of activateList) shortcutParticipants.add(p);
    for (const p of deactivateList) shortcutParticipants.add(p);

    const normCites = normalizeCitationList(rawM.citations, `Message ${mid}.citations`, citeOpts);
    const hasMeta = Boolean(guard || note || summary || hasNonEmptyPopover(rawM.popover) || normCites.length > 0);
    if (citationMode === 'v3-strict' && certainty !== 'unverified' && hasMeta && normCites.length === 0) {
      throw new Error(`View "${view.id}" message "${mid}": v3-strict requires at least 1 valid v3 citation for verified interactive message`);
    }

    const isInteractive = hasMeta;
    const itemId = isInteractive
      ? (explicitId ? `msg:id:${mid}` : `msg:anon:${view.id}:${mid}`)
      : null;
    const sem = canonicalMessageSemantics({
      ...rawM,
      id: mid,
      kind,
      certainty,
      seqLabel,
      guard,
      rawLabel,
      displayLabel,
      note,
      summary,
      tone,
      activateList,
      deactivateList,
      isInteractive,
    }, normCites);

    if (explicitId) {
      const prev = seenMessages.get(mid);
      if (!prev) {
        seenMessages.set(mid, sem);
        if (isInteractive) globalItems.set(itemId, { itemId, ...sem });
      } else {
        const diff = [
          'from', 'to', 'kind', 'certainty', 'seqLabel', 'guard', 'label',
          'note', 'summary', 'tone', 'activate', 'deactivate', 'isInteractive', 'popover', 'citations',
        ].filter(k => JSON.stringify(prev[k]) !== JSON.stringify(sem[k]));
        if (diff.length > 0) {
          throw new Error(`View "${view.id}": shared message "${mid}" conflicts with earlier view on field(s): ${diff.join(', ')}`);
        }
      }
    } else if (isInteractive) {
      globalItems.set(itemId, { itemId, ...sem });
    }

    if (isInteractive) expectedPanelItems.push(itemId);

    const mObj = {
      ...sem,
      step: mIdx,
      explicitId,
      itemId,
      fromCol: partIndex.get(rawM.from),
      toCol: partIndex.get(rawM.to),
    };
    msgMap.set(mid, mObj);
    msgStepMap.set(mid, mIdx);
    parsedMessages.push(mObj);
  }

  // Resolve per-participant lifecycle upper bound & mutually exclusive activation intervals
  const lifeEndStep = new Map();
  for (const p of viewParticipants) {
    lifeEndStep.set(p.id, destroyStep.has(p.id) ? destroyStep.get(p.id) : parsedMessages.length - 1);
  }

  const explicitParticipants = new Set();
  const explicitRawByPart = new Map();
  const seenActIds = new Set();
  for (let aIdx = 0; aIdx < (view.activations ?? []).length; aIdx += 1) {
    const rawA = view.activations[aIdx];
    if (!rawA || typeof rawA !== 'object') {
      throw new Error(`View "${view.id}": activations[${aIdx}] must be an object`);
    }
    const aid = rawA.id ? String(rawA.id).trim() : `act-${aIdx + 1}`;
    if (seenActIds.has(aid)) {
      throw new Error(`View "${view.id}": duplicate activation id "${aid}"`);
    }
    seenActIds.add(aid);
    const pid = rawA.participant;
    if (typeof pid !== 'string' || !partMap.has(pid)) {
      throw new Error(`View "${view.id}" activation "${aid}": unknown participant "${pid ?? ''}"`);
    }
    if (shortcutParticipants.has(pid)) {
      throw new Error(`View "${view.id}": participant "${pid}" mixes explicit activations[] with message activate/deactivate shortcuts`);
    }
    if (!msgStepMap.has(rawA.startMsg) || !msgStepMap.has(rawA.endMsg)) {
      throw new Error(`View "${view.id}" activation "${aid}": unknown startMsg ("${rawA.startMsg}") or endMsg ("${rawA.endMsg}")`);
    }
    const s = msgStepMap.get(rawA.startMsg);
    const e = msgStepMap.get(rawA.endMsg);
    if (parsedMessages[s].certainty === 'unverified' || parsedMessages[e].certainty === 'unverified') {
      throw new Error(`View "${view.id}" activation "${aid}": explicit activation cannot start or end on unverified message`);
    }
    if (s > e) {
      throw new Error(`View "${view.id}" activation "${aid}": startMsg "${rawA.startMsg}" occurs after endMsg "${rawA.endMsg}"`);
    }
    const minValid = createStep.has(pid) ? createStep.get(pid) : 0;
    const maxValid = lifeEndStep.get(pid);
    if (s < minValid || e > maxValid) {
      throw new Error(`View "${view.id}" activation "${aid}": [${s}, ${e}] falls outside participant "${pid}" lifetime [${minValid}, ${maxValid}]`);
    }
    let explicitLevel = null;
    if (rawA.level !== undefined) {
      if (!Number.isInteger(rawA.level) || rawA.level < 0) {
        throw new Error(`View "${view.id}" activation "${aid}": level must be a non-negative integer`);
      }
      explicitLevel = rawA.level;
    }
    const tone = rawA.tone ?? partMap.get(pid).tone;
    if (!VALID_TONES.has(tone)) {
      throw new Error(`View "${view.id}" activation "${aid}": invalid tone "${tone}"`);
    }
    explicitParticipants.add(pid);
    if (!explicitRawByPart.has(pid)) explicitRawByPart.set(pid, []);
    explicitRawByPart.get(pid).push({
      id: aid,
      participantId: pid,
      startStep: s,
      endStep: e,
      explicitLevel,
      tone,
      startsFromCreateHeader: createStep.get(pid) === s,
    });
  }

  const activations = [];
  const stepActiveLevel = Array.from({ length: parsedMessages.length }, () => new Map());

  // 1. Resolve explicit activations[] per participant
  for (const [pid, rawList] of explicitRawByPart) {
    const sorted = [...rawList].sort((a, b) => (a.startStep - b.startStep) || ((b.endStep - b.startStep) - (a.endStep - a.startStep)));
    const stack = [];
    for (const item of sorted) {
      while (stack.length > 0 && stack[stack.length - 1].endStep < item.startStep) {
        stack.pop();
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (item.endStep > parent.endStep) {
          throw new Error(
            `View "${view.id}" participant "${pid}": partially crossing explicit activations "${parent.id}" [${parent.startStep},${parent.endStep}] and "${item.id}" [${item.startStep},${item.endStep}]`,
          );
        }
      }
      const autoLevel = stack.length;
      const level = item.explicitLevel !== null ? item.explicitLevel : autoLevel;
      if (stack.length > 0 && level <= stack[stack.length - 1].level) {
        throw new Error(
          `View "${view.id}" participant "${pid}": explicit activation "${item.id}" level=${level} conflicts with enclosing level=${stack[stack.length - 1].level}`,
        );
      }
      const resolved = { ...item, level };
      stack.push(resolved);
      activations.push(resolved);
      for (let step = resolved.startStep; step <= resolved.endStep; step += 1) {
        const prevMax = stepActiveLevel[step].get(pid) ?? -1;
        if (resolved.level >= prevMax) stepActiveLevel[step].set(pid, resolved.level);
      }
    }
  }

  // 2. Resolve shortcut activate/deactivate stacks per non-explicit participant
  const stacks = new Map(viewParticipants.map(p => [p.id, []]));
  let autoActCounter = 0;
  for (let k = 0; k < parsedMessages.length; k += 1) {
    const m = parsedMessages[k];
    // Phase A: activate pushes
    for (const pid of m.activate) {
      if (explicitParticipants.has(pid)) continue;
      const st = stacks.get(pid);
      autoActCounter += 1;
      const level = st.length;
      const tone = m.tone ?? partMap.get(pid).tone;
      st.push({
        id: `act-auto-${autoActCounter}`,
        participantId: pid,
        startStep: k,
        endStep: null,
        level,
        tone,
        startsFromCreateHeader: createStep.get(pid) === k,
      });
    }
    // Phase B: record current top stack level for step k
    for (const pid of [m.from, m.to]) {
      if (explicitParticipants.has(pid)) continue;
      const st = stacks.get(pid);
      if (st.length > 0) {
        stepActiveLevel[k].set(pid, st[st.length - 1].level);
      }
    }
    // Phase C: deactivate pops
    for (const pid of m.deactivate) {
      if (explicitParticipants.has(pid)) continue;
      const st = stacks.get(pid);
      if (st.length === 0) {
        throw new Error(`View "${view.id}" message "${m.id}": cannot deactivate "${pid}" when activation stack is empty`);
      }
      const frame = st.pop();
      frame.endStep = k;
      activations.push(frame);
    }
    // Auto-close any open frames if this step destroys a participant
    for (const [pid, st] of stacks) {
      if (st.length > 0 && lifeEndStep.get(pid) === k) {
        while (st.length > 0) {
          const frame = st.pop();
          frame.endStep = k;
          activations.push(frame);
        }
      }
    }
  }
  // Auto-close remaining open frames at lifeEndStep(p)
  for (const [pid, st] of stacks) {
    const cap = lifeEndStep.get(pid);
    while (st.length > 0) {
      const frame = st.pop();
      frame.endStep = cap;
      activations.push(frame);
    }
  }

  // Sort activations deterministically for canonical comparison & rendering
  activations.sort((a, b) => (a.participantId.localeCompare(b.participantId)) || (a.startStep - b.startStep) || (a.level - b.level));

  // Parse and validate fragments[]
  const seenFragIds = new Set();
  const parsedFragments = [];
  for (let fIdx = 0; fIdx < (view.fragments ?? []).length; fIdx += 1) {
    const rawF = view.fragments[fIdx];
    if (!rawF || typeof rawF !== 'object') {
      throw new Error(`View "${view.id}": fragments[${fIdx}] must be an object`);
    }
    if (typeof rawF.id !== 'string' || !rawF.id.trim()) {
      throw new Error(`View "${view.id}": fragments[${fIdx}] requires non-empty id`);
    }
    const fid = rawF.id.trim();
    if (seenFragIds.has(fid)) {
      throw new Error(`View "${view.id}": duplicate fragment id "${fid}"`);
    }
    seenFragIds.add(fid);
    if (!VALID_FRAG_KINDS.has(rawF.kind)) {
      throw new Error(`View "${view.id}" fragment "${fid}": invalid kind "${rawF.kind}"`);
    }
    if (!Array.isArray(rawF.operands) || rawF.operands.length === 0) {
      throw new Error(`View "${view.id}" fragment "${fid}": requires non-empty operands[]`);
    }
    if (!['alt', 'par'].includes(rawF.kind) && rawF.operands.length !== 1) {
      throw new Error(`View "${view.id}" fragment "${fid}" (kind="${rawF.kind}") must have exactly 1 operand`);
    }

    const normOperands = [];
    let prevOpMax = -1;
    const allMemberIds = [];
    for (let oIdx = 0; oIdx < rawF.operands.length; oIdx += 1) {
      const op = rawF.operands[oIdx];
      if (!op || typeof op !== 'object' || !Array.isArray(op.messageIds) || op.messageIds.length === 0) {
        throw new Error(`View "${view.id}" fragment "${fid}".operands[${oIdx}]: requires non-empty messageIds[]`);
      }
      const guard = typeof op.guard === 'string' ? op.guard.trim() : '';
      const steps = op.messageIds.map(mid => {
        if (typeof mid !== 'string' || !msgStepMap.has(mid)) {
          throw new Error(`View "${view.id}" fragment "${fid}".operands[${oIdx}]: unknown message id "${mid}"`);
        }
        return msgStepMap.get(mid);
      });
      for (let sIdx = 1; sIdx < steps.length; sIdx += 1) {
        if (steps[sIdx] !== steps[sIdx - 1] + 1) {
          throw new Error(`View "${view.id}" fragment "${fid}".operands[${oIdx}]: messageIds must cover contiguous ascending steps`);
        }
      }
      const opStart = steps[0];
      const opEnd = steps[steps.length - 1];
      if (oIdx > 0 && opStart !== prevOpMax + 1) {
        throw new Error(`View "${view.id}" fragment "${fid}": operands must be contiguous and ordered without gaps`);
      }
      prevOpMax = opEnd;
      normOperands.push({
        guard,
        messageIds: [...op.messageIds],
        startStep: opStart,
        endStep: opEnd,
      });
      allMemberIds.push(...op.messageIds);
    }

    const normCites = normalizeCitationList(rawF.citations, `Fragment ${fid}.citations`, citeOpts);
    const hasMeta = Boolean(
      (typeof rawF.summary === 'string' && rawF.summary.trim())
      || hasNonEmptyPopover(rawF.popover)
      || normCites.length > 0,
    );
    if (citationMode === 'v3-strict' && hasMeta && normCites.length === 0) {
      throw new Error(`View "${view.id}" fragment "${fid}": v3-strict requires at least 1 valid v3 citation for interactive fragment`);
    }
    const isInteractive = hasMeta;
    const itemId = isInteractive ? `frag:${fid}` : null;
    const sem = canonicalFragmentSemantics({
      ...rawF,
      id: fid,
      operands: normOperands,
      isInteractive,
    }, normCites);

    const prev = seenFragments.get(fid);
    if (!prev) {
      seenFragments.set(fid, sem);
      if (isInteractive) globalItems.set(itemId, { itemId, ...sem });
    } else {
      const diff = ['kind', 'operands', 'isInteractive', 'popover', 'citations'].filter(
        k => JSON.stringify(prev[k]) !== JSON.stringify(sem[k]),
      );
      if (diff.length > 0) {
        throw new Error(`View "${view.id}": shared fragment "${fid}" conflicts with earlier view on field(s): ${diff.join(', ')}`);
      }
    }
    if (isInteractive) expectedPanelItems.push(itemId);

    const startStep = normOperands[0].startStep;
    const endStep = normOperands[normOperands.length - 1].endStep;
    const relatedCols = [];
    const relatedPids = new Set();
    for (let st = startStep; st <= endStep; st += 1) {
      const m = parsedMessages[st];
      relatedCols.push(m.fromCol, m.toCol);
      relatedPids.add(m.from);
      relatedPids.add(m.to);
    }

    parsedFragments.push({
      ...sem,
      itemId,
      operands: normOperands,
      memberMsgIds: allMemberIds,
      startStep,
      endStep,
      minCol: Math.min(...relatedCols),
      maxCol: Math.max(...relatedCols),
      relatedParticipantIds: [...relatedPids],
      parentFragId: null,
      childFragIds: [],
      allDescendantIds: [],
      depth: 0,
    });
  }

  // Validate fragment nesting topology (strict proper subset of single operand or disjoint)
  const isStrictSubsetOfOperand = (inner, outer) => outer.operands.some(
    op => inner.startStep >= op.startStep && inner.endStep <= op.endStep
      && !(inner.startStep === op.startStep && inner.endStep === op.endStep),
  );
  for (let i = 0; i < parsedFragments.length; i += 1) {
    const a = parsedFragments[i];
    for (let j = i + 1; j < parsedFragments.length; j += 1) {
      const b = parsedFragments[j];
      const disjoint = a.endStep < b.startStep || b.endStep < a.startStep;
      if (disjoint) continue;
      const aInsideB = isStrictSubsetOfOperand(a, b);
      const bInsideA = isStrictSubsetOfOperand(b, a);
      if (!aInsideB && !bInsideA) {
        throw new Error(`View "${view.id}": fragments "${a.id}" [${a.startStep},${a.endStep}] and "${b.id}" [${b.startStep},${b.endStep}] cross illegally`);
      }
    }
  }
  // Build parent/child links (smallest strict container is parent)
  for (const child of parsedFragments) {
    let bestParent = null;
    for (const cand of parsedFragments) {
      if (cand === child) continue;
      if (!isStrictSubsetOfOperand(child, cand)) continue;
      if (!bestParent || (cand.endStep - cand.startStep) < (bestParent.endStep - bestParent.startStep)) {
        bestParent = cand;
      }
    }
    if (bestParent) {
      child.parentFragId = bestParent.id;
      bestParent.childFragIds.push(child.id);
    }
  }
  const fragById = new Map(parsedFragments.map(f => [f.id, f]));
  const computeFragDepth = f => {
    let d = 0;
    let cur = f;
    while (cur.parentFragId) {
      d += 1;
      cur = fragById.get(cur.parentFragId);
    }
    return d;
  };
  const collectDescendants = f => {
    const out = [];
    for (const cid of f.childFragIds) {
      out.push(cid, ...collectDescendants(fragById.get(cid)));
    }
    return out;
  };
  for (const f of parsedFragments) {
    f.depth = computeFragDepth(f);
    f.allDescendantIds = collectDescendants(f);
  }

  // --- Deterministic 3-Pass Auto-Layout Engine ---
  const P = viewParticipants.length;
  const maxDepthByPart = new Map(viewParticipants.map(p => [p.id, 0]));
  for (const act of activations) {
    const cur = maxDepthByPart.get(act.participantId) ?? 0;
    if (act.level + 1 > cur) maxDepthByPart.set(act.participantId, act.level + 1);
  }
  const actHalfW = 6;
  const leftExt = viewParticipants.map(() => actHalfW);
  const rightExt = viewParticipants.map(p => actHalfW + Math.max(0, (maxDepthByPart.get(p.id) ?? 0) - 1) * 6);

  const headerWidths = viewParticipants.map(p => {
    const tW = textDisplayUnits(p.title) * 7.6;
    const sW = p.subtitle ? textDisplayUnits(p.subtitle) * 6.1 : 0;
    return Math.max(132, Math.ceil(Math.max(tW, sW) + 32));
  });
  const headerH = 54;
  const mirrorWidths = viewParticipants.map(p => Math.max(106, Math.ceil(textDisplayUnits(p.title) * 6.2 + 24)));
  const mirrorH = 26;

  // Pass 1: Label/guard gap selection & minimum gap width demand
  const baseColGap = Math.max(140, Number(view.minColGap ?? 168));
  const stepGap = Math.max(12, Number(view.stepGap ?? 16));
  const reqGap = new Array(Math.max(0, P - 1)).fill(0);
  let rightCanvasPad = 24;
  const maxFragDepth = parsedFragments.length > 0 ? Math.max(...parsedFragments.map(f => f.depth + 1)) : 0;

  const msgLabelWidth = new Map();
  const msgTargetGap = new Map();
  for (const m of parsedMessages) {
    const lw = measureLabelWidth(m.displayLabel, m.seqLabel);
    msgLabelWidth.set(m.id, lw);
    if (m.kind === 'self') {
      const bulge = Math.max(34, SEQ_SELF_MIN_BULGE);
      const totalSelfRight = bulge + 8 + lw + 10;
      if (m.fromCol < P - 1) {
        reqGap[m.fromCol] = Math.max(reqGap[m.fromCol], totalSelfRight + 8);
      } else {
        rightCanvasPad = Math.max(rightCanvasPad, rightExt[P - 1] + totalSelfRight + 16);
      }
      msgTargetGap.set(m.id, m.fromCol);
    } else {
      const cMin = Math.min(m.fromCol, m.toCol);
      const cMax = Math.max(m.fromCol, m.toCol);
      let bestGap = cMin;
      let bestLoad = Infinity;
      for (let g = cMin; g < cMax; g += 1) {
        const load = reqGap[g];
        if (load < bestLoad) {
          bestLoad = load;
          bestGap = g;
        }
      }
      let extraReserve = 0;
      if (m.kind === 'create') {
        const targetSideReserve = headerWidths[m.toCol] / 2;
        if ((m.toCol === bestGap + 1) || (m.toCol === bestGap)) {
          extraReserve = targetSideReserve;
        }
      }
      reqGap[bestGap] = Math.max(reqGap[bestGap], lw + extraReserve + 8);
      msgTargetGap.set(m.id, bestGap);
    }
  }

  const guardTargetGap = new Map();
  const guardWidthMap = new Map();
  for (const f of parsedFragments) {
    for (let oIdx = 0; oIdx < f.operands.length; oIdx += 1) {
      const op = f.operands[oIdx];
      if (!op.guard) continue;
      const gTxt = op.guard.startsWith('[') ? op.guard : `[${op.guard}]`;
      const gw = measureGuardWidth(gTxt);
      const gKey = `${f.id}#${oIdx}`;
      guardWidthMap.set(gKey, { text: gTxt, width: gw });
      if (f.minCol < f.maxCol) {
        let bestGap = f.minCol;
        let bestLoad = Infinity;
        for (let g = f.minCol; g < f.maxCol; g += 1) {
          if (reqGap[g] < bestLoad) {
            bestLoad = reqGap[g];
            bestGap = g;
          }
        }
        reqGap[bestGap] = Math.max(reqGap[bestGap], gw + 8);
        guardTargetGap.set(gKey, bestGap);
      } else {
        const col = f.minCol;
        if (col < P - 1) {
          reqGap[col] = Math.max(reqGap[col], gw + 12);
          guardTargetGap.set(gKey, col);
        } else {
          rightCanvasPad = Math.max(rightCanvasPad, rightExt[P - 1] + gw + 28 + maxFragDepth * SEQ_FRAG_LAYOUT_PAD);
          guardTargetGap.set(gKey, col);
        }
      }
    }
  }

  // Pass 2: Fix column X coordinates
  const leftPad = Math.max(24, maxFragDepth * SEQ_FRAG_LAYOUT_PAD + 36);
  const colX = new Array(P);
  colX[0] = Math.ceil(Math.max(headerWidths[0] / 2 + 24, leftPad + leftExt[0] + 18));
  const fragSideRoom = maxFragDepth * SEQ_FRAG_LAYOUT_PAD;
  for (let i = 0; i < P - 1; i += 1) {
    const minHeaderSep = headerWidths[i] / 2 + headerWidths[i + 1] / 2 + 24;
    const minGapSep = rightExt[i] + leftExt[i + 1] + reqGap[i] + 2 * SEQ_LAYOUT_TARGET_H_MARGIN + fragSideRoom;
    const gapDist = Math.ceil(Math.max(baseColGap, minHeaderSep, minGapSep));
    colX[i + 1] = colX[i] + gapDist;
  }
  const canvasW = Math.ceil(
    colX[P - 1] + Math.max(headerWidths[P - 1] / 2 + 28, rightCanvasPad + fragSideRoom + 24),
  );

  // Pass 3: Monotonic vertical stepping with inner-to-outer fragment bottom & cursorY advancement
  const headerTop = 18;
  let cursorY = headerTop + headerH + 26;

  const fragsOpeningAt = Array.from({ length: parsedMessages.length }, () => []);
  const fragsClosingAt = Array.from({ length: parsedMessages.length }, () => []);
  const opSwitchAt = Array.from({ length: parsedMessages.length }, () => []);
  for (const f of parsedFragments) {
    fragsOpeningAt[f.startStep].push(f);
    fragsClosingAt[f.endStep].push(f);
    for (let oIdx = 1; oIdx < f.operands.length; oIdx += 1) {
      opSwitchAt[f.operands[oIdx].startStep].push({ frag: f, opIdx: oIdx, op: f.operands[oIdx] });
    }
  }
  for (let k = 0; k < parsedMessages.length; k += 1) {
    fragsOpeningAt[k].sort((a, b) => a.depth - b.depth);
    opSwitchAt[k].sort((a, b) => a.frag.depth - b.frag.depth);
    fragsClosingAt[k].sort((a, b) => b.depth - a.depth);
  }

  const fragLayout = new Map(parsedFragments.map(f => [f.id, {
    id: f.id,
    kind: f.kind,
    itemId: f.itemId,
    isInteractive: f.isInteractive,
    depth: f.depth,
    tagW: measureTagWidth(f.kind),
    tagH: 22,
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    dividers: [],
  }]));
  const guardLayouts = [];
  const msgLayouts = [];
  const createdHeaderRects = new Map();

  for (let k = 0; k < parsedMessages.length; k += 1) {
    // 1. Operand switches first (outer -> inner) so enclosing dividers & guards precede any child fragment opening at step k
    for (const sw of opSwitchAt[k]) {
      const fl = fragLayout.get(sw.frag.id);
      const divY = cursorY + 4;
      fl.dividers.push({ y: divY, operandIdx: sw.opIdx });
      cursorY = divY + 8;
      const gKey = `${sw.frag.id}#${sw.opIdx}`;
      const gMeta = guardWidthMap.get(gKey);
      if (gMeta) {
        const gIdx = guardTargetGap.get(gKey);
        const gx = gIdx < P - 1
          ? Math.round((colX[gIdx] + rightExt[gIdx] + colX[gIdx + 1] - leftExt[gIdx + 1]) / 2 - gMeta.width / 2)
          : Math.round(colX[P - 1] + rightExt[P - 1] + 16);
        guardLayouts.push({
          id: gKey,
          fragId: sw.frag.id,
          operandIdx: sw.opIdx,
          text: gMeta.text,
          rect: { x: gx, y: cursorY, w: gMeta.width, h: 19 },
          rx: 6,
        });
        cursorY += 19 + 8;
      } else {
        cursorY += 4;
      }
    }

    // 2. Open fragments starting at step k (outer -> inner)
    for (const f of fragsOpeningAt[k]) {
      const fl = fragLayout.get(f.id);
      fl.top = cursorY;
      const gKey = `${f.id}#0`;
      const gMeta = guardWidthMap.get(gKey);
      let nextCursor = fl.top + fl.tagH + 8;
      if (gMeta) {
        const gIdx = guardTargetGap.get(gKey);
        const gx = gIdx < P - 1
          ? Math.round((colX[gIdx] + rightExt[gIdx] + colX[gIdx + 1] - leftExt[gIdx + 1]) / 2 - gMeta.width / 2)
          : Math.round(colX[P - 1] + rightExt[P - 1] + 16);
        const estimatedFragLeft = colX[f.minCol] - leftExt[f.minCol] - (maxFragDepth - f.depth) * SEQ_FRAG_LAYOUT_PAD - 8;
        const gy = gx >= estimatedFragLeft + fl.tagW + 8 ? fl.top + 6 : fl.top + fl.tagH + 6;
        guardLayouts.push({
          id: gKey,
          fragId: f.id,
          operandIdx: 0,
          text: gMeta.text,
          rect: { x: gx, y: gy, w: gMeta.width, h: 19 },
          rx: 6,
        });
        nextCursor = Math.max(nextCursor, gy + 19 + 8);
      }
      cursorY = nextCursor;
    }

    // 3. Place message m at step k
    const m = parsedMessages[k];
    const lw = msgLabelWidth.get(m.id);
    const lh = 22;
    let yk;
    let endY;
    let labelRect;
    let stepBottom;

    if (m.kind === 'create') {
      const targetHTop = Math.max(cursorY + 4, cursorY + 30 - headerH / 2);
      yk = Math.round(targetHTop + headerH / 2);
      endY = yk;
      const labelTop = yk - 8 - lh;
      const gIdx = msgTargetGap.get(m.id);
      const minBound = colX[gIdx] + rightExt[gIdx] + SEQ_LAYOUT_TARGET_H_MARGIN;
      const maxBound = colX[gIdx + 1] - leftExt[gIdx + 1] - SEQ_LAYOUT_TARGET_H_MARGIN;
      const toHeaderReserve = (m.toCol === gIdx + 1)
        ? (colX[m.toCol] - headerWidths[m.toCol] / 2 - SEQ_LAYOUT_TARGET_H_MARGIN)
        : (m.toCol === gIdx ? (colX[m.toCol] + headerWidths[m.toCol] / 2 + SEQ_LAYOUT_TARGET_H_MARGIN) : null);
      const effMin = m.toCol === gIdx && toHeaderReserve !== null ? Math.max(minBound, toHeaderReserve) : minBound;
      const effMax = m.toCol === gIdx + 1 && toHeaderReserve !== null ? Math.min(maxBound, toHeaderReserve) : maxBound;
      const lx = Math.round((effMin + effMax) / 2 - lw / 2);
      labelRect = { x: lx, y: labelTop, w: lw, h: lh };
      createdHeaderRects.set(m.to, {
        x: Math.round(colX[m.toCol] - headerWidths[m.toCol] / 2),
        y: targetHTop,
        w: headerWidths[m.toCol],
        h: headerH,
      });
      const actOnCreateEndsSameStep = activations.some(a => a.participantId === m.to && a.startStep === k && a.endStep === k);
      stepBottom = targetHTop + headerH + (actOnCreateEndsSameStep ? 22 : 8);
    } else if (m.kind === 'self') {
      yk = cursorY + 8;
      const span = Math.max(34, SEQ_SELF_MIN_SPAN);
      endY = yk + span;
      const fromLvl = stepActiveLevel[k].get(m.from);
      const fromRight = fromLvl !== undefined ? colX[m.fromCol] + 6 + fromLvl * 6 : colX[m.fromCol];
      const bulgeX = fromRight + Math.max(34, SEQ_SELF_MIN_BULGE);
      const lx = bulgeX + 8;
      const ly = Math.round((yk + endY) / 2 - lh / 2);
      labelRect = { x: lx, y: ly, w: lw, h: lh };
      stepBottom = Math.max(endY + 8, ly + lh + 6);
    } else {
      const labelTop = cursorY;
      yk = labelTop + lh + 8;
      endY = yk;
      const gIdx = msgTargetGap.get(m.id);
      const minBound = colX[gIdx] + rightExt[gIdx] + SEQ_LAYOUT_TARGET_H_MARGIN;
      const maxBound = colX[gIdx + 1] - leftExt[gIdx + 1] - SEQ_LAYOUT_TARGET_H_MARGIN;
      const lx = Math.round((minBound + maxBound) / 2 - lw / 2);
      labelRect = { x: lx, y: labelTop, w: lw, h: lh };
      stepBottom = m.kind === 'destroy' ? yk + 24 : yk + 8;
    }

    msgLayouts.push({
      ...m,
      yk,
      endY,
      labelRect,
      stepBottom,
    });
    cursorY = stepBottom;

    // 4. Close fragments ending at step k (inner -> outer) and advance cursorY past outermost closed bottom
    if (fragsClosingAt[k].length > 0) {
      let maxClosedBottom = cursorY;
      for (const f of fragsClosingAt[k]) {
        const fl = fragLayout.get(f.id);
        let minX = Infinity;
        let maxX = -Infinity;
        let maxMemberBottom = -Infinity;

        for (const mid of f.memberMsgIds) {
          const ml = msgLayouts.find(x => x.id === mid);
          if (!ml) continue;
          maxMemberBottom = Math.max(maxMemberBottom, ml.stepBottom - 4);
          minX = Math.min(minX, colX[ml.fromCol], colX[ml.toCol]);
          maxX = Math.max(maxX, colX[ml.fromCol], colX[ml.toCol]);
          if (ml.kind === 'self') {
            const fromLvl = stepActiveLevel[ml.step].get(ml.from);
            const fromRight = fromLvl !== undefined ? colX[ml.fromCol] + 6 + fromLvl * 6 : colX[ml.fromCol];
            maxX = Math.max(maxX, fromRight + Math.max(34, SEQ_SELF_MIN_BULGE));
          }
          if (ml.labelRect) {
            minX = Math.min(minX, ml.labelRect.x);
            maxX = Math.max(maxX, ml.labelRect.x + ml.labelRect.w);
          }
        }
        for (const gl of guardLayouts) {
          if (gl.fragId === f.id) {
            minX = Math.min(minX, gl.rect.x);
            maxX = Math.max(maxX, gl.rect.x + gl.rect.w);
          }
        }
        // Horizontal-only envelope for activations belonging to fragment participants during fragment steps
        const relSet = new Set(f.relatedParticipantIds);
        for (const act of activations) {
          if (!relSet.has(act.participantId)) continue;
          if (act.endStep < f.startStep || act.startStep > f.endStep) continue;
          const pIdx = partIndex.get(act.participantId);
          const ax = colX[pIdx] - actHalfW + act.level * 6;
          minX = Math.min(minX, ax);
          maxX = Math.max(maxX, ax + 12);
        }
        for (const cid of f.childFragIds) {
          const cfl = fragLayout.get(cid);
          minX = Math.min(minX, cfl.left);
          maxX = Math.max(maxX, cfl.right);
          maxMemberBottom = Math.max(maxMemberBottom, cfl.bottom);
        }
        fl.left = Math.round(minX - SEQ_FRAG_LAYOUT_PAD);
        fl.right = Math.round(Math.max(maxX + SEQ_FRAG_LAYOUT_PAD, fl.left + fl.tagW + 24));
        fl.bottom = Math.round(maxMemberBottom + SEQ_FRAG_LAYOUT_PAD);
        maxClosedBottom = Math.max(maxClosedBottom, fl.bottom);
      }
      cursorY = maxClosedBottom + stepGap;
    }
  }

  // Finalize participant headers, lifelines, mirrors, activations, and message endpoints
  const commonLifelineBottom = Math.round(cursorY + 14);
  const participantLayouts = viewParticipants.map((p, i) => {
    const cr = createdHeaderRects.get(p.id);
    const x = cr ? cr.x : Math.round(colX[i] - headerWidths[i] / 2);
    const y = cr ? cr.y : headerTop;
    const w = cr ? cr.w : headerWidths[i];
    const h = cr ? cr.h : headerH;
    const llTop = y + h;
    const dStep = destroyStep.get(p.id);
    const hasDestroy = dStep !== undefined;
    const llBottom = hasDestroy ? msgLayouts[dStep].yk + 12 : commonLifelineBottom;
    const destroyMark = hasDestroy ? { x: colX[i], y: llBottom } : null;
    const mirror = (!hasDestroy && p.showBottomMirror)
      ? {
          participantId: p.id,
          title: p.title,
          x: Math.round(colX[i] - mirrorWidths[i] / 2),
          y: llBottom,
          w: mirrorWidths[i],
          h: mirrorH,
          centerX: colX[i],
        }
      : null;
    return {
      ...p,
      x,
      y,
      w,
      h,
      centerX: colX[i],
      isCreated: Boolean(cr),
      createStep: createStep.get(p.id) ?? null,
      lifeline: { participantId: p.id, x: colX[i], y1: llTop, y2: llBottom, hasDestroy, destroyMark },
      mirror,
    };
  });
  const partLayoutById = new Map(participantLayouts.map(p => [p.id, p]));

  const activationLayouts = activations.map(act => {
    const pl = partLayoutById.get(act.participantId);
    const aw = 12;
    const ax = pl.centerX - actHalfW + act.level * 6;
    const startMl = msgLayouts[act.startStep];
    const endMl = msgLayouts[act.endStep];
    const top = act.startsFromCreateHeader
      ? pl.y + pl.h
      : startMl.yk - 8;
    let bottom = endMl.kind === 'self' ? endMl.endY + 6 : endMl.yk + 8;
    if (act.startsFromCreateHeader) {
      bottom = Math.max(top + 14, bottom);
    }
    if (pl.lifeline.hasDestroy && act.endStep === destroyStep.get(act.participantId)) {
      bottom = Math.min(bottom, pl.lifeline.y2 - 2);
    }
    return {
      ...act,
      x: ax,
      y: top,
      w: aw,
      h: Math.max(12, bottom - top),
    };
  });

  // Resolve exact message start/end points + marker arrowTips
  const finalMessages = msgLayouts.map(ml => {
    const fromPl = partLayoutById.get(ml.from);
    const toPl = partLayoutById.get(ml.to);
    const sw = ml.certainty === 'unverified' ? 1.5 : 1.75;
    const hasArrow = ml.certainty !== 'unverified';
    const isDashed = ml.kind === 'async' || ml.kind === 'reply';

    const findActiveBar = (pid, step) => {
      const lvl = stepActiveLevel[step].get(pid);
      if (lvl === undefined) return null;
      return activationLayouts.find(a => a.participantId === pid && a.level === lvl && a.startStep <= step && a.endStep >= step) ?? null;
    };

    const fromBar = findActiveBar(ml.from, ml.step);
    const toBar = findActiveBar(ml.to, ml.step);

    let pts;
    let expectedStartRange;
    let expectedEndRange;
    let rightNeighborEdgeX = null;

    if (ml.kind === 'self') {
      const sx = fromBar ? fromBar.x + fromBar.w : fromPl.centerX;
      const ex = sx;
      const bulgeX = sx + Math.max(34, SEQ_SELF_MIN_BULGE);
      pts = [[sx, ml.yk], [bulgeX, ml.yk], [bulgeX, ml.endY], [ex, ml.endY]];
      expectedStartRange = fromBar
        ? { x: fromBar.x + fromBar.w, yMin: fromBar.y, yMax: fromBar.y + fromBar.h }
        : { x: fromPl.centerX, yMin: fromPl.lifeline.y1, yMax: fromPl.lifeline.y2 };
      expectedEndRange = expectedStartRange;
      if (ml.fromCol < P - 1) {
        const rightPl = participantLayouts[ml.fromCol + 1];
        rightNeighborEdgeX = rightPl.centerX - leftExt[ml.fromCol + 1];
      }
    } else {
      const goingRight = ml.toCol > ml.fromCol;
      const sx = fromBar
        ? (goingRight ? fromBar.x + fromBar.w : fromBar.x)
        : fromPl.centerX;
      expectedStartRange = fromBar
        ? { x: sx, yMin: fromBar.y, yMax: fromBar.y + fromBar.h }
        : { x: fromPl.centerX, yMin: fromPl.lifeline.y1, yMax: fromPl.lifeline.y2 };

      let ex;
      if (ml.kind === 'create') {
        ex = goingRight ? toPl.x : toPl.x + toPl.w;
        expectedEndRange = {
          isHeaderTarget: true,
          side: goingRight ? 'left' : 'right',
          headerRect: { x: toPl.x, y: toPl.y, w: toPl.w, h: toPl.h },
        };
      } else {
        ex = toBar
          ? (goingRight ? toBar.x : toBar.x + toBar.w)
          : toPl.centerX;
        expectedEndRange = toBar
          ? { x: ex, yMin: toBar.y, yMax: toBar.y + toBar.h }
          : { x: toPl.centerX, yMin: toPl.lifeline.y1, yMax: toPl.lifeline.y2 };
      }
      pts = [[sx, ml.yk], [ex, ml.yk]];
    }

    const pLast = pts[pts.length - 1];
    const pPrev = pts[pts.length - 2];
    const tangent = [pLast[0] - pPrev[0], pLast[1] - pPrev[1]];
    const markerMeta = isDashed ? DEFAULT_OPEN_MARKER_META : DEFAULT_SOLID_MARKER_META;
    const arrowTip = hasArrow ? computeMarkerArrowTip(pLast, tangent, markerMeta, sw) : null;
    const arrowEnvelope = hasArrow ? computeMarkerArrowEnvelope(pLast, tangent, markerMeta, sw) : null;

    return {
      ...ml,
      pts,
      strokeWidth: sw,
      hasArrow,
      isDashed,
      arrowTip,
      arrowEnvelope,
      expectedStartRange,
      expectedEndRange,
      rightNeighborEdgeX,
    };
  });

  const hasAnyMirror = participantLayouts.some(p => p.mirror !== null);
  const canvasH = Math.ceil(commonLifelineBottom + (hasAnyMirror ? mirrorH + 22 : 20));
  const viewBox = { x: 0, y: 0, w: canvasW, h: canvasH };

  // Check fragment top-left tag clearance vs guard[0] (adjust if tight) and normalize final fragment rects
  const finalFragments = [...fragLayout.values()].map(fl => {
    const f = parsedFragments.find(x => x.id === fl.id);
    const rect = { x: fl.left, y: fl.top, w: fl.right - fl.left, h: fl.bottom - fl.top };
    const tagRect = { x: fl.left, y: fl.top, w: fl.tagW, h: fl.tagH };
    const dividers = fl.dividers.map(d => ({ ...d, x1: fl.left, x2: fl.right }));
    return {
      ...f,
      rect,
      tagRect,
      dividers,
    };
  });

  const geomInput = {
    viewBox,
    participants: participantLayouts.map(p => ({ id: p.id, x: p.x, y: p.y, w: p.w, h: p.h, centerX: p.centerX })),
    mirrors: participantLayouts.map(p => p.mirror).filter(Boolean),
    lifelines: participantLayouts.map(p => p.lifeline),
    activations: activationLayouts.map(a => ({
      id: a.id,
      participantId: a.participantId,
      x: a.x,
      y: a.y,
      w: a.w,
      h: a.h,
      level: a.level,
      startStep: a.startStep,
      endStep: a.endStep,
    })),
    messages: finalMessages.map(m => ({
      id: m.id,
      step: m.step,
      from: m.from,
      to: m.to,
      kind: m.kind,
      certainty: m.certainty,
      pts: m.pts,
      strokeWidth: m.strokeWidth,
      hasArrow: m.hasArrow,
      arrowTip: m.arrowTip,
      arrowEnvelope: m.arrowEnvelope,
      expectedStartRange: m.expectedStartRange,
      expectedEndRange: m.expectedEndRange,
      rightNeighborEdgeX: m.rightNeighborEdgeX,
    })),
    labels: finalMessages.map(m => ({
      id: m.id,
      msgId: m.id,
      step: m.step,
      text: m.displayLabel,
      rect: m.labelRect,
      rx: 8,
    })),
    guards: guardLayouts,
    fragments: finalFragments.map(f => ({
      id: f.id,
      kind: f.kind,
      rect: f.rect,
      tagRect: f.tagRect,
      dividers: f.dividers,
      memberMsgIds: f.memberMsgIds,
      childFragIds: f.childFragIds,
      allDescendantIds: f.allDescendantIds,
      relatedParticipantIds: f.relatedParticipantIds,
    })),
  };

  const geomViolations = checkSequenceLayoutGeometry(view.id, geomInput);
  if (geomViolations.length > 0) {
    throw new Error(`View "${view.id}" geometry violation(s): ${geomViolations.map(v => `[${v.check}] ${v.detail}`).join('; ')}`);
  }

  // Also check canvas bounds at render time
  const checkBound = (lbl, r) => {
    if (r.x < -1 || r.y < -1 || r.x + r.w > canvasW + 1 || r.y + r.h > canvasH + 1) {
      throw new Error(`View "${view.id}" geometry violation(s): [canvas-bounds] ${lbl} outside [0,0,${canvasW},${canvasH}]`);
    }
  };
  for (const p of participantLayouts) checkBound(`participant "${p.id}"`, p);
  for (const f of finalFragments) checkBound(`fragment "${f.id}"`, f.rect);
  for (const l of geomInput.labels) checkBound(`label "${l.text}"`, l.rect);

  const canonicalSnapshot = isResponsive ? {
    participants: viewParticipants.map(p => ({
      id: p.id, kind: p.kind, title: p.title, code: p.code, role: p.role, summary: p.summary, tone: p.tone, popover: p.popover, citations: p.citations,
    })),
    messages: parsedMessages.map(m => ({
      id: m.id, from: m.from, to: m.to, kind: m.kind, certainty: m.certainty, seqLabel: m.seqLabel, guard: m.guard, label: m.rawLabel, note: m.note, summary: m.summary, tone: m.tone, activate: m.activate, deactivate: m.deactivate, isInteractive: m.isInteractive, popover: m.popover, citations: m.citations,
    })),
    activations: activations.map(a => ({
      participantId: a.participantId, startStep: a.startStep, endStep: a.endStep, level: a.level, tone: a.tone,
    })),
    fragments: parsedFragments.map(f => ({
      id: f.id, kind: f.kind, operands: f.operands, isInteractive: f.isInteractive, popover: f.popover, citations: f.citations,
    })),
  } : null;

  return {
    view,
    viewBox,
    participants: participantLayouts,
    activations: activationLayouts,
    messages: finalMessages,
    guards: guardLayouts,
    fragments: finalFragments,
    expectedPanelItems,
    canonicalSnapshot,
    geomInput,
  };
}

function validateSequenceSpec(spec, opts = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Spec must be a JSON object');
  }
  if (!spec.diagramId || typeof spec.diagramId !== 'string' || !spec.diagramId.trim()) {
    throw new Error('Spec requires non-empty string diagramId');
  }
  if (!spec.title || typeof spec.title !== 'string' || !spec.title.trim()) {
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
    for (const v of spec.views) {
      if (!v || typeof v !== 'object') throw new Error('Each view must be an object');
      if (!Number.isInteger(v.minWidth) || v.minWidth < 0) {
        throw new Error(`View "${v.id ?? ''}": responsive layoutMode requires non-negative integer minWidth`);
      }
      if (seenBreakpoints.has(v.minWidth)) throw new Error(`Duplicate responsive minWidth ${v.minWidth}`);
      seenBreakpoints.add(v.minWidth);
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
  const sharedState = {
    citationMode,
    isResponsive,
    citeOpts,
    globalItems: new Map(),
    seenParticipants: new Map(),
    seenMessages: new Map(),
    seenFragments: new Map(),
  };

  const seenViewIds = new Set();
  const renderedViews = [];
  let baselineSnapshot = null;
  let baselineViewId = null;

  for (let i = 0; i < orderedViews.length; i += 1) {
    const view = orderedViews[i];
    if (!view || typeof view !== 'object') throw new Error('Each view must be an object');
    if (!view.id || (!isResponsive && !view.tabLabel)) {
      throw new Error(isResponsive ? 'Each responsive view requires id' : 'Each view requires id and tabLabel');
    }
    if (seenViewIds.has(view.id)) throw new Error(`Duplicate view id "${view.id}"`);
    seenViewIds.add(view.id);

    const layout = validateAndLayoutView(view, i, { ...opts, compactMonochrome: Boolean(spec.compactMonochrome) }, sharedState);
    if (isResponsive) {
      if (!baselineSnapshot) {
        baselineSnapshot = layout.canonicalSnapshot;
        baselineViewId = view.id;
      } else {
        for (const key of ['participants', 'messages', 'activations', 'fragments']) {
          if (JSON.stringify(baselineSnapshot[key]) !== JSON.stringify(layout.canonicalSnapshot[key])) {
            throw new Error(
              `Responsive layoutMode requires identical ${key} semantics across variants ("${view.id}" vs "${baselineViewId}")`,
            );
          }
        }
      }
    }
    renderedViews.push(layout);
  }

  const indexItems = [...sharedState.globalItems.values()];
  return { citationMode, layoutMode, orderedViews: renderedViews, indexItems };
}

function computeViewMinReadableWidth(viewBox) {
  const minFontU = 10.5;
  const minTitleU = 12.5;
  const minScale = Math.min(1, Math.max(7.8 / minFontU, 9.2 / minTitleU));
  return Math.ceil(viewBox.w * minScale);
}

function renderParticipantHeader(p, viewKey) {
  const kindBadge = KIND_BADGE_TEXT[p.kind] ?? 'SVC';
  const aria = `${p.title}${p.subtitle ? ' · ' + p.subtitle : ''}`;
  const clipId = `clip-${viewKey}-p-${safeId(p.id)}`;
  return [
    `<g class="node part-node node-${p.tone}" data-item-id="${esc(p.itemId)}" data-participant-id="${esc(p.id)}" data-participant-kind="${esc(p.kind)}" data-geom-x="${p.x}" data-geom-y="${p.y}" data-geom-w="${p.w}" data-geom-h="${p.h}" role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${esc(aria)}">`,
    `  <defs><clipPath id="${clipId}"><rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" ry="10"/></clipPath></defs>`,
    `  <rect class="part-focus-ring" x="${p.x - 3.5}" y="${p.y - 3.5}" width="${p.w + 7}" height="${p.h + 7}" rx="13" ry="13"/>`,
    `  <rect class="part-bg" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" ry="10" filter="url(#card-shadow-${viewKey})"/>`,
    `  <rect class="part-bar" x="${p.x}" y="${p.y}" width="${p.w}" height="4" clip-path="url(#${clipId})"/>`,
    `  <rect class="part-kind-pill" x="${p.x + p.w - 44}" y="${p.y + 8}" width="36" height="14" rx="7"/><text class="part-kind-txt" x="${p.x + p.w - 26}" y="${p.y + 18}" text-anchor="middle">${esc(kindBadge)}</text>`,
    `  <text class="part-title" x="${p.centerX}" y="${p.y + 30}" text-anchor="middle">${esc(p.title)}</text>`,
    p.subtitle ? `  <text class="part-sub" x="${p.centerX}" y="${p.y + 45}" text-anchor="middle">${esc(p.subtitle)}</text>` : '',
    `</g>`,
  ].filter(Boolean).join('\n');
}

function renderParticipantMirror(mir) {
  return [
    `<g class="part-mirror" data-participant-id="${esc(mir.participantId)}">`,
    `  <rect class="mirror-bg" x="${mir.x}" y="${mir.y}" width="${mir.w}" height="${mir.h}" rx="7" ry="7"/>`,
    `  <text class="mirror-title" x="${mir.centerX}" y="${mir.y + 17}" text-anchor="middle">${esc(mir.title)}</text>`,
    `</g>`,
  ].join('\n');
}

function renderLifeline(ll) {
  const destroyEl = ll.hasDestroy && ll.destroyMark
    ? `  <path class="destroy-mark" d="M ${ll.destroyMark.x - 6} ${ll.destroyMark.y - 6} L ${ll.destroyMark.x + 6} ${ll.destroyMark.y + 6} M ${ll.destroyMark.x + 6} ${ll.destroyMark.y - 6} L ${ll.destroyMark.x - 6} ${ll.destroyMark.y + 6}"/>`
    : '';
  return [
    `<g class="lifeline-group" data-participant-id="${esc(ll.participantId)}">`,
    `  <line class="lifeline" data-participant-id="${esc(ll.participantId)}" x1="${ll.x}" y1="${ll.y1}" x2="${ll.x}" y2="${ll.y2}"/>`,
    destroyEl,
    `</g>`,
  ].filter(Boolean).join('\n');
}

function renderActivation(act) {
  const lvlClass = act.level > 0 ? ' act-nested' : '';
  return `<rect class="activation act-${act.tone}${lvlClass}" data-activation-id="${esc(act.id)}" data-participant-id="${esc(act.participantId)}" data-level="${act.level}" data-start-step="${act.startStep}" data-end-step="${act.endStep}" x="${act.x}" y="${act.y}" width="${act.w}" height="${act.h}" rx="3.5" ry="3.5"/>`;
}

function renderFragmentTag(f) {
  const { x, y } = f.rect;
  const tw = f.tagRect.w;
  const th = f.tagRect.h;
  const cut = 8;
  const pentagonD = `M ${x} ${y} H ${x + tw} V ${y + th - cut} L ${x + tw - cut} ${y + th} H ${x} Z`;
  if (f.isInteractive && f.itemId) {
    return [
      `<g class="frag-tag-trigger" data-item-id="${esc(f.itemId)}" data-frag-id="${esc(f.id)}" role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${esc(`${f.kind} 组合片段（${f.id}）`)}">`,
      `  <rect class="frag-tag-focus" x="${x - 3}" y="${y - 3}" width="${tw + 6}" height="${th + 6}" rx="6"/>`,
      `  <path class="frag-tag-bg" d="${pentagonD}"/>`,
      `  <text class="frag-tag-txt" x="${x + tw / 2 - 2}" y="${y + 15}" text-anchor="middle">${esc(f.kind)}</text>`,
      `</g>`,
    ].join('\n');
  }
  return [
    `<g class="frag-tag-static" data-frag-id="${esc(f.id)}">`,
    `  <path class="frag-tag-bg" d="${pentagonD}"/>`,
    `  <text class="frag-tag-txt" x="${x + tw / 2 - 2}" y="${y + 15}" text-anchor="middle">${esc(f.kind)}</text>`,
    `</g>`,
  ].join('\n');
}

function renderFragment(f, guards) {
  const { x, y, w, h } = f.rect;
  const divsHtml = f.dividers.map(d =>
    `  <line class="frag-divider" data-operand-idx="${d.operandIdx}" x1="${d.x1}" y1="${d.y}" x2="${d.x2}" y2="${d.y}"/>`
  ).join('\n');
  const fragGuardsHtml = guards.filter(g => g.fragId === f.id).map(g => [
    `<g class="frag-guard-group" data-frag-id="${esc(f.id)}" data-operand-idx="${g.operandIdx}">`,
    `  <rect class="frag-guard-pill" x="${g.rect.x}" y="${g.rect.y}" width="${g.rect.w}" height="${g.rect.h}" rx="${g.rx}" ry="${g.rx}"/>`,
    `  <text class="frag-guard-txt" x="${g.rect.x + g.rect.w / 2}" y="${g.rect.y + 13}" text-anchor="middle">${esc(g.text)}</text>`,
    `</g>`,
  ].join('\n')).join('\n');

  return [
    `<g class="fragment-group" data-frag-id="${esc(f.id)}" data-frag-kind="${esc(f.kind)}" data-member-msgs="${esc(f.memberMsgIds.join(','))}">`,
    `  <rect class="frag-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10"/>`,
    divsHtml,
    fragGuardsHtml,
    `</g>`,
  ].filter(Boolean).join('\n');
}

function renderMessage(m, viewKey, idx) {
  const pathId = `sp-${viewKey}-m${idx}`;
  const d = m.pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'} ${px} ${py}`).join(' ');
  const isUnverified = m.certainty === 'unverified';
  const markerKind = m.isDashed ? 'open' : 'solid';
  const dur = Number(m.dur ?? (m.kind === 'self' ? 1.85 : 2.3)).toFixed(2);
  const begin = Number(m.delay ?? -((idx % 6) * 0.38 + 0.15)).toFixed(2);
  const commonAttrs = `data-path-id="${pathId}" data-msg-id="${esc(m.id)}" data-msg-kind="${esc(m.kind)}" data-from="${esc(m.from)}" data-to="${esc(m.to)}" data-certainty="${esc(m.certainty)}"`;

  const lineSvg = isUnverified
    ? [
        `<g class="msg-group msg-unverified" ${commonAttrs}>`,
        `  <path id="${pathId}" class="msg-line" data-path-id="${pathId}" d="${d}"/>`,
        `</g>`,
      ].join('\n')
    : [
        `<g class="msg-group msg-${m.kind} tone-${m.tone}" ${commonAttrs}>`,
        `  <path id="${pathId}" class="msg-line" data-path-id="${pathId}" d="${d}" marker-end="url(#arr-${viewKey}-${markerKind}-${m.tone})"/>`,
        `  <circle class="msg-particle" r="2.8"><animateMotion dur="${dur}s" begin="${begin}s" repeatCount="indefinite" calcMode="linear"><mpath href="#${pathId}"/></animateMotion></circle>`,
        `</g>`,
      ].join('\n');

  const { x, y, w, h } = m.labelRect;
  const seqUnits = textDisplayUnits(m.seqLabel);
  const badgeR = seqUnits > 1.6 ? Math.ceil(Math.max(8, seqUnits * 3.4 + 3)) : 8;
  const badgeCx = x + 6 + badgeR;
  const badgeCy = y + h / 2;
  const txtX = badgeCx + badgeR + 6;
  const txtY = y + 15;
  const unvCls = isUnverified ? ' is-unverified' : '';
  const innerLabel = [
    `  <rect class="msg-hit-cushion" x="${x}" y="${y}" width="${w}" height="${h}" rx="8" ry="8"/>`,
    `  <circle class="msg-seq-badge badge-${isUnverified ? 'unverified' : m.tone}" cx="${badgeCx}" cy="${badgeCy}" r="${badgeR}"/>`,
    `  <text class="msg-seq-num" x="${badgeCx}" y="${badgeCy + 3.5}" text-anchor="middle">${esc(m.seqLabel)}</text>`,
    `  <text class="msg-label-txt" x="${txtX}" y="${txtY}">${esc(m.displayLabel)}</text>`,
  ].join('\n');

  const labelSvg = m.isInteractive && m.itemId
    ? `<g class="msg-label-group msg-label-trigger${unvCls}" data-item-id="${esc(m.itemId)}" ${commonAttrs} role="button" tabindex="0" aria-expanded="false" aria-controls="node-popover" aria-label="${esc(`${m.seqLabel} · ${m.displayLabel}`)}">\n${innerLabel}\n</g>`
    : `<g class="msg-label-group${unvCls}" ${commonAttrs}>\n${innerLabel}\n</g>`;

  return { lineSvg, labelSvg };
}

function renderSourceArticle(item) {
  const pillsHtml = (item.popover.pills ?? [])
    .map(p => `<span class="idx-pill pill-${esc(p.tone ?? 'blue')}" data-tone="${esc(p.tone ?? 'blue')}">${esc(p.text)}</span>`)
    .join('');
  const citesHtml = item.citations.length > 0
    ? `  <div class="idx-cites">${item.citations.join(' ')}</div>`
    : '';
  const extraAttr = item.itemType === 'participant'
    ? ` data-participant-id="${esc(item.id)}" data-participant-kind="${esc(item.kind)}"`
    : (item.itemType === 'message' ? ` data-msg-id="${esc(item.id)}" data-certainty="${esc(item.certainty)}"` : ` data-frag-id="${esc(item.id)}"`);
  return [
    `<article class="idx-item" data-item-id="${esc(item.itemId)}"${extraAttr}>`,
    `  <h3 class="idx-title">${esc(item.popover.title)}</h3>`,
    `  <div class="idx-pills">${pillsHtml}</div>`,
    `  <p class="idx-desc">${esc(item.popover.body)}</p>`,
    citesHtml,
    `</article>`,
  ].filter(Boolean).join('\n');
}

export function renderSequenceDiagram(spec, opts = {}) {
  const { citationMode, layoutMode, orderedViews, indexItems } = validateSequenceSpec(spec, opts);
  const isResponsive = layoutMode === 'responsive';
  const defaultEntry = isResponsive ? orderedViews[orderedViews.length - 1] : orderedViews[0];
  const heroTitle = isResponsive ? spec.title : (defaultEntry.view.title ?? spec.title);
  const heroSubtitle = isResponsive ? (spec.subtitle ?? '') : (defaultEntry.view.subtitle ?? spec.subtitle ?? '');
  const defaultTheme = spec.defaultTheme === 'dark' ? 'dark' : 'light';
  const diagramId = spec.diagramId;

  const panelIds = allocateViewPanelIds(orderedViews.map(v => v.view));
  const itemLinksMap = new Map(indexItems.map(it => [it.itemId, buildLinksSummary(it.citeEntries)]));

  let hasAnyCite = false;
  let hasAnyLink = false;
  for (const item of indexItems) {
    if (item.citeEntries.length > 0) hasAnyLink = true;
    if (item.citeEntries.some(c => c.kind === 'cite')) hasAnyCite = true;
  }
  const indexSummaryLabel = (citationMode === 'v3-strict' || hasAnyCite)
    ? '参与者、消息与片段源码索引'
    : (hasAnyLink ? '参与者、消息与片段说明及参考链接索引（无 JS 降级可读）' : '参与者、消息与片段说明索引（无 JS 降级可读）');

  const tabsHtml = (!isResponsive && orderedViews.length > 1)
    ? `<div class="tabs js-only" role="tablist" aria-label="时序视角切换">${orderedViews.map((entry, i) =>
        `<button type="button" class="tab-btn${i === 0 ? ' is-selected' : ''}" role="tab" id="tab-v${i}" aria-selected="${i === 0 ? 'true' : 'false'}" aria-controls="${panelIds[i]}" data-view-target="${esc(entry.view.id)}" data-view-title="${esc(entry.view.title ?? spec.title)}" data-view-subtitle="${esc(entry.view.subtitle ?? spec.subtitle ?? '')}">${esc(entry.view.tabLabel)}</button>`
      ).join('')}</div>`
    : '';

  const panelReadableMeta = [];
  const metaPanels = [];
  const panelsHtml = orderedViews.map((entry, idx) => {
    const { view, viewBox, participants, activations, messages, guards, fragments, expectedPanelItems } = entry;
    const vk = `v${idx}`;
    const panelId = panelIds[idx];
    const minReadableWidth = computeViewMinReadableWidth(viewBox);
    panelReadableMeta.push({ panelId, minReadableWidth });
    metaPanels.push({
      panelId,
      viewId: view.id,
      expectedItems: expectedPanelItems,
      expectedLinks: Object.fromEntries(expectedPanelItems.map(id => [id, itemLinksMap.get(id) ?? []])),
      expectedMessages: messages.length,
      expectedFragments: fragments.length,
      participants: participants.map(p => ({ id: p.id, centerX: p.centerX, y: p.y, h: p.h, isCreated: p.isCreated, createStep: p.createStep, hasDestroy: p.lifeline.hasDestroy, llY1: p.lifeline.y1, llY2: p.lifeline.y2 })),
      activations: activations.map(a => ({ id: a.id, participantId: a.participantId, x: a.x, y: a.y, w: a.w, h: a.h, level: a.level, startStep: a.startStep, endStep: a.endStep })),
      messages: messages.map(m => ({
        id: m.id, step: m.step, from: m.from, to: m.to, kind: m.kind, certainty: m.certainty,
        expectedStartRange: m.expectedStartRange, expectedEndRange: m.expectedEndRange, rightNeighborEdgeX: m.rightNeighborEdgeX,
      })),
      fragments: fragments.map(f => ({
        id: f.id, kind: f.kind, memberMsgIds: f.memberMsgIds, childFragIds: f.childFragIds, allDescendantIds: f.allDescendantIds, relatedParticipantIds: f.relatedParticipantIds,
      })),
    });

    const solidMarkers = [...VALID_TONES].map(tone =>
      `<marker id="arr-${vk}-solid-${tone}" viewBox="0 0 10 10" refX="${DEFAULT_SOLID_MARKER_META.refX}" refY="${DEFAULT_SOLID_MARKER_META.refY}" markerWidth="${DEFAULT_SOLID_MARKER_META.markerWidth}" markerHeight="${DEFAULT_SOLID_MARKER_META.markerHeight}" orient="auto-start-reverse"><path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-solid-${tone}"/></marker>`
    ).join('\n      ');
    const openMarkers = [...VALID_TONES].map(tone =>
      `<marker id="arr-${vk}-open-${tone}" viewBox="0 0 10 10" refX="${DEFAULT_OPEN_MARKER_META.refX}" refY="${DEFAULT_OPEN_MARKER_META.refY}" markerWidth="${DEFAULT_OPEN_MARKER_META.markerWidth}" markerHeight="${DEFAULT_OPEN_MARKER_META.markerHeight}" orient="auto-start-reverse"><path d="M 1.5 1.8 L 8.5 5 L 1.5 8.2" fill="none" class="marker-open-${tone}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    ).join('\n      ');

    const lifelinesMarkup = participants.map(p => renderLifeline(p.lifeline)).join('\n');
    const fragmentsMarkup = fragments.map(f => renderFragment(f, guards)).join('\n');
    const fragTagsMarkup = fragments.map(renderFragmentTag).join('\n');
    const activationsMarkup = activations.map(renderActivation).join('\n');
    const headersMarkup = participants.map(p => renderParticipantHeader(p, vk)).join('\n');
    const mirrorsMarkup = participants.map(p => p.mirror).filter(Boolean).map(renderParticipantMirror).join('\n');
    const renderedMsgs = messages.map((m, mi) => renderMessage(m, vk, mi));
    const linesMarkup = renderedMsgs.map(r => r.lineSvg).join('\n');
    const labelsMarkup = renderedMsgs.map(r => r.labelSvg).join('\n');

    const isInitialActive = isResponsive ? idx === orderedViews.length - 1 : idx === 0;
    const nextMinW = isResponsive && idx < orderedViews.length - 1 ? orderedViews[idx + 1].view.minWidth : null;
    const panelAttrs = isResponsive
      ? `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" data-layout-min-width="${view.minWidth}"${nextMinW !== null ? ` data-layout-next-min-width="${nextMinW}"` : ''}`
      : `class="view-panel${isInitialActive ? ' is-active' : ''}" id="${panelId}" data-view-panel="${esc(view.id)}" role="tabpanel"${orderedViews.length > 1 ? ` aria-labelledby="tab-${vk}"` : ''}`;

    return [
      `<section ${panelAttrs}>`,
      (!isResponsive && orderedViews.length > 1) ? `  <h2 class="nojs-view-title">${esc(view.title ?? view.tabLabel)}</h2>` : '',
      `  <p class="stage-scroll-hint">时序画布较宽，可左右滑动查看完整交互链路 ↔</p>`,
      `  <div class="svg-stage">`,
      `    <svg class="arch-svg" viewBox="0 0 ${viewBox.w} ${viewBox.h}" data-view-id="${esc(view.id)}" data-expected-messages="${messages.length}" data-min-readable-width="${minReadableWidth}" style="--svg-min-w: ${minReadableWidth}px" role="img" aria-label="${esc(view.title ?? spec.title)}">`,
      `      <defs>`,
      `        <filter id="card-shadow-${vk}" x="-8%" y="-12%" width="116%" height="132%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#0f172a" flood-opacity="0.06"/></filter>`,
      `        ${solidMarkers}`,
      `        ${openMarkers}`,
      `      </defs>`,
      `      <g class="layer-lifelines">${lifelinesMarkup}</g>`,
      `      <g class="layer-fragments">${fragmentsMarkup}</g>`,
      `      <g class="layer-activations">${activationsMarkup}</g>`,
      `      <g class="layer-participants">${headersMarkup}</g>`,
      `      <g class="layer-mirrors">${mirrorsMarkup}</g>`,
      `      <g class="layer-frag-tags">${fragTagsMarkup}</g>`,
      `      <g class="layer-messages">${linesMarkup}</g>`,
      `      <g class="layer-msg-labels">${labelsMarkup}</g>`,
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
  const sequenceMeta = {
    expectedIndexIds: indexItems.map(i => i.itemId),
    expectedLinks: Object.fromEntries(indexItems.map(i => [i.itemId, buildLinksSummary(i.citeEntries)])),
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
      --blue-tint-deep: light-dark(#dbeafe, #172b52);
      --blue-pill-bg: light-dark(#eff6ff, #14264a);
      --blue-pill-border: light-dark(#bfdbfe, #1d4ed8);
      --blue-pill-ink: light-dark(#1d4ed8, #bfdbfe);

      --amber-accent: light-dark(#d97706, #fbbf24);
      --amber-border: light-dark(#fcd34d, #92400e);
      --amber-tint: light-dark(#fffbeb, #241908);
      --amber-tint-deep: light-dark(#fef3c7, #352409);
      --amber-pill-bg: light-dark(#fffbeb, #2b1d07);
      --amber-pill-border: light-dark(#fde68a, #b45309);
      --amber-pill-ink: light-dark(#b45309, #fde68a);

      --purple-accent: light-dark(#7c3aed, #a78bfa);
      --purple-border: light-dark(#c4b5fd, #5b21b6);
      --purple-tint: light-dark(#f5f3ff, #1c1233);
      --purple-tint-deep: light-dark(#ede9fe, #291a4b);
      --purple-pill-bg: light-dark(#f5f3ff, #231642);
      --purple-pill-border: light-dark(#ddd6fe, #6d28d9);
      --purple-pill-ink: light-dark(#6d28d9, #ddd6fe);

      --green-accent: light-dark(#059669, #34d399);
      --green-border: light-dark(#6ee7b7, #065f46);
      --green-tint: light-dark(#ecfdf5, #08231b);
      --green-tint-deep: light-dark(#d1fae5, #0b3327);
      --green-pill-bg: light-dark(#ecfdf5, #092b21);
      --green-pill-border: light-dark(#a7f3d0, #059669);
      --green-pill-ink: light-dark(#047857, #a7f3d0);

      --red-accent: light-dark(#e11d48, #fb7185);
      --red-border: light-dark(#fda4af, #9f1239);
      --red-tint: light-dark(#fff1f2, #2b0d17);
      --red-tint-deep: light-dark(#ffe4e6, #3d1221);
      --red-pill-bg: light-dark(#fff1f2, #330f1b);
      --red-pill-border: light-dark(#fecdd3, #be123c);
      --red-pill-ink: light-dark(#be123c, #fecdd3);

      --unverified-stroke: light-dark(#64748b, #94a3b8);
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
    }
    .micro-btn:hover { color: var(--ink); border-color: var(--blue-border); }
    .micro-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }
    .standalone-only { display: none; }
    html[data-standalone="1"] .standalone-only { display: inline-flex; }

    .diagram-head { text-align: center; margin-bottom: 14px; padding: 0 110px; }
    .diagram-head h1 {
      margin: 0 0 6px;
      font-size: clamp(22px, 2.7vw, 31px);
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.2;
    }
    .subtitle { margin: 0 auto; max-width: 760px; font-size: 13.5px; line-height: 1.5; color: var(--ink-muted); }

    .seq-legend {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px 16px;
      margin: 0 0 12px;
      font: 500 11.5px/1.3 var(--font-sans);
      color: var(--ink-muted);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 6px; }
    .legend-line { width: 20px; height: 2px; display: inline-block; background: var(--blue-accent); }
    .legend-line.dashed { background: none; border-top: 2px dashed var(--purple-accent); }
    .legend-line.reply { background: none; border-top: 2px dashed var(--green-accent); }
    .legend-line.unverified { background: none; border-top: 2px dotted var(--unverified-stroke); }

    .tabs {
      display: none;
      margin: 14px auto 0;
      padding: 4px;
      border-radius: 12px;
      background: var(--tab-track);
      border: 1px solid var(--border);
      gap: 4px;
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
    }
    .tab-btn.is-selected {
      background: var(--tab-active-bg);
      color: var(--tab-active-ink);
      box-shadow: 0 1px 4px rgba(15, 23, 42, 0.08);
    }
    .tab-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }

    .view-panel { display: block; margin-top: 8px; container-type: inline-size; }
    .nojs-view-title { font-size: 15px; font-weight: 700; color: var(--ink-muted); margin: 18px 0 8px; text-align: center; }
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
    }
    html[data-js="1"] .view-panel[data-scrollable="1"] .stage-scroll-hint { display: flex; }
${noJsScrollHintCss}

    .svg-stage { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    .svg-stage:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; border-radius: 8px; }
    .arch-svg { display: block; width: 100%; min-width: var(--svg-min-w, 0px); height: auto; user-select: none; }

    .lifeline { stroke: var(--border); stroke-width: 1.5; stroke-dasharray: 5 4; transition: opacity 140ms ease; }
    .destroy-mark { stroke: var(--red-accent); stroke-width: 2.1; stroke-linecap: round; fill: none; }

    .activation { stroke-width: 1.5; transition: opacity 140ms ease; }
    .act-blue { fill: var(--blue-tint); stroke: var(--blue-accent); }
    .act-blue.act-nested { fill: var(--blue-tint-deep); }
    .act-amber { fill: var(--amber-tint); stroke: var(--amber-accent); }
    .act-amber.act-nested { fill: var(--amber-tint-deep); }
    .act-purple { fill: var(--purple-tint); stroke: var(--purple-accent); }
    .act-purple.act-nested { fill: var(--purple-tint-deep); }
    .act-green { fill: var(--green-tint); stroke: var(--green-accent); }
    .act-green.act-nested { fill: var(--green-tint-deep); }
    .act-red { fill: var(--red-tint); stroke: var(--red-accent); }
    .act-red.act-nested { fill: var(--red-tint-deep); }

    .frag-box {
      fill: color-mix(in srgb, var(--amber-accent) 5%, transparent);
      stroke: color-mix(in srgb, var(--amber-accent) 48%, var(--border));
      stroke-width: 1.3;
      stroke-dasharray: 5 4;
    }
    .frag-divider {
      stroke: color-mix(in srgb, var(--amber-accent) 42%, var(--border));
      stroke-width: 1.2;
      stroke-dasharray: 5 4;
    }
    .frag-guard-pill { fill: var(--surface); stroke: var(--border); stroke-width: 1; }
    .frag-guard-txt { font: 600 10.5px/1 var(--font-mono); fill: var(--ink-muted); }
    .frag-tag-bg { fill: color-mix(in srgb, var(--amber-accent) 18%, var(--surface)); stroke: var(--amber-accent); stroke-width: 1.25; }
    .frag-tag-txt { font: 700 11px/1 var(--font-mono); fill: var(--amber-pill-ink); }
    .frag-tag-trigger { cursor: pointer; outline: none; }
    .frag-tag-focus { fill: none; stroke: var(--blue-accent); stroke-width: 2; opacity: 0; }
    .frag-tag-trigger:hover .frag-tag-focus,
    .frag-tag-trigger:focus-visible .frag-tag-focus,
    .frag-tag-trigger.is-active .frag-tag-focus { opacity: 1; }

    .part-node { cursor: pointer; outline: none; transition: opacity 140ms ease; }
    .part-bg { fill: var(--surface); stroke: var(--border); stroke-width: 1.25; }
    .part-focus-ring { fill: none; stroke: var(--blue-accent); stroke-width: 2; opacity: 0; }
    .part-node:hover .part-focus-ring,
    .part-node:focus-visible .part-focus-ring,
    .part-node.is-active .part-focus-ring { opacity: 1; }
    .part-kind-pill { fill: var(--tab-track); stroke: var(--border); stroke-width: 0.9; }
    .part-kind-txt { font: 700 8.5px/1 var(--font-mono); fill: var(--ink-subtle); }
    .part-title { font: 700 13.5px/1 var(--font-sans); fill: var(--ink); }
    .part-sub { font: 500 10.5px/1 var(--font-mono); fill: var(--ink-muted); }
    .node-blue .part-bar { fill: var(--blue-accent); }
    .node-amber .part-bar { fill: var(--amber-accent); }
    .node-purple .part-bar { fill: var(--purple-accent); }
    .node-green .part-bar { fill: var(--green-accent); }
    .node-red .part-bar { fill: var(--red-accent); }

    .mirror-bg { fill: var(--surface); stroke: var(--border); stroke-width: 1.1; opacity: 0.9; }
    .mirror-title { font: 600 11px/1 var(--font-sans); fill: var(--ink-muted); }

    .msg-group { transition: opacity 150ms ease; }
    .msg-line { fill: none; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
    .msg-async .msg-line { stroke-dasharray: 6 4; animation: seqFlow 1.2s linear infinite; }
    .msg-reply .msg-line { stroke-dasharray: 5 3; animation: seqFlow 1.2s linear infinite; }
    .msg-unverified .msg-line { stroke: var(--unverified-stroke); stroke-dasharray: 2 5; stroke-width: 1.5; animation: none; }
    .msg-particle { stroke: var(--surface); stroke-width: 1.1; }

    .tone-blue .msg-line { stroke: var(--blue-accent); }
    .tone-blue .msg-particle { fill: var(--blue-accent); }
    .marker-solid-blue { fill: var(--blue-accent); }
    .marker-open-blue { stroke: var(--blue-accent); }

    .tone-amber .msg-line { stroke: var(--amber-accent); }
    .tone-amber .msg-particle { fill: var(--amber-accent); }
    .marker-solid-amber { fill: var(--amber-accent); }
    .marker-open-amber { stroke: var(--amber-accent); }

    .tone-purple .msg-line { stroke: var(--purple-accent); }
    .tone-purple .msg-particle { fill: var(--purple-accent); }
    .marker-solid-purple { fill: var(--purple-accent); }
    .marker-open-purple { stroke: var(--purple-accent); }

    .tone-green .msg-line { stroke: var(--green-accent); }
    .tone-green .msg-particle { fill: var(--green-accent); }
    .marker-solid-green { fill: var(--green-accent); }
    .marker-open-green { stroke: var(--green-accent); }

    .tone-red .msg-line { stroke: var(--red-accent); }
    .tone-red .msg-particle { fill: var(--red-accent); }
    .marker-solid-red { fill: var(--red-accent); }
    .marker-open-red { stroke: var(--red-accent); }

    html[data-motion="paused"] .msg-line { animation-play-state: paused; }
    html[data-motion="paused"] .msg-particle { opacity: 0; pointer-events: none; }
    @media (prefers-reduced-motion: reduce) {
      html:not([data-motion="running"]) .msg-line { animation: none !important; }
      html:not([data-motion="running"]) .msg-particle { opacity: 0; pointer-events: none; }
    }
    @keyframes seqFlow {
      from { stroke-dashoffset: 20; }
      to { stroke-dashoffset: 0; }
    }

    .msg-label-group { transition: opacity 150ms ease; }
    .msg-label-trigger { cursor: pointer; outline: none; }
    .msg-hit-cushion {
      fill: var(--surface);
      fill-opacity: 0.96;
      stroke: transparent;
      stroke-width: 1.2;
      transition: stroke 120ms ease, fill 120ms ease;
    }
    .msg-label-group.is-unverified .msg-hit-cushion { stroke: var(--border); stroke-dasharray: 3 2; }
    .msg-label-trigger:hover .msg-hit-cushion { fill: var(--tab-track); stroke: var(--border); }
    .msg-label-trigger:focus-visible .msg-hit-cushion,
    .msg-label-trigger.is-active .msg-hit-cushion { fill: var(--tab-track); stroke: var(--blue-accent); stroke-width: 1.8; }

    .badge-blue { fill: var(--blue-accent); }
    .badge-amber { fill: var(--amber-accent); }
    .badge-purple { fill: var(--purple-accent); }
    .badge-green { fill: var(--green-accent); }
    .badge-red { fill: var(--red-accent); }
    .badge-unverified { fill: var(--unverified-stroke); }
    .msg-seq-num { font: 700 10px/1 var(--font-mono); fill: #ffffff; }
    .msg-label-txt { font: 600 11.5px/1 var(--font-sans); fill: var(--ink); }
    .msg-label-group.is-unverified .msg-label-txt { fill: var(--ink-muted); }

    .arch-svg.has-focus .msg-group:not(.is-connected):not(.msg-unverified),
    .arch-svg.has-focus .msg-label-group:not(.is-connected):not(.is-unverified),
    .arch-svg.has-focus .lifeline:not(.is-connected),
    .arch-svg.has-focus .activation:not(.is-connected) { opacity: 0.28; }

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
    .pop-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin: 0 0 8px; }
    .pop-title { margin: 0; font-size: 15.5px; font-weight: 700; line-height: 1.3; }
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
    .pop-pills { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 10px; }
    .pop-pills[hidden] { display: none; }
    .pop-pill { font: 600 11.5px/1.25 var(--font-mono); padding: 3px 8px; border-radius: 6px; border: 1px solid transparent; word-break: break-word; }
    .pop-pill.pill-blue { background: var(--blue-pill-bg); border-color: var(--blue-pill-border); color: var(--blue-pill-ink); }
    .pop-pill.pill-amber { background: var(--amber-pill-bg); border-color: var(--amber-pill-border); color: var(--amber-pill-ink); }
    .pop-pill.pill-purple { background: var(--purple-pill-bg); border-color: var(--purple-pill-border); color: var(--purple-pill-ink); }
    .pop-pill.pill-green { background: var(--green-pill-bg); border-color: var(--green-pill-border); color: var(--green-pill-ink); }
    .pop-pill.pill-red { background: var(--red-pill-bg); border-color: var(--red-pill-border); color: var(--red-pill-ink); }
    .pop-body { margin: 0 0 10px; font-size: 13px; line-height: 1.62; color: var(--ink-muted); }
    .pop-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; }
    .pop-sources[hidden] { display: none; }
    .pop-source-row { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
    .pop-source-link { font: 600 12.5px/1.3 var(--font-sans); color: var(--blue-accent); text-decoration: none; }
    .pop-source-link:hover { text-decoration: underline; }
    .pop-source-link:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; border-radius: 3px; }
    .pop-source-loc { display: none; font: 400 11px/1.35 var(--font-mono); color: var(--ink-subtle); overflow-wrap: anywhere; }
    html[data-view="audit"] .pop-sources { border-top: 1px solid var(--border); padding-top: 10px; flex-direction: column; align-items: flex-start; gap: 6px; }
    html[data-view="audit"] .pop-source-loc { display: inline; }

    #diagram-source-index { margin-top: 14px; border: 1px solid var(--border); border-radius: 12px; background: color-mix(in srgb, var(--surface) 90%, transparent); padding: 10px 14px; }
    #diagram-source-index > summary { cursor: pointer; font: 600 12.5px/1.4 var(--font-sans); color: var(--ink-muted); list-style-position: inside; }
    html[data-view="audit"] #diagram-source-index > summary { color: var(--amber-pill-ink); outline: 2px solid var(--amber-accent); outline-offset: 4px; border-radius: 6px; }
    .idx-grid { margin-top: 10px; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
    .idx-item { border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 10px 12px; }
    .idx-title { margin: 0 0 6px; font-size: 13.5px; font-weight: 700; color: var(--ink); }
    .idx-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .idx-pill { font: 600 11px/1.2 var(--font-mono); padding: 2px 7px; border-radius: 5px; border: 1px solid var(--border); color: var(--ink-muted); }
    .idx-desc { margin: 0 0 8px; font-size: 12.5px; line-height: 1.55; color: var(--ink-muted); }
    .idx-cites { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; }
    .idx-cites a.cite, .idx-cites a.ref-link { color: var(--blue-accent); text-decoration: none; font-family: var(--font-mono); overflow-wrap: anywhere; }
    .idx-cites a.ref-link { font-family: var(--font-sans); }
    .idx-cites a.cite:hover, .idx-cites a.ref-link:hover { text-decoration: underline; }

    @media (max-width: 680px) {
      .diagram-head { padding: 0; }
      .corner-controls { position: static; justify-content: center; margin-bottom: 10px; }
    }
  </style>
</head>
<body>
  <div class="diagram-shell" data-diagram-id="${esc(diagramId)}" data-diagram-kind="interactive-sequence" data-geometry-contract="1" data-layout-mode="${layoutMode}" data-expected-views="${orderedViews.length}" data-citation-mode="${esc(citationMode)}">
    <div class="corner-controls js-only">
      <button type="button" id="toggle-motion" class="micro-btn" aria-pressed="false">暂停动画</button>
      <button type="button" id="toggle-theme" class="micro-btn standalone-only">切换明暗</button>
    </div>
    <header class="diagram-head">
      <h1 id="hero-title">${esc(heroTitle)}</h1>
      <p id="hero-subtitle" class="subtitle">${esc(heroSubtitle)}</p>
      ${tabsHtml}
    </header>
    <div class="seq-legend">
      <span class="legend-item"><span class="legend-line"></span>同步（实线＋粒子）</span>
      <span class="legend-item"><span class="legend-line dashed"></span>异步（虚线＋粒子）</span>
      <span class="legend-item"><span class="legend-line reply"></span>返回（虚线＋粒子）</span>
      <span class="legend-item"><span class="legend-line unverified"></span>未证实（唯一静止点线·无箭头）</span>
    </div>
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
  <script id="sequence-meta" type="application/json">${safeJsonScript(sequenceMeta)}</script>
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
      const triggers = [...document.querySelectorAll('[data-item-id].part-node, [data-item-id].msg-label-trigger, [data-item-id].frag-tag-trigger')];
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
      const sm = { mode: 'closed', activeEl: null, hoverTimer: 0, closeTimer: 0, suppressedEl: null };
      let trigHover = false, trigFocus = false, popHover = false, popFocusWithin = false;

      function clearAllTimers() {
        clearTimeout(sm.hoverTimer);
        clearTimeout(sm.closeTimer);
        sm.hoverTimer = 0;
        sm.closeTimer = 0;
      }

      function clearHighlights() {
        for (const svg of svgs) {
          svg.classList.remove('has-focus');
          for (const el of svg.querySelectorAll('.is-connected')) el.classList.remove('is-connected');
        }
      }

      function highlightConnected(el) {
        clearHighlights();
        const svg = el.closest('.arch-svg');
        if (!svg) return;
        svg.classList.add('has-focus');
        if (el.classList.contains('part-node')) {
          const pid = el.dataset.participantId;
          svg.querySelectorAll('.lifeline[data-participant-id="' + pid + '"], .activation[data-participant-id="' + pid + '"]').forEach(n => n.classList.add('is-connected'));
          for (const mg of svg.querySelectorAll('.msg-group')) {
            if (mg.dataset.from === pid || mg.dataset.to === pid) {
              mg.classList.add('is-connected');
              const pId = mg.dataset.pathId;
              if (pId) svg.querySelector('.msg-label-group[data-path-id="' + pId + '"]')?.classList.add('is-connected');
            }
          }
        } else if (el.classList.contains('msg-label-trigger')) {
          el.classList.add('is-connected');
          const pId = el.dataset.pathId;
          const mg = pId ? svg.querySelector('.msg-group[data-path-id="' + pId + '"]') : null;
          if (mg) {
            mg.classList.add('is-connected');
            const f = mg.dataset.from;
            const t = mg.dataset.to;
            svg.querySelectorAll('.lifeline[data-participant-id="' + f + '"], .lifeline[data-participant-id="' + t + '"], .activation[data-participant-id="' + f + '"], .activation[data-participant-id="' + t + '"]').forEach(n => n.classList.add('is-connected'));
          }
        } else if (el.classList.contains('frag-tag-trigger')) {
          const fid = el.dataset.fragId;
          const frag = (fid ? svg.querySelector('.fragment-group[data-frag-id="' + fid + '"]') : null) || el.closest('.fragment-group');
          const mids = (frag?.dataset.memberMsgs || '').split(',').filter(Boolean);
          for (const mid of mids) {
            const mg = svg.querySelector('.msg-group[data-msg-id="' + mid + '"]');
            if (mg) {
              mg.classList.add('is-connected');
              const pId = mg.dataset.pathId;
              if (pId) svg.querySelector('.msg-label-group[data-path-id="' + pId + '"]')?.classList.add('is-connected');
              svg.querySelectorAll('.lifeline[data-participant-id="' + mg.dataset.from + '"], .lifeline[data-participant-id="' + mg.dataset.to + '"], .activation[data-participant-id="' + mg.dataset.from + '"], .activation[data-participant-id="' + mg.dataset.to + '"]').forEach(n => n.classList.add('is-connected'));
            }
          }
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
        pop.removeAttribute('data-item-id');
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
        pop.dataset.itemId = el.dataset.itemId || '';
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
        highlightConnected(el);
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
              ? [...activePanel.querySelectorAll('[data-item-id].part-node, [data-item-id].msg-label-trigger, [data-item-id].frag-tag-trigger')]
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
        if (sm.activeEl && !e.target.closest('[data-item-id].part-node, [data-item-id].msg-label-trigger, [data-item-id].frag-tag-trigger, #node-popover')) {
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
            stage.setAttribute('aria-label', '可左右滚动查看时序画布');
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
        heightRafId = setTimeout(reportHeightNow, 0);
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
        requestAnimationFrame(() => syncSvgMotion(root.dataset.motion === 'paused'));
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
            requestAnimationFrame(() => syncSvgMotion(root.dataset.motion === 'paused'));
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

export function analyzeSequenceLayout(spec, opts = {}) {
  const layoutMetrics = [];
  const advisories = [];
  const { layoutMode, orderedViews } = validateSequenceSpec(spec, opts);
  const isResponsive = layoutMode === 'responsive';
  const desktopView = isResponsive ? selectDesktopEmbeddedView(orderedViews, entry => entry.view.minWidth) : null;
  for (const v of orderedViews) {
    const res = computeViewLayoutMetrics(v.view.id, v.viewBox, {
      minReadableWidth: computeViewMinReadableWidth(v.viewBox),
      checkDesktopEmbeddedWidth: !isResponsive || v === desktopView,
      zones: v.fragments.map(f => ({ rect: f.rect })),
      nodes: v.participants.map(p => ({ shape: 'card', x: p.x, y: p.y, w: p.w, h: p.h })),
      edges: v.messages.map(m => ({ pts: m.pts })),
      pills: [
        ...v.messages.map(m => ({ rect: m.labelRect })),
        ...v.guards.map(g => ({ rect: g.rect })),
      ],
    });
    layoutMetrics.push({ viewId: v.view.id, ...res.layoutMetrics });
    advisories.push(...res.advisories);
  }
  return { layoutMetrics, advisories };
}

if (isMainModule(import.meta.url)) {
  const [specArg, outArg, ...extra] = process.argv.slice(2);
  if (!specArg || !outArg || extra.length > 0) {
    console.error('Usage: node scripts/render-sequence.mjs <spec.json> <output.html>');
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
    html = renderSequenceDiagram(spec, opts);
    metrics = analyzeSequenceLayout(spec, opts);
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
    type: 'sequence',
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
