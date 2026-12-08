/**
 * Deterministic model validator, two-layer citation owner resolver, and
 * step-snapshot reducer for `live-diagram` scenario diagrams.
 * Zero external dependencies.
 */
import { resolveCitationMode, normalizeCitationList } from './citation.mjs';

export const SCENARIO_TONES = new Set(['blue', 'amber', 'purple', 'green', 'red', 'slate']);
export const SCENARIO_STAGES = new Set(['request', 'acknowledge', 'finalize']);
export const SCENARIO_BLOCK_KINDS = new Set(['text', 'slots', 'fields', 'track']);
export const SCENARIO_TRACK_KINDS = new Set(['kept', 'active', 'empty']);

const ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

const ROOT_ALLOWED_KEYS = new Set([
  'diagramId', 'title', 'subtitle', 'scenarioBadge', 'defaultTheme',
  'citationMode', 'entryStepId', 'columns', 'zones', 'nodes', 'edges',
  'mechanisms', 'initialFields', 'initialTracks', 'steps',
]);

const COLUMN_ALLOWED_KEYS = new Set(['id', 'title']);
const ZONE_ALLOWED_KEYS = new Set(['id', 'label', 'tone', 'columnIds']);
const NODE_ALLOWED_KEYS = new Set([
  'id', 'columnId', 'title', 'code', 'summary', 'footerNote', 'tone',
  'headBadge', 'popover', 'citations', 'blocks',
]);
const EDGE_ALLOWED_KEYS = new Set([
  'id', 'from', 'to', 'fromSlot', 'toSlot', 'action', 'summary', 'tone', 'citations',
]);
const MECH_ALLOWED_KEYS = new Set([
  'id', 'title', 'tone', 'guard', 'effect', 'boundary', 'pills', 'stage', 'stageGroup', 'citations',
]);
const STEP_ALLOWED_KEYS = new Set([
  'id', 'shortLabel', 'title', 'tone', 'mechanismIds', 'caption',
  'activeNodes', 'highlightSlots', 'hops', 'fieldDeltas', 'trackUpdates',
]);
const HOP_ALLOWED_KEYS = new Set([
  'id', 'edgeId', 'mechanismId', 'capsule', 'handle', 'payload', 'tone', 'after',
]);

export function textDisplayUnits(text) {
  let units = 0;
  for (const ch of String(text ?? '')) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1.85 : 1.0;
  }
  return units;
}

export function scenarioError(code, pointer, message) {
  const err = new Error(`[${code}] ${pointer}: ${message}`);
  err.code = code;
  err.pointer = pointer;
  return err;
}

function assertPlainObject(val, pointer, label = 'value') {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw scenarioError('scenario-invalid-type', pointer, `${label} must be a JSON object`);
  }
}

function assertAllowedKeys(obj, allowed, pointer) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw scenarioError('scenario-unknown-field', `${pointer}/${k}`, `unknown or forbidden field "${k}"`);
    }
  }
}

function assertId(val, pointer, label = 'id') {
  if (typeof val !== 'string' || !ID_RE.test(val)) {
    throw scenarioError('scenario-invalid-id', pointer, `${label} must match ${ID_RE} (got ${JSON.stringify(val)})`);
  }
  return val;
}

function assertNonEmptyString(val, pointer, maxChars = 240, label = 'string') {
  if (typeof val !== 'string' || !val.trim()) {
    throw scenarioError('scenario-invalid-string', pointer, `${label} must be a non-empty string`);
  }
  const s = val.trim();
  if ([...s].length > maxChars) {
    throw scenarioError('scenario-string-too-long', pointer, `${label} exceeds ${maxChars} characters`);
  }
  return s;
}

function assertOptionalString(val, pointer, maxChars = 240, label = 'string') {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string') {
    throw scenarioError('scenario-invalid-type', pointer, `${label} must be a string`);
  }
  const s = val.trim();
  if ([...s].length > maxChars) {
    throw scenarioError('scenario-string-too-long', pointer, `${label} exceeds ${maxChars} characters`);
  }
  return s;
}

function assertTone(val, pointer, fallback = 'blue') {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val !== 'string' || !SCENARIO_TONES.has(val)) {
    throw scenarioError('scenario-invalid-tone', pointer, `tone must be one of ${[...SCENARIO_TONES].join('|')} (got ${JSON.stringify(val)})`);
  }
  return val;
}

function normalizePopover(raw, fallbackTitle, fallbackBody, fallbackPills, fallbackTone, pointer) {
  if (raw !== undefined) assertPlainObject(raw, pointer, 'popover');
  const pop = raw ?? {};
  assertAllowedKeys(pop, new Set(['title', 'body', 'pills']), pointer);
  const title = assertOptionalString(pop.title, `${pointer}/title`, 96, 'popover.title') || fallbackTitle;
  const body = assertOptionalString(pop.body, `${pointer}/body`, 400, 'popover.body') || fallbackBody;
  let pills = fallbackPills;
  if (pop.pills !== undefined) {
    if (!Array.isArray(pop.pills) || pop.pills.length > 6) {
      throw scenarioError('scenario-invalid-type', `${pointer}/pills`, 'popover.pills must be an array of at most 6 items');
    }
    pills = pop.pills.map((p, idx) => {
      if (typeof p === 'string') {
        return { text: assertNonEmptyString(p, `${pointer}/pills/${idx}`, 48, 'pill'), tone: fallbackTone };
      }
      assertPlainObject(p, `${pointer}/pills/${idx}`, 'pill');
      assertAllowedKeys(p, new Set(['text', 'tone']), `${pointer}/pills/${idx}`);
      return {
        text: assertNonEmptyString(p.text, `${pointer}/pills/${idx}/text`, 48, 'pill.text'),
        tone: assertTone(p.tone, `${pointer}/pills/${idx}/tone`, fallbackTone),
      };
    });
  }
  return { title, body, pills };
}

function normalizeTrackSlot(raw, pointer) {
  assertPlainObject(raw, pointer, 'track slot');
  assertAllowedKeys(raw, new Set(['kind', 'tone', 'tag', 'text', 'sub']), pointer);
  const kind = raw.kind ?? 'empty';
  if (typeof kind !== 'string' || !SCENARIO_TRACK_KINDS.has(kind)) {
    throw scenarioError('scenario-invalid-enum', `${pointer}/kind`, `track slot kind must be kept|active|empty`);
  }
  const tone = assertTone(raw.tone, `${pointer}/tone`, kind === 'active' ? 'blue' : 'slate');
  const tag = assertNonEmptyString(raw.tag, `${pointer}/tag`, 48, 'track slot tag');
  const text = assertNonEmptyString(raw.text, `${pointer}/text`, 72, 'track slot text');
  const sub = assertOptionalString(raw.sub, `${pointer}/sub`, 72, 'track slot sub');
  return { kind, tone, tag, text, sub };
}

function makeEmptyTrackSlot() {
  return { kind: 'empty', tone: 'slate', tag: '—', text: '待命', sub: '' };
}

/**
 * Parses, validates, resolves unique citation owners, and deterministically reduces
 * all step snapshots for a `scenario` spec.
 */
export function buildScenarioModel(spec, opts = {}) {
  assertPlainObject(spec, '', 'spec');
  assertAllowedKeys(spec, ROOT_ALLOWED_KEYS, '');

  const diagramId = assertId(spec.diagramId, '/diagramId', 'diagramId');
  const title = assertNonEmptyString(spec.title, '/title', 96, 'title');
  const subtitle = assertOptionalString(spec.subtitle, '/subtitle', 180, 'subtitle');

  let scenarioBadge = '示意场景推演';
  if (spec.scenarioBadge !== undefined) {
    scenarioBadge = assertNonEmptyString(spec.scenarioBadge, '/scenarioBadge', 32, 'scenarioBadge');
  }

  let defaultTheme = 'light';
  if (spec.defaultTheme !== undefined) {
    if (spec.defaultTheme !== 'light' && spec.defaultTheme !== 'dark') {
      throw scenarioError('scenario-invalid-enum', '/defaultTheme', 'defaultTheme must be "light" or "dark"');
    }
    defaultTheme = spec.defaultTheme;
  }

  let citationMode;
  try {
    citationMode = resolveCitationMode(spec.citationMode);
  } catch (err) {
    throw scenarioError('scenario-invalid-citation-mode', '/citationMode', err.message);
  }
  const citeOpts = {
    mode: citationMode,
    outputDir: opts.outputDir ?? opts.reportDir,
    defaultBase: opts.defaultBase ?? opts.base,
  };

  // --- Columns (2..4) ---
  if (!Array.isArray(spec.columns) || spec.columns.length < 2 || spec.columns.length > 4) {
    throw scenarioError('scenario-columns-range', '/columns', 'columns must be an array of 2 to 4 columns');
  }
  const columns = [];
  const colIndexById = new Map();
  for (let i = 0; i < spec.columns.length; i += 1) {
    const c = spec.columns[i];
    const ptr = `/columns/${i}`;
    assertPlainObject(c, ptr, 'column');
    assertAllowedKeys(c, COLUMN_ALLOWED_KEYS, ptr);
    const id = assertId(c.id, `${ptr}/id`, 'column.id');
    if (colIndexById.has(id)) {
      throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate column id "${id}"`);
    }
    const cTitle = assertNonEmptyString(c.title, `${ptr}/title`, 48, 'column.title');
    colIndexById.set(id, i);
    columns.push({ id, title: cTitle, index: i, nodeIds: [] });
  }

  // --- Zones (optional contiguous disjoint column ranges) ---
  const zones = [];
  const zoneIds = new Set();
  const colToZone = new Map();
  if (spec.zones !== undefined) {
    if (!Array.isArray(spec.zones)) {
      throw scenarioError('scenario-invalid-type', '/zones', 'zones must be an array');
    }
    for (let i = 0; i < spec.zones.length; i += 1) {
      const z = spec.zones[i];
      const ptr = `/zones/${i}`;
      assertPlainObject(z, ptr, 'zone');
      assertAllowedKeys(z, ZONE_ALLOWED_KEYS, ptr);
      const id = assertId(z.id, `${ptr}/id`, 'zone.id');
      if (zoneIds.has(id)) {
        throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate zone id "${id}"`);
      }
      zoneIds.add(id);
      const label = assertNonEmptyString(z.label, `${ptr}/label`, 48, 'zone.label');
      const tone = assertTone(z.tone, `${ptr}/tone`, 'blue');
      if (!Array.isArray(z.columnIds) || z.columnIds.length === 0) {
        throw scenarioError('scenario-zone-columns', `${ptr}/columnIds`, 'zone.columnIds must be a non-empty array');
      }
      const indices = [];
      const seenInZone = new Set();
      for (let j = 0; j < z.columnIds.length; j += 1) {
        const cid = z.columnIds[j];
        if (!colIndexById.has(cid)) {
          throw scenarioError('scenario-unknown-ref', `${ptr}/columnIds/${j}`, `unknown columnId "${cid}"`);
        }
        if (seenInZone.has(cid)) {
          throw scenarioError('scenario-duplicate-ref', `${ptr}/columnIds/${j}`, `duplicate columnId "${cid}" in zone "${id}"`);
        }
        seenInZone.add(cid);
        const cIdx = colIndexById.get(cid);
        if (colToZone.has(cIdx)) {
          throw scenarioError('scenario-zone-overlap', `${ptr}/columnIds/${j}`, `column "${cid}" already belongs to zone "${colToZone.get(cIdx)}"`);
        }
        indices.push(cIdx);
      }
      indices.sort((a, b) => a - b);
      for (let k = 1; k < indices.length; k += 1) {
        if (indices[k] !== indices[k - 1] + 1) {
          throw scenarioError('scenario-zone-non-contiguous', `${ptr}/columnIds`, `zone "${id}" columnIds must form a contiguous range`);
        }
      }
      for (const cIdx of indices) colToZone.set(cIdx, id);
      zones.push({
        id,
        label,
        tone,
        columnIds: indices.map(cIdx => columns[cIdx].id),
        startCol: indices[0],
        endCol: indices[indices.length - 1],
      });
    }
  }

  // --- Initial Fields (global shared field namespace) ---
  const initialFields = new Map();
  if (spec.initialFields !== undefined) {
    assertPlainObject(spec.initialFields, '/initialFields', 'initialFields');
    for (const [key, rawVal] of Object.entries(spec.initialFields)) {
      const ptr = `/initialFields/${key}`;
      if (!FIELD_KEY_RE.test(key)) {
        throw scenarioError('scenario-invalid-id', ptr, `invalid field key "${key}"`);
      }
      assertPlainObject(rawVal, ptr, 'field initial value');
      assertAllowedKeys(rawVal, new Set(['text', 'tone']), ptr);
      initialFields.set(key, {
        text: assertNonEmptyString(rawVal.text, `${ptr}/text`, 64, 'field.text'),
        tone: assertTone(rawVal.tone, `${ptr}/tone`, 'slate'),
      });
    }
  }

  // --- Mechanisms (1..16, real system mechanisms with optional paired stage/stageGroup) ---
  if (!Array.isArray(spec.mechanisms) || spec.mechanisms.length < 1 || spec.mechanisms.length > 16) {
    throw scenarioError('scenario-mechanisms-range', '/mechanisms', 'mechanisms must contain 1 to 16 entries');
  }
  const mechanisms = [];
  const mechById = new Map();
  for (let i = 0; i < spec.mechanisms.length; i += 1) {
    const m = spec.mechanisms[i];
    const ptr = `/mechanisms/${i}`;
    assertPlainObject(m, ptr, 'mechanism');
    assertAllowedKeys(m, MECH_ALLOWED_KEYS, ptr);
    const id = assertId(m.id, `${ptr}/id`, 'mechanism.id');
    if (mechById.has(id)) {
      throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate mechanism id "${id}"`);
    }
    const mTitle = assertNonEmptyString(m.title, `${ptr}/title`, 72, 'mechanism.title');
    const tone = assertTone(m.tone, `${ptr}/tone`, 'blue');
    const guard = assertOptionalString(m.guard, `${ptr}/guard`, 240, 'mechanism.guard');
    const effect = assertOptionalString(m.effect, `${ptr}/effect`, 240, 'mechanism.effect');
    const boundary = assertOptionalString(m.boundary, `${ptr}/boundary`, 240, 'mechanism.boundary');

    const hasStage = m.stage !== undefined && m.stage !== null && m.stage !== '';
    const hasGroup = m.stageGroup !== undefined && m.stageGroup !== null && m.stageGroup !== '';
    if (hasStage !== hasGroup) {
      throw scenarioError('scenario-stage-pair', ptr, `mechanism "${id}" must provide both stage and stageGroup together`);
    }
    let stage = null;
    let stageGroup = null;
    if (hasStage) {
      if (typeof m.stage !== 'string' || !SCENARIO_STAGES.has(m.stage)) {
        throw scenarioError('scenario-invalid-enum', `${ptr}/stage`, `stage must be request|acknowledge|finalize`);
      }
      stage = m.stage;
      stageGroup = assertId(m.stageGroup, `${ptr}/stageGroup`, 'mechanism.stageGroup');
    }

    let pills = [{ text: id, tone }];
    if (m.pills !== undefined) {
      if (!Array.isArray(m.pills) || m.pills.length > 5) {
        throw scenarioError('scenario-invalid-type', `${ptr}/pills`, 'mechanism.pills must be an array of at most 5 items');
      }
      pills = m.pills.map((p, pi) => {
        if (typeof p === 'string') return { text: assertNonEmptyString(p, `${ptr}/pills/${pi}`, 48, 'pill'), tone };
        assertPlainObject(p, `${ptr}/pills/${pi}`, 'pill');
        assertAllowedKeys(p, new Set(['text', 'tone']), `${ptr}/pills/${pi}`);
        return {
          text: assertNonEmptyString(p.text, `${ptr}/pills/${pi}/text`, 48, 'pill.text'),
          tone: assertTone(p.tone, `${ptr}/pills/${pi}/tone`, tone),
        };
      });
    } else if (stage) {
      pills.push({ text: `${stageGroup}:${stage}`, tone });
    }

    let normCites;
    try {
      normCites = normalizeCitationList(m.citations, `mechanism "${id}"`, citeOpts);
    } catch (err) {
      throw scenarioError('scenario-invalid-citation', `${ptr}/citations`, err.message);
    }
    if (citationMode === 'v3-strict' && normCites.length === 0) {
      throw scenarioError('scenario-strict-citation-missing', `${ptr}/citations`, `v3-strict requires >= 1 valid v3 citation on mechanism "${id}"`);
    }

    const bodyParts = [];
    if (guard) bodyParts.push(`守卫：${guard}`);
    if (effect) bodyParts.push(`效果：${effect}`);
    if (boundary) bodyParts.push(`边界：${boundary}`);
    const body = bodyParts.length > 0 ? bodyParts.join('；') : mTitle;

    const mechObj = {
      id,
      itemId: `mech:${id}`,
      title: mTitle,
      tone,
      guard,
      effect,
      boundary,
      pills,
      stage,
      stageGroup,
      body,
      citations: normCites,
    };
    mechById.set(id, mechObj);
    mechanisms.push(mechObj);
  }

  // --- Nodes (2..9, 1..3 per column, 0..2 blocks per node) ---
  if (!Array.isArray(spec.nodes) || spec.nodes.length < 2 || spec.nodes.length > 9) {
    throw scenarioError('scenario-nodes-range', '/nodes', 'nodes must contain 2 to 9 items');
  }
  const nodes = [];
  const nodeById = new Map();
  const slotRegistry = new Map(); // global slotId -> { nodeId, blockId, item }
  const trackRegistry = new Map(); // "nodeId.blockId" -> { nodeId, blockId, slotCount, heading }

  for (let i = 0; i < spec.nodes.length; i += 1) {
    const n = spec.nodes[i];
    const ptr = `/nodes/${i}`;
    assertPlainObject(n, ptr, 'node');
    assertAllowedKeys(n, NODE_ALLOWED_KEYS, ptr);
    const id = assertId(n.id, `${ptr}/id`, 'node.id');
    if (nodeById.has(id)) {
      throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate node id "${id}"`);
    }
    const columnId = assertId(n.columnId, `${ptr}/columnId`, 'node.columnId');
    if (!colIndexById.has(columnId)) {
      throw scenarioError('scenario-unknown-ref', `${ptr}/columnId`, `unknown columnId "${columnId}"`);
    }
    const colIdx = colIndexById.get(columnId);
    const col = columns[colIdx];
    const rowIdx = col.nodeIds.length;
    if (rowIdx >= 3) {
      throw scenarioError('scenario-column-nodes-limit', `${ptr}/columnId`, `column "${columnId}" exceeds maximum of 3 nodes`);
    }
    col.nodeIds.push(id);

    const nTitle = assertNonEmptyString(n.title, `${ptr}/title`, 48, 'node.title');
    const code = assertOptionalString(n.code, `${ptr}/code`, 48, 'node.code');
    const summary = assertOptionalString(n.summary, `${ptr}/summary`, 180, 'node.summary');
    const footerNote = assertOptionalString(n.footerNote, `${ptr}/footerNote`, 96, 'node.footerNote');
    const tone = assertTone(n.tone, `${ptr}/tone`, 'blue');

    let headBadge = null;
    if (n.headBadge !== undefined) {
      assertPlainObject(n.headBadge, `${ptr}/headBadge`, 'headBadge');
      assertAllowedKeys(n.headBadge, new Set(['key']), `${ptr}/headBadge`);
      const hk = n.headBadge.key;
      if (typeof hk !== 'string' || !initialFields.has(hk)) {
        throw scenarioError('scenario-unknown-field-key', `${ptr}/headBadge/key`, `headBadge key "${hk}" is not declared in initialFields`);
      }
      headBadge = { key: hk };
    }

    let normCites;
    try {
      normCites = normalizeCitationList(n.citations, `node "${id}"`, citeOpts);
    } catch (err) {
      throw scenarioError('scenario-invalid-citation', `${ptr}/citations`, err.message);
    }
    if (citationMode === 'v3-strict' && normCites.length === 0) {
      throw scenarioError('scenario-strict-citation-missing', `${ptr}/citations`, `v3-strict requires >= 1 valid v3 citation on node "${id}"`);
    }

    const blocks = [];
    const seenBlockIds = new Set();
    if (n.blocks !== undefined) {
      if (!Array.isArray(n.blocks) || n.blocks.length > 2) {
        throw scenarioError('scenario-blocks-limit', `${ptr}/blocks`, `node "${id}" may declare 0 to 2 blocks`);
      }
      for (let bi = 0; bi < n.blocks.length; bi += 1) {
        const b = n.blocks[bi];
        const bPtr = `${ptr}/blocks/${bi}`;
        assertPlainObject(b, bPtr, 'block');
        const bid = assertId(b.id, `${bPtr}/id`, 'block.id');
        if (seenBlockIds.has(bid)) {
          throw scenarioError('scenario-duplicate-id', `${bPtr}/id`, `duplicate block id "${bid}" in node "${id}"`);
        }
        seenBlockIds.add(bid);
        const kind = b.kind;
        if (typeof kind !== 'string' || !SCENARIO_BLOCK_KINDS.has(kind)) {
          throw scenarioError('scenario-invalid-enum', `${bPtr}/kind`, `block.kind must be one of text|slots|fields|track`);
        }
        if (kind === 'text') {
          assertAllowedKeys(b, new Set(['id', 'kind', 'label', 'text']), bPtr);
          blocks.push({
            id: bid,
            kind,
            label: assertOptionalString(b.label, `${bPtr}/label`, 40, 'text.label'),
            text: assertNonEmptyString(b.text, `${bPtr}/text`, 180, 'text.text'),
          });
        } else if (kind === 'slots') {
          assertAllowedKeys(b, new Set(['id', 'kind', 'role', 'items']), bPtr);
          const role = b.role ?? 'rule';
          if (role !== 'trigger' && role !== 'rule') {
            throw scenarioError('scenario-invalid-enum', `${bPtr}/role`, 'slots.role must be "trigger" or "rule"');
          }
          if (!Array.isArray(b.items) || b.items.length < 2 || b.items.length > 4) {
            throw scenarioError('scenario-slots-range', `${bPtr}/items`, 'slots.items must contain 2 to 4 items');
          }
          const items = [];
          for (let si = 0; si < b.items.length; si += 1) {
            const s = b.items[si];
            const sPtr = `${bPtr}/items/${si}`;
            assertPlainObject(s, sPtr, 'slot item');
            assertAllowedKeys(s, new Set(['id', 'kicker', 'title', 'monoTitle', 'desc', 'tone', 'mechanismId']), sPtr);
            const sid = assertId(s.id, `${sPtr}/id`, 'slot.id');
            if (slotRegistry.has(sid)) {
              throw scenarioError('scenario-duplicate-id', `${sPtr}/id`, `duplicate slot id "${sid}"`);
            }
            let mechanismId = null;
            if (s.mechanismId !== undefined && s.mechanismId !== null && s.mechanismId !== '') {
              mechanismId = assertId(s.mechanismId, `${sPtr}/mechanismId`, 'slot.mechanismId');
              if (!mechById.has(mechanismId)) {
                throw scenarioError('scenario-unknown-ref', `${sPtr}/mechanismId`, `unknown mechanismId "${mechanismId}"`);
              }
            }
            const itemObj = {
              id: sid,
              kicker: assertOptionalString(s.kicker, `${sPtr}/kicker`, 40, 'slot.kicker'),
              title: assertNonEmptyString(s.title, `${sPtr}/title`, 48, 'slot.title'),
              monoTitle: Boolean(s.monoTitle),
              desc: assertOptionalString(s.desc, `${sPtr}/desc`, 72, 'slot.desc'),
              tone: assertTone(s.tone, `${sPtr}/tone`, mechanismId ? mechById.get(mechanismId).tone : tone),
              mechanismId,
            };
            slotRegistry.set(sid, { nodeId: id, blockId: bid, item: itemObj });
            items.push(itemObj);
          }
          blocks.push({ id: bid, kind, role, items });
        } else if (kind === 'fields') {
          assertAllowedKeys(b, new Set(['id', 'kind', 'layout', 'items']), bPtr);
          const layout = b.layout ?? 'rows';
          if (layout !== 'rows' && layout !== 'summary') {
            throw scenarioError('scenario-invalid-enum', `${bPtr}/layout`, 'fields.layout must be "rows" or "summary"');
          }
          if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 4) {
            throw scenarioError('scenario-fields-range', `${bPtr}/items`, 'fields.items must contain 1 to 4 rows');
          }
          const items = [];
          for (let fi = 0; fi < b.items.length; fi += 1) {
            const f = b.items[fi];
            const fPtr = `${bPtr}/items/${fi}`;
            assertPlainObject(f, fPtr, 'field row');
            assertAllowedKeys(f, new Set(['key', 'label', 'style']), fPtr);
            const fKey = f.key;
            if (typeof fKey !== 'string' || !initialFields.has(fKey)) {
              throw scenarioError('scenario-unknown-field-key', `${fPtr}/key`, `field key "${fKey}" is not declared in initialFields`);
            }
            const fLabel = assertNonEmptyString(f.label, `${fPtr}/label`, 32, 'field.label');
            const fStyle = f.style ?? (layout === 'summary' ? 'text' : 'pill');
            if (fStyle !== 'pill' && fStyle !== 'text') {
              throw scenarioError('scenario-invalid-enum', `${fPtr}/style`, 'field.style must be "pill" or "text"');
            }
            items.push({ key: fKey, label: fLabel, style: fStyle });
          }
          blocks.push({ id: bid, kind, layout, items });
        } else if (kind === 'track') {
          assertAllowedKeys(b, new Set(['id', 'kind', 'heading', 'slotCount']), bPtr);
          if (b.slotCount !== 2 && b.slotCount !== 3) {
            throw scenarioError('scenario-track-slot-count', `${bPtr}/slotCount`, 'track.slotCount must be 2 or 3');
          }
          const heading = assertOptionalString(b.heading, `${bPtr}/heading`, 48, 'track.heading');
          const trackKey = `${id}.${bid}`;
          trackRegistry.set(trackKey, { nodeId: id, blockId: bid, slotCount: b.slotCount, heading });
          blocks.push({ id: bid, kind, heading, slotCount: b.slotCount, trackKey });
        }
      }
    }

    const fallbackPills = code ? [{ text: code, tone }] : [{ text: col.title, tone }];
    const popover = normalizePopover(n.popover, nTitle, summary || nTitle, fallbackPills, tone, `${ptr}/popover`);

    const nodeObj = {
      id,
      itemId: `node:${id}`,
      columnId,
      colIndex: colIdx,
      rowIndex: rowIdx,
      title: nTitle,
      code,
      summary,
      footerNote,
      tone,
      headBadge,
      popover,
      citations: normCites,
      blocks,
    };
    nodeById.set(id, nodeObj);
    nodes.push(nodeObj);
  }

  // Ensure no empty columns
  for (const col of columns) {
    if (col.nodeIds.length === 0) {
      throw scenarioError('scenario-empty-column', `/columns/${col.index}`, `column "${col.id}" has no nodes`);
    }
  }

  // --- Initial Tracks (validate keys & slot counts; default omitted tracks to empty slots) ---
  const initialTracks = new Map();
  if (spec.initialTracks !== undefined) {
    assertPlainObject(spec.initialTracks, '/initialTracks', 'initialTracks');
    for (const [tk, rawSlots] of Object.entries(spec.initialTracks)) {
      const ptr = `/initialTracks/${tk}`;
      const reg = trackRegistry.get(tk);
      if (!reg) {
        throw scenarioError('scenario-unknown-track', ptr, `initialTracks key "${tk}" does not match any <nodeId>.<blockId> track block`);
      }
      if (!Array.isArray(rawSlots) || rawSlots.length !== reg.slotCount) {
        throw scenarioError('scenario-track-slot-count', ptr, `initialTracks["${tk}"] must contain exactly ${reg.slotCount} slots`);
      }
      initialTracks.set(tk, rawSlots.map((s, si) => normalizeTrackSlot(s, `${ptr}/${si}`)));
    }
  }
  for (const [tk, reg] of trackRegistry.entries()) {
    if (!initialTracks.has(tk)) {
      initialTracks.set(tk, Array.from({ length: reg.slotCount }, makeEmptyTrackSlot));
    }
  }

  // --- Edges (adjacent columns forward/reverse, or same-column adjacent rows) ---
  if (!Array.isArray(spec.edges) || spec.edges.length < 1 || spec.edges.length > 32) {
    throw scenarioError('scenario-edges-range', '/edges', 'edges must contain 1 to 32 entries');
  }
  const edges = [];
  const edgeById = new Map();
  const corridorEdgeCount = new Map();
  const verticalPairCount = new Map();

  for (let i = 0; i < spec.edges.length; i += 1) {
    const e = spec.edges[i];
    const ptr = `/edges/${i}`;
    assertPlainObject(e, ptr, 'edge');
    assertAllowedKeys(e, EDGE_ALLOWED_KEYS, ptr);
    const id = assertId(e.id, `${ptr}/id`, 'edge.id');
    if (edgeById.has(id)) {
      throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate edge id "${id}"`);
    }
    const from = assertId(e.from, `${ptr}/from`, 'edge.from');
    const to = assertId(e.to, `${ptr}/to`, 'edge.to');
    if (!nodeById.has(from)) throw scenarioError('scenario-unknown-ref', `${ptr}/from`, `unknown node "${from}"`);
    if (!nodeById.has(to)) throw scenarioError('scenario-unknown-ref', `${ptr}/to`, `unknown node "${to}"`);
    if (from === to) {
      throw scenarioError('scenario-self-loop', ptr, `edge "${id}" cannot self-loop on node "${from}"`);
    }

    const fromNode = nodeById.get(from);
    const toNode = nodeById.get(to);
    const colDiff = toNode.colIndex - fromNode.colIndex;
    let kind;
    let corridorIndex = null;
    if (Math.abs(colDiff) === 1) {
      kind = colDiff === 1 ? 'forward' : 'reverse';
      corridorIndex = Math.min(fromNode.colIndex, toNode.colIndex);
      const cnt = (corridorEdgeCount.get(corridorIndex) ?? 0) + 1;
      if (cnt > 8) {
        throw scenarioError('scenario-corridor-edge-limit', ptr, `corridor ${corridorIndex} exceeds maximum of 8 physical edges`);
      }
      corridorEdgeCount.set(corridorIndex, cnt);
    } else if (colDiff === 0) {
      const rowDiff = toNode.rowIndex - fromNode.rowIndex;
      if (Math.abs(rowDiff) !== 1) {
        throw scenarioError('scenario-skip-card-edge', ptr, `edge "${id}" skips a card within column "${fromNode.columnId}"`);
      }
      kind = rowDiff === 1 ? 'down' : 'up';
      const pairKey = `${fromNode.colIndex}:${Math.min(fromNode.rowIndex, toNode.rowIndex)}`;
      const cnt = (verticalPairCount.get(pairKey) ?? 0) + 1;
      if (cnt > 1) {
        throw scenarioError('scenario-vertical-edge-limit', ptr, `adjacent cards in column "${fromNode.columnId}" allow at most 1 vertical edge`);
      }
      verticalPairCount.set(pairKey, cnt);
    } else {
      throw scenarioError('scenario-non-adjacent-edge', ptr, `edge "${id}" crosses non-adjacent columns (${fromNode.columnId} -> ${toNode.columnId})`);
    }

    let fromSlot = null;
    if (e.fromSlot !== undefined && e.fromSlot !== null && e.fromSlot !== '') {
      fromSlot = assertId(e.fromSlot, `${ptr}/fromSlot`, 'edge.fromSlot');
      const reg = slotRegistry.get(fromSlot);
      if (!reg || reg.nodeId !== from) {
        throw scenarioError('scenario-unknown-ref', `${ptr}/fromSlot`, `fromSlot "${fromSlot}" does not belong to node "${from}"`);
      }
    }
    let toSlot = null;
    if (e.toSlot !== undefined && e.toSlot !== null && e.toSlot !== '') {
      toSlot = assertId(e.toSlot, `${ptr}/toSlot`, 'edge.toSlot');
      const reg = slotRegistry.get(toSlot);
      if (!reg || reg.nodeId !== to) {
        throw scenarioError('scenario-unknown-ref', `${ptr}/toSlot`, `toSlot "${toSlot}" does not belong to node "${to}"`);
      }
    }

    const action = assertNonEmptyString(e.action, `${ptr}/action`, 48, 'edge.action');
    const summary = assertOptionalString(e.summary, `${ptr}/summary`, 180, 'edge.summary');
    const tone = assertTone(e.tone, `${ptr}/tone`, fromNode.tone);

    let normCites = [];
    if (e.citations !== undefined) {
      try {
        normCites = normalizeCitationList(e.citations, `edge "${id}"`, citeOpts);
      } catch (err) {
        throw scenarioError('scenario-invalid-citation', `${ptr}/citations`, err.message);
      }
      if (citationMode === 'v3-strict' && normCites.length === 0) {
        throw scenarioError('scenario-strict-citation-missing', `${ptr}/citations`, `v3-strict: edge "${id}" declared citations but list is empty`);
      }
    }

    const edgeObj = {
      id,
      itemId: normCites.length > 0 ? `edge:${id}` : null,
      from,
      to,
      fromSlot,
      toSlot,
      kind,
      corridorIndex,
      action,
      summary,
      tone,
      citations: normCites,
    };
    edgeById.set(id, edgeObj);
    edges.push(edgeObj);
  }

  // --- Steps (2..10, hops DAG, fieldDeltas, trackUpdates, stage boundaries) ---
  if (!Array.isArray(spec.steps) || spec.steps.length < 2 || spec.steps.length > 10) {
    throw scenarioError('scenario-steps-range', '/steps', 'steps must contain 2 to 10 entries');
  }
  const steps = [];
  const stepIndexById = new Map();
  const usedEdgeIds = new Set();
  const stageHistory = new Map(); // stageGroup -> Set<stage>

  for (let si = 0; si < spec.steps.length; si += 1) {
    const st = spec.steps[si];
    const ptr = `/steps/${si}`;
    assertPlainObject(st, ptr, 'step');
    if (st.citations !== undefined) {
      throw scenarioError('scenario-step-citation-forbidden', `${ptr}/citations`, 'steps cannot declare independent citations; bind via mechanismIds');
    }
    assertAllowedKeys(st, STEP_ALLOWED_KEYS, ptr);
    const id = assertId(st.id, `${ptr}/id`, 'step.id');
    if (stepIndexById.has(id)) {
      throw scenarioError('scenario-duplicate-id', `${ptr}/id`, `duplicate step id "${id}"`);
    }
    stepIndexById.set(id, si);

    const sTitle = assertNonEmptyString(st.title, `${ptr}/title`, 72, 'step.title');
    const shortLabel = assertOptionalString(st.shortLabel, `${ptr}/shortLabel`, 16, 'step.shortLabel') || `${si + 1}.${[...sTitle].slice(0, 4).join('')}`;
    const tone = assertTone(st.tone, `${ptr}/tone`, 'blue');
    const caption = assertNonEmptyString(st.caption, `${ptr}/caption`, 240, 'step.caption');

    if (!Array.isArray(st.mechanismIds) || st.mechanismIds.length === 0) {
      throw scenarioError('scenario-step-mechanisms', `${ptr}/mechanismIds`, `step "${id}" must reference >= 1 mechanismId`);
    }
    const mechanismIds = [];
    const stepMechSet = new Set();
    for (let mi = 0; mi < st.mechanismIds.length; mi += 1) {
      const mid = assertId(st.mechanismIds[mi], `${ptr}/mechanismIds/${mi}`, 'mechanismId');
      if (!mechById.has(mid)) {
        throw scenarioError('scenario-unknown-ref', `${ptr}/mechanismIds/${mi}`, `unknown mechanismId "${mid}"`);
      }
      if (!stepMechSet.has(mid)) {
        stepMechSet.add(mid);
        mechanismIds.push(mid);
      }
    }

    // Stage boundary enforcement per step (deduped step.mechanismIds)
    const stepGroupStages = new Map(); // stageGroup -> Set<stage>
    for (const mid of mechanismIds) {
      const m = mechById.get(mid);
      if (!m.stage || !m.stageGroup) continue;
      if (!stepGroupStages.has(m.stageGroup)) stepGroupStages.set(m.stageGroup, new Set());
      const seenInStep = stepGroupStages.get(m.stageGroup);
      if (seenInStep.size > 0 && !seenInStep.has(m.stage)) {
        throw scenarioError('scenario-stage-same-step', `${ptr}/mechanismIds`, `stageGroup "${m.stageGroup}" cannot advance multiple stages in the same step "${id}"`);
      }
      seenInStep.add(m.stage);
    }
    for (const [grp, stageSet] of stepGroupStages.entries()) {
      const [stage] = [...stageSet];
      if (!stageHistory.has(grp)) stageHistory.set(grp, new Set());
      const prevStages = stageHistory.get(grp);
      if (prevStages.has(stage)) {
        throw scenarioError('scenario-stage-duplicate', `${ptr}/mechanismIds`, `stageGroup "${grp}" repeats stage "${stage}" in step "${id}"`);
      }
      if (stage === 'acknowledge' && !prevStages.has('request')) {
        throw scenarioError('scenario-stage-order', `${ptr}/mechanismIds`, `stageGroup "${grp}" cannot execute "acknowledge" before an earlier "request"`);
      }
      if (stage === 'finalize' && !prevStages.has('acknowledge')) {
        throw scenarioError('scenario-stage-order', `${ptr}/mechanismIds`, `stageGroup "${grp}" cannot execute "finalize" before an earlier "acknowledge"`);
      }
      prevStages.add(stage);
    }

    // Active nodes override (optional)
    const activeNodes = {};
    if (st.activeNodes !== undefined) {
      assertPlainObject(st.activeNodes, `${ptr}/activeNodes`, 'activeNodes');
      for (const [nid, nt] of Object.entries(st.activeNodes)) {
        if (!nodeById.has(nid)) {
          throw scenarioError('scenario-unknown-ref', `${ptr}/activeNodes/${nid}`, `unknown node "${nid}"`);
        }
        activeNodes[nid] = assertTone(nt, `${ptr}/activeNodes/${nid}`, tone);
      }
    }

    // Highlight slots
    const highlightSlots = [];
    if (st.highlightSlots !== undefined) {
      if (!Array.isArray(st.highlightSlots)) {
        throw scenarioError('scenario-invalid-type', `${ptr}/highlightSlots`, 'highlightSlots must be an array');
      }
      for (let hi = 0; hi < st.highlightSlots.length; hi += 1) {
        const sid = assertId(st.highlightSlots[hi], `${ptr}/highlightSlots/${hi}`, 'slotId');
        if (!slotRegistry.has(sid)) {
          throw scenarioError('scenario-unknown-ref', `${ptr}/highlightSlots/${hi}`, `unknown slot "${sid}"`);
        }
        highlightSlots.push(sid);
      }
    }

    // Hops (0..4, unique edge per step, acyclic after[] with endpoint continuity)
    const hops = [];
    const hopById = new Map();
    const stepUsedEdges = new Set();
    if (st.hops !== undefined) {
      if (!Array.isArray(st.hops) || st.hops.length > 4) {
        throw scenarioError('scenario-hops-range', `${ptr}/hops`, 'step.hops must contain 0 to 4 items');
      }
      for (let hi = 0; hi < st.hops.length; hi += 1) {
        const h = st.hops[hi];
        const hPtr = `${ptr}/hops/${hi}`;
        assertPlainObject(h, hPtr, 'hop');
        if (h.citations !== undefined) {
          throw scenarioError('scenario-step-citation-forbidden', `${hPtr}/citations`, 'hops cannot declare independent citations');
        }
        assertAllowedKeys(h, HOP_ALLOWED_KEYS, hPtr);
        const hid = assertId(h.id, `${hPtr}/id`, 'hop.id');
        if (hopById.has(hid)) {
          throw scenarioError('scenario-duplicate-id', `${hPtr}/id`, `duplicate hop id "${hid}" in step "${id}"`);
        }
        const edgeId = assertId(h.edgeId, `${hPtr}/edgeId`, 'hop.edgeId');
        const edge = edgeById.get(edgeId);
        if (!edge) {
          throw scenarioError('scenario-unknown-ref', `${hPtr}/edgeId`, `unknown edge "${edgeId}"`);
        }
        if (stepUsedEdges.has(edgeId)) {
          throw scenarioError('scenario-duplicate-step-edge', `${hPtr}/edgeId`, `edge "${edgeId}" used multiple times in step "${id}"`);
        }
        stepUsedEdges.add(edgeId);
        usedEdgeIds.add(edgeId);

        let hopMechId = mechanismIds[0];
        if (h.mechanismId !== undefined && h.mechanismId !== null && h.mechanismId !== '') {
          hopMechId = assertId(h.mechanismId, `${hPtr}/mechanismId`, 'hop.mechanismId');
          if (!stepMechSet.has(hopMechId)) {
            throw scenarioError('scenario-hop-mechanism-not-in-step', `${hPtr}/mechanismId`, `hop "${hid}" binds mechanism "${hopMechId}" which is not listed in step "${id}".mechanismIds`);
          }
        }
        const hopMech = mechById.get(hopMechId);

        const capsule = assertNonEmptyString(h.capsule, `${hPtr}/capsule`, 48, 'hop.capsule');
        if (textDisplayUnits(capsule) > 28) {
          throw scenarioError('scenario-capsule-too-long', `${hPtr}/capsule`, `capsule "${capsule}" exceeds 28 display units (${textDisplayUnits(capsule).toFixed(1)})`);
        }
        const handle = assertOptionalString(h.handle, `${hPtr}/handle`, 48, 'hop.handle');
        const payload = assertOptionalString(h.payload, `${hPtr}/payload`, 120, 'hop.payload');
        const hTone = assertTone(h.tone, `${hPtr}/tone`, hopMech.tone || tone);

        const after = [];
        if (h.after !== undefined) {
          if (!Array.isArray(h.after)) {
            throw scenarioError('scenario-invalid-type', `${hPtr}/after`, 'hop.after must be an array of hop ids');
          }
          for (let ai = 0; ai < h.after.length; ai += 1) {
            after.push(assertId(h.after[ai], `${hPtr}/after/${ai}`, 'after hop id'));
          }
        }

        // Unique source owner resolution: edge with own citations -> edge:<id>, else mech:<hopMechId>
        const ownerId = edge.citations.length > 0 ? `edge:${edge.id}` : `mech:${hopMechId}`;

        const hopObj = {
          id: hid,
          edgeId,
          mechanismId: hopMechId,
          ownerId,
          capsule,
          handle,
          payload,
          tone: hTone,
          after,
          hopDepth: 0,
        };
        hopById.set(hid, hopObj);
        hops.push(hopObj);
      }

      // Validate after[] references, endpoint continuity, and acyclicity + compute topological depth
      for (let hi = 0; hi < hops.length; hi += 1) {
        const h = hops[hi];
        const curEdge = edgeById.get(h.edgeId);
        for (let ai = 0; ai < h.after.length; ai += 1) {
          const prevId = h.after[ai];
          const prev = hopById.get(prevId);
          if (!prev) {
            throw scenarioError('scenario-hop-after-unknown', `${ptr}/hops/${hi}/after/${ai}`, `hop "${h.id}" references unknown predecessor "${prevId}" in step "${id}"`);
          }
          const prevEdge = edgeById.get(prev.edgeId);
          if (prevEdge.to !== curEdge.from) {
            throw scenarioError('scenario-hop-after-disconnected', `${ptr}/hops/${hi}/after/${ai}`, `hop "${h.id}" starts at "${curEdge.from}" but predecessor "${prevId}" ends at "${prevEdge.to}"`);
          }
        }
      }

      const visitState = new Map(); // 0=unvisited, 1=visiting, 2=done
      const computeDepth = (hid) => {
        const stVis = visitState.get(hid) ?? 0;
        if (stVis === 1) {
          throw scenarioError('scenario-hop-after-cycle', `${ptr}/hops`, `cycle detected in step "${id}" hops.after involving "${hid}"`);
        }
        const hop = hopById.get(hid);
        if (stVis === 2) return hop.hopDepth;
        visitState.set(hid, 1);
        let maxPrev = -1;
        for (const pid of hop.after) {
          maxPrev = Math.max(maxPrev, computeDepth(pid));
        }
        hop.hopDepth = maxPrev + 1;
        visitState.set(hid, 2);
        return hop.hopDepth;
      };
      for (const h of hops) computeDepth(h.id);
    }

    // Field deltas (no duplicate key in same step)
    const fieldDeltas = [];
    const seenFieldWrites = new Set();
    if (st.fieldDeltas !== undefined) {
      if (!Array.isArray(st.fieldDeltas)) {
        throw scenarioError('scenario-invalid-type', `${ptr}/fieldDeltas`, 'fieldDeltas must be an array');
      }
      for (let fi = 0; fi < st.fieldDeltas.length; fi += 1) {
        const fd = st.fieldDeltas[fi];
        const fPtr = `${ptr}/fieldDeltas/${fi}`;
        assertPlainObject(fd, fPtr, 'fieldDelta');
        assertAllowedKeys(fd, new Set(['key', 'text', 'tone']), fPtr);
        const fKey = fd.key;
        if (typeof fKey !== 'string' || !initialFields.has(fKey)) {
          throw scenarioError('scenario-unknown-field-key', `${fPtr}/key`, `field key "${fKey}" is not declared in initialFields`);
        }
        if (seenFieldWrites.has(fKey)) {
          throw scenarioError('scenario-state-write-conflict', fPtr, `duplicate write to field "${fKey}" in step "${id}"`);
        }
        seenFieldWrites.add(fKey);
        fieldDeltas.push({
          key: fKey,
          text: assertNonEmptyString(fd.text, `${fPtr}/text`, 64, 'fieldDelta.text'),
          tone: assertTone(fd.tone, `${fPtr}/tone`, tone),
        });
      }
    }

    // Track updates (addressed by nodeId + blockId, whole-track replacement, no duplicate in same step)
    const trackUpdates = [];
    const seenTrackWrites = new Set();
    if (st.trackUpdates !== undefined) {
      if (!Array.isArray(st.trackUpdates)) {
        throw scenarioError('scenario-invalid-type', `${ptr}/trackUpdates`, 'trackUpdates must be an array');
      }
      for (let ti = 0; ti < st.trackUpdates.length; ti += 1) {
        const tu = st.trackUpdates[ti];
        const tPtr = `${ptr}/trackUpdates/${ti}`;
        assertPlainObject(tu, tPtr, 'trackUpdate');
        if (tu.citations !== undefined) {
          throw scenarioError('scenario-step-citation-forbidden', `${tPtr}/citations`, 'trackUpdates cannot declare citations');
        }
        assertAllowedKeys(tu, new Set(['nodeId', 'blockId', 'slots', 'updatedIndices']), tPtr);
        const nodeId = assertId(tu.nodeId, `${tPtr}/nodeId`, 'trackUpdate.nodeId');
        const blockId = assertId(tu.blockId, `${tPtr}/blockId`, 'trackUpdate.blockId');
        const trackKey = `${nodeId}.${blockId}`;
        const reg = trackRegistry.get(trackKey);
        if (!reg) {
          throw scenarioError('scenario-unknown-track', tPtr, `unknown track "${trackKey}"`);
        }
        if (seenTrackWrites.has(trackKey)) {
          throw scenarioError('scenario-track-write-conflict', tPtr, `duplicate update to track "${trackKey}" in step "${id}"`);
        }
        seenTrackWrites.add(trackKey);
        if (!Array.isArray(tu.slots) || tu.slots.length !== reg.slotCount) {
          throw scenarioError('scenario-track-slot-count', `${tPtr}/slots`, `track "${trackKey}" requires exactly ${reg.slotCount} slots`);
        }
        const normSlots = tu.slots.map((s, sIdx) => normalizeTrackSlot(s, `${tPtr}/slots/${sIdx}`));
        let updatedIndices = [];
        if (tu.updatedIndices !== undefined) {
          if (!Array.isArray(tu.updatedIndices)) {
            throw scenarioError('scenario-invalid-type', `${tPtr}/updatedIndices`, 'updatedIndices must be an array of slot indices');
          }
          for (let ui = 0; ui < tu.updatedIndices.length; ui += 1) {
            const idxVal = tu.updatedIndices[ui];
            if (!Number.isInteger(idxVal) || idxVal < 0 || idxVal >= reg.slotCount) {
              throw scenarioError('scenario-invalid-index', `${tPtr}/updatedIndices/${ui}`, `index ${idxVal} out of range [0, ${reg.slotCount - 1}]`);
            }
            updatedIndices.push(idxVal);
          }
        } else {
          updatedIndices = normSlots.map((s, idx) => (s.kind === 'active' ? idx : -1)).filter(x => x >= 0);
        }
        trackUpdates.push({ nodeId, blockId, trackKey, slots: normSlots, updatedIndices });
      }
    }

    // Derive implicit activeNodes from hops + highlighted slots + changed fields/tracks
    const derivedActiveNodes = { ...activeNodes };
    for (const h of hops) {
      const e = edgeById.get(h.edgeId);
      if (!derivedActiveNodes[e.from]) derivedActiveNodes[e.from] = h.tone;
      if (!derivedActiveNodes[e.to]) derivedActiveNodes[e.to] = h.tone;
    }
    for (const sid of highlightSlots) {
      const reg = slotRegistry.get(sid);
      if (!derivedActiveNodes[reg.nodeId]) derivedActiveNodes[reg.nodeId] = reg.item.tone;
    }
    for (const tu of trackUpdates) {
      if (!derivedActiveNodes[tu.nodeId]) derivedActiveNodes[tu.nodeId] = tone;
    }

    steps.push({
      index: si,
      id,
      shortLabel,
      title: sTitle,
      tone,
      mechanismIds,
      caption,
      activeNodes: derivedActiveNodes,
      highlightSlots,
      hops,
      fieldDeltas,
      trackUpdates,
    });
  }

  // Every declared physical edge must be exercised by at least one step
  for (let i = 0; i < edges.length; i += 1) {
    if (!usedEdgeIds.has(edges[i].id)) {
      throw scenarioError('scenario-unused-edge', `/edges/${i}`, `edge "${edges[i].id}" is never referenced by any step hop`);
    }
  }

  // Resolve entryStepId
  let entryStepIndex = 0;
  if (spec.entryStepId !== undefined) {
    const eid = assertId(spec.entryStepId, '/entryStepId', 'entryStepId');
    if (!stepIndexById.has(eid)) {
      throw scenarioError('scenario-unknown-ref', '/entryStepId', `entryStepId "${eid}" does not match any step`);
    }
    entryStepIndex = stepIndexById.get(eid);
  }

  // Deterministically precompute full step snapshots
  const curFields = new Map();
  for (const [k, v] of initialFields.entries()) curFields.set(k, { ...v });
  const curTracks = new Map();
  for (const [tk, slots] of initialTracks.entries()) curTracks.set(tk, slots.map(s => ({ ...s })));

  const snapshots = steps.map((st) => {
    const changedFields = new Set();
    for (const fd of st.fieldDeltas) {
      curFields.set(fd.key, { text: fd.text, tone: fd.tone });
      changedFields.add(fd.key);
    }
    const updatedTrackSlots = new Map();
    for (const tu of st.trackUpdates) {
      curTracks.set(tu.trackKey, tu.slots.map(s => ({ ...s })));
      updatedTrackSlots.set(tu.trackKey, [...tu.updatedIndices]);
    }
    const fieldsObj = {};
    for (const [k, v] of curFields.entries()) {
      fieldsObj[k] = { text: v.text, tone: v.tone, changed: changedFields.has(k) };
    }
    const tracksObj = {};
    for (const [tk, slots] of curTracks.entries()) {
      tracksObj[tk] = {
        slots: slots.map(s => ({ ...s })),
        updatedIndices: updatedTrackSlots.get(tk) ?? [],
      };
    }
    return {
      stepId: st.id,
      stepIndex: st.index,
      fields: fieldsObj,
      tracks: tracksObj,
    };
  });

  // Build unique source owner registry (node:<id>, mech:<id>, and edges with own citations edge:<id>)
  const sourceOwners = new Map();
  for (const n of nodes) {
    sourceOwners.set(n.itemId, {
      itemId: n.itemId,
      kind: 'node',
      title: n.popover.title,
      pills: n.popover.pills,
      body: n.popover.body,
      citations: n.citations,
    });
  }
  for (const m of mechanisms) {
    sourceOwners.set(m.itemId, {
      itemId: m.itemId,
      kind: 'mechanism',
      title: m.title,
      pills: m.pills,
      body: m.body,
      citations: m.citations,
    });
  }
  for (const e of edges) {
    if (e.itemId) {
      sourceOwners.set(e.itemId, {
        itemId: e.itemId,
        kind: 'edge',
        title: `${nodeById.get(e.from).title} → ${nodeById.get(e.to).title}（${e.action}）`,
        pills: [{ text: e.action, tone: e.tone }],
        body: e.summary || `${nodeById.get(e.from).title} 经 ${e.action} 指向 ${nodeById.get(e.to).title}。`,
        citations: e.citations,
      });
    }
  }

  return {
    diagramId,
    title,
    subtitle,
    scenarioBadge,
    defaultTheme,
    citationMode,
    entryStepIndex,
    entryStepId: steps[entryStepIndex].id,
    columns,
    zones,
    nodes,
    edges,
    mechanisms,
    steps,
    snapshots,
    initialFields,
    initialTracks,
    sourceOwners,
    maps: {
      colIndexById,
      colToZone,
      nodeById,
      edgeById,
      mechById,
      slotRegistry,
      trackRegistry,
      stepIndexById,
    },
  };
}
