/**
 * Deterministic 3-Pass automatic SVG user-coordinate layout engine for
 * `live-diagram` `scenario` diagrams.
 *
 * Guarantees:
 *   - Zero manual coordinates in input specs
 *   - Static locked card dimensions across all steps (card-invariance)
 *   - Exclusive horizontal height bands per cross-column edge
 *   - Separated same-side ports (>= 16u, >= 12u from card corners)
 *   - Same-column vertical edges with top/bottom ports & wide-capsule zone clearance
 *   - Clean dashed zone border cutouts where cross-zone routes intersect
 *   - Render-time verification via shared checkScenarioLayoutGeometry()
 */
import {
  checkScenarioLayoutGeometry,
  computeMarkerArrowEnvelope,
  computeMarkerArrowTip,
  SCENARIO_CAPSULE_CLEARANCE,
  SCENARIO_CAPSULE_SHADOW_PAD,
} from './diagram-geometry.mjs';
import { scenarioError, textDisplayUnits } from './scenario-model.mjs';

const CARD_MIN_W = 212;
const CARD_MIN_W_4COL = 184;
const CARD_MAX_W = 286;
const CARD_PAD_X = 12;
const CARD_TOP_BAR_H = 4.5;
const CARD_HEADER_H = 54;
const CARD_FOOTER_LINE_H = 16;
const BLOCK_GAP = 10;

const ZONE_PAD_X = 13;
const ZONE_PAD_TOP = 32;
const ZONE_PAD_BOTTOM = 16;
const ZONE_PILL_H = 24;

const CAPSULE_H = 28;
const CAPSULE_BAND_H = 46; // 28 + 18 breathing space (shadow 4*2 + clearance 6 + margin 4)
const PORT_MIN_GAP = 16;
const PORT_CORNER_PAD = 14;
const TURN_LEAD = 11;
const JOG_TRACK_STEP = 6;
const CUTOUT_HALF_H = 11;
const CANVAS_PAD_X = 10;
const CANVAS_PAD_TOP = 28;
const CANVAS_PAD_BOTTOM = 18;
const CANVAS_MAX_DIM = 4096;

const MARKER_CFG = {
  refX: 8.2,
  refY: 5,
  markerWidth: 6.5,
  markerHeight: 6.5,
  viewBoxWidth: 10,
  viewBoxHeight: 10,
  tipX: 8.8,
  tipY: 5,
  strokeWidth: 2,
};

export function measureCapsuleWidth(text) {
  return Math.max(88, Math.ceil(textDisplayUnits(text) * 6.8 + 22));
}

function computeHeadBadgeWidth(units) {
  return Math.min(96, Math.max(48, Math.ceil((units ?? 6) * 5.8 + 16)));
}

function measurePillWidth(text, charPx = 6.5, pad = 20) {
  return Math.max(54, Math.ceil(textDisplayUnits(text) * charPx + pad));
}

function charUnits(ch) {
  return /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1.85 : 1.0;
}

/**
 * Deterministic word/grapheme-aware line wrapper using textDisplayUnits.
 */
export function wrapTextLines(text, maxUnits, maxLines = 3) {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const chars = [...clean];
  const lines = [];
  let cur = '';
  let curUnits = 0;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '\n') {
      lines.push(cur.trim());
      cur = '';
      curUnits = 0;
      continue;
    }
    const cu = charUnits(ch);
    if (cur && curUnits + cu > maxUnits) {
      // Try soft break on whitespace inside current line
      const lastSpace = cur.lastIndexOf(' ');
      if (lastSpace > Math.floor(cur.length * 0.45)) {
        const head = cur.slice(0, lastSpace).trim();
        const tail = cur.slice(lastSpace + 1) + ch;
        lines.push(head);
        cur = tail.trimStart();
        curUnits = textDisplayUnits(cur);
      } else {
        lines.push(cur.trim());
        cur = ch === ' ' ? '' : ch;
        curUnits = textDisplayUnits(cur);
      }
    } else {
      cur += ch;
      curUnits += cu;
    }
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines;
}

function snap4(v) {
  return Math.round(v / 4) * 4;
}

function mergeIntervals(intervals) {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = out[out.length - 1];
    if (sorted[i][0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], sorted[i][1]);
    } else {
      out.push(sorted[i].slice());
    }
  }
  return out;
}

/**
 * Computes full deterministic geometry for all columns, zones, cards, blocks,
 * corridors, routes, capsules, and validates every step with checkScenarioLayoutGeometry().
 */
export function computeScenarioLayout(model) {
  const { columns, zones, nodes, edges, steps, snapshots, maps } = model;
  const { nodeById, edgeById, colToZone } = maps;

  // Gather max text widths per field key & per track slot across ALL steps
  const maxFieldUnits = new Map();
  for (const [k, v] of model.initialFields.entries()) {
    maxFieldUnits.set(k, textDisplayUnits(v.text));
  }
  for (const snap of snapshots) {
    for (const [k, v] of Object.entries(snap.fields)) {
      maxFieldUnits.set(k, Math.max(maxFieldUnits.get(k) ?? 0, textDisplayUnits(v.text)));
    }
  }

  const maxTrackLineStats = new Map(); // trackKey -> { maxTagUnits, maxTextUnits, maxSubUnits, hasSub }
  for (const [tk, slots] of model.initialTracks.entries()) {
    const st = { maxTagUnits: 0, maxTextUnits: 0, maxSubUnits: 0, hasSub: false };
    for (const s of slots) {
      st.maxTagUnits = Math.max(st.maxTagUnits, textDisplayUnits(s.tag));
      st.maxTextUnits = Math.max(st.maxTextUnits, textDisplayUnits(s.text));
      st.maxSubUnits = Math.max(st.maxSubUnits, textDisplayUnits(s.sub));
      if (s.sub) st.hasSub = true;
    }
    maxTrackLineStats.set(tk, st);
  }
  for (const snap of snapshots) {
    for (const [tk, tr] of Object.entries(snap.tracks)) {
      const st = maxTrackLineStats.get(tk) ?? { maxTagUnits: 0, maxTextUnits: 0, maxSubUnits: 0, hasSub: false };
      for (const s of tr.slots) {
        st.maxTagUnits = Math.max(st.maxTagUnits, textDisplayUnits(s.tag));
        st.maxTextUnits = Math.max(st.maxTextUnits, textDisplayUnits(s.text));
        st.maxSubUnits = Math.max(st.maxSubUnits, textDisplayUnits(s.sub));
        if (s.sub) st.hasSub = true;
      }
      maxTrackLineStats.set(tk, st);
    }
  }

  // Max capsule width per physical edge across all steps
  const maxEdgeCapW = new Map();
  for (const e of edges) maxEdgeCapW.set(e.id, 96);
  for (const st of steps) {
    for (const h of st.hops) {
      const w = measureCapsuleWidth(h.capsule);
      if (w > (maxEdgeCapW.get(h.edgeId) ?? 0)) maxEdgeCapW.set(h.edgeId, w);
    }
  }

  // --- Pass 1: Determine column widths & locked card heights ---
  const cardMinW = columns.length >= 4 ? CARD_MIN_W_4COL : CARD_MIN_W;
  const colWidths = columns.map(() => cardMinW);

  // First pass on needed width per node
  for (const n of nodes) {
    let needW = cardMinW;
    const headBadgeW = n.headBadge ? computeHeadBadgeWidth(maxFieldUnits.get(n.headBadge.key)) : 0;
    const titleNeed = Math.ceil(textDisplayUnits(n.title) * 7.8) + 26 + (headBadgeW ? headBadgeW + 10 : 0);
    const codeNeed = n.code ? Math.ceil(textDisplayUnits(n.code) * 6.4) + 28 : 0;
    needW = Math.max(needW, titleNeed, codeNeed);

    for (const b of n.blocks) {
      if (b.kind === 'slots') {
        for (const item of b.items) {
          const tPx = item.monoTitle ? 6.5 : 7.0;
          needW = Math.max(
            needW,
            Math.ceil(textDisplayUnits(item.title) * tPx) + 46,
            Math.ceil(textDisplayUnits(item.kicker) * 5.8) + 46,
            Math.ceil(textDisplayUnits(item.desc) * 6.0) + 46,
          );
        }
      } else if (b.kind === 'fields') {
        for (const f of b.items) {
          const valW = Math.ceil((maxFieldUnits.get(f.key) ?? 6) * 6.4 + (f.style === 'pill' ? 24 : 10));
          const lblW = Math.ceil(textDisplayUnits(f.label) * 6.4 + 16);
          needW = Math.max(needW, lblW + valW + 28);
        }
      } else if (b.kind === 'track') {
        const st = maxTrackLineStats.get(b.trackKey);
        if (st) {
          needW = Math.max(
            needW,
            Math.ceil(st.maxTagUnits * 6.2) + 44,
            Math.ceil(st.maxTextUnits * 6.6) + 44,
            Math.ceil(st.maxSubUnits * 5.9) + 44,
          );
        }
      }
    }
    colWidths[n.colIndex] = Math.max(colWidths[n.colIndex], Math.min(CARD_MAX_W, needW));
  }

  // Same-column vertical edge capsules must fit comfortably inside column width (so they stay >= 6u inside zone)
  for (const e of edges) {
    if (e.kind === 'down' || e.kind === 'up') {
      const cIdx = nodeById.get(e.from).colIndex;
      const capEnvW = (maxEdgeCapW.get(e.id) ?? 96) + 2 * SCENARIO_CAPSULE_SHADOW_PAD;
      if (capEnvW > CARD_MAX_W + 40) {
        throw scenarioError('scenario-content-capacity', `/edges`, `vertical edge "${e.id}" capsule width ${capEnvW}u exceeds column budget`);
      }
      colWidths[cIdx] = Math.max(colWidths[cIdx], Math.min(CARD_MAX_W + 40, Math.ceil(capEnvW + 8)));
    }
  }

  // Count ports per (nodeId, side) to ensure card height can fit all ports at >= 16u spacing
  const portCounts = new Map(); // "nodeId:left|right" -> count
  for (const e of edges) {
    if (e.kind === 'forward') {
      portCounts.set(`${e.from}:right`, (portCounts.get(`${e.from}:right`) ?? 0) + 1);
      portCounts.set(`${e.to}:left`, (portCounts.get(`${e.to}:left`) ?? 0) + 1);
    } else if (e.kind === 'reverse') {
      portCounts.set(`${e.from}:left`, (portCounts.get(`${e.from}:left`) ?? 0) + 1);
      portCounts.set(`${e.to}:right`, (portCounts.get(`${e.to}:right`) ?? 0) + 1);
    }
  }

  // Build locked block layouts inside each card
  const nodeLayouts = new Map(); // nodeId -> { x, y, w, h, headBadgeRect, blocks[], footerLines[], slotRects }
  for (let ni = 0; ni < nodes.length; ni += 1) {
    const n = nodes[ni];
    const cardW = colWidths[n.colIndex];
    const innerW = cardW - 2 * CARD_PAD_X;
    let curY = CARD_HEADER_H + 6;
    const blockLayouts = [];
    const slotRects = new Map();

    // If card has no blocks and has summary, render summary inside body
    let summaryLines = [];
    if (n.blocks.length === 0 && n.summary) {
      const maxUnits = Math.floor((innerW - 8) / 6.3);
      summaryLines = wrapTextLines(n.summary, maxUnits, 4);
      if (summaryLines.length > 4) {
        throw scenarioError('scenario-content-capacity', `/nodes/${ni}/summary`, `node "${n.id}" summary exceeds 4 wrapped lines`);
      }
      curY += summaryLines.length * 17 + 8;
    }

    for (let bi = 0; bi < n.blocks.length; bi += 1) {
      const b = n.blocks[bi];
      const blockY = curY;
      if (b.kind === 'text') {
        const labelH = b.label ? 18 : 0;
        const maxUnits = Math.floor((innerW - 20) / 6.3);
        const lines = wrapTextLines(b.text, maxUnits, 4);
        if (lines.length > 4) {
          throw scenarioError('scenario-content-capacity', `/nodes/${ni}/blocks/${bi}/text`, `text block "${b.id}" exceeds 4 wrapped lines`);
        }
        const h = Math.max(44, 14 + labelH + lines.length * 16 + 10);
        blockLayouts.push({ ...b, relY: blockY, w: innerW, h, lines });
        curY += h + BLOCK_GAP;
      } else if (b.kind === 'slots') {
        const itemLayouts = [];
        let sy = blockY;
        for (let si = 0; si < b.items.length; si += 1) {
          const item = b.items[si];
          const titleUnitsBudget = Math.floor((innerW - 22) / (item.monoTitle ? 6.6 : 7.0));
          if (textDisplayUnits(item.title) > titleUnitsBudget + 1.5) {
            throw scenarioError('scenario-content-capacity', `/nodes/${ni}/blocks/${bi}/items/${si}/title`, `slot "${item.id}" title "${item.title}" overflows card width`);
          }
          const descMaxUnits = Math.floor((innerW - 22) / 6.2);
          const descLines = item.desc ? wrapTextLines(item.desc, descMaxUnits, 2) : [];
          if (descLines.length > 2) {
            throw scenarioError('scenario-content-capacity', `/nodes/${ni}/blocks/${bi}/items/${si}/desc`, `slot "${item.id}" desc exceeds 2 wrapped lines`);
          }
          const hasKicker = Boolean(item.kicker);
          const ih = 16 + (hasKicker ? 17 : 0) + 20 + (descLines.length > 0 ? descLines.length * 16 + 4 : 4);
          const slotH = Math.max(58, ih);
          const sl = { ...item, relY: sy, w: innerW, h: slotH, descLines };
          itemLayouts.push(sl);
          slotRects.set(item.id, { relY: sy, h: slotH, centerRelY: sy + slotH / 2 });
          sy += slotH + 8;
        }
        const totalH = sy - blockY - 8;
        blockLayouts.push({ ...b, relY: blockY, w: innerW, h: totalH, items: itemLayouts });
        curY += totalH + BLOCK_GAP;
      } else if (b.kind === 'fields') {
        if (b.layout === 'summary') {
          const rowH = 30;
          const totalH = 12 + b.items.length * rowH + 6;
          const rows = b.items.map((f, fi) => ({
            ...f,
            relY: blockY + 8 + fi * rowH,
            h: rowH - 4,
            labelW: Math.max(40, Math.ceil(textDisplayUnits(f.label) * 6.2 + 12)),
          }));
          blockLayouts.push({ ...b, relY: blockY, w: innerW, h: totalH, items: rows });
          curY += totalH + BLOCK_GAP;
        } else {
          const rowH = 36;
          const rows = [];
          let fy = blockY;
          for (const f of b.items) {
            const lblPx = Math.ceil(textDisplayUnits(f.label) * 6.4) + 26;
            const maxPillW = Math.min(Math.max(48, innerW - 24), Math.max(Math.floor(innerW * 0.52), innerW - lblPx));
            const pillW = Math.min(maxPillW, Math.max(66, Math.ceil((maxFieldUnits.get(f.key) ?? 6) * 6.3 + 20)));
            rows.push({ ...f, relY: fy, w: innerW, h: rowH, pillW });
            fy += rowH + 6;
          }
          const totalH = fy - blockY - 6;
          blockLayouts.push({ ...b, relY: blockY, w: innerW, h: totalH, items: rows });
          curY += totalH + BLOCK_GAP;
        }
      } else if (b.kind === 'track') {
        const headingH = b.heading ? 18 : 0;
        const st = maxTrackLineStats.get(b.trackKey) ?? { hasSub: false };
        const slotH = st.hasSub ? 64 : 48;
        const slotGap = 8;
        const slotsRel = [];
        let ty = blockY + headingH;
        for (let si = 0; si < b.slotCount; si += 1) {
          slotsRel.push({ index: si, relY: ty, w: innerW, h: slotH });
          ty += slotH + slotGap;
        }
        const totalH = ty - blockY - slotGap;
        blockLayouts.push({ ...b, relY: blockY, w: innerW, h: totalH, headingH, slots: slotsRel });
        curY += totalH + BLOCK_GAP;
      }
    }

    let footerLines = [];
    if (n.footerNote) {
      const fMax = Math.floor((innerW - 4) / 6.1);
      footerLines = wrapTextLines(n.footerNote, fMax, 2);
      if (footerLines.length > 2) {
        throw scenarioError('scenario-content-capacity', `/nodes/${ni}/footerNote`, `node "${n.id}" footerNote exceeds 2 lines`);
      }
      curY += 2 + footerLines.length * CARD_FOOTER_LINE_H;
    }

    const leftPorts = portCounts.get(`${n.id}:left`) ?? 0;
    const rightPorts = portCounts.get(`${n.id}:right`) ?? 0;
    const maxSidePorts = Math.max(leftPorts, rightPorts);
    const minPortCardH = maxSidePorts > 0 ? 2 * PORT_CORNER_PAD + (maxSidePorts - 1) * PORT_MIN_GAP + 24 : 84;
    const cardH = Math.max(88, curY + 12, minPortCardH);

    const headBadgeW = n.headBadge ? computeHeadBadgeWidth(maxFieldUnits.get(n.headBadge.key)) : 0;

    nodeLayouts.set(n.id, {
      id: n.id,
      colIndex: n.colIndex,
      rowIndex: n.rowIndex,
      x: 0,
      y: 0,
      w: cardW,
      h: cardH,
      headBadgeW,
      summaryLines,
      blocks: blockLayouts,
      footerLines,
      slotRects,
    });
  }

  // --- Pass 2: Vertical card stacking per column, zone envelopes & corridor widths ---
  const vertEdgeBetween = new Map(); // "colIdx:rowIdx" -> edge
  for (const e of edges) {
    if (e.kind === 'down' || e.kind === 'up') {
      const fn = nodeById.get(e.from);
      const tn = nodeById.get(e.to);
      vertEdgeBetween.set(`${fn.colIndex}:${Math.min(fn.rowIndex, tn.rowIndex)}`, e);
    }
  }

  const colStackHeights = [];
  for (let ci = 0; ci < columns.length; ci += 1) {
    const col = columns[ci];
    let y = 0;
    for (let ri = 0; ri < col.nodeIds.length; ri += 1) {
      const nl = nodeLayouts.get(col.nodeIds[ri]);
      nl.y = y;
      y += nl.h;
      if (ri < col.nodeIds.length - 1) {
        const ve = vertEdgeBetween.get(`${ci}:${ri}`);
        y += ve ? 72 : 24;
      }
    }
    colStackHeights.push(y);
  }

  const maxStackH = Math.max(...colStackHeights);
  const topOriginY = CANVAS_PAD_TOP + (zones.length > 0 ? ZONE_PAD_TOP : 12);

  // Center shorter columns vertically within the tallest column stack for clean visual balance
  for (let ci = 0; ci < columns.length; ci += 1) {
    const offsetY = topOriginY + Math.floor((maxStackH - colStackHeights[ci]) / 2);
    for (const nid of columns[ci].nodeIds) {
      nodeLayouts.get(nid).y += offsetY;
    }
  }

  // Group cross-column edges per corridor
  const corridorEdges = Array.from({ length: columns.length - 1 }, () => []);
  for (const e of edges) {
    if (e.kind === 'forward' || e.kind === 'reverse') {
      corridorEdges[e.corridorIndex].push(e);
    }
  }

  // --- Allocate exclusive horizontal laneY per corridor edge & separated port Ys per card side ---
  const routePlans = new Map(); // edgeId -> { edge, pts, laneY, capX, capY, capW, capH, startPt, endPt, arrowTip, arrowEnvelope, intraZoneId, isReverse }
  let maxContentBottomY = topOriginY + maxStackH;

  // Helper to get preferred Y for an edge endpoint
  const preferredEndY = (nodeId, slotId) => {
    const nl = nodeLayouts.get(nodeId);
    if (slotId && nl.slotRects.has(slotId)) {
      return nl.y + nl.slotRects.get(slotId).centerRelY;
    }
    return nl.y + nl.h / 2;
  };

  // Assign exclusive laneY for every cross-column edge (depends only on vertical card/slot layout)
  const edgeLaneY = new Map();
  const minLaneY = topOriginY + 20;
  for (let ci = 0; ci < corridorEdges.length; ci += 1) {
    const items = corridorEdges[ci].map(e => ({
      edge: e,
      prefY: (preferredEndY(e.from, e.fromSlot) + preferredEndY(e.to, e.toSlot)) / 2,
    }));
    items.sort((a, b) => (a.prefY - b.prefY) || a.edge.id.localeCompare(b.edge.id));

    const taken = [];
    for (const it of items) {
      const target = snap4(Math.max(minLaneY, it.prefY));
      let bestY = null;
      // Search outward on 4px grid for nearest conflict-free horizontal band
      for (let delta = 0; delta <= 1600; delta += 4) {
        const cands = delta === 0 ? [target] : [target - delta, target + delta];
        for (const cy of cands) {
          if (cy < minLaneY) continue;
          if (taken.every(ty => Math.abs(cy - ty) >= CAPSULE_BAND_H)) {
            bestY = cy;
            break;
          }
        }
        if (bestY !== null) break;
      }
      taken.push(bestY);
      edgeLaneY.set(it.edge.id, bestY);
      maxContentBottomY = Math.max(maxContentBottomY, bestY + CAPSULE_H / 2 + SCENARIO_CAPSULE_SHADOW_PAD + SCENARIO_CAPSULE_CLEARANCE);
    }
  }

  // Spread port Ys per (nodeId, side) with >= PORT_MIN_GAP separation
  const portYAssignments = new Map(); // "edgeId:start|end" -> y
  const sideGroups = new Map(); // "nodeId:left|right" -> Array<{ edgeId, endKind, prefY, laneY }>
  const pushSide = (nodeId, side, rec) => {
    const k = `${nodeId}:${side}`;
    if (!sideGroups.has(k)) sideGroups.set(k, []);
    sideGroups.get(k).push(rec);
  };
  for (const e of edges) {
    if (e.kind === 'forward') {
      pushSide(e.from, 'right', { edgeId: e.id, endKind: 'start', prefY: preferredEndY(e.from, e.fromSlot), laneY: edgeLaneY.get(e.id) });
      pushSide(e.to, 'left', { edgeId: e.id, endKind: 'end', prefY: preferredEndY(e.to, e.toSlot), laneY: edgeLaneY.get(e.id) });
    } else if (e.kind === 'reverse') {
      pushSide(e.from, 'left', { edgeId: e.id, endKind: 'start', prefY: preferredEndY(e.from, e.fromSlot), laneY: edgeLaneY.get(e.id) });
      pushSide(e.to, 'right', { edgeId: e.id, endKind: 'end', prefY: preferredEndY(e.to, e.toSlot), laneY: edgeLaneY.get(e.id) });
    }
  }

  for (const [k, list] of sideGroups.entries()) {
    const [nodeId] = k.split(':');
    const nl = nodeLayouts.get(nodeId);
    const lo = nl.y + PORT_CORNER_PAD;
    const hi = nl.y + nl.h - PORT_CORNER_PAD;

    // Sort by preferred slot/lane order, then edgeId for determinism
    list.sort((a, b) => (a.prefY - b.prefY) || (a.laneY - b.laneY) || a.edgeId.localeCompare(b.edgeId));

    // Snap each port near its preferred Y, then push apart to guarantee >= PORT_MIN_GAP
    const ys = list.map(it => Math.max(lo, Math.min(hi, Math.round(it.prefY))));
    for (let i = 1; i < ys.length; i += 1) {
      if (ys[i] < ys[i - 1] + PORT_MIN_GAP) ys[i] = ys[i - 1] + PORT_MIN_GAP;
    }
    if (ys.length > 0 && ys[ys.length - 1] > hi) {
      const shift = ys[ys.length - 1] - hi;
      for (let i = 0; i < ys.length; i += 1) ys[i] = Math.max(lo, ys[i] - shift);
      // Forward pass again if clamped
      for (let i = 1; i < ys.length; i += 1) {
        if (ys[i] < ys[i - 1] + PORT_MIN_GAP) ys[i] = ys[i - 1] + PORT_MIN_GAP;
      }
    }

    for (let i = 0; i < list.length; i += 1) {
      portYAssignments.set(`${list[i].edgeId}:${list[i].endKind}`, ys[i]);
    }
  }

  // Compute each corridor's width (empty corridors skip capsule/turn reservation; active corridors use exact left/right jog counts)
  const corridorMeta = [];
  const colX = new Array(columns.length).fill(0);
  const hasLeftZone = colToZone.has(0);
  colX[0] = CANVAS_PAD_X + (hasLeftZone ? ZONE_PAD_X : 0);

  for (let ci = 0; ci < columns.length - 1; ci += 1) {
    const cEdges = corridorEdges[ci];
    const zL = colToZone.get(ci) ?? null;
    const zR = colToZone.get(ci + 1) ?? null;
    const sameZone = Boolean(zL && zL === zR);
    const leftBorderPad = (!sameZone && zL) ? ZONE_PAD_X : 0;
    const rightBorderPad = (!sameZone && zR) ? ZONE_PAD_X : 0;

    let corridorW;
    let turnW = 0;
    let capCenterX;
    const xL = colX[ci] + colWidths[ci];

    if (cEdges.length === 0) {
      corridorW = sameZone ? 24 : (leftBorderPad + 12 + rightBorderPad);
      capCenterX = xL + corridorW / 2;
    } else {
      let maxCapW = 88;
      let leftJogs = 0;
      let rightJogs = 0;
      for (const e of cEdges) {
        maxCapW = Math.max(maxCapW, maxEdgeCapW.get(e.id) ?? 96);
        const laneY = edgeLaneY.get(e.id);
        const isRev = e.kind === 'reverse';
        const lY = portYAssignments.get(`${e.id}:${isRev ? 'end' : 'start'}`);
        const rY = portYAssignments.get(`${e.id}:${isRev ? 'start' : 'end'}`);
        if (Math.abs(lY - laneY) > 1.5) leftJogs += 1;
        if (Math.abs(rY - laneY) > 1.5) rightJogs += 1;
      }
      const capClearEachSide = SCENARIO_CAPSULE_SHADOW_PAD + SCENARIO_CAPSULE_CLEARANCE + 1;
      const leftTurnW = leftJogs > 0 ? (TURN_LEAD + (leftJogs - 1) * JOG_TRACK_STEP) : 0;
      const rightTurnW = rightJogs > 0 ? (TURN_LEAD + (rightJogs - 1) * JOG_TRACK_STEP) : 0;
      const leftSideW = leftJogs > 0 ? (leftTurnW + capClearEachSide) : Math.max(14, capClearEachSide);
      const rightSideW = rightJogs > 0 ? (rightTurnW + capClearEachSide) : Math.max(14, capClearEachSide);
      turnW = Math.max(leftTurnW, rightTurnW);
      corridorW = Math.max(
        136,
        leftBorderPad + leftSideW + maxCapW + rightSideW + rightBorderPad,
      );
      const capRegionLeft = xL + leftBorderPad + leftSideW;
      const capRegionRight = (xL + corridorW) - rightBorderPad - rightSideW;
      capCenterX = (capRegionLeft + capRegionRight) / 2;
    }

    const xR = xL + corridorW;
    colX[ci + 1] = xR;

    corridorMeta.push({
      index: ci,
      xL,
      xR,
      leftBorderX: leftBorderPad ? xL + leftBorderPad : null,
      rightBorderX: rightBorderPad ? xR - rightBorderPad : null,
      leftZoneId: sameZone ? null : zL,
      rightZoneId: sameZone ? null : zR,
      intraZoneId: sameZone ? zL : null,
      turnW,
      capCenterX,
      edges: cEdges,
    });
  }

  for (const n of nodes) {
    nodeLayouts.get(n.id).x = colX[n.colIndex];
  }

  // Finalize full port coordinates now that node x positions are known
  const portAssignments = new Map(); // "edgeId:start|end" -> { x, y }
  for (const [k, list] of sideGroups.entries()) {
    const [nodeId, side] = k.split(':');
    const nl = nodeLayouts.get(nodeId);
    const px = side === 'left' ? nl.x : nl.x + nl.w;
    for (const it of list) {
      const pk = `${it.edgeId}:${it.endKind}`;
      portAssignments.set(pk, { x: px, y: portYAssignments.get(pk) });
    }
  }

  // --- Pass 3: Build pure orthogonal straight-segment routes & zone border cutouts ---
  const zoneCutouts = new Map(); // "zoneId:left|right" -> Array<[yStart, yEnd]>
  const addCutout = (zoneId, side, y) => {
    if (!zoneId) return;
    const key = `${zoneId}:${side}`;
    if (!zoneCutouts.has(key)) zoneCutouts.set(key, []);
    zoneCutouts.get(key).push([y - CUTOUT_HALF_H, y + CUTOUT_HALF_H]);
  };

  for (const cm of corridorMeta) {
    // Assign distinct vertical jog X tracks in left & right turn zones (outside zone borders!)
    const leftTurnBase = (cm.leftBorderX ?? cm.xL) + TURN_LEAD;
    const rightTurnBase = (cm.rightBorderX ?? cm.xR) - TURN_LEAD;

    const sortedEdges = [...cm.edges].sort((a, b) => (edgeLaneY.get(a.id) - edgeLaneY.get(b.id)) || a.id.localeCompare(b.id));
    let leftTrackIdx = 0;
    let rightTrackIdx = 0;

    for (const e of sortedEdges) {
      const startPt = portAssignments.get(`${e.id}:start`);
      const endPt = portAssignments.get(`${e.id}:end`);
      const laneY = edgeLaneY.get(e.id);
      const isReverse = e.kind === 'reverse';

      const leftPortY = isReverse ? endPt.y : startPt.y;
      const rightPortY = isReverse ? startPt.y : endPt.y;

      // Record clean horizontal cutouts where route crosses zone borders
      if (cm.leftZoneId) addCutout(cm.leftZoneId, 'right', leftPortY);
      if (cm.rightZoneId) addCutout(cm.rightZoneId, 'left', rightPortY);

      const needLeftJog = Math.abs(leftPortY - laneY) > 1.5;
      const needRightJog = Math.abs(rightPortY - laneY) > 1.5;

      const jogLeftX = needLeftJog ? leftTurnBase + (leftTrackIdx++) * JOG_TRACK_STEP : null;
      const jogRightX = needRightJog ? rightTurnBase - (rightTrackIdx++) * JOG_TRACK_STEP : null;

      // Build forward L->R points first, then reverse if edge is reverse
      const ptsLR = [[cm.xL, leftPortY]];
      if (needLeftJog) {
        ptsLR.push([jogLeftX, leftPortY], [jogLeftX, laneY]);
      } else {
        ptsLR[0][1] = laneY;
      }
      if (needRightJog) {
        ptsLR.push([jogRightX, laneY], [jogRightX, rightPortY], [cm.xR, rightPortY]);
      } else {
        ptsLR.push([cm.xR, laneY]);
      }

      const rawPts = isReverse ? ptsLR.slice().reverse() : ptsLR;

      // Inset target endpoint by 1.2u so marker tip lands squarely on target card boundary
      const pts = rawPts.map(p => [p[0], p[1]]);
      const last = pts[pts.length - 1];
      const prev = pts[pts.length - 2];
      const dx = last[0] - prev[0];
      const dy = last[1] - prev[1];
      const segLen = Math.hypot(dx, dy);
      if (segLen > 4) {
        const inset = 1.2;
        last[0] -= (dx / segLen) * inset;
        last[1] -= (dy / segLen) * inset;
      }

      const arrowTip = computeMarkerArrowTip(prev[0], prev[1], last[0], last[1], MARKER_CFG);
      const arrowEnvelope = computeMarkerArrowEnvelope(prev[0], prev[1], last[0], last[1], MARKER_CFG);

      const maxCapW = maxEdgeCapW.get(e.id) ?? 110;
      routePlans.set(e.id, {
        edge: e,
        pts,
        laneY,
        capCenterX: cm.capCenterX,
        capCenterY: laneY,
        maxCapW,
        capH: CAPSULE_H,
        intraZoneId: cm.intraZoneId,
        isReverse,
        isVertical: false,
        arrowTip,
        arrowEnvelope,
      });
    }
  }

  // Same-column vertical edges (top/bottom center ports)
  for (const e of edges) {
    if (e.kind !== 'down' && e.kind !== 'up') continue;
    const fn = nodeLayouts.get(e.from);
    const tn = nodeLayouts.get(e.to);
    const cx = fn.x + fn.w / 2;
    const isDown = e.kind === 'down';
    const startY = isDown ? fn.y + fn.h : fn.y;
    const endYRaw = isDown ? tn.y : tn.y + tn.h;
    const endY = isDown ? endYRaw - 1.2 : endYRaw + 1.2;
    const midY = (startY + endYRaw) / 2;
    const pts = [[cx, startY], [cx, endY]];
    const arrowTip = computeMarkerArrowTip(cx, startY, cx, endY, MARKER_CFG);
    const arrowEnvelope = computeMarkerArrowEnvelope(cx, startY, cx, endY, MARKER_CFG);
    const zoneId = colToZone.get(fn.colIndex) ?? null;

    routePlans.set(e.id, {
      edge: e,
      pts,
      laneY: midY,
      capCenterX: cx,
      capCenterY: midY,
      maxCapW: maxEdgeCapW.get(e.id) ?? 110,
      capH: CAPSULE_H,
      intraZoneId: zoneId,
      isReverse: !isDown,
      isVertical: true,
      arrowTip,
      arrowEnvelope,
    });
  }

  // --- Finalize Zone rectangles & cutout visible dashed segments ---
  const zoneLayouts = [];
  const zoneSegments = [];
  for (const z of zones) {
    const x1 = colX[z.startCol] - ZONE_PAD_X;
    const x2 = colX[z.endCol] + colWidths[z.endCol] + ZONE_PAD_X;
    const memberNodeIds = [];
    let minY = Infinity;
    let maxY = -Infinity;
    for (let ci = z.startCol; ci <= z.endCol; ci += 1) {
      for (const nid of columns[ci].nodeIds) {
        memberNodeIds.push(nid);
        const nl = nodeLayouts.get(nid);
        minY = Math.min(minY, nl.y);
        maxY = Math.max(maxY, nl.y + nl.h);
      }
    }
    // Include intra-zone route lanes in zone vertical envelope
    for (const rp of routePlans.values()) {
      if (rp.intraZoneId === z.id) {
        minY = Math.min(minY, rp.capCenterY - rp.capH / 2 - SCENARIO_CAPSULE_SHADOW_PAD - SCENARIO_CAPSULE_CLEARANCE);
        maxY = Math.max(maxY, rp.capCenterY + rp.capH / 2 + SCENARIO_CAPSULE_SHADOW_PAD + SCENARIO_CAPSULE_CLEARANCE);
      }
    }
    const zy = Math.max(CANVAS_PAD_TOP - 4, minY - ZONE_PAD_TOP);
    const zh = Math.max(120, (maxY + ZONE_PAD_BOTTOM) - zy);
    const rect = { x: x1, y: zy, w: x2 - x1, h: zh };
    const pillW = measurePillWidth(z.label, 6.8, 26);
    const pillRect = { x: x1 + 16, y: zy - ZONE_PILL_H / 2, w: pillW, h: ZONE_PILL_H };

    // Build visible dashed border segments with clean cutouts on left/right borders
    const rx = 14;
    const leftCuts = mergeIntervals(zoneCutouts.get(`${z.id}:left`) ?? []);
    const rightCuts = mergeIntervals(zoneCutouts.get(`${z.id}:right`) ?? []);
    const cutoutRecords = [
      ...leftCuts.map(([s, e]) => ({ side: 'left', start: s, end: e })),
      ...rightCuts.map(([s, e]) => ({ side: 'right', start: s, end: e })),
    ];

    const sliceVertical = (x, yTop, yBot, cuts) => {
      const segs = [];
      let cur = yTop;
      for (const [cs, ce] of cuts) {
        const s = Math.max(yTop, cs);
        const e = Math.min(yBot, ce);
        if (s > cur + 1) segs.push({ zoneId: z.id, x1: x, y1: cur, x2: x, y2: s });
        cur = Math.max(cur, e);
      }
      if (yBot > cur + 1) segs.push({ zoneId: z.id, x1: x, y1: cur, x2: x, y2: yBot });
      return segs;
    };

    const topSeg = { zoneId: z.id, x1: rect.x + rx, y1: rect.y, x2: rect.x + rect.w - rx, y2: rect.y };
    const botSeg = { zoneId: z.id, x1: rect.x + rx, y1: rect.y + rect.h, x2: rect.x + rect.w - rx, y2: rect.y + rect.h };
    const leftSegs = sliceVertical(rect.x, rect.y + rx, rect.y + rect.h - rx, leftCuts);
    const rightSegs = sliceVertical(rect.x + rect.w, rect.y + rx, rect.y + rect.h - rx, rightCuts);
    const segs = [topSeg, botSeg, ...leftSegs, ...rightSegs];
    zoneSegments.push(...segs);

    zoneLayouts.push({
      ...z,
      rect,
      pillRect,
      memberNodeIds,
      cutouts: cutoutRecords,
      segments: segs,
    });
    maxContentBottomY = Math.max(maxContentBottomY, rect.y + rect.h);
  }

  const lastColIdx = columns.length - 1;
  const hasRightZone = colToZone.has(lastColIdx);
  const viewWidth = Math.ceil(colX[lastColIdx] + colWidths[lastColIdx] + (hasRightZone ? ZONE_PAD_X : 0) + CANVAS_PAD_X);
  const viewHeight = Math.ceil(maxContentBottomY + CANVAS_PAD_BOTTOM);

  if (viewWidth > CANVAS_MAX_DIM || viewHeight > CANVAS_MAX_DIM) {
    throw scenarioError('scenario-canvas-limit', '', `layout canvas ${viewWidth}x${viewHeight} exceeds ${CANVAS_MAX_DIM}px limit`);
  }

  // --- Validate planned geometry across EVERY step via shared checkScenarioLayoutGeometry() ---
  const cardsGeom = nodes.map(n => {
    const nl = nodeLayouts.get(n.id);
    return { id: n.id, rect: { x: nl.x, y: nl.y, w: nl.w, h: nl.h }, rx: 12, zoneId: colToZone.get(n.colIndex) ?? null };
  });
  const logicZonesGeom = zoneLayouts.map(z => ({
    id: z.id,
    rect: z.rect,
    pillRect: z.pillRect,
    memberNodeIds: z.memberNodeIds,
    cutouts: z.cutouts,
  }));

  const stepViolations = [];
  for (const st of steps) {
    const activeEdgeSet = new Set(st.hops.map(h => h.edgeId));
    const routesGeom = edges.map(e => {
      const rp = routePlans.get(e.id);
      return {
        edgeId: e.id,
        from: e.from,
        to: e.to,
        pts: rp.pts,
        strokeWidth: 2,
        active: activeEdgeSet.has(e.id),
        hasArrow: true,
        arrowTip: rp.arrowTip,
        arrowEnvelope: rp.arrowEnvelope,
      };
    });
    const activeCapsules = st.hops.map(h => {
      const rp = routePlans.get(h.edgeId);
      const cw = measureCapsuleWidth(h.capsule);
      const tw = Math.ceil(textDisplayUnits(h.capsule) * 6.4);
      const rect = {
        x: rp.capCenterX - cw / 2,
        y: rp.capCenterY - rp.capH / 2,
        w: cw,
        h: rp.capH,
      };
      const textRect = {
        x: rp.capCenterX - tw / 2,
        y: rp.capCenterY - 7,
        w: tw,
        h: 14,
      };
      return { edgeId: h.edgeId, hopId: h.id, rect, textRect, intraZoneId: rp.intraZoneId };
    });

    const v = checkScenarioLayoutGeometry(st.id, {
      viewBox: { w: viewWidth, h: viewHeight },
      cards: cardsGeom,
      logicZones: logicZonesGeom,
      zoneSegments,
      routes: routesGeom,
      activeCapsules,
      textBoxes: [],
    });
    stepViolations.push(...v);
  }

  if (stepViolations.length > 0) {
    const first = stepViolations[0];
    throw scenarioError(`scenario-layout-${first.check}`, `/steps/${first.stepId}`, `${first.detail} (${stepViolations.length} total layout violation(s))`);
  }

  // Compute minimum readable width for 390px narrow screen (design floor: 11px body >= 7.8px -> scale >= 0.71)
  const minReadableWidth = Math.max(320, Math.ceil(viewWidth * (7.8 / 11)));

  return {
    viewBox: { w: viewWidth, h: viewHeight },
    minReadableWidth,
    colX,
    colWidths,
    nodeLayouts,
    zoneLayouts,
    zoneSegments,
    routePlans,
    corridorMeta,
  };
}
