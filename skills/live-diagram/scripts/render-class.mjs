#!/usr/bin/env node
/**
 * Zero-dependency Interactive Entity Class Diagram renderer for live-diagram.
 * Renders responsive HTML/CSS UML class cards on an automatic row/col grid with
 * a live orthogonal SVG relationship overlay and WCAG 1.4.13 Chinese hover/focus/click
 * popovers for every entity, attribute, enum value table, method, and relationship.
 *
 * Supports dual citationMode:
 *   - "optional" (default): omitted citations allowed; supports structured { label, href }
 *     plain links and/or strict v3 citations (including mixed on the same item).
 *   - "v3-strict": requires >=1 strict v3 citation per type (or its members); 100% compatible
 *     with repo-product-research check-report / check-package.
 *
 * CLI: node scripts/render-class.mjs <spec.json> <output.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { isSameFileIdentity } from './lib/cdp-browser.mjs';
import {
  escHtml as esc,
  resolveCitationMode,
  normalizeCitationList,
} from './lib/citation.mjs';

const VALID_TONES = new Set(['blue', 'amber', 'purple', 'green', 'red']);
const VALID_KINDS = new Set(['class', 'record', 'interface', 'enum', 'abstract']);
const VALID_REL_KINDS = new Set([
  'dependency', 'association', 'composition', 'aggregation', 'realization', 'inheritance',
]);
const VALID_SIDES = new Set(['top', 'right', 'bottom', 'left']);

const KIND_BADGE = {
  class: { glyph: 'C', stereo: '' },
  record: { glyph: 'R', stereo: '«record»' },
  interface: { glyph: 'I', stereo: '«interface»' },
  enum: { glyph: 'E', stereo: '«enum»' },
  abstract: { glyph: 'A', stereo: '«abstract»' },
};

const REL_LEGEND = {
  dependency: '依赖',
  association: '关联',
  composition: '组合',
  aggregation: '聚合',
  realization: '实现',
  inheritance: '继承',
};

function assertNonNegNumber(val, fallback, label) {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new Error(`${label} must be a finite non-negative number`);
  }
  return val;
}

function dedupEntries(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item.html)) {
      seen.add(item.html);
      out.push(item);
    }
  }
  return out;
}

export function renderClassDiagram(spec, opts = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('Invalid class diagram spec: expected JSON object');
  }
  if (typeof spec.diagramId !== 'string' || !spec.diagramId.trim()) {
    throw new Error('Invalid class diagram spec: requires non-empty diagramId');
  }
  if (typeof spec.title !== 'string' || !spec.title.trim()) {
    throw new Error('Invalid class diagram spec: requires non-empty title');
  }
  if (!Array.isArray(spec.types) || spec.types.length === 0) {
    throw new Error('Invalid class diagram spec: requires non-empty types[]');
  }
  const citationMode = resolveCitationMode(spec.citationMode);
  const citeOpts = {
    mode: citationMode,
    outputDir: opts.outputDir ?? null,
    base: opts.base,
  };

  const parsedTypes = spec.types.map((t, idx) => {
    if (!t || typeof t !== 'object') throw new Error(`types[${idx}] must be an object`);
    if (typeof t.id !== 'string' || !t.id.trim()) throw new Error(`types[${idx}] requires non-empty id`);
    if (!VALID_KINDS.has(t.kind)) throw new Error(`Type ${t.id}: invalid kind "${t.kind}"`);
    if (t.tone !== undefined && !VALID_TONES.has(t.tone)) {
      throw new Error(`Type ${t.id}: invalid tone "${t.tone}" (expected blue|amber|purple|green|red)`);
    }
    const row = assertNonNegNumber(t.row, 0, `Type ${t.id}.row`);
    const col = assertNonNegNumber(t.col, 0, `Type ${t.id}.col`);
    if (!Number.isInteger(row)) throw new Error(`Type ${t.id}.row must be an integer`);
    if (Math.round(col * 2) !== col * 2) throw new Error(`Type ${t.id}.col must be an integer or half-step (e.g. 0, 0.5, 1)`);
    return { ...t, _row: row, _col: col };
  });

  let cols;
  if (spec.columns === undefined) {
    cols = Math.max(...parsedTypes.map(t => Math.floor(t._col) + 1), 3);
  } else {
    if (typeof spec.columns !== 'number' || !Number.isInteger(spec.columns)) {
      throw new Error('Spec columns must be an integer between 1 and 6');
    }
    cols = spec.columns;
  }
  if (!Number.isInteger(cols) || cols < 1 || cols > 6) {
    throw new Error('Spec columns must be an integer between 1 and 6');
  }

  const typeIds = new Set();
  const itemsById = {};
  const sourceIndexArticles = [];
  let hasAnyCite = false;
  let hasAnyLink = false;

  for (const [tIdx, t] of parsedTypes.entries()) {
    if (typeIds.has(t.id)) throw new Error(`Duplicate type id "${t.id}"`);
    typeIds.add(t.id);
    const tone = t.tone ?? (t.kind === 'record' ? 'purple' : t.kind === 'interface' ? 'blue' : 'green');
    t._tone = tone;
    const typeArticleId = `src-type-${tIdx}`;
    const typeKey = `type:${t.id}`;
    itemsById[typeKey] = {
      kindLabel: KIND_BADGE[t.kind].stereo || '实体类',
      code: t.label || t.id,
      zhName: t.zhName || '',
      tone,
      explanation: t.explanation || t.summary || '',
      enumValues: [],
      sourceArticleId: typeArticleId,
    };

    const ownTypeCites = normalizeCitationList(t.citations, `Type ${t.id}.citations`, citeOpts);
    const memberCites = [];
    const inheritedMemberFallbacks = [];
    t._attrHasOwnCites = [];
    t._methodHasOwnCites = [];

    for (const [aIdx, attr] of (t.attributes ?? []).entries()) {
      const mKey = `attr:${t.id}:${aIdx}`;
      const mArticleId = `src-attr-${tIdx}-${aIdx}`;
      const ownCites = normalizeCitationList(attr.citations, `Type ${t.id}.attributes[${aIdx}].citations`, citeOpts);
      const hasOwnCites = ownCites.length > 0;
      t._attrHasOwnCites.push(hasOwnCites);
      if (hasOwnCites) {
        hasAnyLink = true;
        if (ownCites.some(c => c.kind === 'cite')) hasAnyCite = true;
      }
      const enumValues = Array.isArray(attr.enumValues)
        ? attr.enumValues.map(ev => ({ value: String(ev.value ?? ''), zh: String(ev.zh ?? '') }))
        : [];
      itemsById[mKey] = {
        kindLabel: '字段 / 属性',
        code: `${attr.name}${attr.type ? `: ${attr.type}` : ''}`,
        zhName: attr.zhLabel || '',
        tone,
        explanation: attr.explanation || '',
        enumValues,
        sourceArticleId: hasOwnCites ? mArticleId : typeArticleId,
      };
      const enumFallback = enumValues.length
        ? `<ul class="src-enums">${enumValues.map(ev => `<li><code>${esc(ev.value)}</code>：${esc(ev.zh)}</li>`).join('')}</ul>`
        : '';
      if (hasOwnCites) {
        sourceIndexArticles.push(
          `<article id="${esc(mArticleId)}" data-node-id="${esc(mKey)}"><h4>${esc(t.label || t.id)}.${esc(attr.name)}（${esc(attr.zhLabel || '字段')}）</h4><p>${esc(attr.explanation || '')}</p>${enumFallback}<div class="src-links">${ownCites.map(c => c.html).join(' ')}</div></article>`,
        );
        memberCites.push(...ownCites);
      } else {
        inheritedMemberFallbacks.push(
          `<li><code>${esc(attr.name)}${attr.type ? `: ${attr.type}` : ''}</code>（${esc(attr.zhLabel || '字段')}）：${esc(attr.explanation || '')}${enumFallback}</li>`,
        );
      }
    }

    for (const [mIdx, m] of (t.methods ?? []).entries()) {
      const mKey = `method:${t.id}:${mIdx}`;
      const mArticleId = `src-method-${tIdx}-${mIdx}`;
      const ownCites = normalizeCitationList(m.citations, `Type ${t.id}.methods[${mIdx}].citations`, citeOpts);
      const hasOwnCites = ownCites.length > 0;
      t._methodHasOwnCites.push(hasOwnCites);
      if (hasOwnCites) {
        hasAnyLink = true;
        if (ownCites.some(c => c.kind === 'cite')) hasAnyCite = true;
      }
      itemsById[mKey] = {
        kindLabel: '方法 / 动作',
        code: `${m.name}${m.signature || '()'}`,
        zhName: m.zhLabel || '',
        tone,
        explanation: m.explanation || '',
        enumValues: [],
        sourceArticleId: hasOwnCites ? mArticleId : typeArticleId,
      };
      if (hasOwnCites) {
        sourceIndexArticles.push(
          `<article id="${esc(mArticleId)}" data-node-id="${esc(mKey)}"><h4>${esc(t.label || t.id)}.${esc(m.name)}（${esc(m.zhLabel || '动作')}）</h4><p>${esc(m.explanation || '')}</p><div class="src-links">${ownCites.map(c => c.html).join(' ')}</div></article>`,
        );
        memberCites.push(...ownCites);
      } else {
        inheritedMemberFallbacks.push(
          `<li><code>${esc(m.name)}${esc(m.signature || '()')}</code>（${esc(m.zhLabel || '动作')}）：${esc(m.explanation || '')}</li>`,
        );
      }
    }

    const typeCites = ownTypeCites.length > 0 ? dedupEntries(ownTypeCites) : dedupEntries(memberCites);
    if (typeCites.length > 0) {
      hasAnyLink = true;
      if (typeCites.some(c => c.kind === 'cite')) hasAnyCite = true;
    }
    if (citationMode === 'v3-strict' && typeCites.length === 0) {
      throw new Error(`Type ${t.id}: v3-strict mode requires at least 1 valid v3 citation on type or its members`);
    }
    const membersFallbackHtml = inheritedMemberFallbacks.length
      ? `<ul class="src-members">${inheritedMemberFallbacks.join('')}</ul>`
      : '';
    const linksHtml = typeCites.length > 0
      ? `<div class="src-links">${typeCites.map(c => c.html).join(' ')}</div>`
      : '';
    sourceIndexArticles.unshift(
      `<article id="${esc(typeArticleId)}" data-node-id="${esc(t.id)}"><h4>${esc(t.label || t.id)}${t.zhName ? `（${esc(t.zhName)}）` : ''}</h4><p>${esc(t.explanation || t.summary || '')}</p>${membersFallbackHtml}${linksHtml}</article>`,
    );
  }

  const indexSummaryLabel = (citationMode === 'v3-strict' || hasAnyCite)
    ? '实体、字段与动作中文释义及固定版本源码索引（无 JS 降级可读）'
    : (hasAnyLink ? '实体、字段与动作中文释义及参考链接索引（无 JS 降级可读）' : '实体、字段与动作中文释义索引（无 JS 降级可读）');

  const typeIndexById = new Map(parsedTypes.map((t, i) => [t.id, i]));
  const usedRelKinds = new Set();
  const seenRelIds = new Set();
  const relMeta = (spec.relationships ?? []).map((r, idx) => {
    if (!r || typeof r !== 'object') throw new Error(`Relationship[${idx}] must be an object`);
    if (!VALID_REL_KINDS.has(r.kind)) throw new Error(`Relationship ${r.id || idx}: invalid kind "${r.kind}"`);
    if (!typeIds.has(r.from)) throw new Error(`Relationship ${r.id || idx}: unknown from type "${r.from}"`);
    if (!typeIds.has(r.to)) throw new Error(`Relationship ${r.id || idx}: unknown to type "${r.to}"`);
    if (r.fromSide && !VALID_SIDES.has(r.fromSide)) throw new Error(`Relationship ${r.id || idx}: invalid fromSide "${r.fromSide}"`);
    if (r.toSide && !VALID_SIDES.has(r.toSide)) throw new Error(`Relationship ${r.id || idx}: invalid toSide "${r.toSide}"`);
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rel-${idx}`;
    if (seenRelIds.has(id)) throw new Error(`Duplicate relationship id "${id}"`);
    seenRelIds.add(id);
    usedRelKinds.add(r.kind);
    const rKey = `rel:${id}`;
    itemsById[rKey] = {
      kindLabel: `关系 · ${REL_LEGEND[r.kind]}`,
      code: `${r.from} → ${r.to}`,
      zhName: r.label || REL_LEGEND[r.kind],
      tone: 'blue',
      explanation: r.explanation || '',
      enumValues: [],
      sourceArticleId: `src-type-${typeIndexById.get(r.from)}`,
    };
    return {
      id,
      key: rKey,
      from: r.from,
      to: r.to,
      kind: r.kind,
      label: r.label || '',
      fromSide: r.fromSide || null,
      toSide: r.toSide || null,
    };
  });

  const cardsHtml = parsedTypes.map(t => {
    const b = KIND_BADGE[t.kind];
    const row = t._row + 1;
    const colStart = Math.round(t._col * 2) + 1;
    const colSpan = 2;
    const attrsHtml = (t.attributes ?? []).map((a, idx) => {
      const mKey = `attr:${t.id}:${idx}`;
      const hasOwnCites = Boolean(t._attrHasOwnCites[idx]);
      const hasEnums = Array.isArray(a.enumValues) && a.enumValues.length > 0;
      return `<div class="member-row" tabindex="0" role="button" data-item-key="${esc(mKey)}"${hasOwnCites ? ` data-node-id="${esc(mKey)}"` : ''} aria-label="${esc(a.name)} ${esc(a.zhLabel || '')}">
        <span class="vis">${esc(a.visibility || '+')}</span>
        <span class="m-main"><span class="m-name">${esc(a.name)}</span>${a.type ? `<span class="m-type">: ${esc(a.type)}</span>` : ''}</span>
        <span class="m-zh-pill">${esc(a.zhLabel || '释义')}${hasEnums ? ' · 枚举' : ''}</span>
      </div>`;
    }).join('');
    const methodsHtml = (t.methods ?? []).map((m, idx) => {
      const mKey = `method:${t.id}:${idx}`;
      const hasOwnCites = Boolean(t._methodHasOwnCites[idx]);
      return `<div class="member-row" tabindex="0" role="button" data-item-key="${esc(mKey)}"${hasOwnCites ? ` data-node-id="${esc(mKey)}"` : ''} aria-label="${esc(m.name)} ${esc(m.zhLabel || '')}">
        <span class="vis">${esc(m.visibility || '+')}</span>
        <span class="m-main"><span class="m-name">${esc(m.name)}</span><span class="m-type">${esc(m.signature || '()')}</span></span>
        <span class="m-zh-pill">${esc(m.zhLabel || '释义')}</span>
      </div>`;
    }).join('');

    return `<section class="entity-card tone-${esc(t._tone)}${t.emphasis ? ' is-emphasis' : ''}" data-entity-id="${esc(t.id)}" data-node-id="${esc(t.id)}" style="grid-row:${row};grid-column:${colStart} / span ${colSpan};">
      <header class="entity-head" tabindex="0" role="button" data-item-key="type:${esc(t.id)}">
        <div class="entity-title-row">
          <span class="kind-badge">${esc(b.glyph)}</span>
          <div class="entity-titles">
            ${b.stereo ? `<span class="stereo">${esc(b.stereo)}</span>` : ''}
            <div class="entity-name">${esc(t.label || t.id)}${t.zhName ? ` <span class="entity-zh">（${esc(t.zhName)}）</span>` : ''}</div>
          </div>
        </div>
        ${t.summary ? `<p class="entity-summary">${esc(t.summary)}</p>` : ''}
      </header>
      ${attrsHtml ? `<div class="member-group"><div class="group-label">属性与配置</div>${attrsHtml}</div>` : ''}
      ${methodsHtml ? `<div class="member-group"><div class="group-label">关键动作 / 方法</div>${methodsHtml}</div>` : ''}
    </section>`;
  }).join('\n');

  const legendHtml = [...usedRelKinds].map(k => {
    const dashed = k === 'dependency' || k === 'realization';
    const marker =
      k === 'composition' ? '<polygon points="2,6 8,2 14,6 8,10" fill="currentColor"/>' :
      k === 'aggregation' ? '<polygon points="2,6 8,2 14,6 8,10" fill="var(--surface)" stroke="currentColor" stroke-width="1.5"/>' :
      (k === 'inheritance' || k === 'realization') ? '<polygon points="24,6 16,2 16,10" fill="var(--surface)" stroke="currentColor" stroke-width="1.5"/>' :
      '<polyline points="17,2 24,6 17,10" fill="none" stroke="currentColor" stroke-width="1.6"/>';
    const lineX1 = (k === 'composition' || k === 'aggregation') ? 14 : 2;
    const lineX2 = (k === 'inheritance' || k === 'realization') ? 16 : 23;
    return `<span class="leg-item"><svg width="28" height="12" viewBox="0 0 28 12" aria-hidden="true"><line x1="${lineX1}" y1="6" x2="${lineX2}" y2="6" stroke="currentColor" stroke-width="1.6"${dashed ? ' stroke-dasharray="4 3"' : ''}/>${marker}</svg>${esc(REL_LEGEND[k])}</span>`;
  }).join('');

  const payloadJson = JSON.stringify({ diagramId: spec.diagramId, citationMode, itemsById, relationships: relMeta })
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e');

  const legendTip = hasAnyLink
    ? '悬停任意类卡、字段或方法看中文释义；点击或按 Enter 可固定浮窗查看详情与链接'
    : '悬停任意类卡、字段或方法看中文释义与枚举表；点击或按 Enter 可固定浮窗';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="rpr-class-contract" content="1">
  <title>${esc(spec.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --font-sans: "Aptos", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      --font-mono: "JetBrains Mono", "Cascadia Code", "SFMono-Regular", Consolas, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", monospace;
      --bg: light-dark(#f8fafc, #0b1120);
      --dot: light-dark(rgba(148, 163, 184, 0.32), rgba(71, 85, 105, 0.35));
      --surface: light-dark(#ffffff, #111c32);
      --surface-soft: light-dark(#f1f5f9, #16233d);
      --ink: light-dark(#0f172a, #f1f5f9);
      --ink-muted: light-dark(#475569, #94a3b8);
      --ink-subtle: light-dark(#64748b, #94a3b8);
      --border: light-dark(#dbe3ee, #263653);
      --line: light-dark(#64748b, #7f95b5);
      --accent: light-dark(#1d4ed8, #60a5fa);
      --accent-soft: light-dark(#eff6ff, #162a52);
      --shadow: light-dark(0 12px 30px rgba(15, 23, 42, 0.14), 0 14px 36px rgba(0, 0, 0, 0.55));

      --blue-head: light-dark(#eff6ff, #13284b);
      --blue-bd: light-dark(#3b82f6, #60a5fa);
      --purple-head: light-dark(#f5f3ff, #231942);
      --purple-bd: light-dark(#7c3aed, #a78bfa);
      --green-head: light-dark(#ecfdf5, #0e2e26);
      --green-bd: light-dark(#059669, #34d399);
      --amber-head: light-dark(#fffbeb, #2e2009);
      --amber-bd: light-dark(#d97706, #fbbf24);
      --red-head: light-dark(#fef2f2, #311219);
      --red-bd: light-dark(#dc2626, #f87171);
    }
    :root[data-theme="dark"] { color-scheme: dark; }
    :root[data-theme="light"] { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      font: 400 13.5px/1.5 var(--font-sans);
      color: var(--ink);
      background-color: var(--bg);
      background-image: radial-gradient(var(--dot) 1px, transparent 1px);
      background-size: 18px 18px;
    }
    .diagram-shell { padding: 14px 16px 14px; }
    .diag-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px 16px;
      margin-bottom: 14px;
    }
    .diag-title { margin: 0; font-size: 1.15rem; font-weight: 800; letter-spacing: -0.01em; }
    .diag-sub { margin: 3px 0 0; font-size: 0.84rem; color: var(--ink-muted); }
    .diag-tools { display: none; gap: 8px; align-items: center; }
    html[data-js="1"] .diag-tools { display: flex; }
    .tool-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font: 500 12px/1.2 var(--font-sans);
      padding: 6px 10px;
      border-radius: 7px;
      cursor: pointer;
    }
    .tool-btn:hover { border-color: var(--accent); color: var(--accent); }
    .stage-wrap {
      overflow-x: auto;
      padding: 6px 2px 10px;
    }
    .stage {
      position: relative;
      width: 100%;
      min-width: 780px;
    }
    .rel-layer {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      overflow: visible;
      z-index: 2;
    }
    .rel-path {
      fill: none;
      stroke: var(--line);
      stroke-width: 1.7;
      transition: stroke 0.15s ease, stroke-width 0.15s ease, opacity 0.15s ease;
    }
    .rel-path.is-dashed { stroke-dasharray: 6 4; }
    .rel-path.is-active { stroke: var(--accent); stroke-width: 2.5; }
    .rel-path.is-dim { opacity: 0.25; }
    .rel-pills-layer {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 4;
    }
    .rel-pill {
      position: absolute;
      transform: translate(-50%, -50%);
      pointer-events: auto;
      background: var(--surface);
      color: var(--ink-muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 7px;
      font-size: 10.5px;
      font-weight: 600;
      white-space: nowrap;
      cursor: pointer;
      box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08);
      transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
    }
    .rel-pill:hover, .rel-pill:focus-visible, .rel-pill.is-active {
      border-color: var(--accent);
      color: var(--accent);
      background: var(--accent-soft);
      outline: none;
    }
    .entity-grid {
      position: relative;
      z-index: 3;
      display: grid;
      grid-template-columns: repeat(${cols * 2}, minmax(0, 1fr));
      column-gap: clamp(72px, 6.2vw, 92px);
      row-gap: 64px;
      align-items: start;
      padding: 4px;
    }
    .entity-card {
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 4px 14px rgba(15, 23, 42, 0.06);
      transition: border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
    }
    .entity-card.is-emphasis { box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 20%, transparent), 0 6px 18px rgba(15, 23, 42, 0.09); }
    .entity-card.is-dim { opacity: 0.45; }
    .entity-card.tone-blue { border-color: var(--blue-bd); }
    .entity-card.tone-purple { border-color: var(--purple-bd); }
    .entity-card.tone-green { border-color: var(--green-bd); }
    .entity-card.tone-amber { border-color: var(--amber-bd); }
    .entity-card.tone-red { border-color: var(--red-bd); }

    .entity-head {
      padding: 10px 12px 9px;
      cursor: pointer;
      border-bottom: 1px solid var(--border);
      transition: filter 0.12s ease;
    }
    .tone-blue .entity-head { background: var(--blue-head); }
    .tone-purple .entity-head { background: var(--purple-head); }
    .tone-green .entity-head { background: var(--green-head); }
    .tone-amber .entity-head { background: var(--amber-head); }
    .tone-red .entity-head { background: var(--red-head); }
    .entity-head:hover, .entity-head:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

    .entity-title-row { display: flex; align-items: center; gap: 8px; }
    .kind-badge {
      flex: 0 0 auto;
      width: 22px;
      height: 22px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font: 700 12px/1 var(--font-mono);
      color: #fff;
    }
    .tone-blue .kind-badge { background: var(--blue-bd); }
    .tone-purple .kind-badge { background: var(--purple-bd); }
    .tone-green .kind-badge { background: var(--green-bd); }
    .tone-amber .kind-badge { background: var(--amber-bd); }
    .tone-red .kind-badge { background: var(--red-bd); }

    .entity-titles { min-width: 0; }
    .stereo { display: block; font: 600 10.5px/1.2 var(--font-mono); color: var(--ink-subtle); }
    .entity-name { font: 700 13.5px/1.3 var(--font-mono); color: var(--ink); word-break: break-word; }
    .entity-zh { font-family: var(--font-sans); font-weight: 700; font-size: 13px; color: var(--ink-muted); }
    .entity-summary { margin: 5px 0 0; font-size: 12px; line-height: 1.4; color: var(--ink-muted); }

    .member-group { padding: 6px 0; border-bottom: 1px solid var(--border); }
    .member-group:last-child { border-bottom: 0; }
    .group-label {
      padding: 0 12px 3px;
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
      color: var(--ink-subtle);
    }
    .member-row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 3px 6px;
      padding: 5px 10px 5px 11px;
      cursor: pointer;
      border-left: 2.5px solid transparent;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .member-row:hover, .member-row:focus-visible, .member-row.is-pinned {
      background: var(--accent-soft);
      border-left-color: var(--accent);
      outline: none;
    }
    .vis { flex: 0 0 auto; font: 700 11.5px/1.4 var(--font-mono); color: var(--ink-subtle); }
    .m-main { flex: 1 1 auto; min-width: 0; font: 500 11.5px/1.4 var(--font-mono); overflow-wrap: break-word; word-break: normal; }
    .m-name { color: var(--ink); font-weight: 600; }
    .m-type { color: var(--ink-muted); }
    .m-zh-pill {
      flex: 0 0 auto;
      margin-left: auto;
      font: 500 10.5px/1.2 var(--font-sans);
      padding: 1.5px 6px;
      border-radius: 999px;
      background: var(--surface-soft);
      color: var(--ink-muted);
      border: 1px solid var(--border);
      white-space: nowrap;
    }
    @media (max-width: 1120px) {
      .entity-name { font-size: 12.5px; }
      .entity-zh { font-size: 12px; }
      .entity-summary { font-size: 11.5px; }
      .member-row { flex-direction: column; gap: 3px; padding: 5px 9px 5px 10px; }
      .member-row .vis { display: none; }
      .m-main { width: 100%; font-size: 11px; }
      .m-main::before { content: "+ "; color: var(--ink-subtle); font-weight: 700; }
      .m-zh-pill { margin-left: 12px; align-self: flex-start; font-size: 10px; }
    }
    .member-row:hover .m-zh-pill, .member-row.is-pinned .m-zh-pill {
      background: var(--surface);
      color: var(--accent);
      border-color: var(--accent);
    }

    .legend-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px 16px;
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed var(--border);
      font-size: 12px;
      color: var(--ink-muted);
    }
    .legend-items { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
    .leg-item { display: inline-flex; align-items: center; gap: 5px; }

    #class-popover {
      position: fixed;
      z-index: 90;
      padding: 14px;
      background: transparent;
      pointer-events: auto;
    }
    #class-popover[hidden] { display: none; }
    .pop-panel {
      width: min(400px, calc(100vw - 24px));
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      background: var(--surface);
      color: var(--ink);
      border: 1.5px solid var(--accent);
      border-radius: 12px;
      box-shadow: var(--shadow);
      padding: 12px 14px;
      font-size: 13px;
      line-height: 1.55;
    }
    .pop-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 6px; }
    .pop-kicker { font-size: 11px; font-weight: 700; color: var(--accent); }
    .pop-close {
      appearance: none; border: 0; background: transparent; color: var(--ink-subtle);
      cursor: pointer; font-size: 16px; line-height: 1; padding: 2px 4px; border-radius: 4px;
    }
    .pop-close:hover, .pop-close:focus-visible { background: var(--surface-soft); color: var(--ink); outline: 2px solid var(--accent); }
    .pop-title { font: 700 14px/1.35 var(--font-sans); color: var(--ink); margin: 2px 0 4px; }
    .pop-code {
      display: inline-block;
      font: 500 12px/1.35 var(--font-mono);
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 2px 6px;
      margin-bottom: 8px;
      overflow-wrap: anywhere;
    }
    .pop-body { margin: 0 0 8px; color: var(--ink); }
    .pop-enums {
      margin: 0 0 8px;
      padding: 8px 10px;
      background: var(--surface-soft);
      border-radius: 8px;
      border: 1px solid var(--border);
    }
    .pop-enums[hidden] { display: none; }
    .pop-enums-title { font-size: 11px; font-weight: 700; color: var(--ink-subtle); margin: 0 0 5px; }
    .pop-enum-row { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 8px; margin-bottom: 4px; font-size: 12px; }
    .pop-enum-row:last-child { margin-bottom: 0; }
    .pop-enum-val { font: 600 11.5px/1.4 var(--font-mono); color: var(--accent); white-space: nowrap; }
    .pop-sources {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 14px;
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--border);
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
      color: var(--accent);
      text-decoration: none;
    }
    .pop-source-link:hover { text-decoration: underline; }
    .pop-source-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
    .pop-source-loc {
      display: none;
      font: 400 11px/1.35 var(--font-mono);
      color: var(--ink-subtle);
      overflow-wrap: anywhere;
    }
    html[data-view="audit"] .pop-sources {
      flex-direction: column;
      align-items: flex-start;
      gap: 6px;
    }
    html[data-view="audit"] .pop-source-loc { display: inline; }
    .pop-hint { margin-top: 6px; font-size: 11px; color: var(--ink-subtle); }

    details#diagram-source-index {
      margin-top: 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface);
      padding: 8px 12px;
      font-size: 12.5px;
    }
    details#diagram-source-index > summary { cursor: pointer; font-weight: 700; color: var(--ink-muted); }
    .src-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; margin-top: 10px; }
    .src-grid article { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-soft); }
    .src-grid h4 { margin: 0 0 4px; font-size: 12.5px; }
    .src-grid p { margin: 0 0 6px; color: var(--ink-muted); font-size: 12px; }
    .src-members, .src-enums { margin: 0 0 6px; padding-left: 16px; font-size: 11.5px; color: var(--ink-muted); }
    .src-links a.cite, .src-links a.ref-link {
      display: inline-block; margin: 2px 4px 2px 0; font: 500 11px/1.3 var(--font-mono);
      color: var(--accent); text-decoration: none; overflow-wrap: anywhere;
    }
    .src-links a.ref-link { font-family: var(--font-sans); }
    .src-links a.cite:hover, .src-links a.ref-link:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="diagram-shell" id="diagram-shell" data-diagram-id="${esc(spec.diagramId)}" data-citation-mode="${esc(citationMode)}">
    <header class="diag-header">
      <div>
        <h1 class="diag-title">${esc(spec.title)}</h1>
        ${spec.subtitle ? `<p class="diag-sub">${esc(spec.subtitle)}</p>` : ''}
      </div>
      <div class="diag-tools">
        <button type="button" id="btn-theme" class="tool-btn">切换明暗</button>
      </div>
    </header>

    <div class="stage-wrap">
      <div class="stage" id="stage" data-diagram-kind="interactive-class" data-diagram-id="${esc(spec.diagramId)}" data-citation-mode="${esc(citationMode)}">
        <svg class="rel-layer" id="rel-svg" aria-hidden="true">
          <defs>
            <marker id="m-open-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <polyline points="2,1.5 9,5 2,8.5" fill="none" stroke="context-stroke" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            </marker>
            <marker id="m-hollow-tri" viewBox="0 0 12 12" refX="10.5" refY="6" markerWidth="9" markerHeight="9" orient="auto-start-reverse">
              <polygon points="10.5,6 2,1.5 2,10.5" fill="var(--surface)" stroke="context-stroke" stroke-width="1.5"/>
            </marker>
            <marker id="m-comp-start" viewBox="0 0 14 10" refX="1" refY="5" markerWidth="11" markerHeight="8" orient="auto">
              <polygon points="1,5 7,1 13,5 7,9" fill="context-stroke"/>
            </marker>
            <marker id="m-agg-start" viewBox="0 0 14 10" refX="1" refY="5" markerWidth="11" markerHeight="8" orient="auto">
              <polygon points="1,5 7,1 13,5 7,9" fill="var(--surface)" stroke="context-stroke" stroke-width="1.5"/>
            </marker>
          </defs>
          <g id="rel-paths"></g>
        </svg>
        <div class="rel-pills-layer" id="rel-pills"></div>
        <div class="entity-grid" id="entity-grid">
          ${cardsHtml}
        </div>
      </div>
    </div>

    <div class="legend-bar">
      <div class="legend-items">${legendHtml}</div>
      <span>${esc(legendTip)}</span>
    </div>

    <details id="diagram-source-index">
      <summary>${esc(indexSummaryLabel)}</summary>
      <div class="src-grid">${sourceIndexArticles.join('\n')}</div>
    </details>
  </div>

  <div id="class-popover" role="dialog" aria-modal="false" hidden>
    <div class="pop-panel" id="pop-panel">
      <div class="pop-head">
        <span class="pop-kicker" id="pop-kicker"></span>
        <button type="button" class="pop-close" id="pop-close" aria-label="关闭">×</button>
      </div>
      <div class="pop-title" id="pop-title"></div>
      <div class="pop-code" id="pop-code"></div>
      <p class="pop-body" id="pop-body"></p>
      <div class="pop-enums" id="pop-enums" hidden></div>
      <div class="pop-sources" id="pop-sources" hidden></div>
      <div class="pop-hint" id="pop-hint">点击或按 Enter 可固定浮窗，按 Esc 关闭</div>
    </div>
  </div>

  <script id="class-data" type="application/json">${payloadJson}</script>
  <script>
    (() => {
      const root = document.documentElement;
      root.dataset.js = '1';
      const data = JSON.parse(document.getElementById('class-data').textContent);
      const shell = document.getElementById('diagram-shell');
      const stage = document.getElementById('stage');
      const relSvg = document.getElementById('rel-svg');
      const relPathsG = document.getElementById('rel-paths');
      const relPillsLayer = document.getElementById('rel-pills');
      const pop = document.getElementById('class-popover');
      const popKicker = document.getElementById('pop-kicker');
      const popTitle = document.getElementById('pop-title');
      const popCode = document.getElementById('pop-code');
      const popBody = document.getElementById('pop-body');
      const popEnums = document.getElementById('pop-enums');
      const popSources = document.getElementById('pop-sources');
      const popHint = document.getElementById('pop-hint');
      const popClose = document.getElementById('pop-close');
      const themeBtn = document.getElementById('btn-theme');

      const inIframe = window.parent && window.parent !== window;
      if (inIframe && themeBtn) themeBtn.hidden = true;
      function applyTheme(t) {
        if (t === 'dark' || t === 'light') root.dataset.theme = t;
        else delete root.dataset.theme;
      }
      if (themeBtn) {
        themeBtn.addEventListener('click', () => {
          const isDark = root.dataset.theme === 'dark' || (!root.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
          applyTheme(isDark ? 'light' : 'dark');
        });
      }
      if (inIframe) {
        window.addEventListener('message', e => {
          if (e.source !== window.parent) return;
          const m = e.data;
          if (!m || typeof m !== 'object') return;
          if (m.type === 'rpr-theme-change' && (m.theme === 'light' || m.theme === 'dark' || m.theme === 'system')) {
            applyTheme(m.theme === 'system' ? null : m.theme);
          } else if (m.type === 'rpr-view-change' && (m.view === 'read' || m.view === 'audit')) {
            root.dataset.view = m.view;
            if (activeEl && !pop.hidden) positionPopover(activeEl);
          } else if (m.type === 'rpr-drawers-change' && typeof m.open === 'boolean') {
            const sourceIndex = document.getElementById('diagram-source-index');
            if (sourceIndex) {
              sourceIndex.open = m.open;
              scheduleReportHeight();
            }
          }
        });
      }

      let lastReportedHeight = 0;
      let heightRafId = 0;
      function measureNaturalHeight() {
        const prevOverflow = root.style.overflow;
        root.style.overflow = 'hidden';
        let h = 0;
        try {
          h = Math.ceil(shell.getBoundingClientRect().height);
        } finally {
          root.style.overflow = prevOverflow;
        }
        return h;
      }
      function reportHeightNow() {
        heightRafId = 0;
        if (!inIframe) return;
        const h = measureNaturalHeight();
        if (h > 0 && Math.abs(h - lastReportedHeight) >= 1) {
          lastReportedHeight = h;
          try { window.parent.postMessage({ type: 'rpr-diagram-resize', diagramId: data.diagramId, height: h }, '*'); } catch {}
        }
      }
      function scheduleReportHeight() {
        if (!inIframe) return;
        if (heightRafId) return;
        heightRafId = requestAnimationFrame(reportHeightNow);
      }

      function chooseSides(a, b, rel) {
        if (rel.fromSide && rel.toSide) return [rel.fromSide, rel.toSide];
        const acx = a.left + a.width / 2, acy = a.top + a.height / 2;
        const bcx = b.left + b.width / 2, bcy = b.top + b.height / 2;
        const dx = bcx - acx, dy = bcy - acy;
        const horizOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const vertOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (vertOverlap > 24) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
        if (horizOverlap > 24) return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
        if (Math.abs(dy) >= Math.abs(dx) * 0.75) return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
        return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
      }

      function portPoint(r, side, idx, total) {
        const t = total <= 1 ? 0.5 : (0.28 + (0.44 * idx) / (total - 1));
        if (side === 'left') return [r.left, r.top + r.height * t];
        if (side === 'right') return [r.right, r.top + r.height * t];
        if (side === 'top') return [r.left + r.width * t, r.top];
        return [r.left + r.width * t, r.bottom];
      }

      function drawRelationships() {
        const sRect = stage.getBoundingClientRect();
        const rects = {};
        for (const el of stage.querySelectorAll('.entity-card')) {
          const r = el.getBoundingClientRect();
          rects[el.dataset.entityId] = {
            left: r.left - sRect.left,
            right: r.right - sRect.left,
            top: r.top - sRect.top,
            bottom: r.bottom - sRect.top,
            width: r.width,
            height: r.height,
          };
        }
        relSvg.setAttribute('width', String(Math.ceil(sRect.width)));
        relSvg.setAttribute('height', String(Math.ceil(sRect.height)));
        relPathsG.replaceChildren();
        relPillsLayer.replaceChildren();

        const sideCounts = {};
        const planned = data.relationships.map(rel => {
          const a = rects[rel.from], b = rects[rel.to];
          if (!a || !b) return null;
          const [fs, ts] = chooseSides(a, b, rel);
          const fk = rel.from + ':' + fs, tk = rel.to + ':' + ts;
          sideCounts[fk] = (sideCounts[fk] || 0) + 1;
          sideCounts[tk] = (sideCounts[tk] || 0) + 1;
          return { rel, a, b, fs, ts, fk, tk };
        }).filter(Boolean);

        const sideUsed = {};
        for (const item of planned) {
          const fi = sideUsed[item.fk] || 0; sideUsed[item.fk] = fi + 1;
          const ti = sideUsed[item.tk] || 0; sideUsed[item.tk] = ti + 1;
          const [x1, y1] = portPoint(item.a, item.fs, fi, sideCounts[item.fk]);
          const [x2, y2] = portPoint(item.b, item.ts, ti, sideCounts[item.tk]);

          let d, lx, ly;
          if ((item.fs === 'right' && item.ts === 'left') || (item.fs === 'left' && item.ts === 'right')) {
            const mx = (x1 + x2) / 2;
            d = \`M \${x1} \${y1} L \${mx} \${y1} L \${mx} \${y2} L \${x2} \${y2}\`;
            lx = mx; ly = (y1 + y2) / 2;
          } else if ((item.fs === 'bottom' && item.ts === 'top') || (item.fs === 'top' && item.ts === 'bottom')) {
            const my = (y1 + y2) / 2;
            d = \`M \${x1} \${y1} L \${x1} \${my} L \${x2} \${my} L \${x2} \${y2}\`;
            lx = (x1 + x2) / 2; ly = my;
          } else if (item.fs === 'bottom' || item.fs === 'top') {
            d = \`M \${x1} \${y1} L \${x1} \${y2} L \${x2} \${y2}\`;
            lx = (x1 + x2) / 2; ly = y2;
          } else {
            d = \`M \${x1} \${y1} L \${x2} \${y1} L \${x2} \${y2}\`;
            lx = (x1 + x2) / 2; ly = y1;
          }

          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', d);
          path.setAttribute('class', 'rel-path' + ((item.rel.kind === 'dependency' || item.rel.kind === 'realization') ? ' is-dashed' : ''));
          path.dataset.relId = item.rel.id;
          path.dataset.from = item.rel.from;
          path.dataset.to = item.rel.to;
          if (item.rel.kind === 'composition') path.setAttribute('marker-start', 'url(#m-comp-start)');
          else if (item.rel.kind === 'aggregation') path.setAttribute('marker-start', 'url(#m-agg-start)');
          if (item.rel.kind === 'inheritance' || item.rel.kind === 'realization') path.setAttribute('marker-end', 'url(#m-hollow-tri)');
          else if (item.rel.kind === 'dependency' || item.rel.kind === 'association') path.setAttribute('marker-end', 'url(#m-open-arrow)');
          relPathsG.appendChild(path);

          if (item.rel.label) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rel-pill';
            btn.textContent = item.rel.label;
            btn.style.left = Math.round(lx) + 'px';
            btn.style.top = Math.round(ly) + 'px';
            btn.dataset.itemKey = item.rel.key;
            btn.dataset.relId = item.rel.id;
            relPillsLayer.appendChild(btn);
            bindTrigger(btn);
          }
        }
        scheduleReportHeight();
      }

      let pinnedKey = null;
      let pinnedEl = null;
      let activeEl = null;
      let overPop = false;
      let overTrigger = false;
      let hideTimer = null;
      let suppressFocusOpen = false;

      function isPopoverHeld() {
        if (pinnedKey || overPop || overTrigger) return true;
        const ae = document.activeElement;
        if (ae && activeEl && (ae === activeEl || activeEl.contains(ae))) return true;
        if (ae && pop.contains(ae)) return true;
        return false;
      }

      function highlightEntity(entityId, relId) {
        const cards = stage.querySelectorAll('.entity-card');
        const paths = relPathsG.querySelectorAll('.rel-path');
        const pills = relPillsLayer.querySelectorAll('.rel-pill');
        if (!entityId && !relId) {
          cards.forEach(c => c.classList.remove('is-dim'));
          paths.forEach(p => { p.classList.remove('is-active', 'is-dim'); });
          pills.forEach(p => p.classList.remove('is-active'));
          return;
        }
        const connected = new Set();
        if (entityId) connected.add(entityId);
        paths.forEach(p => {
          const hit = relId ? (p.dataset.relId === relId) : (p.dataset.from === entityId || p.dataset.to === entityId);
          p.classList.toggle('is-active', hit);
          p.classList.toggle('is-dim', !hit);
          if (hit) { connected.add(p.dataset.from); connected.add(p.dataset.to); }
        });
        pills.forEach(p => {
          const path = relPathsG.querySelector(\`.rel-path[data-rel-id="\${CSS.escape(p.dataset.relId)}"]\`);
          p.classList.toggle('is-active', Boolean(path && path.classList.contains('is-active')));
        });
        cards.forEach(c => c.classList.toggle('is-dim', !connected.has(c.dataset.entityId)));
      }

      function positionPopover(anchor) {
        const r = anchor.getBoundingClientRect();
        const panel = document.getElementById('pop-panel');
        const pad = 14;
        const pw = (panel ? panel.offsetWidth : pop.offsetWidth) || 380;
        const ph = (panel ? panel.offsetHeight : pop.offsetHeight) || 180;
        const vw = window.innerWidth, vh = window.innerHeight;
        let panelLeft = r.right + 12;
        if (panelLeft + pw > vw - 12) panelLeft = r.left - pw - 12;
        if (panelLeft < 12) panelLeft = Math.max(12, Math.min(vw - pw - 12, r.left));
        let panelTop = r.top - 8;
        if (panelTop + ph > vh - 12) panelTop = vh - ph - 12;
        if (panelTop < 12) panelTop = 12;
        pop.style.left = Math.round(panelLeft - pad) + 'px';
        pop.style.top = Math.round(panelTop - pad) + 'px';
      }

      function openPopover(el, key, pin = false, moveFocusIntoPop = false) {
        const info = data.itemsById[key];
        if (!info) return;
        clearTimeout(hideTimer);
        if (pinnedEl && pinnedEl !== el) pinnedEl.classList.remove('is-pinned');
        activeEl = el;
        if (pin) { pinnedKey = key; pinnedEl = el; el.classList.add('is-pinned'); }
        popKicker.textContent = info.kindLabel;
        popTitle.textContent = info.zhName || info.code;
        popCode.textContent = info.code;
        popBody.textContent = info.explanation;

        popEnums.replaceChildren();
        if (info.enumValues && info.enumValues.length) {
          popEnums.hidden = false;
          const titleEl = document.createElement('div');
          titleEl.className = 'pop-enums-title';
          titleEl.textContent = '枚举值中文对照';
          popEnums.appendChild(titleEl);
          for (const ev of info.enumValues) {
            const row = document.createElement('div');
            row.className = 'pop-enum-row';
            const vSpan = document.createElement('span');
            vSpan.className = 'pop-enum-val';
            vSpan.textContent = ev.value;
            const zSpan = document.createElement('span');
            zSpan.textContent = ev.zh;
            row.append(vSpan, zSpan);
            popEnums.appendChild(row);
          }
        } else {
          popEnums.hidden = true;
        }

        const art = document.getElementById(info.sourceArticleId);
        popSources.replaceChildren();
        const controlledLinks = art ? [...art.querySelectorAll('a.cite, a.ref-link')] : [];
        const citeTotal = controlledLinks.filter(a => a.classList.contains('cite')).length;
        let citeSeq = 0;
        if (controlledLinks.length > 0) {
          controlledLinks.forEach(a => {
            const row = document.createElement('div');
            row.className = 'pop-source-row';
            const link = document.createElement('a');
            link.setAttribute('href', a.getAttribute('href') || '');
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            if (a.classList.contains('cite')) {
              citeSeq += 1;
              const locText = (a.textContent || '').trim();
              link.className = 'cite pop-source-link';
              link.title = locText;
              link.setAttribute('aria-label', '查看源码：' + locText);
              link.textContent = citeTotal > 1 ? ('查看源码 ' + citeSeq + ' ↗') : '查看源码 ↗';
              const loc = document.createElement('span');
              loc.className = 'pop-source-loc';
              loc.textContent = locText;
              row.append(link, loc);
            } else {
              const labelText = (a.textContent || '').trim();
              link.className = 'ref-link pop-source-link';
              link.title = a.getAttribute('href') || labelText;
              link.textContent = labelText;
              row.append(link);
            }
            popSources.appendChild(row);
          });
          popSources.hidden = false;
        } else {
          popSources.hidden = true;
        }
        popHint.textContent = controlledLinks.length > 0
          ? (pin ? '已固定浮窗 · Tab 可切入链接，点空白处或按 Esc 关闭' : '点击或按 Enter 可固定浮窗并切入链接')
          : (pin ? '已固定浮窗 · 点空白处或按 Esc 关闭' : '点击或按 Enter 可固定浮窗，按 Esc 关闭');
        pop.hidden = false;
        positionPopover(el);

        const card = el.closest('.entity-card');
        highlightEntity(card ? card.dataset.entityId : null, el.dataset.relId || null);
        if (moveFocusIntoPop) {
          const firstTarget = popSources.querySelector('a.pop-source-link') || popClose;
          if (firstTarget && typeof firstTarget.focus === 'function') firstTarget.focus();
        }
      }

      function closePopover(force = false, restoreFocus = false) {
        if (!force && isPopoverHeld()) return;
        clearTimeout(hideTimer);
        const prevEl = pinnedEl || activeEl;
        if (pinnedEl) pinnedEl.classList.remove('is-pinned');
        pinnedKey = null; pinnedEl = null; activeEl = null; overTrigger = false; overPop = false;
        pop.hidden = true;
        highlightEntity(null, null);
        if (restoreFocus && prevEl && typeof prevEl.focus === 'function') {
          suppressFocusOpen = true;
          try { prevEl.focus(); } finally { suppressFocusOpen = false; }
        }
      }

      function scheduleClose() {
        if (pinnedKey) return;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => { if (!isPopoverHeld()) closePopover(false, false); }, 180);
      }

      function bindTrigger(el) {
        const key = el.dataset.itemKey;
        if (!key) return;
        el.addEventListener('pointerenter', e => {
          if (e.pointerType === 'touch' || pinnedKey) return;
          overTrigger = true;
          openPopover(el, key, false, false);
        });
        el.addEventListener('pointerleave', e => {
          if (e.pointerType === 'touch') return;
          overTrigger = false;
          scheduleClose();
        });
        el.addEventListener('focus', () => {
          if (!pinnedKey && !suppressFocusOpen) openPopover(el, key, false, false);
        });
        el.addEventListener('blur', scheduleClose);
        el.addEventListener('click', e => {
          e.stopPropagation();
          if (pinnedKey === key) closePopover(true, false);
          else openPopover(el, key, true, false);
        });
        el.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (pinnedKey === key) closePopover(true, true);
            else openPopover(el, key, true, true);
          }
        });
      }

      for (const el of stage.querySelectorAll('[data-item-key]')) bindTrigger(el);
      pop.addEventListener('pointerenter', () => { overPop = true; clearTimeout(hideTimer); });
      pop.addEventListener('pointerleave', () => { overPop = false; scheduleClose(); });
      pop.addEventListener('focusout', scheduleClose);
      popClose.addEventListener('click', () => closePopover(true, true));
      document.addEventListener('click', e => {
        if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('[data-item-key]')) closePopover(true, false);
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) closePopover(true, true); });
      document.getElementById('diagram-source-index').addEventListener('toggle', scheduleReportHeight);

      const ro = new ResizeObserver(() => { drawRelationships(); scheduleReportHeight(); });
      ro.observe(stage);
      ro.observe(shell);
      window.addEventListener('resize', () => { drawRelationships(); scheduleReportHeight(); });
      drawRelationships();
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => { drawRelationships(); scheduleReportHeight(); }).catch(() => {});
      }
      requestAnimationFrame(() => {
        drawRelationships();
        reportHeightNow();
        if (inIframe) {
          try { window.parent.postMessage({ type: 'rpr-diagram-ready', diagramId: data.diagramId }, '*'); } catch {}
        }
      });
    })();
  </script>
</body>
</html>
`;
}

if (isMainModule(import.meta.url)) {
  const [specArg, outArg, ...extra] = process.argv.slice(2);
  if (!specArg || !outArg || extra.length > 0) {
    console.error('usage: node scripts/render-class.mjs <spec.json> <output.html>');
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
  try {
    html = renderClassDiagram(spec, { outputDir: dirname(outPath) });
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
    type: 'class',
    diagramId: spec.diagramId,
    citationMode: spec.citationMode ?? 'optional',
    types: spec.types.length,
    relationships: (spec.relationships ?? []).length,
    output: outPath,
    bytes: Buffer.byteLength(html, 'utf8'),
  }));
}
