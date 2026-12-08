/**
 * Self-contained dual-mode citation & reference link normalizer for live-diagram.
 * Supports:
 *   - "optional" (default): omitted citations normalize to []; accepts structured
 *     plain reference links { label, href } (rebuilt safely as <a class="ref-link">)
 *     and/or strict v3 source citations (<a class="cite"> or structured { source, path, start, end }).
 *     Both kinds may coexist on the same node/entity.
 *   - "v3-strict": accepts only strict v3 source citations (100% compatible with
 *     repo-product-research's citation-v3 format); rejects plain links and empty lists.
 *
 * Scope boundary: live-diagram validates syntax/safety and deterministically rebuilds
 * escaped anchors; consumer-side source-manifest binding (citation-v3 inspect) stays
 * in repo-product-research.
 */
import { relative, resolve, isAbsolute } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';

export const VALID_CITATION_MODES = new Set(['optional', 'v3-strict']);

const ALLOWED_CITE_ATTRS = new Set([
  'href', 'class', 'data-source-id', 'data-path', 'data-start', 'data-end',
  'data-revision', 'data-version', 'data-digest',
]);

export function escHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function unescAttr(str) {
  return String(str)
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

export function validPath(p) {
  return typeof p === 'string'
    && Boolean(p)
    && !isAbsolute(p)
    && !/^[A-Za-z]:/.test(p)
    && !p.includes('\\')
    && !p.split('/').some(seg => !seg || seg === '.' || seg === '..');
}

function encodedPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

function canonicalDirPath(dir) {
  const abs = resolve(dir);
  let out = abs;
  if (existsSync(abs)) {
    try { out = realpathSync(abs); } catch {}
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

export function resolveCitationMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === '') return 'optional';
  if (typeof rawMode !== 'string' || !VALID_CITATION_MODES.has(rawMode)) {
    throw new Error(`Invalid citationMode "${rawMode}" (expected "optional" or "v3-strict")`);
  }
  return rawMode;
}

function validateGitRepoWeb(rw, ctxLabel) {
  if (typeof rw !== 'string' || !/^https?:\/\/[^/?#\\\s]+/i.test(rw) || /[\x00-\x1f\x7f-\x9f\s]/.test(rw)) {
    throw new Error(`${ctxLabel}: git source.repoWeb must be a valid http(s) URL with a non-empty host`);
  }
  let parsedRepo;
  try {
    parsedRepo = new URL(rw);
  } catch {
    throw new Error(`${ctxLabel}: git source.repoWeb is not a valid URL`);
  }
  if ((parsedRepo.protocol !== 'http:' && parsedRepo.protocol !== 'https:') || !parsedRepo.hostname) {
    throw new Error(`${ctxLabel}: git source.repoWeb must resolve to http(s) with a non-empty host`);
  }
}

export function validateV3CitationHref(href, isGit, lineFrag, ctxLabel) {
  if (typeof href !== 'string' || !href || /[\x00-\x1f\x7f-\x9f\s]/.test(href)) {
    throw new Error(`${ctxLabel}: citation href must not be empty or contain control/whitespace characters`);
  }
  if (isGit) {
    if (!/^https?:\/\/[^/?#\\]+/i.test(href) || !href.endsWith(lineFrag) || href.indexOf('#') !== href.length - lineFrag.length) {
      throw new Error(`${ctxLabel}: git citation href must use http(s):// with a valid host and end with ${lineFrag}`);
    }
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      throw new Error(`${ctxLabel}: git citation href is not a valid URL`);
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.hash !== lineFrag) {
      throw new Error(`${ctxLabel}: git citation href must resolve to http(s) with non-empty host and ${lineFrag}`);
    }
    return;
  }
  const hashIdx = href.indexOf('#');
  const relPart = hashIdx >= 0 ? href.slice(0, hashIdx) : '';
  const fragPart = hashIdx >= 0 ? href.slice(hashIdx) : '';
  const firstSeg = relPart.split('/')[0] ?? '';
  if (
    !relPart
    || fragPart !== lineFrag
    || /^[a-z][a-z0-9+.-]*:/i.test(relPart)
    || firstSeg.includes(':')
    || relPart.startsWith('/')
    || relPart.includes('\\')
  ) {
    throw new Error(`${ctxLabel}: archive citation href must be a relative path ending with ${lineFrag} (no URI scheme)`);
  }
  let resolved;
  try {
    resolved = new URL(href, 'https://archive.local/a/b/c/d/e/f/g/h/index.html');
  } catch {
    throw new Error(`${ctxLabel}: archive citation href is not a valid relative path`);
  }
  if (resolved.origin !== 'https://archive.local' || resolved.hash !== lineFrag) {
    throw new Error(`${ctxLabel}: archive citation href must stay a same-origin relative path ending with ${lineFrag}`);
  }
}

export function validateRefHref(href, ctxLabel) {
  if (typeof href !== 'string' || !href.trim() || /[\x00-\x1f\x7f-\x9f\s]/.test(href)) {
    throw new Error(`${ctxLabel}: ref href must be a non-empty URL or relative path without control/whitespace characters`);
  }
  if (href.includes('\\')) {
    throw new Error(`${ctxLabel}: ref href must not contain backslashes`);
  }
  if (/^https?:\/\//i.test(href)) {
    if (!/^https?:\/\/[^/?#\\\s]+/i.test(href)) {
      throw new Error(`${ctxLabel}: ref http(s) href requires a non-empty host`);
    }
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      throw new Error(`${ctxLabel}: ref href is not a valid URL`);
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      throw new Error(`${ctxLabel}: ref href must resolve to http(s) with a non-empty host`);
    }
    return;
  }
  const noFrag = href.split('#')[0].split('?')[0];
  const firstSeg = noFrag.split('/')[0] ?? '';
  if (
    !noFrag
    || href.startsWith('//')
    || noFrag.startsWith('/')
    || /^[a-z][a-z0-9+.-]*:/i.test(href)
    || firstSeg.includes(':')
  ) {
    throw new Error(`${ctxLabel}: ref href must be http(s):// with a host or a scheme-less relative path`);
  }
  let resolved;
  try {
    resolved = new URL(href, 'https://local.invalid/a/b/c/d/e/f/g/h/index.html');
  } catch {
    throw new Error(`${ctxLabel}: ref href is not a valid relative path`);
  }
  if (resolved.origin !== 'https://local.invalid') {
    throw new Error(`${ctxLabel}: ref href must stay within a safe relative path`);
  }
}

/**
 * Deterministic v3 citation anchor builder (byte-compatible with citation-v3.mjs).
 */
export function buildV3Citation(source, path, start, end, reportDir = '.', base = process.cwd()) {
  if (
    !source || typeof source !== 'object' || !source.id || typeof source.id !== 'string'
    || !validPath(path)
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start
  ) {
    throw new Error('invalid citation inputs');
  }
  let href;
  let identity;
  if (source.kind === 'git' && /^[a-f0-9]{40}$/.test(source.revision ?? '') && /^https?:\/\//.test(source.repoWeb ?? '')) {
    href = `${source.repoWeb.replace(/\/$/, '')}/blob/${source.revision}/${encodedPath(path)}#L${start}-L${end}`;
    identity = { 'data-revision': source.revision };
  } else if (source.kind === 'archive' && source.version && /^[a-f0-9]{64}$/.test(source.sha256 ?? '') && source.root) {
    const rel = relative(reportDir, resolve(base, source.root, path)).split('\\').join('/');
    if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      throw new Error('archive source must be on report volume');
    }
    href = `${encodedPath(rel)}#L${start}-L${end}`;
    identity = { 'data-version': source.version, 'data-digest': source.sha256 };
  } else {
    throw new Error('invalid fixed source');
  }
  const attrs = {
    href,
    'data-source-id': source.id,
    'data-path': path,
    'data-start': String(start),
    'data-end': String(end),
    ...identity,
  };
  const label = `${source.id} ${path} L${start}-L${end}`;
  const attrText = Object.entries(attrs).map(([k, v]) => `${k}="${escHtml(v)}"`).join(' ');
  const html = `<a ${attrText} class="cite"><span class="cite-id">${escHtml(source.id)}</span><span class="cite-rest" cite-prefix="${escHtml(source.id)}"> ${escHtml(path)} L${start}-L${end}</span></a>`;
  return { attrs, label, html };
}

function parseStrictV3String(rawStr, ctxLabel) {
  const s = rawStr.trim();
  const openMatch = /^<a\s+([^<>]+)>([\s\S]*)<\/a>$/i.exec(s);
  if (!openMatch) {
    throw new Error(`${ctxLabel}: citation must be a single valid v3 <a class="cite"> anchor`);
  }
  const attrStr = openMatch[1];
  const inner = openMatch[2];
  const attrs = {};
  let pos = 0;
  const attrRe = /([a-z][a-z0-9-]*)="([^"]*)"/gi;
  while (pos < attrStr.length) {
    while (pos < attrStr.length && /\s/.test(attrStr[pos])) pos += 1;
    if (pos >= attrStr.length) break;
    attrRe.lastIndex = pos;
    const m = attrRe.exec(attrStr);
    if (!m || m.index !== pos) {
      throw new Error(`${ctxLabel}: malformed attribute in citation anchor`);
    }
    const k = m[1].toLowerCase();
    if (!ALLOWED_CITE_ATTRS.has(k)) {
      throw new Error(`${ctxLabel}: disallowed attribute "${k}" in citation anchor`);
    }
    if (Object.hasOwn(attrs, k)) {
      throw new Error(`${ctxLabel}: duplicate attribute "${k}" in citation anchor`);
    }
    attrs[k] = unescAttr(m[2]);
    pos = attrRe.lastIndex;
  }

  if (/<(?!\/?span\b)/i.test(inner)) {
    throw new Error(`${ctxLabel}: disallowed nested HTML tag inside citation anchor`);
  }
  const cls = (attrs.class ?? '').trim().split(/\s+/).filter(Boolean);
  if (!cls.includes('cite') || cls.length !== 1) {
    throw new Error(`${ctxLabel}: citation anchor must have class="cite"`);
  }
  const sourceId = attrs['data-source-id'] ?? '';
  const path = attrs['data-path'] ?? '';
  const startStr = attrs['data-start'] ?? '';
  const endStr = attrs['data-end'] ?? '';
  const href = attrs.href ?? '';
  if (!sourceId || !validPath(path)) {
    throw new Error(`${ctxLabel}: invalid data-source-id or data-path in citation`);
  }
  if (!/^[1-9]\d*$/.test(startStr) || !/^[1-9]\d*$/.test(endStr) || Number(endStr) < Number(startStr)) {
    throw new Error(`${ctxLabel}: invalid data-start/data-end in citation`);
  }
  const hasGit = typeof attrs['data-revision'] === 'string' && /^[a-f0-9]{40}$/.test(attrs['data-revision']);
  const hasArch = typeof attrs['data-version'] === 'string' && attrs['data-version'].length > 0
    && typeof attrs['data-digest'] === 'string' && /^[a-f0-9]{64}$/.test(attrs['data-digest']);
  if (hasGit === hasArch) {
    throw new Error(`${ctxLabel}: citation must declare either git data-revision or archive data-version+data-digest`);
  }
  const lineFrag = `#L${startStr}-L${endStr}`;
  validateV3CitationHref(href, hasGit, lineFrag, ctxLabel);
  const expectedText = `${sourceId} ${path} L${startStr}-L${endStr}`;
  const strippedText = unescAttr(inner.replace(/<[^>]+>/g, ''));
  if (strippedText !== expectedText) {
    throw new Error(`${ctxLabel}: citation label mismatch (expected "${expectedText}")`);
  }

  const ordered = [
    ['href', href],
    ['data-source-id', sourceId],
    ['data-path', path],
    ['data-start', startStr],
    ['data-end', endStr],
    ...(hasGit
      ? [['data-revision', attrs['data-revision']]]
      : [['data-version', attrs['data-version']], ['data-digest', attrs['data-digest']]]),
  ];
  const attrText = ordered.map(([k, v]) => `${k}="${escHtml(v)}"`).join(' ');
  const html = `<a ${attrText} class="cite"><span class="cite-id">${escHtml(sourceId)}</span><span class="cite-rest" cite-prefix="${escHtml(sourceId)}"> ${escHtml(path)} L${startStr}-L${endStr}</span></a>`;
  return { kind: 'cite', html, href, label: expectedText };
}

/**
 * Normalize one citation/reference entry under mode = 'optional' | 'v3-strict'.
 */
export function normalizeCitationEntry(raw, ctxLabel, opts = {}) {
  const mode = resolveCitationMode(opts.mode);
  const outputDir = opts.outputDir ?? null;
  const defaultBase = opts.base ?? process.cwd();

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    // 1. Structured v3 citation: { source, path, start, end, [reportDir], [base] }
    if ('source' in raw) {
      if (!raw.source || typeof raw.path !== 'string' || !Number.isSafeInteger(raw.start) || !Number.isSafeInteger(raw.end)) {
        throw new Error(`${ctxLabel}: structured v3 citation requires { source, path, start, end }`);
      }
      if (raw.source.kind === 'git') {
        validateGitRepoWeb(raw.source.repoWeb, ctxLabel);
        const built = buildV3Citation(raw.source, raw.path, raw.start, raw.end, '.', defaultBase);
        validateV3CitationHref(built.attrs.href, true, `#L${raw.start}-L${raw.end}`, ctxLabel);
        return { kind: 'cite', html: built.html, href: built.attrs.href, label: built.label };
      }
      if (raw.source.kind === 'archive') {
        let effectiveReportDir;
        if (raw.reportDir !== undefined) {
          if (typeof raw.reportDir !== 'string' || !raw.reportDir.trim()) {
            throw new Error(`${ctxLabel}: archive citation reportDir must be a non-empty string when provided`);
          }
          if (outputDir) {
            if (canonicalDirPath(raw.reportDir) !== canonicalDirPath(outputDir)) {
              throw new Error(
                `${ctxLabel}: archive citation reportDir "${raw.reportDir}" does not match final output directory "${outputDir}"`,
              );
            }
            // Use outputDir after identity verification so Junction/symlink depth differences cannot skew relative().
            effectiveReportDir = outputDir;
          } else {
            effectiveReportDir = raw.reportDir;
          }
        } else {
          effectiveReportDir = outputDir ?? '.';
        }
        const effectiveBase = raw.base !== undefined ? raw.base : defaultBase;
        if (typeof effectiveBase !== 'string' || !effectiveBase.trim()) {
          throw new Error(`${ctxLabel}: archive citation base must be a non-empty string when provided`);
        }
        const built = buildV3Citation(raw.source, raw.path, raw.start, raw.end, effectiveReportDir, effectiveBase);
        validateV3CitationHref(built.attrs.href, false, `#L${raw.start}-L${raw.end}`, ctxLabel);
        return { kind: 'cite', html: built.html, href: built.attrs.href, label: built.label };
      }
      throw new Error(`${ctxLabel}: unsupported citation source.kind "${raw.source.kind}"`);
    }

    // 2. Legacy { html } wrapper used by flow specs
    if (typeof raw.html === 'string' && !('href' in raw) && !('label' in raw)) {
      return parseStrictV3String(raw.html, ctxLabel);
    }

    // 3. Structured plain reference link: { label, href } (optional mode only)
    if ('href' in raw || 'label' in raw) {
      if (mode === 'v3-strict') {
        throw new Error(`${ctxLabel}: plain reference link { label, href } is not allowed in v3-strict mode`);
      }
      if (typeof raw.label !== 'string' || !raw.label.trim()) {
        throw new Error(`${ctxLabel}: plain reference link requires non-empty string label`);
      }
      if (typeof raw.href !== 'string' || !raw.href.trim()) {
        throw new Error(`${ctxLabel}: plain reference link requires non-empty string href`);
      }
      const label = raw.label.trim();
      const href = raw.href.trim();
      validateRefHref(href, ctxLabel);
      const html = `<a href="${escHtml(href)}" class="ref-link" target="_blank" rel="noopener noreferrer">${escHtml(label)}</a>`;
      return { kind: 'ref', html, href, label };
    }

    throw new Error(`${ctxLabel}: unsupported citation object (expected { source, path, start, end }, { html }, or in optional mode { label, href })`);
  }

  if (typeof raw === 'string') {
    return parseStrictV3String(raw, ctxLabel);
  }

  throw new Error(`${ctxLabel}: citation must be a v3 <a class="cite"> string, structured v3 object, or (in optional mode) { label, href }`);
}

export function normalizeCitationList(rawList, ctxLabel, opts = {}) {
  if (rawList === undefined || rawList === null) return [];
  if (!Array.isArray(rawList)) {
    throw new Error(`${ctxLabel}: citations must be an array`);
  }
  return rawList.map((item, idx) => normalizeCitationEntry(item, `${ctxLabel}[${idx}]`, opts));
}
