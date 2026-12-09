#!/usr/bin/env node
/**
 * Deterministic single-file Interactive Scenario Walkthrough Diagram renderer.
 * Zero external dependencies. Produces a self-contained offline HTML file with:
 *   - 100% live-diagram family visual language (dot-grid, light/dark deep navy, .card-bar, .zone-box, double-layer particles)
 *   - Declarative column auto-layout with static locked card dimensions & zero-overlap corridor capsules
 *   - Bidirectional flow (forward, reverse, parallel fan-out, fan-in, same-column vertical)
 *   - Two-layer separation (real mechanisms + citations vs illustrative scenario steps)
 *   - Single unified play/pause control (no duplicate motion buttons) + WCAG 1.4.13 floating popover
 *   - No-JS full chronological script reader + 390px narrow-screen scroll + rpr-* iframe protocol
 *
 * CLI: node scripts/render-scenario.mjs <spec.json> <output.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { isSameFileIdentity } from './lib/cdp-browser.mjs';
import { escHtml as esc } from './lib/citation.mjs';
import { buildScenarioModel, textDisplayUnits } from './lib/scenario-model.mjs';
import { computeScenarioLayout, measureCapsuleWidth, wrapTextLines } from './lib/scenario-layout.mjs';

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function formatPolylinePath(pts) {
  if (!pts || pts.length < 2) return '';
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${Number(p[0].toFixed(2))} ${Number(p[1].toFixed(2))}`).join(' ');
}

function safeDomId(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '_');
}

export function analyzeScenarioLayout(spec, opts = {}) {
  const model = buildScenarioModel(spec, opts);
  const layout = computeScenarioLayout(model);
  const advisories = [];
  if (layout.viewBox.w > 1360) {
    advisories.push(`宽画布（${layout.viewBox.w}u）在窄视口将启用 .svg-stage 局部横向滚动`);
  }
  return {
    layoutMetrics: {
      width: layout.viewBox.w,
      height: layout.viewBox.h,
      minReadableWidth: layout.minReadableWidth,
      columns: model.columns.length,
      nodes: model.nodes.length,
      edges: model.edges.length,
      steps: model.steps.length,
    },
    advisories,
  };
}

function renderZoneSvg(zl) {
  const { id, label, tone, rect, pillRect, segments } = zl;
  const segLines = segments.map((s, idx) =>
    `<line class="zone-border-seg" data-zone-id="${esc(id)}" data-seg-index="${idx}" x1="${s.x1.toFixed(1)}" y1="${s.y1.toFixed(1)}" x2="${s.x2.toFixed(1)}" y2="${s.y2.toFixed(1)}"/>`
  ).join('');
  return [
    `<g class="zone zone-${esc(tone)}" data-zone-id="${esc(id)}" data-logic-x="${rect.x.toFixed(1)}" data-logic-y="${rect.y.toFixed(1)}" data-logic-w="${rect.w.toFixed(1)}" data-logic-h="${rect.h.toFixed(1)}">`,
    `  <rect class="zone-fill" x="${rect.x.toFixed(1)}" y="${rect.y.toFixed(1)}" width="${rect.w.toFixed(1)}" height="${rect.h.toFixed(1)}" rx="14"/>`,
    `  ${segLines}`,
    `  <rect class="zone-pill" x="${pillRect.x.toFixed(1)}" y="${pillRect.y.toFixed(1)}" width="${pillRect.w.toFixed(1)}" height="${pillRect.h.toFixed(1)}" rx="12"/>`,
    `  <text class="zone-label" x="${(pillRect.x + pillRect.w / 2).toFixed(1)}" y="${(pillRect.y + pillRect.h / 2 + 4).toFixed(1)}" text-anchor="middle">${esc(label)}</text>`,
    `</g>`,
  ].join('\n');
}

function renderEdgeSvg(rp, initialHop) {
  const { edge, pts, capCenterX, capCenterY, capH, isReverse, isVertical, intraZoneId } = rp;
  const d = formatPolylinePath(pts);
  const startPt = pts[0];
  const isActive = Boolean(initialHop);
  const tone = initialHop ? initialHop.tone : edge.tone;
  const capText = initialHop ? initialHop.capsule : edge.action;
  const capW = measureCapsuleWidth(capText);
  const capX = capCenterX - capW / 2;
  const capY = capCenterY - capH / 2;
  const ownerId = initialHop ? initialHop.ownerId : (edge.itemId || '');
  const hopId = initialHop ? initialHop.id : '';
  const dirClass = isReverse ? ' is-rtl' : '';
  const vertClass = isVertical ? ' is-vert' : '';
  const activeClass = isActive ? ' is-active' : '';

  return [
    `<g class="edge-group edge-${esc(tone)}${dirClass}${vertClass}${activeClass}" data-edge-id="${esc(edge.id)}" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}" data-tone="${esc(tone)}" data-is-reverse="${isReverse ? '1' : '0'}" data-cap-cx="${capCenterX.toFixed(1)}" data-cap-cy="${capCenterY.toFixed(1)}"${intraZoneId ? ` data-intra-zone="${esc(intraZoneId)}"` : ''}>`,
    `  <path class="edge-base" d="${d}"/>`,
    `  <g class="edge-active-wrap">`,
    `    <circle class="edge-start" cx="${startPt[0].toFixed(1)}" cy="${startPt[1].toFixed(1)}" r="3.6"/>`,
    `    <path class="edge-track" d="${d}" marker-end="url(#arrow-${esc(tone)})"/>`,
    `    <g class="edge-particle">`,
    `      <circle class="particle-halo" r="6.5"><animateMotion dur="1.35s" repeatCount="indefinite" path="${d}"/></circle>`,
    `      <circle class="particle-core" r="3.1"><animateMotion dur="1.35s" repeatCount="indefinite" path="${d}"/></circle>`,
    `    </g>`,
    `    <g class="msg-capsule" data-edge-id="${esc(edge.id)}" data-owner-id="${esc(ownerId)}" data-hop-id="${esc(hopId)}" data-handle="${esc(initialHop?.handle ?? '')}" data-payload="${esc(initialHop?.payload ?? '')}" tabindex="${isActive ? '0' : '-1'}" role="button" aria-controls="node-popover" aria-expanded="false" aria-label="${esc(`消息：${capText}`)}">`,
    `      <rect class="capsule-pill" x="${capX.toFixed(1)}" y="${capY.toFixed(1)}" width="${capW.toFixed(1)}" height="${capH}" rx="14"/>`,
    `      <text class="capsule-text" x="${capCenterX.toFixed(1)}" y="${(capCenterY + 4).toFixed(1)}" text-anchor="middle">${esc(capText)}</text>`,
    `    </g>`,
    `  </g>`,
    `</g>`,
  ].join('\n');
}

function renderNodeSvg(node, nl, entryStep, entrySnap) {
  const { x, y, w, h, headBadgeW, summaryLines, blocks, footerLines } = nl;
  const clipId = `clip-node-${safeDomId(node.id)}`;
  const activeTone = entryStep.activeNodes[node.id] || '';
  const activeSlotSet = new Set(entryStep.highlightSlots);
  const hasActiveSlots = activeSlotSet.size > 0;

  const parts = [];
  parts.push(`<g class="node-group node-${esc(node.tone)}${activeTone ? ' is-active' : ''}" data-node-id="${esc(node.id)}" data-item-id="${esc(node.itemId)}"${activeTone ? ` data-active-tone="${esc(activeTone)}"` : ''} filter="url(#card-shadow)">`);
  parts.push(`  <rect class="card-bg" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"/>`);
  parts.push(`  <rect class="card-bar" x="${x}" y="${y}" width="${w}" height="4.5" clip-path="url(#${clipId})"/>`);
  parts.push(`  <rect class="card-border" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"/>`);

  // Clickable header trigger (sibling to slot triggers; no nested interactive elements)
  parts.push(`  <g class="node-head-trigger" data-owner-id="${esc(node.itemId)}" tabindex="0" role="button" aria-controls="node-popover" aria-expanded="false" aria-label="${esc(`查看部件：${node.title}`)}">`);
  parts.push(`    <rect class="head-hit" x="${x + 4}" y="${y + 6}" width="${w - 8}" height="48" rx="8"/>`);
  parts.push(`    <text class="card-title" data-avail-x="${x + 12}" data-avail-y="${y + 12}" data-avail-w="${w - 24 - (headBadgeW ? headBadgeW + 8 : 0)}" data-avail-h="22" x="${x + 14}" y="${y + 30}">${esc(node.title)}</text>`);
  if (node.code) {
    parts.push(`    <text class="card-code" data-avail-x="${x + 12}" data-avail-y="${y + 34}" data-avail-w="${w - 24}" data-avail-h="16" x="${x + 14}" y="${y + 47}">${esc(node.code)}</text>`);
  }
  if (node.headBadge) {
    const fInfo = entrySnap.fields[node.headBadge.key] ?? { text: '', tone: 'slate' };
    const bx = x + w - headBadgeW - 10;
    const by = y + 14;
    parts.push(`    <g class="status-pill head-badge" data-field-key="${esc(node.headBadge.key)}" data-tone="${esc(fInfo.tone)}">`);
    parts.push(`      <rect class="status-pill-bg" x="${bx}" y="${by}" width="${headBadgeW}" height="22" rx="11"/>`);
    parts.push(`      <text class="status-pill-text" data-avail-x="${bx + 4}" data-avail-y="${by + 2}" data-avail-w="${headBadgeW - 8}" data-avail-h="18" x="${(bx + headBadgeW / 2).toFixed(1)}" y="${(by + 14.5).toFixed(1)}" text-anchor="middle">${esc(fInfo.text)}</text>`);
    parts.push(`    </g>`);
  }
  parts.push(`  </g>`);

  // Optional body summary when no blocks
  if (summaryLines.length > 0) {
    summaryLines.forEach((line, li) => {
      parts.push(`  <text class="card-summary" x="${x + 14}" y="${y + 72 + li * 17}">${esc(line)}</text>`);
    });
  }

  // Blocks
  for (const b of blocks) {
    const bx = x + 12;
    const by = y + b.relY;
    if (b.kind === 'text') {
      parts.push(`  <g class="block-text" data-block-id="${esc(b.id)}">`);
      parts.push(`    <rect class="text-block-box" x="${bx}" y="${by}" width="${b.w}" height="${b.h}" rx="9"/>`);
      let ty = by + 18;
      if (b.label) {
        parts.push(`    <text class="block-label" x="${bx + 10}" y="${ty}">${esc(b.label)}</text>`);
        ty += 18;
      }
      b.lines.forEach((line, li) => {
        parts.push(`    <text class="block-body" x="${bx + 10}" y="${ty + li * 16}">${esc(line)}</text>`);
      });
      parts.push(`  </g>`);
    } else if (b.kind === 'slots') {
      for (const item of b.items) {
        const sy = y + item.relY;
        const hit = activeSlotSet.has(item.id);
        const dim = hasActiveSlots && !hit;
        const interactiveAttrs = item.mechanismId
          ? ` data-owner-id="mech:${esc(item.mechanismId)}" tabindex="0" role="button" aria-controls="node-popover" aria-expanded="false" aria-label="${esc(`查看机制：${item.title}`)}"`
          : '';
        parts.push(`  <g class="slot-item${hit ? ' is-active' : ''}${dim ? ' is-dim' : ''}" data-slot-id="${esc(item.id)}" data-tone="${esc(item.tone)}"${interactiveAttrs}>`);
        parts.push(`    <rect class="slot-box" x="${bx}" y="${sy}" width="${item.w}" height="${item.h}" rx="9"/>`);
        let ty = sy + 20;
        if (item.kicker) {
          parts.push(`    <text class="slot-kicker" x="${bx + 10}" y="${ty}">${esc(item.kicker)}</text>`);
          ty += 18;
        }
        parts.push(`    <text class="slot-title${item.monoTitle ? ' is-mono' : ''}" data-avail-x="${bx + 8}" data-avail-y="${ty - 14}" data-avail-w="${item.w - 16}" data-avail-h="18" x="${bx + 10}" y="${ty}">${esc(item.title)}</text>`);
        ty += 18;
        item.descLines.forEach((dl, di) => {
          parts.push(`    <text class="slot-desc" x="${bx + 10}" y="${ty + di * 16}">${esc(dl)}</text>`);
        });
        parts.push(`  </g>`);
      }
    } else if (b.kind === 'fields') {
      if (b.layout === 'summary') {
        const sumTone = activeTone || node.tone;
        parts.push(`  <g class="meta-summary" data-block-id="${esc(b.id)}" data-tone="${esc(sumTone)}">`);
        parts.push(`    <rect class="meta-box" x="${bx}" y="${by}" width="${b.w}" height="${b.h}" rx="10"/>`);
        for (const f of b.items) {
          const fy = y + f.relY;
          const info = entrySnap.fields[f.key] ?? { text: '', tone: 'slate', changed: false };
          parts.push(`    <g class="field-item field-summary-row${info.changed ? ' is-changed' : ''}" data-field-key="${esc(f.key)}" data-tone="${esc(info.tone)}">`);
          parts.push(`      <rect class="meta-label-bg" x="${bx + 8}" y="${fy}" width="${f.labelW}" height="20" rx="5"/>`);
          parts.push(`      <text class="meta-label-text" x="${(bx + 8 + f.labelW / 2).toFixed(1)}" y="${(fy + 13.5).toFixed(1)}" text-anchor="middle">${esc(f.label)}</text>`);
          parts.push(`      <text class="meta-val-text field-val" data-avail-x="${bx + 14 + f.labelW}" data-avail-y="${fy}" data-avail-w="${b.w - f.labelW - 22}" data-avail-h="20" x="${bx + 15 + f.labelW}" y="${(fy + 14).toFixed(1)}">${esc(info.text)}</text>`);
          parts.push(`    </g>`);
        }
        parts.push(`  </g>`);
      } else {
        for (const f of b.items) {
          const fy = y + f.relY;
          const info = entrySnap.fields[f.key] ?? { text: '', tone: 'slate', changed: false };
          parts.push(`  <g class="field-item state-row${info.changed ? ' is-changed' : ''}" data-field-key="${esc(f.key)}" data-tone="${esc(info.tone)}">`);
          parts.push(`    <rect class="state-row-box" x="${bx}" y="${fy}" width="${f.w}" height="${f.h}" rx="8"/>`);
          parts.push(`    <rect class="state-row-bar" x="${bx}" y="${fy}" width="3.5" height="${f.h}" rx="1.8"/>`);
          parts.push(`    <text class="state-row-key" x="${bx + 11}" y="${fy + 22}">${esc(f.label)}</text>`);
          if (f.style === 'pill') {
            const px = bx + f.w - f.pillW - 8;
            const py = fy + 7;
            parts.push(`    <g class="status-pill" data-tone="${esc(info.tone)}">`);
            parts.push(`      <rect class="status-pill-bg" x="${px}" y="${py}" width="${f.pillW}" height="22" rx="11"/>`);
            parts.push(`      <text class="status-pill-text field-val" data-avail-x="${px + 4}" data-avail-y="${py + 2}" data-avail-w="${f.pillW - 8}" data-avail-h="18" x="${(px + f.pillW / 2).toFixed(1)}" y="${(py + 14.5).toFixed(1)}" text-anchor="middle">${esc(info.text)}</text>`);
            parts.push(`    </g>`);
          } else {
            parts.push(`    <text class="state-row-val field-val" data-avail-x="${bx + 12}" data-avail-y="${fy + 6}" data-avail-w="${f.w - 22}" data-avail-h="22" x="${bx + f.w - 10}" y="${fy + 22}" text-anchor="end">${esc(info.text)}</text>`);
          }
          parts.push(`  </g>`);
        }
      }
    } else if (b.kind === 'track') {
      const trSnap = entrySnap.tracks[b.trackKey] ?? { slots: [], updatedIndices: [] };
      const updSet = new Set(trSnap.updatedIndices ?? []);
      parts.push(`  <g class="block-track" data-track-key="${esc(b.trackKey)}">`);
      if (b.heading) {
        parts.push(`    <text class="track-heading" x="${bx + 2}" y="${by + 12}">${esc(b.heading)}</text>`);
      }
      for (const sLayout of b.slots) {
        const sy = y + sLayout.relY;
        const sVal = trSnap.slots[sLayout.index] ?? { kind: 'empty', tone: 'slate', tag: '—', text: '待命', sub: '' };
        const isUpd = updSet.has(sLayout.index);
        parts.push(`    <g class="exec-slot${isUpd ? ' is-updated' : ''}" data-track-key="${esc(b.trackKey)}" data-slot-index="${sLayout.index}" data-kind="${esc(sVal.kind)}" data-tone="${esc(sVal.tone)}">`);
        parts.push(`      <rect class="exec-slot-box" x="${bx}" y="${sy}" width="${sLayout.w}" height="${sLayout.h}" rx="9"/>`);
        parts.push(`      <rect class="exec-slot-bar" x="${bx}" y="${sy}" width="3.5" height="${sLayout.h}" rx="1.8"/>`);
        parts.push(`      <text class="exec-slot-tag" data-avail-x="${bx + 10}" data-avail-y="${sy + 5}" data-avail-w="${sLayout.w - 18}" data-avail-h="16" x="${bx + 11}" y="${sy + 19}">${esc(sVal.tag)}</text>`);
        parts.push(`      <text class="exec-slot-text" data-avail-x="${bx + 10}" data-avail-y="${sy + 23}" data-avail-w="${sLayout.w - 18}" data-avail-h="18" x="${bx + 11}" y="${sy + 38}">${esc(sVal.text)}</text>`);
        if (sLayout.h >= 60) {
          parts.push(`      <text class="exec-slot-sub" data-avail-x="${bx + 10}" data-avail-y="${sy + 42}" data-avail-w="${sLayout.w - 18}" data-avail-h="16" x="${bx + 11}" y="${sy + 55}">${esc(sVal.sub || '')}</text>`);
        }
        parts.push(`    </g>`);
      }
      parts.push(`  </g>`);
    }
  }

  if (footerLines.length > 0) {
    const footTop = y + h - 8 - (footerLines.length - 1) * 16;
    footerLines.forEach((fl, fi) => {
      parts.push(`  <text class="card-footer" x="${x + 14}" y="${footTop + fi * 16}">${esc(fl)}</text>`);
    });
  }

  parts.push(`</g>`);
  return parts.join('\n');
}

function renderSourceArticle(owner) {
  const pillsHtml = (owner.pills ?? []).length > 0
    ? `<div class="idx-pills">${owner.pills.map(p => `<span class="idx-pill pill-${esc(p.tone)}">${esc(p.text)}</span>`).join('')}</div>`
    : '';
  const citesHtml = (owner.citations ?? []).length > 0
    ? `<div class="idx-cites">${owner.citations.map(c => c.html).join('')}</div>`
    : `<div class="idx-cites"><span class="idx-nocite">无外部来源条目</span></div>`;
  return [
    `<article class="idx-item" id="idx-${safeDomId(owner.itemId)}" data-item-id="${esc(owner.itemId)}" data-owner-kind="${esc(owner.kind)}">`,
    `  <h3 class="idx-title">${esc(owner.title)}</h3>`,
    pillsHtml ? `  ${pillsHtml}` : '',
    `  <p class="idx-desc">${esc(owner.body)}</p>`,
    `  ${citesHtml}`,
    `</article>`,
  ].filter(Boolean).join('\n');
}

function renderNoJsStepCard(step, snap, model) {
  const { nodeById, edgeById, mechById } = model.maps;
  const mechLinks = step.mechanismIds.map(mid => {
    const m = mechById.get(mid);
    return `<a class="reader-mech-link" href="#idx-${safeDomId(m.itemId)}">${esc(m.id)} · ${esc(m.title)}</a>`;
  }).join(' · ');

  const hopsHtml = step.hops.length > 0
    ? `<ul class="reader-hops">${step.hops.map(h => {
        const e = edgeById.get(h.edgeId);
        const fTitle = nodeById.get(e.from).title;
        const tTitle = nodeById.get(e.to).title;
        const extra = [h.handle ? `句柄 ${h.handle}` : '', h.payload ? `载荷 ${h.payload}` : ''].filter(Boolean).join(' / ');
        const afterStr = h.after.length > 0 ? `（接续 ${h.after.join(', ')}）` : '';
        return `<li><strong>${esc(fTitle)} → ${esc(tTitle)}</strong>：<code>${esc(h.capsule)}</code>${extra ? `（${esc(extra)}）` : ''}${esc(afterStr)}</li>`;
      }).join('')}</ul>`
    : '<p class="reader-empty">本拍无跨部件消息投递（前置基线或内部状态演进）。</p>';

  const deltasHtml = step.fieldDeltas.length > 0
    ? `<p class="reader-deltas"><strong>状态变更：</strong>${step.fieldDeltas.map(fd => `<code class="reader-field-delta">${esc(fd.key)} = ${esc(fd.text)}</code>`).join('；')}</p>`
    : '';

  const tracksHtml = step.trackUpdates.length > 0
    ? `<p class="reader-deltas"><strong>演化轨更新：</strong>${step.trackUpdates.map(tu => `<span class="reader-track-update">${esc(nodeById.get(tu.nodeId).title)}[${esc(tu.blockId)}] → ${tu.slots.map(s => `${esc(s.tag)}: ${esc(s.text)}`).join(' | ')}</span>`).join('；')}</p>`
    : '';

  return [
    `<li class="reader-step" data-reader-step-id="${esc(step.id)}">`,
    `  <div class="reader-step-head"><span class="step-tag" data-tone="${esc(step.tone)}">第 ${step.index + 1} / ${model.steps.length} 步</span><strong>${esc(step.title)}</strong></div>`,
    `  <p class="reader-caption">${esc(step.caption)}</p>`,
    `  <p class="reader-mechs"><strong>绑定机制：</strong>${mechLinks}</p>`,
    `  ${hopsHtml}`,
    deltasHtml ? `  ${deltasHtml}` : '',
    tracksHtml ? `  ${tracksHtml}` : '',
    `</li>`,
  ].filter(Boolean).join('\n');
}

export function renderScenarioDiagram(spec, opts = {}) {
  const model = buildScenarioModel(spec, opts);
  const layout = computeScenarioLayout(model);

  const entryStep = model.steps[model.entryStepIndex];
  const entrySnap = model.snapshots[model.entryStepIndex];
  const entryHopByEdge = new Map(entryStep.hops.map(h => [h.edgeId, h]));

  const tones = ['blue', 'amber', 'purple', 'green', 'red', 'slate'];
  const defsMarkers = tones.map(t =>
    `<marker id="arrow-${t}" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1.2 1.4 L 8.8 5 L 1.2 8.6 z" class="marker-${t}"/></marker>`
  ).join('\n        ');

  const nodeClipPaths = model.nodes.map(n => {
    const nl = layout.nodeLayouts.get(n.id);
    return `<clipPath id="clip-node-${safeDomId(n.id)}"><rect x="${nl.x}" y="${nl.y}" width="${nl.w}" height="${nl.h}" rx="12"/></clipPath>`;
  }).join('\n        ');

  const zonesMarkup = layout.zoneLayouts.map(renderZoneSvg).join('\n');
  const edgesMarkup = model.edges.map(e => renderEdgeSvg(layout.routePlans.get(e.id), entryHopByEdge.get(e.id))).join('\n');
  const nodesMarkup = model.nodes.map(n => renderNodeSvg(n, layout.nodeLayouts.get(n.id), entryStep, entrySnap)).join('\n');

  const stepButtonsHtml = model.steps.map((st, idx) => {
    const active = idx === model.entryStepIndex;
    return `<button type="button" class="track-btn step-jump" data-step-index="${idx}" data-step-id="${esc(st.id)}" aria-pressed="${active ? 'true' : 'false'}"${active ? ' aria-current="step"' : ''}>${esc(st.shortLabel)}</button>`;
  }).join('');

  const entryPrimaryMech = model.maps.mechById.get(entryStep.mechanismIds[0]);

  const ownerArticlesHtml = [...model.sourceOwners.values()].map(renderSourceArticle).join('\n');
  const readerStepsHtml = model.steps.map((st, idx) => renderNoJsStepCard(st, model.snapshots[idx], model)).join('\n');

  let hasAnyCite = false;
  for (const owner of model.sourceOwners.values()) {
    if (owner.citations.some(c => c.kind === 'cite')) hasAnyCite = true;
  }
  const indexSummaryLabel = (model.citationMode === 'v3-strict' || hasAnyCite)
    ? `机制源码索引与 ${model.steps.length} 步完整剧本读本（无 JS 完整可读）`
    : `机制说明索引与 ${model.steps.length} 步完整剧本读本（无 JS 完整可读）`;

  // Runtime state payload (zero raw URLs — all links read strictly from #diagram-source-index DOM)
  const runtimePayload = {
    entryStepIndex: model.entryStepIndex,
    steps: model.steps.map((st, idx) => ({
      id: st.id,
      index: idx,
      shortLabel: st.shortLabel,
      title: st.title,
      tone: st.tone,
      caption: st.caption,
      mechanismIds: st.mechanismIds,
      primaryMechTitle: model.maps.mechById.get(st.mechanismIds[0]).title,
      activeNodes: st.activeNodes,
      highlightSlots: st.highlightSlots,
      hops: st.hops.map(h => ({
        id: h.id,
        edgeId: h.edgeId,
        mechanismId: h.mechanismId,
        ownerId: h.ownerId,
        capsule: h.capsule,
        capW: measureCapsuleWidth(h.capsule),
        handle: h.handle,
        payload: h.payload,
        tone: h.tone,
        hopDepth: h.hopDepth,
      })),
      fields: model.snapshots[idx].fields,
      tracks: model.snapshots[idx].tracks,
    })),
  };

  // Verification metadata (#scenario-meta) for headless check-scenario.mjs independent re-derivation
  const scenarioMeta = {
    contractVersion: 1,
    diagramId: model.diagramId,
    diagramKind: 'interactive-scenario',
    citationMode: model.citationMode,
    entryStepId: model.entryStepId,
    entryStepIndex: model.entryStepIndex,
    viewBox: layout.viewBox,
    minReadableWidth: layout.minReadableWidth,
    expectedOwnerIds: [...model.sourceOwners.keys()],
    expectedOwnerTitles: Object.fromEntries(
      [...model.sourceOwners.entries()].map(([id, owner]) => [id, owner.title]),
    ),
    nodeTitles: Object.fromEntries(model.nodes.map(n => [n.id, n.title])),
    expectedLinksByOwner: Object.fromEntries(
      [...model.sourceOwners.entries()].map(([id, owner]) => [
        id,
        owner.citations.map(c => ({ kind: c.kind, href: c.href, label: c.label ?? '' })),
      ]),
    ),
    logicZones: layout.zoneLayouts.map(z => ({
      id: z.id,
      rect: z.rect,
      pillRect: z.pillRect,
      memberNodeIds: z.memberNodeIds,
      cutouts: z.cutouts,
    })),
    initialFields: Object.fromEntries(model.initialFields.entries()),
    initialTracks: Object.fromEntries(model.initialTracks.entries()),
    expectedFieldNodes: model.nodes.flatMap(n => [
      ...(n.headBadge ? [{ nodeId: n.id, kind: 'badge', key: n.headBadge.key }] : []),
      ...n.blocks.filter(b => b.kind === 'fields').flatMap(b => b.items.map(it => ({ nodeId: n.id, kind: 'field', key: it.key }))),
    ]),
    steps: model.steps.map(st => ({
      id: st.id,
      index: st.index,
      title: st.title,
      caption: st.caption,
      mechanismIds: st.mechanismIds,
      highlightSlots: st.highlightSlots,
      hops: st.hops.map(h => ({
        id: h.id,
        edgeId: h.edgeId,
        mechanismId: h.mechanismId,
        ownerId: h.ownerId,
        capsule: h.capsule,
        handle: h.handle,
        payload: h.payload,
        hopDepth: h.hopDepth,
      })),
      fieldDeltas: st.fieldDeltas,
      trackUpdates: st.trackUpdates,
    })),
  };

  const noJsScrollHintCss = layout.minReadableWidth >= 2
    ? `    @container (max-width: ${layout.minReadableWidth - 2}px) {\n      html:not([data-js="1"]) .stage-scroll-hint { display: flex; }\n    }`
    : '';

  const htmlThemeAttr = model.defaultTheme === 'dark' ? ' data-theme="dark"' : ' data-theme="light"';

  return `<!doctype html>
<html lang="zh-CN"${htmlThemeAttr} data-playing="0">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${esc(model.title)}</title>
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
      --blue-solid: light-dark(#1d4ed8, #2563eb);
      --blue-border: light-dark(#93c5fd, #1e40af);
      --blue-tint: light-dark(#eff6ff, #0f1d38);
      --blue-code: light-dark(#1d4ed8, #93c5fd);
      --blue-pill-bg: light-dark(#eff6ff, #14264a);
      --blue-pill-border: light-dark(#bfdbfe, #1d4ed8);
      --blue-pill-ink: light-dark(#1d4ed8, #bfdbfe);
      --blue-zone-bg: light-dark(rgba(239, 246, 255, 0.58), rgba(30, 58, 138, 0.16));
      --blue-zone-border: light-dark(#93c5fd, #2563eb);

      --amber-accent: light-dark(#d97706, #fbbf24);
      --amber-solid: light-dark(#b45309, #b45309);
      --amber-border: light-dark(#fcd34d, #92400e);
      --amber-tint: light-dark(#fffbeb, #241908);
      --amber-code: light-dark(#b45309, #fcd34d);
      --amber-pill-bg: light-dark(#fffbeb, #2b1d07);
      --amber-pill-border: light-dark(#fde68a, #b45309);
      --amber-pill-ink: light-dark(#b45309, #fde68a);
      --amber-zone-bg: light-dark(rgba(255, 251, 235, 0.62), rgba(120, 53, 15, 0.16));
      --amber-zone-border: light-dark(#f59e0b, #b45309);

      --purple-accent: light-dark(#7c3aed, #a78bfa);
      --purple-solid: light-dark(#6d28d9, #6d28d9);
      --purple-border: light-dark(#c4b5fd, #5b21b6);
      --purple-tint: light-dark(#f5f3ff, #1c1233);
      --purple-code: light-dark(#6d28d9, #c4b5fd);
      --purple-pill-bg: light-dark(#f5f3ff, #231642);
      --purple-pill-border: light-dark(#ddd6fe, #6d28d9);
      --purple-pill-ink: light-dark(#6d28d9, #ddd6fe);
      --purple-zone-bg: light-dark(rgba(245, 243, 255, 0.62), rgba(76, 29, 149, 0.18));
      --purple-zone-border: light-dark(#c4b5fd, #7c3aed);

      --green-accent: light-dark(#059669, #34d399);
      --green-solid: light-dark(#047857, #047857);
      --green-border: light-dark(#6ee7b7, #065f46);
      --green-tint: light-dark(#ecfdf5, #08231b);
      --green-code: light-dark(#047857, #6ee7b7);
      --green-pill-bg: light-dark(#ecfdf5, #092b21);
      --green-pill-border: light-dark(#a7f3d0, #059669);
      --green-pill-ink: light-dark(#047857, #a7f3d0);
      --green-zone-bg: light-dark(rgba(236, 253, 245, 0.62), rgba(6, 78, 59, 0.17));
      --green-zone-border: light-dark(#6ee7b7, #059669);

      --red-accent: light-dark(#e11d48, #fb7185);
      --red-solid: light-dark(#be123c, #be123c);
      --red-border: light-dark(#fda4af, #9f1239);
      --red-tint: light-dark(#fff1f2, #2b0d17);
      --red-code: light-dark(#be123c, #fda4af);
      --red-pill-bg: light-dark(#fff1f2, #330f1b);
      --red-pill-border: light-dark(#fecdd3, #be123c);
      --red-pill-ink: light-dark(#be123c, #fecdd3);
      --red-zone-bg: light-dark(rgba(255, 241, 242, 0.62), rgba(136, 19, 55, 0.16));
      --red-zone-border: light-dark(#fda4af, #e11d48);

      --slate-accent: light-dark(#475569, #94a3b8);
      --slate-solid: light-dark(#475569, #475569);
      --slate-border: light-dark(#cbd5e1, #334155);
      --slate-tint: light-dark(#f8fafc, #162238);
      --slate-pill-bg: light-dark(#f8fafc, #162238);
      --slate-pill-border: light-dark(#cbd5e1, #334155);
      --slate-pill-ink: light-dark(#475569, #cbd5e1);
      --slate-zone-bg: light-dark(rgba(255, 255, 255, 0.66), rgba(15, 23, 42, 0.48));
      --slate-zone-border: light-dark(#94a3b8, #475569);
    }

    html[data-theme="light"] { color-scheme: light; }
    html[data-theme="dark"] { color-scheme: dark; }

    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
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
      padding: 20px 18px 20px;
    }
    html[data-embedded="1"] .diagram-shell {
      padding: 14px 12px 16px;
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
    .standalone-only { display: none; }
    html[data-standalone="1"] .standalone-only { display: inline-flex; }
    .micro-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: color-mix(in srgb, var(--surface) 88%, transparent);
      color: var(--ink-subtle);
      font: 500 12px/1 var(--font-sans);
      padding: 6px 11px;
      border-radius: 999px;
      cursor: pointer;
      min-block-size: 26px;
    }
    @media (hover: hover) {
      .micro-btn:hover { color: var(--ink); border-color: var(--blue-border); }
    }
    .micro-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }

    .diagram-head {
      text-align: center;
      margin-bottom: 10px;
      padding: 0 92px;
    }
    .diagram-head h1 {
      margin: 0 0 6px;
      font-size: clamp(20px, 2.5vw, 28px);
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.22;
      color: var(--ink);
    }
    .subtitle {
      margin: 0 auto;
      max-width: 760px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-muted);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .example-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font: 600 11px/1.2 var(--font-sans);
      background: var(--amber-pill-bg);
      border: 1px solid var(--amber-pill-border);
      color: var(--amber-pill-ink);
    }

    .step-track-wrap {
      display: none;
      justify-content: center;
      margin-top: 12px;
    }
    html[data-js="1"] .step-track-wrap { display: flex; }
    .step-track {
      display: inline-flex;
      flex-wrap: nowrap;
      align-items: center;
      gap: 3px;
      padding: 4px;
      border-radius: 12px;
      background: var(--tab-track);
      border: 1px solid var(--border);
      max-width: 100%;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .step-track::-webkit-scrollbar { display: none; }
    .track-group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      flex: 0 0 auto;
    }
    .track-sep {
      flex: 0 0 auto;
      width: 1px;
      height: 16px;
      border-inline-start: 1px solid var(--border);
      margin: 0 4px;
    }
    .track-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--ink-muted);
      font: 600 12px/1 var(--font-sans);
      padding: 6px 9px;
      min-inline-size: 28px;
      min-block-size: 28px;
      border-radius: 8px;
      cursor: pointer;
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
    }
    @media (hover: hover) {
      .track-btn:not([aria-disabled="true"]):hover { color: var(--ink); }
    }
    .track-btn[aria-pressed="true"] {
      background: var(--tab-active-bg);
      color: var(--tab-active-ink);
      box-shadow: 0 1px 4px rgba(15, 23, 42, 0.10);
    }
    .track-btn[aria-disabled="true"] {
      opacity: 0.36;
      cursor: not-allowed;
    }
    .track-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }

    .stage-panel { container-type: inline-size; margin-top: 6px; }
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
    html[data-js="1"] .stage-panel[data-scrollable="1"] .stage-scroll-hint { display: flex; }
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

    /* Semantic Domain Zones with cutout dashed border segments */
    .zone-fill { stroke: none; }
    .zone-border-seg { fill: none; stroke-width: 1.4; stroke-dasharray: 5 4; stroke-linecap: round; }
    .zone-pill { stroke-width: 1; }
    .zone-label { font: 600 11.5px/1 var(--font-sans); letter-spacing: 0.01em; }

    .zone-blue .zone-fill { fill: var(--blue-zone-bg); }
    .zone-blue .zone-border-seg { stroke: var(--blue-zone-border); }
    .zone-blue .zone-pill { fill: var(--blue-pill-bg); stroke: var(--blue-pill-border); }
    .zone-blue .zone-label { fill: var(--blue-pill-ink); }

    .zone-green .zone-fill { fill: var(--green-zone-bg); }
    .zone-green .zone-border-seg { stroke: var(--green-zone-border); }
    .zone-green .zone-pill { fill: var(--green-pill-bg); stroke: var(--green-pill-border); }
    .zone-green .zone-label { fill: var(--green-pill-ink); }

    .zone-amber .zone-fill { fill: var(--amber-zone-bg); }
    .zone-amber .zone-border-seg { stroke: var(--amber-zone-border); }
    .zone-amber .zone-pill { fill: var(--amber-pill-bg); stroke: var(--amber-pill-border); }
    .zone-amber .zone-label { fill: var(--amber-pill-ink); }

    .zone-purple .zone-fill { fill: var(--purple-zone-bg); }
    .zone-purple .zone-border-seg { stroke: var(--purple-zone-border); }
    .zone-purple .zone-pill { fill: var(--purple-pill-bg); stroke: var(--purple-pill-border); }
    .zone-purple .zone-label { fill: var(--purple-pill-ink); }

    .zone-red .zone-fill { fill: var(--red-zone-bg); }
    .zone-red .zone-border-seg { stroke: var(--red-zone-border); }
    .zone-red .zone-pill { fill: var(--red-pill-bg); stroke: var(--red-pill-border); }
    .zone-red .zone-label { fill: var(--red-pill-ink); }

    .zone-slate .zone-fill { fill: var(--slate-zone-bg); }
    .zone-slate .zone-border-seg { stroke: var(--slate-zone-border); }
    .zone-slate .zone-pill { fill: var(--slate-pill-bg); stroke: var(--slate-pill-border); }
    .zone-slate .zone-label { fill: var(--slate-pill-ink); }

    /* Family Card Anatomy */
    .card-bg { fill: var(--surface); }
    .card-border { fill: none; stroke-width: 1.3; }
    .head-hit { fill: transparent; cursor: help; }
    .node-head-trigger { outline: none; }
    .node-head-trigger:focus-visible .head-hit { stroke: var(--blue-accent); stroke-width: 1.8; }
    .card-title { font: 700 14.2px/1 var(--font-sans); fill: var(--ink); }
    .card-code { font: 600 11px/1 var(--font-mono); }
    .card-summary { font: 400 11.5px/1 var(--font-sans); fill: var(--ink-muted); }
    .card-footer { font: 500 11px/1 var(--font-sans); fill: var(--ink-subtle); }

    .node-blue .card-bar { fill: var(--blue-accent); }
    .node-blue .card-border { stroke: var(--blue-border); }
    .node-blue .card-code { fill: var(--blue-code); }
    .node-purple .card-bar { fill: var(--purple-accent); }
    .node-purple .card-border { stroke: var(--purple-border); }
    .node-purple .card-code { fill: var(--purple-code); }
    .node-green .card-bar { fill: var(--green-accent); }
    .node-green .card-border { stroke: var(--green-border); }
    .node-green .card-code { fill: var(--green-code); }
    .node-amber .card-bar { fill: var(--amber-accent); }
    .node-amber .card-border { stroke: var(--amber-border); }
    .node-amber .card-code { fill: var(--amber-code); }
    .node-red .card-bar { fill: var(--red-accent); }
    .node-red .card-border { stroke: var(--red-border); }
    .node-red .card-code { fill: var(--red-code); }
    .node-slate .card-bar { fill: var(--slate-accent); }
    .node-slate .card-border { stroke: var(--slate-border); }
    .node-slate .card-code { fill: var(--ink-muted); }

    .node-group.is-active[data-active-tone="blue"] .card-border { stroke: var(--blue-accent); stroke-width: 1.9; }
    .node-group.is-active[data-active-tone="green"] .card-border { stroke: var(--green-accent); stroke-width: 1.9; }
    .node-group.is-active[data-active-tone="amber"] .card-border { stroke: var(--amber-accent); stroke-width: 1.9; }
    .node-group.is-active[data-active-tone="purple"] .card-border { stroke: var(--purple-accent); stroke-width: 1.9; }
    .node-group.is-active[data-active-tone="red"] .card-border { stroke: var(--red-accent); stroke-width: 1.9; }
    .node-group.is-active[data-active-tone="slate"] .card-border { stroke: var(--slate-accent); stroke-width: 1.8; }

    /* Blocks: text, slots, fields, track */
    .text-block-box { fill: var(--slate-pill-bg); stroke: var(--border); stroke-width: 1; }
    .block-label { font: 700 11px/1 var(--font-sans); fill: var(--ink-subtle); }
    .block-body { font: 400 11.4px/1 var(--font-sans); fill: var(--ink-muted); }

    .slot-item { outline: none; }
    .slot-item[role="button"] { cursor: help; }
    .slot-box { fill: var(--slate-pill-bg); stroke: var(--border); stroke-width: 1.1; }
    .slot-kicker { font: 700 10.5px/1 var(--font-sans); fill: var(--ink-subtle); }
    .slot-title { font: 700 12.2px/1 var(--font-sans); fill: var(--ink); }
    .slot-title.is-mono { font: 600 11.2px/1 var(--font-mono); }
    .slot-desc { font: 400 11.2px/1 var(--font-sans); fill: var(--ink-muted); }
    .slot-item.is-dim { opacity: 0.45; }
    .slot-item:focus-visible .slot-box { stroke: var(--blue-accent); stroke-width: 2; }

    .slot-item.is-active[data-tone="green"] .slot-box { fill: var(--green-tint); stroke: var(--green-accent); stroke-width: 1.75; }
    .slot-item.is-active[data-tone="green"] .slot-kicker, .slot-item.is-active[data-tone="green"] .slot-title { fill: var(--green-code); }
    .slot-item.is-active[data-tone="blue"] .slot-box { fill: var(--blue-tint); stroke: var(--blue-accent); stroke-width: 1.75; }
    .slot-item.is-active[data-tone="blue"] .slot-kicker, .slot-item.is-active[data-tone="blue"] .slot-title { fill: var(--blue-code); }
    .slot-item.is-active[data-tone="amber"] .slot-box { fill: var(--amber-tint); stroke: var(--amber-accent); stroke-width: 1.75; }
    .slot-item.is-active[data-tone="amber"] .slot-kicker, .slot-item.is-active[data-tone="amber"] .slot-title { fill: var(--amber-code); }
    .slot-item.is-active[data-tone="purple"] .slot-box { fill: var(--purple-tint); stroke: var(--purple-accent); stroke-width: 1.75; }
    .slot-item.is-active[data-tone="purple"] .slot-kicker, .slot-item.is-active[data-tone="purple"] .slot-title { fill: var(--purple-code); }
    .slot-item.is-active[data-tone="red"] .slot-box { fill: var(--red-tint); stroke: var(--red-accent); stroke-width: 1.75; }
    .slot-item.is-active[data-tone="red"] .slot-kicker, .slot-item.is-active[data-tone="red"] .slot-title { fill: var(--red-code); }

    .meta-box { fill: var(--slate-pill-bg); stroke: var(--border); stroke-width: 1.15; }
    .meta-summary[data-tone="green"] .meta-box { fill: var(--green-tint); stroke: var(--green-border); }
    .meta-summary[data-tone="blue"] .meta-box { fill: var(--blue-tint); stroke: var(--blue-border); }
    .meta-summary[data-tone="amber"] .meta-box { fill: var(--amber-tint); stroke: var(--amber-border); }
    .meta-summary[data-tone="purple"] .meta-box { fill: var(--purple-tint); stroke: var(--purple-border); }
    .meta-summary[data-tone="red"] .meta-box { fill: var(--red-tint); stroke: var(--red-border); }
    .meta-label-bg { fill: var(--surface); stroke: var(--border); stroke-width: 0.9; }
    .meta-label-text { font: 700 10.4px/1 var(--font-sans); fill: var(--ink-muted); }
    .meta-val-text { font: 700 11.6px/1 var(--font-sans); fill: var(--ink); }

    .state-row-box { fill: var(--slate-pill-bg); stroke: var(--border); stroke-width: 1.1; }
    .state-row-bar { fill: transparent; }
    .state-row-key { font: 600 11.2px/1 var(--font-sans); fill: var(--ink-muted); }
    .state-row-val { font: 700 11.8px/1 var(--font-sans); fill: var(--ink); }
    .state-row.is-changed[data-tone="green"] .state-row-box { fill: var(--green-tint); stroke: var(--green-border); }
    .state-row.is-changed[data-tone="green"] .state-row-bar { fill: var(--green-accent); }
    .state-row.is-changed[data-tone="blue"] .state-row-box { fill: var(--blue-tint); stroke: var(--blue-border); }
    .state-row.is-changed[data-tone="blue"] .state-row-bar { fill: var(--blue-accent); }
    .state-row.is-changed[data-tone="amber"] .state-row-box { fill: var(--amber-tint); stroke: var(--amber-border); }
    .state-row.is-changed[data-tone="amber"] .state-row-bar { fill: var(--amber-accent); }
    .state-row.is-changed[data-tone="purple"] .state-row-box { fill: var(--purple-tint); stroke: var(--purple-border); }
    .state-row.is-changed[data-tone="purple"] .state-row-bar { fill: var(--purple-accent); }
    .state-row.is-changed[data-tone="red"] .state-row-box { fill: var(--red-tint); stroke: var(--red-border); }
    .state-row.is-changed[data-tone="red"] .state-row-bar { fill: var(--red-accent); }

    .status-pill-bg { stroke-width: 1; }
    .status-pill-text { font: 700 10.6px/1 var(--font-mono); }
    .status-pill[data-tone="green"] .status-pill-bg { fill: var(--green-pill-bg); stroke: var(--green-pill-border); }
    .status-pill[data-tone="green"] .status-pill-text { fill: var(--green-pill-ink); }
    .status-pill[data-tone="blue"] .status-pill-bg { fill: var(--blue-pill-bg); stroke: var(--blue-pill-border); }
    .status-pill[data-tone="blue"] .status-pill-text { fill: var(--blue-pill-ink); }
    .status-pill[data-tone="amber"] .status-pill-bg { fill: var(--amber-pill-bg); stroke: var(--amber-pill-border); }
    .status-pill[data-tone="amber"] .status-pill-text { fill: var(--amber-pill-ink); }
    .status-pill[data-tone="purple"] .status-pill-bg { fill: var(--purple-pill-bg); stroke: var(--purple-pill-border); }
    .status-pill[data-tone="purple"] .status-pill-text { fill: var(--purple-pill-ink); }
    .status-pill[data-tone="red"] .status-pill-bg { fill: var(--red-pill-bg); stroke: var(--red-pill-border); }
    .status-pill[data-tone="red"] .status-pill-text { fill: var(--red-pill-ink); }
    .status-pill[data-tone="slate"] .status-pill-bg { fill: var(--slate-pill-bg); stroke: var(--slate-pill-border); }
    .status-pill[data-tone="slate"] .status-pill-text { fill: var(--slate-pill-ink); }

    .track-heading { font: 700 11px/1 var(--font-sans); fill: var(--ink-subtle); }
    .exec-slot-box { fill: var(--slate-pill-bg); stroke: var(--border); stroke-width: 1.1; }
    .exec-slot-bar { fill: transparent; }
    .exec-slot-tag { font: 700 10.5px/1 var(--font-mono); fill: var(--ink-muted); }
    .exec-slot-text { font: 700 11.8px/1 var(--font-sans); fill: var(--ink); }
    .exec-slot-sub { font: 400 10.6px/1 var(--font-sans); fill: var(--ink-muted); }

    .exec-slot[data-kind="empty"] .exec-slot-box { fill: transparent; stroke-dasharray: 4 3; opacity: 0.65; }
    .exec-slot[data-kind="empty"] .exec-slot-tag, .exec-slot[data-kind="empty"] .exec-slot-text { fill: var(--ink-subtle); font-weight: 500; }
    .exec-slot[data-kind="kept"] .exec-slot-box { fill: var(--surface); stroke: var(--slate-border); }
    .exec-slot[data-kind="kept"] .exec-slot-bar { fill: var(--slate-accent); }

    .exec-slot[data-kind="active"][data-tone="green"] .exec-slot-box { fill: var(--green-tint); stroke: var(--green-accent); stroke-width: 1.45; }
    .exec-slot[data-kind="active"][data-tone="green"] .exec-slot-bar { fill: var(--green-accent); }
    .exec-slot[data-kind="active"][data-tone="green"] .exec-slot-tag { fill: var(--green-code); }
    .exec-slot[data-kind="active"][data-tone="blue"] .exec-slot-box { fill: var(--blue-tint); stroke: var(--blue-accent); stroke-width: 1.45; }
    .exec-slot[data-kind="active"][data-tone="blue"] .exec-slot-bar { fill: var(--blue-accent); }
    .exec-slot[data-kind="active"][data-tone="blue"] .exec-slot-tag { fill: var(--blue-code); }
    .exec-slot[data-kind="active"][data-tone="amber"] .exec-slot-box { fill: var(--amber-tint); stroke: var(--amber-accent); stroke-width: 1.45; }
    .exec-slot[data-kind="active"][data-tone="amber"] .exec-slot-bar { fill: var(--amber-accent); }
    .exec-slot[data-kind="active"][data-tone="amber"] .exec-slot-tag { fill: var(--amber-code); }
    .exec-slot[data-kind="active"][data-tone="purple"] .exec-slot-box { fill: var(--purple-tint); stroke: var(--purple-accent); stroke-width: 1.45; }
    .exec-slot[data-kind="active"][data-tone="purple"] .exec-slot-bar { fill: var(--purple-accent); }
    .exec-slot[data-kind="active"][data-tone="purple"] .exec-slot-tag { fill: var(--purple-code); }
    .exec-slot[data-kind="active"][data-tone="red"] .exec-slot-box { fill: var(--red-tint); stroke: var(--red-accent); stroke-width: 1.45; }
    .exec-slot[data-kind="active"][data-tone="red"] .exec-slot-bar { fill: var(--red-accent); }
    .exec-slot[data-kind="active"][data-tone="red"] .exec-slot-tag { fill: var(--red-code); }
    .exec-slot[data-kind="active"][data-tone="slate"] .exec-slot-box { fill: var(--slate-tint); stroke: var(--slate-accent); stroke-width: 1.35; }
    .exec-slot[data-kind="active"][data-tone="slate"] .exec-slot-bar { fill: var(--slate-accent); }

    /* Corridor Edges & Controlled Solid Capsules */
    .edge-base { fill: none; stroke: var(--border); stroke-width: 1.5; stroke-dasharray: 4 4; opacity: 0.72; }
    .edge-active-wrap { opacity: 0; pointer-events: none; }
    .edge-group.is-active .edge-base { opacity: 0.14; }
    .edge-group.is-active .edge-active-wrap { opacity: 1; pointer-events: auto; }

    .edge-track { fill: none; stroke-width: 2; stroke-dasharray: 6 4; stroke-linecap: round; }
    .particle-halo { opacity: 0.28; }
    .particle-core { stroke: var(--surface); stroke-width: 1.1; }

    .edge-blue .edge-track { stroke: var(--blue-accent); }
    .edge-blue .edge-start, .edge-blue .particle-halo, .edge-blue .particle-core { fill: var(--blue-accent); }
    .edge-blue .capsule-pill { fill: var(--blue-solid); stroke: var(--blue-accent); }
    .marker-blue { fill: var(--blue-accent); }

    .edge-green .edge-track { stroke: var(--green-accent); }
    .edge-green .edge-start, .edge-green .particle-halo, .edge-green .particle-core { fill: var(--green-accent); }
    .edge-green .capsule-pill { fill: var(--green-solid); stroke: var(--green-accent); }
    .marker-green { fill: var(--green-accent); }

    .edge-amber .edge-track { stroke: var(--amber-accent); }
    .edge-amber .edge-start, .edge-amber .particle-halo, .edge-amber .particle-core { fill: var(--amber-accent); }
    .edge-amber .capsule-pill { fill: var(--amber-solid); stroke: var(--amber-accent); }
    .marker-amber { fill: var(--amber-accent); }

    .edge-purple .edge-track { stroke: var(--purple-accent); }
    .edge-purple .edge-start, .edge-purple .particle-halo, .edge-purple .particle-core { fill: var(--purple-accent); }
    .edge-purple .capsule-pill { fill: var(--purple-solid); stroke: var(--purple-accent); }
    .marker-purple { fill: var(--purple-accent); }

    .edge-red .edge-track { stroke: var(--red-accent); }
    .edge-red .edge-start, .edge-red .particle-halo, .edge-red .particle-core { fill: var(--red-accent); }
    .edge-red .capsule-pill { fill: var(--red-solid); stroke: var(--red-accent); }
    .marker-red { fill: var(--red-accent); }

    .edge-slate .edge-track { stroke: var(--slate-accent); }
    .edge-slate .edge-start, .edge-slate .particle-halo, .edge-slate .particle-core { fill: var(--slate-accent); }
    .edge-slate .capsule-pill { fill: var(--slate-solid); stroke: var(--slate-accent); }
    .marker-slate { fill: var(--slate-accent); }

    .msg-capsule { cursor: help; outline: none; }
    .capsule-pill { stroke-width: 1; filter: url(#capsule-shadow); }
    .capsule-text { font: 700 11.4px/1 var(--font-sans); fill: #ffffff; letter-spacing: 0.01em; }
    .msg-capsule:focus-visible .capsule-pill { stroke-width: 2.2; }

    /* Particles and dash flow run only during explicit playback. */
    .edge-particle { display: none; }
    html[data-playing="1"] .edge-group.is-active .edge-particle { display: inline; }
    html[data-playing="1"] .edge-group.is-active .edge-track { animation: scenarioDashFlow 1.1s linear infinite; }

    .edge-group.is-active.just-entered .msg-capsule { animation: scenarioCapIn 240ms cubic-bezier(0.22, 1, 0.36, 1) var(--hop-delay, 0ms) both; }
    .edge-group.is-active.is-rtl.just-entered .msg-capsule { animation: scenarioCapInRtl 240ms cubic-bezier(0.22, 1, 0.36, 1) var(--hop-delay, 0ms) both; }
    .exec-slot.just-updated { animation: scenarioSlotPulse 320ms ease 220ms both; }
    @media (prefers-reduced-motion: reduce) {
      html:not([data-playing="1"]) :is(.edge-track, .msg-capsule, .exec-slot) { animation: none !important; }
      html:not([data-playing="1"]) .edge-particle { display: none !important; }
    }
    @keyframes scenarioDashFlow { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 0; } }
    @keyframes scenarioCapIn { from { opacity: 0; transform: translateX(-8px); } to { opacity: 1; transform: translateX(0); } }
    @keyframes scenarioCapInRtl { from { opacity: 0; transform: translateX(8px); } to { opacity: 1; transform: translateX(0); } }
    @keyframes scenarioSlotPulse { 0% { opacity: 0.4; } 100% { opacity: 1; } }

    .step-strip {
      margin-top: 8px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px 12px;
      padding: 9px 14px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: color-mix(in srgb, var(--surface) 90%, transparent);
    }
    .step-strip-main {
      display: flex;
      align-items: baseline;
      gap: 8px;
      flex: 1 1 340px;
      min-width: 0;
    }
    .step-tag {
      flex: 0 0 auto;
      font: 700 11px/1.2 var(--font-sans);
      font-variant-numeric: tabular-nums;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid transparent;
    }
    .step-tag[data-tone="green"] { background: var(--green-pill-bg); border-color: var(--green-pill-border); color: var(--green-pill-ink); }
    .step-tag[data-tone="blue"] { background: var(--blue-pill-bg); border-color: var(--blue-pill-border); color: var(--blue-pill-ink); }
    .step-tag[data-tone="amber"] { background: var(--amber-pill-bg); border-color: var(--amber-pill-border); color: var(--amber-pill-ink); }
    .step-tag[data-tone="purple"] { background: var(--purple-pill-bg); border-color: var(--purple-pill-border); color: var(--purple-pill-ink); }
    .step-tag[data-tone="red"] { background: var(--red-pill-bg); border-color: var(--red-pill-border); color: var(--red-pill-ink); }
    .step-tag[data-tone="slate"] { background: var(--slate-pill-bg); border-color: var(--slate-pill-border); color: var(--slate-pill-ink); }

    .step-caption { margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--ink-muted); }
    .step-caption strong { color: var(--ink); font-weight: 700; }

    .mech-link-btn {
      flex: 0 0 auto;
      appearance: none;
      font: 600 11.5px/1.2 var(--font-sans);
      font-variant-numeric: tabular-nums;
      padding: 4px 10px;
      min-block-size: 26px;
      border-radius: 999px;
      border: 1px solid var(--blue-pill-border);
      background: var(--blue-pill-bg);
      color: var(--blue-pill-ink);
      cursor: pointer;
    }
    .mech-link-btn:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; }

    /* WCAG 1.4.13 Floating Popover */
    .popover {
      position: fixed;
      z-index: 60;
      width: min(360px, calc(100% - 24px));
      max-height: min(440px, calc(100vh - 24px));
      overflow-y: auto;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 15px 17px 14px;
      box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16), 0 3px 10px rgba(15, 23, 42, 0.08);
      color: var(--ink);
    }
    .popover[hidden] { display: none; }
    .pop-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .pop-title { margin: 0; font-size: 15px; font-weight: 700; line-height: 1.3; color: var(--ink); }
    .pop-close {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink-muted);
      border-radius: 6px;
      min-inline-size: 24px;
      min-block-size: 24px;
      font-size: 11px;
      cursor: pointer;
    }
    .pop-pills { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 9px; }
    .pop-pills[hidden] { display: none; }
    .pop-pill { display: inline-block; font: 600 11px/1.25 var(--font-mono); padding: 2px 7px; border-radius: 6px; border: 1px solid transparent; }
    .pop-pill.pill-blue { background: var(--blue-pill-bg); border-color: var(--blue-pill-border); color: var(--blue-pill-ink); }
    .pop-pill.pill-amber { background: var(--amber-pill-bg); border-color: var(--amber-pill-border); color: var(--amber-pill-ink); }
    .pop-pill.pill-purple { background: var(--purple-pill-bg); border-color: var(--purple-pill-border); color: var(--purple-pill-ink); }
    .pop-pill.pill-green { background: var(--green-pill-bg); border-color: var(--green-pill-border); color: var(--green-pill-ink); }
    .pop-pill.pill-red { background: var(--red-pill-bg); border-color: var(--red-pill-border); color: var(--red-pill-ink); }
    .pop-pill.pill-slate { background: var(--slate-pill-bg); border-color: var(--slate-pill-border); color: var(--slate-pill-ink); }
    .pop-example {
      margin: 0 0 9px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--amber-pill-border);
      background: var(--amber-pill-bg);
      color: var(--amber-pill-ink);
      font-size: 12px;
      line-height: 1.5;
    }
    .pop-example[hidden] { display: none; }
    .pop-body { margin: 0 0 10px; font-size: 12.8px; line-height: 1.6; color: var(--ink-muted); }
    .pop-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; }
    .pop-sources[hidden] { display: none; }
    .pop-source-row { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
    .pop-source-link { font: 600 12.5px/1.3 var(--font-sans); color: var(--blue-accent); text-decoration: none; }
    .pop-source-link:hover { text-decoration: underline; }
    .pop-source-link:focus-visible { outline: 2px solid var(--blue-accent); outline-offset: 2px; border-radius: 3px; }
    .pop-source-loc { display: none; font: 400 11px/1.35 var(--font-mono); color: var(--ink-subtle); overflow-wrap: anywhere; }
    html[data-view="audit"] .pop-sources { border-top: 1px solid var(--border); padding-top: 10px; flex-direction: column; align-items: flex-start; gap: 6px; }
    html[data-view="audit"] .pop-source-loc { display: inline; }

    /* Source index + full chronological no-JS reader */
    #diagram-source-index {
      margin-top: 12px;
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
    .idx-section-title {
      margin: 12px 0 8px;
      font-size: 12px;
      font-weight: 700;
      color: var(--ink-subtle);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .idx-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 10px;
    }
    .idx-item {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface);
      padding: 10px 12px;
    }
    .idx-title { margin: 0 0 6px; font-size: 13px; font-weight: 700; color: var(--ink); }
    .idx-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .idx-pill { font: 600 10.8px/1.2 var(--font-mono); padding: 2px 7px; border-radius: 5px; border: 1px solid var(--border); color: var(--ink-muted); }
    .idx-desc { margin: 0 0 8px; font-size: 12px; line-height: 1.55; color: var(--ink-muted); }
    .idx-cites { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; }
    .idx-cites a.cite, .idx-cites a.ref-link { color: var(--blue-accent); text-decoration: none; font-family: var(--font-mono); overflow-wrap: anywhere; }
    .idx-cites a.ref-link { font-family: var(--font-sans); }
    .idx-cites a.cite:hover, .idx-cites a.ref-link:hover { text-decoration: underline; }
    .idx-nocite { color: var(--ink-subtle); font-size: 11px; }

    .reader-steps {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .reader-step {
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface);
      padding: 10px 12px;
      font-size: 12px;
    }
    .reader-step-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 5px; }
    .reader-caption { margin: 0 0 6px; color: var(--ink-muted); line-height: 1.55; }
    .reader-mechs, .reader-deltas, .reader-empty { margin: 4px 0 0; color: var(--ink-muted); line-height: 1.5; }
    .reader-mech-link { color: var(--blue-accent); text-decoration: none; font-weight: 600; }
    .reader-mech-link:hover { text-decoration: underline; }
    .reader-hops { margin: 5px 0 0 18px; padding: 0; color: var(--ink); line-height: 1.55; }

    .sr-only {
      position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }

    @media (max-width: 680px) {
      .diagram-head { padding: 0; }
      .corner-controls { position: static; justify-content: flex-end; margin-bottom: 8px; }
    }
  </style>
</head>
<body>
  <div class="diagram-shell" data-diagram-id="${esc(model.diagramId)}" data-diagram-kind="interactive-scenario" data-geometry-contract="1" data-citation-mode="${esc(model.citationMode)}" data-step-count="${model.steps.length}">
    <div class="corner-controls">
      <button type="button" id="toggle-theme" class="micro-btn standalone-only">切换明暗</button>
    </div>

    <header class="diagram-head">
      <h1 id="hero-title">${esc(model.title)}</h1>
      <p id="hero-subtitle" class="subtitle">
        <span class="example-pill">${esc(model.scenarioBadge)}</span>
        ${model.subtitle ? `<span>${esc(model.subtitle)}</span>` : ''}
      </p>
      <div class="step-track-wrap">
        <div class="step-track" id="step-toolbar" role="toolbar" focusgroup="toolbar wrap" aria-label="场景推演步进控制" aria-controls="scenario-svg-stage">
          <div class="track-group" role="group" aria-label="顺序步进">
            <button type="button" class="track-btn" id="btn-prev" aria-label="上一步">←</button>
            <button type="button" class="track-btn" id="toggle-motion" aria-pressed="false" aria-label="自动播放推演">▶ 播放</button>
            <button type="button" class="track-btn" id="btn-next" aria-label="下一步">→</button>
          </div>
          <span class="track-sep" role="separator" aria-orientation="vertical"></span>
          <div class="track-group" role="group" aria-label="步骤切换">
            ${stepButtonsHtml}
          </div>
        </div>
      </div>
    </header>

    <section class="stage-panel" id="stage-panel">
      <p class="stage-scroll-hint">画布较宽，可左右滑动查看完整推演 ↔</p>
      <div class="svg-stage" id="scenario-svg-stage" tabindex="0" aria-label="${esc(model.title)}画布">
        <svg class="arch-svg" viewBox="0 0 ${layout.viewBox.w} ${layout.viewBox.h}" data-min-readable-width="${layout.minReadableWidth}" style="--svg-min-w: ${layout.minReadableWidth}px" role="img" aria-label="${esc(model.title)}">
          <defs>
            <filter id="card-shadow" x="-8%" y="-12%" width="116%" height="132%"><feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#0f172a" flood-opacity="0.07"/></filter>
            <filter id="capsule-shadow" x="-10%" y="-25%" width="120%" height="170%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0f172a" flood-opacity="0.22"/></filter>
            ${nodeClipPaths}
            ${defsMarkers}
          </defs>
          <g class="layer-zones">${zonesMarkup}</g>
          <g class="layer-edges">${edgesMarkup}</g>
          <g class="layer-nodes">${nodesMarkup}</g>
        </svg>
      </div>
    </section>

    <div class="step-strip">
      <div class="step-strip-main">
        <span class="step-tag" id="step-counter" data-tone="${esc(entryStep.tone)}">第 ${model.entryStepIndex + 1} / ${model.steps.length} 步</span>
        <p class="step-caption" id="step-caption"><strong>${esc(entryStep.title)}：</strong>${esc(entryStep.caption)}</p>
      </div>
      <button type="button" class="mech-link-btn" id="active-mech-btn" data-popover-ref="${esc(entryPrimaryMech.itemId)}" aria-controls="node-popover" aria-expanded="false">${esc(`${entryPrimaryMech.id} · ${entryPrimaryMech.title} ↗`)}</button>
    </div>

    <p class="sr-only" role="status" aria-live="polite" id="live-status"></p>

    <div id="node-popover" class="popover" role="dialog" aria-modal="false" aria-labelledby="pop-title" hidden>
      <div class="pop-head">
        <h2 id="pop-title" class="pop-title"></h2>
        <button type="button" class="pop-close" id="pop-close" aria-label="关闭详情浮窗">✕</button>
      </div>
      <div class="pop-pills" id="pop-pills"></div>
      <div class="pop-example" id="pop-example" hidden></div>
      <p class="pop-body" id="pop-body"></p>
      <div class="pop-sources" id="pop-sources" hidden></div>
    </div>

    <details id="diagram-source-index" open>
      <summary>${esc(indexSummaryLabel)}</summary>
      <h2 class="idx-section-title">一、部件与系统机制来源索引（真机制层）</h2>
      <div class="idx-grid">
        ${ownerArticlesHtml}
      </div>
      <h2 class="idx-section-title">二、完整分步剧本读本（${esc(model.scenarioBadge)} · 共 ${model.steps.length} 步）</h2>
      <ol class="reader-steps">
        ${readerStepsHtml}
      </ol>
    </details>
  </div>

  <script id="scenario-meta" type="application/json">${safeJsonForScript(scenarioMeta)}</script>
  <script id="scenario-runtime" type="application/json">${safeJsonForScript(runtimePayload)}</script>
  <script>
    (() => {
      const root = document.documentElement;
      root.dataset.js = '1';
      const isStandalone = window.self === window.top;
      if (isStandalone) root.dataset.standalone = '1';
      else root.dataset.embedded = '1';

      const shell = document.querySelector('.diagram-shell');
      const diagramId = shell ? shell.dataset.diagramId : '';
      const svg = document.querySelector('.arch-svg');
      const stagePanel = document.getElementById('stage-panel');
      const svgStage = document.getElementById('scenario-svg-stage');
      const sourceDetails = document.getElementById('diagram-source-index');
      const runtime = JSON.parse(document.getElementById('scenario-runtime').textContent);

      // Collapse source index by default when JS is active unless deep-linked
      if (sourceDetails && location.hash !== '#diagram-source-index' && !location.hash.startsWith('#idx-')) {
        sourceDetails.open = false;
      }
      const openSourceHash = () => {
        if (!sourceDetails) return;
        if (location.hash === '#diagram-source-index' || location.hash.startsWith('#idx-')) {
          sourceDetails.open = true;
          reportHeightSoon();
        }
      };
      window.addEventListener('hashchange', openSourceHash);

      const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
      const isReducedMotion = () => Boolean(reducedMotionQuery && reducedMotionQuery.matches);

      let currentStep = runtime.entryStepIndex || 0;
      let playing = false;
      let playTimer = null;
      let navGen = 0;

      const btnPrev = document.getElementById('btn-prev');
      const btnPlay = document.getElementById('toggle-motion');
      const btnNext = document.getElementById('btn-next');
      const jumpBtns = Array.from(document.querySelectorAll('.step-jump'));
      const stepCounter = document.getElementById('step-counter');
      const stepCaption = document.getElementById('step-caption');
      const activeMechBtn = document.getElementById('active-mech-btn');
      const liveStatus = document.getElementById('live-status');
      const btnTheme = document.getElementById('toggle-theme');

      const allTones = ['blue', 'amber', 'purple', 'green', 'red', 'slate'];

      function syncSvgAnimations() {
        if (!svg || typeof svg.pauseAnimations !== 'function') return;
        if (playing) {
          svg.unpauseAnimations();
          if (typeof svg.setCurrentTime === 'function') {
            try { svg.setCurrentTime(svg.getCurrentTime()); } catch {}
          }
        } else {
          svg.pauseAnimations();
        }
      }

      function stopPlay(announce) {
        if (playTimer) {
          clearInterval(playTimer);
          playTimer = null;
        }
        playing = false;
        root.dataset.playing = '0';
        btnPlay.setAttribute('aria-pressed', 'false');
        btnPlay.textContent = '▶ 播放';
        syncSvgAnimations();
        if (announce) liveStatus.textContent = '已暂停自动播放';
      }

      function startPlay() {
        playing = true;
        root.dataset.playing = '1';
        if (currentStep >= runtime.steps.length - 1) {
          renderStep(0, true, false);
        }
        btnPlay.setAttribute('aria-pressed', 'true');
        btnPlay.textContent = '⏸ 暂停';
        syncSvgAnimations();
        playTimer = setInterval(() => {
          if (currentStep < runtime.steps.length - 1) {
            renderStep(currentStep + 1, true, false);
            if (currentStep >= runtime.steps.length - 1) {
              stopPlay(false);
            }
          } else {
            stopPlay(false);
          }
        }, 2600);
      }

      function renderStep(idx, animateCascade, announce) {
        navGen += 1;
        const myGen = navGen;
        const animateStep = animateCascade && (playing || !isReducedMotion());
        currentStep = Math.max(0, Math.min(runtime.steps.length - 1, idx));
        const step = runtime.steps[currentStep];

        // Track whether popover/focus currently lives on a message capsule before updating edges
        const activeCapTrigger = (!popover.hidden && popTrigger && popTrigger.classList.contains('msg-capsule')) ? popTrigger : null;
        const focusWasOnCapsuleOrPop = Boolean(
          document.activeElement && (
            document.activeElement.classList?.contains('msg-capsule')
            || popover.contains(document.activeElement)
          )
        );
        const prevFocusedCap = document.activeElement?.classList?.contains('msg-capsule') ? document.activeElement : null;

        // Nodes
        document.querySelectorAll('.node-group').forEach((el) => {
          const t = step.activeNodes[el.dataset.nodeId];
          el.classList.toggle('is-active', Boolean(t));
          if (t) el.setAttribute('data-active-tone', t);
          else el.removeAttribute('data-active-tone');
          const sumBox = el.querySelector('.meta-summary');
          if (sumBox) sumBox.setAttribute('data-tone', t || step.tone);
        });

        // Slots
        const slotSet = new Set(step.highlightSlots);
        const hasSlots = slotSet.size > 0;
        document.querySelectorAll('.slot-item').forEach((el) => {
          const hit = slotSet.has(el.dataset.slotId);
          el.classList.toggle('is-active', hit);
          el.classList.toggle('is-dim', hasSlots && !hit);
        });

        // Edges & Controlled Capsules
        const hopByEdge = new Map(step.hops.map(h => [h.edgeId, h]));
        document.querySelectorAll('.edge-group').forEach((el) => {
          const eid = el.dataset.edgeId;
          const hop = hopByEdge.get(eid);
          el.classList.remove('just-entered');
          if (!hop) {
            el.classList.remove('is-active');
            const capG = el.querySelector('.msg-capsule');
            if (capG) capG.setAttribute('tabindex', '-1');
            return;
          }
          allTones.forEach(t => el.classList.remove('edge-' + t));
          el.classList.add('edge-' + hop.tone, 'is-active');
          el.setAttribute('data-tone', hop.tone);
          const track = el.querySelector('.edge-track');
          if (track) track.setAttribute('marker-end', 'url(#arrow-' + hop.tone + ')');

          const capG = el.querySelector('.msg-capsule');
          if (capG) {
            const cx = Number(el.dataset.capCx);
            const cy = Number(el.dataset.capCy);
            const pill = capG.querySelector('.capsule-pill');
            const txt = capG.querySelector('.capsule-text');
            if (pill) {
              pill.setAttribute('x', (cx - hop.capW / 2).toFixed(1));
              pill.setAttribute('y', (cy - 14).toFixed(1));
              pill.setAttribute('width', hop.capW.toFixed(1));
            }
            if (txt) txt.textContent = hop.capsule;
            capG.dataset.ownerId = hop.ownerId;
            capG.dataset.hopId = hop.id;
            capG.dataset.handle = hop.handle || '';
            capG.dataset.payload = hop.payload || '';
            capG.setAttribute('tabindex', '0');
            capG.setAttribute('aria-label', '消息：' + hop.capsule);
          }

          if (animateStep) {
            const delayMs = Math.min(240, (hop.hopDepth || 0) * 140);
            el.style.setProperty('--hop-delay', delayMs + 'ms');
            void el.getBoundingClientRect();
            if (navGen === myGen) el.classList.add('just-entered');
          }
        });

        // Fields & head badges
        document.querySelectorAll('.head-badge[data-field-key]').forEach((el) => {
          const info = step.fields[el.dataset.fieldKey];
          if (!info) return;
          el.setAttribute('data-tone', info.tone);
          const t = el.querySelector('.status-pill-text');
          if (t) t.textContent = info.text;
        });
        document.querySelectorAll('.field-item[data-field-key]').forEach((el) => {
          const info = step.fields[el.dataset.fieldKey];
          if (!info) return;
          el.classList.toggle('is-changed', Boolean(info.changed));
          el.setAttribute('data-tone', info.tone);
          const pill = el.querySelector('.status-pill');
          if (pill) pill.setAttribute('data-tone', info.tone);
          const val = el.querySelector('.field-val');
          if (val) val.textContent = info.text;
        });

        // Tracks
        document.querySelectorAll('.exec-slot[data-track-key]').forEach((el) => {
          const tk = el.dataset.trackKey;
          const sIdx = Number(el.dataset.slotIndex);
          const tr = step.tracks[tk];
          if (!tr || !tr.slots[sIdx]) return;
          const sv = tr.slots[sIdx];
          const isUpd = (tr.updatedIndices || []).includes(sIdx);
          el.classList.remove('just-updated');
          el.setAttribute('data-kind', sv.kind);
          el.setAttribute('data-tone', sv.tone);
          const tagEl = el.querySelector('.exec-slot-tag');
          const txtEl = el.querySelector('.exec-slot-text');
          const subEl = el.querySelector('.exec-slot-sub');
          if (tagEl) tagEl.textContent = sv.tag;
          if (txtEl) txtEl.textContent = sv.text;
          if (subEl) subEl.textContent = sv.sub || '';
          if (animateStep && isUpd) {
            void el.getBoundingClientRect();
            if (navGen === myGen) el.classList.add('just-updated');
          }
        });

        // Step narrative bar
        stepCounter.textContent = '第 ' + (currentStep + 1) + ' / ' + runtime.steps.length + ' 步';
        stepCounter.setAttribute('data-tone', step.tone);
        stepCaption.textContent = '';
        const strong = document.createElement('strong');
        strong.textContent = step.title + '：';
        stepCaption.append(strong, document.createTextNode(step.caption));

        const primaryMid = step.mechanismIds[0];
        activeMechBtn.dataset.popoverRef = 'mech:' + primaryMid;
        activeMechBtn.textContent = primaryMid + ' · ' + step.primaryMechTitle + ' ↗';

        // Toolbar states
        btnPrev.setAttribute('aria-disabled', String(currentStep === 0));
        btnNext.setAttribute('aria-disabled', String(currentStep === runtime.steps.length - 1));
        jumpBtns.forEach((b, i) => {
          const hit = i === currentStep;
          b.setAttribute('aria-pressed', String(hit));
          if (hit) b.setAttribute('aria-current', 'step');
          else b.removeAttribute('aria-current');
        });

        // Synchronize open capsule popover & keyboard focus across step transitions
        if (activeCapTrigger) {
          const capEdgeId = activeCapTrigger.dataset.edgeId;
          if (hopByEdge.has(capEdgeId)) {
            openPopover(activeCapTrigger, popMode === 'pinned' ? 'pinned' : 'preview');
          } else {
            closePopover(focusWasOnCapsuleOrPop || popMode === 'pinned');
          }
        } else if (prevFocusedCap && !hopByEdge.has(prevFocusedCap.dataset.edgeId)) {
          const fallbackBtn = jumpBtns[currentStep] || btnPlay;
          if (fallbackBtn && typeof fallbackBtn.focus === 'function') fallbackBtn.focus({ preventScroll: true });
        }

        if (announce) liveStatus.textContent = '第 ' + (currentStep + 1) + ' 步：' + step.title;
        reportHeightSoon();
      }

      // --- WCAG 1.4.13 Popover sourced strictly from #diagram-source-index ---
      const popover = document.getElementById('node-popover');
      const popTitle = document.getElementById('pop-title');
      const popPills = document.getElementById('pop-pills');
      const popExample = document.getElementById('pop-example');
      const popBody = document.getElementById('pop-body');
      const popSources = document.getElementById('pop-sources');
      const popClose = document.getElementById('pop-close');

      const articleMap = new Map();
      document.querySelectorAll('#diagram-source-index article[data-item-id]').forEach((art) => {
        if (!articleMap.has(art.dataset.itemId)) articleMap.set(art.dataset.itemId, art);
      });

      let popMode = 'closed'; // 'closed' | 'preview' | 'pinned'
      let popTrigger = null;
      let hoverTimer = null;
      let closeTimer = null;
      let suppressedEl = null;

      function clearPopTimers() {
        if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      }

      function positionPopover(trigger) {
        if (!trigger || popover.hidden) return;
        const rect = trigger.getBoundingClientRect();
        const pw = popover.offsetWidth || 340;
        const ph = popover.offsetHeight || 160;
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - pw - 12));
        const below = window.innerHeight - rect.bottom - 12;
        const top = below >= ph ? rect.bottom + 8 : Math.max(12, rect.top - ph - 8);
        popover.style.left = left + 'px';
        popover.style.top = top + 'px';
      }

      function openPopover(trigger, mode) {
        const ownerId = trigger.dataset.ownerId || trigger.dataset.popoverRef;
        const art = ownerId ? articleMap.get(ownerId) : null;
        if (!art) return;

        const prevFocusWasLink = Boolean(document.activeElement && popSources.contains(document.activeElement));
        const prevFocusWasClose = Boolean(document.activeElement === popClose);

        if (mode === 'pinned' && playing) stopPlay(false);
        clearPopTimers();

        if (popTrigger && popTrigger !== trigger) popTrigger.setAttribute('aria-expanded', 'false');
        popTrigger = trigger;
        popMode = mode;
        trigger.setAttribute('aria-expanded', 'true');
        popover.dataset.ownerId = ownerId;
        popover.dataset.pinned = mode === 'pinned' ? '1' : '0';

        popTitle.textContent = art.querySelector('.idx-title')?.textContent ?? '';
        popPills.textContent = '';
        const srcPills = Array.from(art.querySelectorAll('.idx-pill'));
        if (srcPills.length > 0) {
          srcPills.forEach((sp) => {
            const span = document.createElement('span');
            span.className = sp.className.replace('idx-pill', 'pop-pill');
            span.textContent = sp.textContent;
            popPills.append(span);
          });
          popPills.hidden = false;
        } else {
          popPills.hidden = true;
        }

        // Illustrative example box for message capsules
        const handle = trigger.dataset.handle || '';
        const payload = trigger.dataset.payload || '';
        if (trigger.classList.contains('msg-capsule') && (handle || payload)) {
          const bits = [];
          if (handle) bits.push('句柄：' + handle);
          if (payload) bits.push('载荷：' + payload);
          popExample.textContent = '本拍示意 · ' + bits.join(' ｜ ');
          popExample.hidden = false;
        } else {
          popExample.hidden = true;
          popExample.textContent = '';
        }

        popBody.textContent = art.querySelector('.idx-desc')?.textContent ?? '';

        popSources.textContent = '';
        const links = Array.from(art.querySelectorAll('.idx-cites a'));
        if (links.length > 0) {
          links.forEach((a) => {
            const row = document.createElement('span');
            row.className = 'pop-source-row';
            const link = document.createElement('a');
            const isCite = a.classList.contains('cite');
            link.className = 'pop-source-link ' + (isCite ? 'cite' : 'ref-link');
            link.href = a.getAttribute('href') || '#';
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            const rawLabel = (a.textContent || '').trim();
            if (isCite) link.title = rawLabel;
            link.textContent = isCite ? '查看源码 ↗' : (rawLabel + ' ↗');
            row.append(link);
            if (isCite) {
              const loc = document.createElement('span');
              loc.className = 'pop-source-loc';
              loc.textContent = ((a.dataset.sourceId || '') + ' ' + (a.dataset.path || '') + ' L' + (a.dataset.start || '') + '-L' + (a.dataset.end || '')).trim();
              row.append(loc);
            }
            popSources.append(row);
          });
          popSources.hidden = false;
        } else {
          popSources.hidden = true;
        }

        popover.hidden = false;
        positionPopover(trigger);

        if (prevFocusWasLink) {
          const nextLink = popSources.querySelector('a.pop-source-link');
          if (nextLink && typeof nextLink.focus === 'function') {
            nextLink.focus({ preventScroll: true });
          } else if (typeof trigger.focus === 'function') {
            trigger.focus({ preventScroll: true });
          }
        } else if (prevFocusWasClose && typeof popClose.focus === 'function') {
          popClose.focus({ preventScroll: true });
        }
      }

      function closePopover(restoreFocus) {
        clearPopTimers();
        const prev = popTrigger;
        popMode = 'closed';
        popTrigger = null;
        popover.hidden = true;
        delete popover.dataset.ownerId;
        delete popover.dataset.pinned;
        if (prev) prev.setAttribute('aria-expanded', 'false');
        if (restoreFocus && prev) {
          const isInvisibleCapsule = prev.classList.contains('msg-capsule') && !prev.closest('.edge-group.is-active');
          const target = isInvisibleCapsule ? (jumpBtns[currentStep] || btnPlay) : prev;
          suppressedEl = target;
          if (svgStage && svgStage.contains(target)) {
            const sr = svgStage.getBoundingClientRect();
            const tr = target.getBoundingClientRect();
            if (tr.left < sr.left || tr.right > sr.right) {
              svgStage.scrollLeft += (tr.left + tr.width / 2) - (sr.left + sr.width / 2);
            }
          }
          if (typeof target.focus === 'function') target.focus({ preventScroll: true });
        }
      }

      function scheduleClose() {
        if (popMode !== 'preview') return;
        clearPopTimers();
        closeTimer = setTimeout(() => {
          if (popMode === 'preview' && !popover.matches(':hover') && !(popTrigger && popTrigger.matches(':hover'))) {
            closePopover(false);
          }
        }, 140);
      }

      const triggers = Array.from(document.querySelectorAll('[data-owner-id], [data-popover-ref]'));
      triggers.forEach((tr) => {
        tr.addEventListener('mouseenter', () => {
          if (popMode === 'pinned' || suppressedEl === tr) return;
          if (document.activeElement && triggers.includes(document.activeElement) && document.activeElement !== tr) return;
          clearPopTimers();
          hoverTimer = setTimeout(() => openPopover(tr, 'preview'), 90);
        });
        tr.addEventListener('mouseleave', () => {
          if (suppressedEl === tr && document.activeElement !== tr) suppressedEl = null;
          scheduleClose();
        });
        tr.addEventListener('focusin', () => {
          if (suppressedEl === tr || popMode === 'pinned') return;
          openPopover(tr, 'preview');
        });
        tr.addEventListener('focusout', () => {
          if (suppressedEl === tr) suppressedEl = null;
        });
        tr.addEventListener('click', (e) => {
          e.stopPropagation();
          if (popMode === 'pinned' && popTrigger === tr) {
            closePopover(true);
          } else {
            openPopover(tr, 'pinned');
          }
        });
        tr.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            openPopover(tr, 'pinned');
          } else if (e.key === 'Tab' && !e.shiftKey && popTrigger === tr && !popover.hidden) {
            const firstFocus = popover.querySelector('a.pop-source-link') || popClose;
            if (firstFocus) {
              e.preventDefault();
              firstFocus.focus();
            }
          }
        });
      });

      popover.addEventListener('mouseenter', clearPopTimers);
      popover.addEventListener('mouseleave', scheduleClose);
      popClose.addEventListener('click', () => closePopover(true));
      document.addEventListener('click', (e) => {
        if (popMode !== 'closed' && !popover.contains(e.target) && !e.target.closest('[data-owner-id],[data-popover-ref]')) {
          closePopover(false);
        }
      });

      // --- Controls wiring ---
      btnPrev.addEventListener('click', () => {
        if (btnPrev.getAttribute('aria-disabled') === 'true') return;
        stopPlay(false);
        renderStep(currentStep - 1, true, true);
      });
      btnNext.addEventListener('click', () => {
        if (btnNext.getAttribute('aria-disabled') === 'true') return;
        stopPlay(false);
        renderStep(currentStep + 1, true, true);
      });
      btnPlay.addEventListener('click', () => {
        if (playing) stopPlay(true);
        else startPlay();
      });
      jumpBtns.forEach((b) => {
        b.addEventListener('click', () => {
          stopPlay(false);
          renderStep(Number(b.dataset.stepIndex), true, true);
        });
      });

      if (btnTheme) {
        btnTheme.addEventListener('click', () => {
          const isDark = root.dataset.theme === 'dark';
          root.dataset.theme = isDark ? 'light' : 'dark';
        });
      }

      // Pause on background tab & reduced-motion switch
      document.addEventListener('visibilitychange', () => {
        if (document.hidden && playing) stopPlay(false);
      });
      if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
        reducedMotionQuery.addEventListener('change', (ev) => {
          if (ev.matches && playing) stopPlay(false);
        });
      }

      // Fallback roving tabindex ONLY when native focusgroup is unsupported
      const bar = document.getElementById('step-toolbar');
      if (bar && !('focusGroup' in HTMLElement.prototype)) {
        const items = Array.from(bar.querySelectorAll('button'));
        items.forEach((b, i) => { b.tabIndex = i === 0 ? 0 : -1; });
        bar.addEventListener('focusin', ({ target }) => {
          if (items.includes(target)) items.forEach(b => { b.tabIndex = b === target ? 0 : -1; });
        });
        bar.addEventListener('keydown', (e) => {
          const idx = items.indexOf(document.activeElement);
          if (idx === -1) return;
          let next = null;
          if (e.key === 'ArrowRight') next = (idx + 1) % items.length;
          else if (e.key === 'ArrowLeft') next = (idx - 1 + items.length) % items.length;
          else if (e.key === 'Home') next = 0;
          else if (e.key === 'End') next = items.length - 1;
          if (next !== null) {
            e.preventDefault();
            items[next].focus();
          }
        });
      }

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && popMode !== 'closed') {
          e.preventDefault();
          closePopover(true);
          return;
        }
        if (bar && bar.contains(document.activeElement)) return;
        if (e.key === 'ArrowRight' && currentStep < runtime.steps.length - 1) {
          e.preventDefault(); stopPlay(false); renderStep(currentStep + 1, true, true);
        } else if (e.key === 'ArrowLeft' && currentStep > 0) {
          e.preventDefault(); stopPlay(false); renderStep(currentStep - 1, true, true);
        } else if (e.key === ' ' && document.activeElement === document.body) {
          e.preventDefault(); if (playing) stopPlay(true); else startPlay();
        }
      });

      // Narrow scrollability & popover reposition
      function updateScrollableFlag() {
        if (!stagePanel || !svgStage) return;
        const scrollable = (svgStage.scrollWidth - svgStage.clientWidth) > 4;
        stagePanel.dataset.scrollable = scrollable ? '1' : '0';
      }
      if (svgStage) {
        svgStage.addEventListener('scroll', () => {
          if (popMode !== 'closed' && popTrigger) {
            const sr = svgStage.getBoundingClientRect();
            const tr = popTrigger.getBoundingClientRect();
            if (tr.right < sr.left || tr.left > sr.right) {
              if (popMode === 'preview') closePopover(false);
            } else {
              positionPopover(popTrigger);
            }
          }
        }, { passive: true });
      }

      // --- rpr-* Bidirectional iframe Protocol ---
      let lastReportedHeight = -1;
      let heightTimer = null;
      function measureNaturalHeight() {
        if (!shell) return 0;
        const prevOverflow = root.style.overflowY;
        root.style.overflowY = 'hidden';
        const h = Math.ceil(shell.getBoundingClientRect().height);
        root.style.overflowY = prevOverflow;
        return h;
      }
      function reportHeight() {
        updateScrollableFlag();
        if (isStandalone || !window.parent) return;
        const h = measureNaturalHeight();
        if (h > 0 && h !== lastReportedHeight) {
          lastReportedHeight = h;
          try {
            window.parent.postMessage({ type: 'rpr-diagram-resize', diagramId, height: h }, '*');
          } catch {}
        }
      }
      function reportHeightSoon() {
        if (heightTimer) clearTimeout(heightTimer);
        heightTimer = setTimeout(reportHeight, 24);
      }

      window.addEventListener('message', (event) => {
        if (event.source !== window.parent) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'rpr-theme-change') {
          if (data.theme === 'dark' || data.theme === 'light') {
            root.dataset.theme = data.theme;
          } else if (data.theme === 'system') {
            const sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
            root.dataset.theme = sysDark ? 'dark' : 'light';
          }
        } else if (data.type === 'rpr-view-change') {
          if (data.view === 'audit' || data.view === 'read') {
            root.dataset.view = data.view;
            if (popMode !== 'closed' && popTrigger) positionPopover(popTrigger);
            reportHeightSoon();
          }
        } else if (data.type === 'rpr-drawers-change' && typeof data.open === 'boolean' && sourceDetails) {
          sourceDetails.open = data.open;
          reportHeightSoon();
        }
      });

      if (sourceDetails) sourceDetails.addEventListener('toggle', reportHeightSoon);
      window.addEventListener('resize', () => {
        updateScrollableFlag();
        if (popMode !== 'closed' && popTrigger) positionPopover(popTrigger);
        reportHeightSoon();
      });
      if (typeof ResizeObserver === 'function' && shell) {
        new ResizeObserver(reportHeightSoon).observe(shell);
      }

      // Initialize: paused on entryStepIndex
      renderStep(currentStep, false, false);
      syncSvgAnimations();
      updateScrollableFlag();
      openSourceHash();

      if (!isStandalone && window.parent) {
        try {
          window.parent.postMessage({ type: 'rpr-diagram-ready', diagramId }, '*');
        } catch {}
        reportHeight();
        if (document.fonts && document.fonts.ready) {
          document.fonts.ready.then(reportHeightSoon).catch(() => {});
        }
      }
    })();
  </script>
</body>
</html>
`;
}

if (isMainModule(import.meta.url)) {
  const [, , specPath, outPath] = process.argv;
  if (!specPath || !outPath) {
    console.error('Usage: node scripts/render-scenario.mjs <spec.json> <output.html>');
    process.exit(2);
  }
  const absSpec = resolve(specPath);
  const absOut = resolve(outPath);
  if (isSameFileIdentity(absSpec, absOut)) {
    console.error('Error: output path resolves to the same file as input spec');
    process.exit(2);
  }
  let rawSpec;
  try {
    rawSpec = JSON.parse(readFileSync(absSpec, 'utf8'));
  } catch (err) {
    console.error(`Failed to read/parse JSON spec: ${err.message}`);
    process.exit(2);
  }
  try {
    const html = renderScenarioDiagram(rawSpec, { outputDir: dirname(absOut) });
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, html, 'utf8');
    const summary = analyzeScenarioLayout(rawSpec, { outputDir: dirname(absOut) });
    console.log(JSON.stringify({ ok: true, outPath: absOut, ...summary }, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
