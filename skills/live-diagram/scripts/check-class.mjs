#!/usr/bin/env node
/**
 * Headless Chromium dual-viewport layout & WCAG 1.4.13 interaction verifier for
 * Interactive Entity Class Diagrams produced by render-class.mjs.
 * Uses lib/cdp-browser.mjs; zero external dependencies.
 *
 * Separates popover usability/keyboard/focus assertions from citation-mode link
 * parity assertions:
 *   - No links: verifies popover usability + popSources hidden + 0 links
 *   - Plain reference links (a.ref-link): verifies exact label & href parity with index
 *   - Strict citations (a.cite): verifies compact "查看源码 ↗" + hidden .pop-source-loc in read mode + href parity
 *   - Mixed (a.cite + a.ref-link on same item) or mixed members (linked + unlinked):
 *     tests representative triggers across each present link category.
 *
 * CLI: node scripts/check-class.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]
 *
 * Exit codes:
 *   0 = PASS
 *   1 = FAIL
 *   2 = UNVERIFIED
 */
import { readFileSync, existsSync, statSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
import {
  sha256File,
  parseCheckCli,
  writeReceiptSafe,
  formatUnverifiedCliReceipt,
  evalInBrowser,
  withBrowser,
  pollPageCondition, waitForPageCondition,
} from './lib/cdp-browser.mjs';

const INSPECT_EXPR = `(async () => {
  const stage = document.querySelector('[data-diagram-kind="interactive-class"]');
  if (!stage) return { error: 'missing-interactive-class-stage' };
  const dataEl = document.getElementById('class-data');
  if (!dataEl || !dataEl.textContent.trim()) return { error: 'missing-class-data' };
  let parsedData;
  try { parsedData = JSON.parse(dataEl.textContent); } catch { return { error: 'invalid-class-data-json' }; }

  const citationMode = stage.dataset.citationMode
    || document.getElementById('diagram-shell')?.dataset?.citationMode
    || parsedData.citationMode
    || 'v3-strict';

  const wrap = document.querySelector('.stage-wrap');
  const overflowX = wrap ? Math.max(0, Math.ceil(wrap.scrollWidth - wrap.clientWidth)) : 0;
  const cards = [...stage.querySelectorAll('.entity-card')].map(el => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.entityId || '', l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
  });
  const pills = [...stage.querySelectorAll('.rel-pill')].map(el => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.relId || '', text: el.textContent || '', l: r.left, t: r.top, r: r.right, b: r.bottom };
  });
  const paths = stage.querySelectorAll('#rel-paths .rel-path').length;
  const expectedRels = Array.isArray(parsedData.relationships) ? parsedData.relationships.length : 0;

  const overlaps = (a, b, pad = 1) => a.l < b.r - pad && a.r > b.l + pad && a.t < b.b - pad && a.b > b.t + pad;
  const violations = [];
  if (cards.length === 0) violations.push({ check: 'completeness', detail: 'no .entity-card elements rendered' });
  if (paths !== expectedRels) violations.push({ check: 'completeness', detail: \`rendered \${paths} relationship paths, expected \${expectedRels}\` });
  if (overflowX > 1) violations.push({ check: 'horizontal-overflow', detail: \`.stage-wrap overflows horizontally by \${overflowX}px\` });

  for (let i = 0; i < cards.length; i += 1) {
    for (let j = i + 1; j < cards.length; j += 1) {
      if (overlaps(cards[i], cards[j], 1)) {
        violations.push({ check: 'card-overlap', detail: \`card "\${cards[i].id}" overlaps card "\${cards[j].id}"\` });
      }
    }
  }
  for (const p of pills) {
    for (const c of cards) {
      if (overlaps(p, c, 1)) {
        violations.push({ check: 'pill-overlaps-card', detail: \`relationship pill "\${p.text}" (\${p.id}) overlaps card "\${c.id}"\` });
      }
    }
  }
  for (let i = 0; i < pills.length; i += 1) {
    for (let j = i + 1; j < pills.length; j += 1) {
      if (overlaps(pills[i], pills[j], 1)) {
        violations.push({ check: 'pill-overlap', detail: \`relationship pill "\${pills[i].text}" overlaps "\${pills[j].text}"\` });
      }
    }
  }

  // Partition triggers by link category so mixed linked/unlinked class diagrams test every present category.
  const memberTriggers = [...stage.querySelectorAll('.member-row[data-item-key]')];
  const headTriggers = [...stage.querySelectorAll('.entity-head[data-item-key]')];
  const allTriggers = memberTriggers.length > 0 ? [...memberTriggers, ...headTriggers] : headTriggers;

  function classifyTrigger(el) {
    const info = parsedData.itemsById?.[el.dataset.itemKey];
    const art = info ? document.getElementById(info.sourceArticleId) : null;
    const links = art ? [...art.querySelectorAll('a.cite, a.ref-link')] : [];
    const hasCite = links.some(a => a.classList.contains('cite'));
    const hasRef = links.some(a => a.classList.contains('ref-link'));
    if (hasCite && hasRef) return 'mixed';
    if (hasCite) return 'cite';
    if (hasRef) return 'ref';
    return 'none';
  }

  const pickedByKind = new Map();
  for (const el of allTriggers) {
    const cat = classifyTrigger(el);
    if (!pickedByKind.has(cat)) pickedByKind.set(cat, el);
  }
  // Also ensure if member rows contain both linked and unlinked rows, pick one of each member kind.
  const linkedMember = memberTriggers.find(el => classifyTrigger(el) !== 'none');
  const unlinkedMember = memberTriggers.find(el => classifyTrigger(el) === 'none');
  const selectedTriggers = [...new Set([
    ...pickedByKind.values(),
    ...(linkedMember ? [linkedMember] : []),
    ...(unlinkedMember ? [unlinkedMember] : []),
  ])];

  let focusPersistOk = selectedTriggers.length > 0;
  let popoverOk = selectedTriggers.length > 0;
  let viewportOk = selectedTriggers.length > 0;
  let escapeOk = selectedTriggers.length > 0;
  let linkParityOk = selectedTriggers.length > 0;
  let sourceLocHiddenInReadMode = true;
  let totalLinksChecked = 0;
  const testedTriggerSummaries = [];

  const pop = document.getElementById('class-popover');
  const popSources = document.getElementById('pop-sources');

  for (const trigger of selectedTriggers) {
    const itemKey = trigger.dataset.itemKey || '';
    const itemInfo = parsedData.itemsById?.[itemKey];
    const indexArt = itemInfo ? document.getElementById(itemInfo.sourceArticleId) : null;
    const expectedLinks = indexArt ? [...indexArt.querySelectorAll('a.cite, a.ref-link')] : [];

    // 1. Focus trigger -> pointerleave -> wait 240ms -> must remain open while focused (WCAG 1.4.13)
    trigger.focus();
    trigger.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse', bubbles: true }));
    await new Promise(r => setTimeout(r, 240));
    const tFocusPersistOk = Boolean(pop && !pop.hidden && document.activeElement === trigger);

    // 2. Keyboard pin (Enter) -> focus moves into popover -> verify bounds, title/body & link parity
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const popPanel = pop?.querySelector('.pop-panel') || pop;
    const popRect = popPanel ? popPanel.getBoundingClientRect() : null;
    const tViewportOk = Boolean(
      popRect && popRect.width > 0 && popRect.height > 0
      && popRect.left >= 0 && popRect.top >= 0
      && popRect.right <= window.innerWidth + 1 && popRect.bottom <= window.innerHeight + 1,
    );
    const popTitle = pop?.querySelector('#pop-title')?.textContent?.trim() || '';
    const popBody = pop?.querySelector('#pop-body')?.textContent?.trim() || '';
    const focusInsidePop = Boolean(pop && pop.contains(document.activeElement));
    const tPopoverOk = Boolean(pop && !pop.hidden && popTitle && popBody && focusInsidePop);

    const popLinks = pop ? [...pop.querySelectorAll('a.pop-source-link')] : [];
    const popCiteLinks = pop ? [...pop.querySelectorAll('a.cite.pop-source-link')] : [];
    const popRefLinks = pop ? [...pop.querySelectorAll('a.ref-link.pop-source-link')] : [];
    const popLocs = pop ? [...pop.querySelectorAll('.pop-source-loc')] : [];
    totalLinksChecked += popLinks.length;

    let tLinkParityOk = true;
    let tReadModeOk = true;

    if (expectedLinks.length === 0) {
      const hiddenSources = Boolean(popSources && (popSources.hidden || getComputedStyle(popSources).display === 'none'));
      tLinkParityOk = popLinks.length === 0 && hiddenSources;
      if (citationMode === 'v3-strict') {
        tLinkParityOk = false;
        violations.push({ check: 'strict-citation-missing', detail: \`v3-strict trigger "\${itemKey}" resolved to 0 source citations\` });
      }
    } else {
      const expHrefs = expectedLinks.map(a => a.getAttribute('href') || '');
      const popHrefs = popLinks.map(a => a.getAttribute('href') || '');
      if (JSON.stringify(popHrefs) !== JSON.stringify(expHrefs)) {
        tLinkParityOk = false;
      }
      const expCites = expectedLinks.filter(a => a.classList.contains('cite'));
      const expRefs = expectedLinks.filter(a => a.classList.contains('ref-link'));
      if (popCiteLinks.length !== expCites.length || popRefLinks.length !== expRefs.length) {
        tLinkParityOk = false;
      }
      if (expCites.length > 0) {
        tReadModeOk = popLocs.length === expCites.length
          && popCiteLinks.every(a => /^查看源码(?:\\s+\\d+)?\\s*↗$/.test((a.textContent || '').trim()))
          && popLocs.every(el => getComputedStyle(el).display === 'none');
      }
      if (expRefs.length > 0) {
        const expRefLabels = expRefs.map(a => (a.textContent || '').trim());
        const popRefLabels = popRefLinks.map(a => (a.textContent || '').trim());
        if (JSON.stringify(popRefLabels) !== JSON.stringify(expRefLabels)) {
          tLinkParityOk = false;
        }
      }
    }

    // 3. Escape closes & restores focus
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const tEscapeOk = Boolean(pop && pop.hidden && document.activeElement === trigger);
    trigger.blur();

    if (!tFocusPersistOk) {
      focusPersistOk = false;
      violations.push({ check: 'popover-focus-persistence', detail: \`pointerleave closed popover on "\${itemKey}" while trigger retained keyboard focus\` });
    }
    if (!tPopoverOk) {
      popoverOk = false;
      violations.push({ check: 'popover-interaction', detail: \`keyboard Enter failed to pin populated popover and focus inside it for "\${itemKey}"\` });
    }
    if (!tViewportOk) {
      viewportOk = false;
      violations.push({ check: 'popover-viewport', detail: \`popover for "\${itemKey}" rendered outside viewport bounds\` });
    }
    if (!tLinkParityOk) {
      linkParityOk = false;
      violations.push({ check: 'popover-source-parity', detail: \`popover links for "\${itemKey}" do not match #diagram-source-index\` });
    }
    if (!tReadModeOk) {
      sourceLocHiddenInReadMode = false;
      violations.push({ check: 'popover-source-read-mode', detail: \`strict citation popover for "\${itemKey}" must show compact "查看源码 ↗" and hide .pop-source-loc in read mode\` });
    }
    if (!tEscapeOk) {
      escapeOk = false;
      violations.push({ check: 'popover-escape', detail: \`pressing Escape did not close popover cleanly and restore focus for "\${itemKey}"\` });
    }

    testedTriggerSummaries.push({
      itemKey,
      category: classifyTrigger(trigger),
      expectedLinks: expectedLinks.length,
      observedLinks: popLinks.length,
      focusPersistOk: tFocusPersistOk,
      popoverOk: tPopoverOk,
      viewportOk: tViewportOk,
      linkParityOk: tLinkParityOk,
      sourceLocHiddenInReadMode: tReadModeOk,
      escapeOk: tEscapeOk,
    });
  }

  return {
    diagramId: typeof parsedData.diagramId === 'string' && parsedData.diagramId.trim() ? parsedData.diagramId : '',
    citationMode,
    cardCount: cards.length,
    pathCount: paths,
    pillCount: pills.length,
    overflowX,
    focusPersistOk,
    popoverOk,
    sourceLocHiddenInReadMode,
    viewportOk,
    linkParityOk,
    escapeOk,
    citeCount: totalLinksChecked,
    testedTriggers: testedTriggerSummaries,
    violations,
  };
})()`;

export async function verifyClassDiagramLayout(diagramPath, opts = {}) {
  const absPath = resolve(diagramPath);
  let html;
  let diagramSha256;
  try {
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      return { status: 'UNVERIFIED', reason: 'file-missing', diagramPath: absPath, violations: [] };
    }
    html = readFileSync(absPath, 'utf8');
    diagramSha256 = sha256File(absPath);
  } catch (err) {
    return { status: 'UNVERIFIED', reason: 'file-unreadable', diagramPath: absPath, detail: err.message, violations: [] };
  }

  if (!/data-diagram-kind\s*=\s*["']interactive-class["']/i.test(html)) {
    return {
      status: 'UNVERIFIED',
      reason: 'missing-contract-marker',
      diagramPath: absPath,
      diagramSha256,
      detail: 'HTML does not declare data-diagram-kind="interactive-class"',
      violations: [],
    };
  }

  const viewports = opts.viewports ?? [
    { name: 'embedded-960', width: 960, height: 840 },
    { name: 'standalone-1360', width: 1360, height: 920 },
  ];

  const allViolations = [];
  const viewportResults = [];

  const check = async host => {
    let observedDiagramId = '';
    for (const vp of viewports) {
      const runtimeErrors = [];
      const res = await evalInBrowser(absPath, null, {
        browserPath: opts.browserPath,
        host,
        viewport: { width: vp.width, height: vp.height },
        beforeNavigate: async session => {
          session.onEvent('Runtime.exceptionThrown', params => {
            runtimeErrors.push(params?.exceptionDetails?.text || 'uncaught exception');
          });
        },
        run: async (session, sessionId) => {
          await session.eval(`(async () => {
            if (document.fonts && document.fonts.ready) await document.fonts.ready;
            await (${pollPageCondition})(() => document.fonts?.status !== 'loading' && (document.querySelector('.stage-wrap')?.clientWidth ?? 0) > 0, 1000);
          })()`, sessionId, 10000);
          const base = await session.eval(INSPECT_EXPR, sessionId, 15000);
          if (!base || base.error) return base;

          const coords = await session.eval(`(() => {
            const tr = document.querySelector('[data-diagram-kind="interactive-class"] .member-row[data-item-key]')
              || document.querySelector('[data-diagram-kind="interactive-class"] .entity-head[data-item-key]');
            if (!tr) return null;
            tr.scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = tr.getBoundingClientRect();
            return { tx: Math.round(r.left + r.width * 0.5), ty: Math.round(r.top + r.height * 0.5), trRight: r.right, trLeft: r.left };
          })()`, sessionId, 10000);
          let slowHoverOk = true;
          if (coords) {
            await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: coords.tx, y: coords.ty }, sessionId, 5000);
            await waitForPageCondition(session, sessionId, `(() => {
              const pop = document.querySelector('#class-popover:not([hidden])');
              const trigger = document.elementsFromPoint(${coords.tx}, ${coords.ty})
                .find(el => el.matches('.member-row[data-item-key], .entity-head[data-item-key]'));
              return Boolean(trigger && pop?.getBoundingClientRect().width > 0);
            })()`, 1000);
            const popGeom = await session.eval(`(() => {
              const pop = document.getElementById('class-popover');
              const panel = pop?.querySelector('.pop-panel') || pop;
              if (!pop || pop.hidden || !panel) return null;
              const r = panel.getBoundingClientRect();
              return { l: r.left, t: r.top, r: r.right, b: r.bottom, cx: Math.round(r.left + r.width * 0.5), cy: Math.round(r.top + Math.min(30, r.height * 0.5)) };
            })()`, sessionId, 5000);
            if (!popGeom) {
              slowHoverOk = false;
            } else {
              const gapX = popGeom.l >= coords.trRight
                ? Math.round((coords.trRight + popGeom.l) / 2)
                : Math.round((popGeom.r + coords.trLeft) / 2);
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: gapX, y: coords.ty }, sessionId, 5000);
              await new Promise(r => setTimeout(r, 320));
              await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: popGeom.cx, y: popGeom.cy }, sessionId, 5000);
              await new Promise(r => setTimeout(r, 80));
              slowHoverOk = await session.eval(`(() => {
                const pop = document.getElementById('class-popover');
                return Boolean(pop && !pop.hidden);
              })()`, sessionId, 5000);
            }
          }
          if (!slowHoverOk) {
            base.violations.push({ check: 'popover-slow-hover', detail: 'unfocused slow mouse move across visual gap closed popover prematurely' });
          }
          return { ...base, slowHoverOk };
        },
      });
      if (!res || res.error) {
        return {
          status: 'UNVERIFIED',
          reason: res?.error || 'inspection-failed',
          diagramPath: absPath,
          diagramSha256,
          violations: allViolations,
        };
      }
      if (!observedDiagramId && res.diagramId) observedDiagramId = res.diagramId;
      for (const err of runtimeErrors) {
        allViolations.push({ viewport: vp.name, check: 'runtime-error', detail: err });
      }
      for (const v of res.violations ?? []) {
        allViolations.push({ viewport: vp.name, ...v });
      }
      viewportResults.push({
        viewport: vp.name,
        width: vp.width,
        citationMode: res.citationMode,
        cardCount: res.cardCount,
        pathCount: res.pathCount,
        pillCount: res.pillCount,
        overflowX: res.overflowX,
        focusPersistOk: res.focusPersistOk,
        popoverOk: res.popoverOk,
        sourceLocHiddenInReadMode: res.sourceLocHiddenInReadMode,
        viewportOk: res.viewportOk,
        linkParityOk: res.linkParityOk,
        escapeOk: res.escapeOk,
        slowHoverOk: res.slowHoverOk,
        testedTriggers: res.testedTriggers,
        runtimeErrors: runtimeErrors.length,
        violationCount: (res.violations?.length ?? 0) + runtimeErrors.length,
      });
    }

    // Embedded iframe sizing, index open->close shrink & zero-scrollbar check (960px embedded width)
    const embeddedCheck = [];
    if (!observedDiagramId) {
      return {
        status: 'UNVERIFIED',
        reason: 'missing-diagram-id',
        diagramPath: absPath,
        diagramSha256,
        viewports: viewportResults,
        embeddedCheck,
        detail: 'Class diagram does not declare non-empty diagramId required for embedded iframe verification',
        violations: allViolations,
      };
    }
    {
      const hostTmpDir = mkdtempSync(join(tmpdir(), 'live-diagram-class-host-'));
      try {
        const escAttr = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
        const hostPath = join(hostTmpDir, '__embedded-class-host.html');
        writeFileSync(hostPath, `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;padding:16px;}iframe{display:block;border:0;}</style></head>
<body>
  <script>
    window.__resizeCount = 0;
    window.__lastClampedHeight = 0;
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || !msg.diagramId) return;
      const frame = [...document.querySelectorAll('iframe[data-diagram-id]')].find(
        f => f.contentWindow === event.source && f.dataset.diagramId === msg.diagramId,
      );
      if (!frame) return;
      if (msg.type === 'rpr-diagram-resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
        window.__resizeCount += 1;
        const clamped = Math.max(260, Math.min(2400, Math.ceil(msg.height)));
        if (Math.abs(clamped - window.__lastClampedHeight) >= 1) {
          window.__lastClampedHeight = clamped;
          frame.style.height = clamped + 'px';
        }
      }
    });
  </script>
  <iframe id="diag-frame" data-diagram-id="${escAttr(observedDiagramId)}" src="${escAttr(pathToFileURL(absPath).href)}" style="width:960px;height:420px"></iframe>
</body></html>`, 'utf8');
        const embRes = await evalInBrowser(hostPath, null, {
          browserPath: opts.browserPath,
          host,
          viewport: { width: 1200, height: 920 },
          run: async (session, sessionId) => {
            const probeState = async label => await session.eval(`(async () => {
              const raf = () => new Promise(r => requestAnimationFrame(() => r()));
              await (${pollPageCondition})(() => {
                const frame = document.getElementById('diag-frame');
                const doc = frame?.contentDocument;
                const shell = doc?.querySelector('.diagram-shell');
                if (!shell || doc.fonts?.status === 'loading' || window.__resizeCount < 1) return false;
                const expectedH = Math.max(260, Math.min(2400, Math.ceil(shell.getBoundingClientRect().height)));
                return Math.abs(expectedH - frame.getBoundingClientRect().height) <= 4
                  && Math.abs(expectedH - window.__lastClampedHeight) <= 4;
              }, 1500);
              await raf(); await raf(); await raf();
              const frame = document.getElementById('diag-frame');
              const w = frame?.contentWindow;
              const d = frame?.contentDocument;
              const root = d?.documentElement;
              const shell = d?.getElementById('diagram-shell') || d?.querySelector('.diagram-shell');
              if (!w || !d || !root || !shell) return { error: 'iframe-inaccessible' };
              const scrollH = root.scrollHeight;
              const clientH = root.clientHeight;
              const innerW = w.innerWidth;
              const clientW = root.clientWidth;
              const scrollW = root.scrollWidth;
              const sbW = innerW - clientW;
              const overflowY = w.getComputedStyle(root).overflowY;
              const shellBottomBefore = shell.getBoundingClientRect().bottom;
              const prevOv = root.style.overflow;
              root.style.overflow = 'hidden';
              let naturalFullWidthHeight = 0;
              try {
                naturalFullWidthHeight = Math.ceil(shell.getBoundingClientRect().height);
              } finally {
                root.style.overflow = prevOv;
              }
              let scrollCheck = null;
              if (naturalFullWidthHeight > 2400 && scrollH > clientH + 1) {
                root.scrollTop = scrollH;
                w.scrollTo(0, scrollH);
                await raf();
                const atBottomTop = root.scrollTop;
                const bottomRect = shell.getBoundingClientRect().bottom;
                root.scrollTop = 0;
                w.scrollTo(0, 0);
                scrollCheck = { atBottomTop, maxScroll: scrollH - clientH, bottomRect, reachedBottom: atBottomTop >= (scrollH - clientH - 2) && bottomRect <= (clientH + 2) };
              }
              return { label: ${JSON.stringify(label)}, resizeCount: window.__resizeCount || 0, scrollH, clientH, innerW, clientW, scrollW, sbW, overflowY, shellBottomBefore, naturalFullWidthHeight, scrollCheck };
            })()`, sessionId, 15000);

            const sInit = await probeState('class-iframe-960px-initial');
            await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = true; })()`, sessionId, 5000);
            const sOpen = await probeState('class-iframe-960px-index-open');
            await session.eval(`(() => { const d = document.getElementById('diag-frame').contentDocument?.getElementById('diagram-source-index'); if (d) d.open = false; })()`, sessionId, 5000);
            const sClose = await probeState('class-iframe-960px-index-close');
            return [sInit, sOpen, sClose];
          },
        });
        for (const st of embRes ?? []) {
          const stViolations = [];
          if (!st || st.error) {
            stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-probe-failed', detail: `${st?.label || 'class-iframe'}: ${st?.error || 'probe failed'}` });
          } else {
            if (st.resizeCount < 1) {
              stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-resize-missing', detail: `${st.label}: host received 0 rpr-diagram-resize messages` });
            }
            if (st.naturalFullWidthHeight <= 2400) {
              if (st.scrollH > st.clientH + 1) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-vertical-overflow', detail: `${st.label}: scrollHeight (${st.scrollH}) > clientHeight (${st.clientH})` });
              if (st.sbW > 1) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-scrollbar-gutter', detail: `${st.label}: residual scrollbar gutter ${st.sbW}px` });
              if (st.scrollW > st.clientW + 1) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-horizontal-overflow', detail: `${st.label}: scrollWidth (${st.scrollW}) > clientWidth (${st.clientW})` });
              const maxExpectedH = Math.max(260, st.naturalFullWidthHeight + 4);
              if (st.clientH > maxExpectedH) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-shrink-failed', detail: `${st.label}: clientHeight (${st.clientH}) did not shrink to ${st.naturalFullWidthHeight}` });
            } else {
              if (Math.abs(st.clientH - 2400) > 1) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-cap-mismatch', detail: `${st.label}: expected 2400px cap, got ${st.clientH}` });
              if (st.scrollW > st.clientW + 1) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-horizontal-overflow', detail: `${st.label}: over-cap scrollWidth (${st.scrollW}) > clientWidth (${st.clientW})` });
              if (st.overflowY === 'hidden') stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-scroll-locked', detail: `${st.label}: over-cap overflowY stuck at hidden` });
              if (st.scrollH > st.clientH + 1) {
                if (!st.scrollCheck?.reachedBottom) stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-overcap-unscrollable', detail: `${st.label}: over-cap not scrollable to bottom` });
              } else if (st.shellBottomBefore > st.clientH + 2) {
                stViolations.push({ viewport: 'embedded-iframe-960', check: 'iframe-overcap-clipped', detail: `${st.label}: near-cap shell bottom clipped` });
              }
            }
          }
          allViolations.push(...stViolations);
          const overcapBranch = !st || st.error ? 'error'
            : st.naturalFullWidthHeight <= 2400 ? 'fit'
            : (st.scrollH > st.clientH + 1 ? 'scrollable' : 'near-cap-visible');
          embeddedCheck.push({
            label: st?.label,
            naturalFullWidthHeight: st?.naturalFullWidthHeight,
            scrollH: st?.scrollH,
            clientH: st?.clientH,
            sbW: st?.sbW,
            shellBottomBefore: st?.shellBottomBefore,
            reachedBottom: st?.scrollCheck?.reachedBottom ?? null,
            overcapBranch,
            violations: stViolations.length,
          });
        }
      } finally {
        try { rmSync(hostTmpDir, { recursive: true, force: true }); } catch {}
      }
    }

    return {
      status: allViolations.length ? 'FAIL' : 'PASS',
      diagramPath: absPath,
      diagramSha256,
      viewports: viewportResults,
      embeddedCheck,
      violations: allViolations,
      limitations: [
        'Automated layout verification checks horizontal fit, card/pill clearance, embedded iframe sizing/scrollbar hygiene, viewport-bounded popover parity, and focus/Escape behavior in headless Chromium; it does not replace human screenshot inspection of typography, semantics, or dark-theme legibility.',
      ],
    };
  };
  try {
    return await withBrowser(opts, check);
  } catch (err) {
    const knownReasons = new Set(['browser-not-found', 'node-websocket-unavailable']);
    return {
      status: 'UNVERIFIED',
      reason: knownReasons.has(err.message) ? err.message : 'runtime-error',
      diagramPath: absPath,
      diagramSha256,
      detail: err.message,
      violations: [],
    };
  }
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCheckCli(
    process.argv.slice(2),
    'usage: node scripts/check-class.mjs <diagram.html> [--browser <exe>] [--out <receipt.json>]',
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
  const receipt = await verifyClassDiagramLayout(parsed.diagramPath, { browserPath: parsed.browserPath });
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
