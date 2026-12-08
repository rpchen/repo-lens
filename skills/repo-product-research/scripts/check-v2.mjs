#!/usr/bin/env node
// V2 checks are deliberately fail closed while the remaining diagram checks are developed.
import { readFileSync, realpathSync, statSync, lstatSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, extname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const failures = [];
function fail(category, detail) { failures.push({ category, detail }); }
function sha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
function canonicalPath(file) { const real = realpathSync(file); return process.platform === 'win32' ? real.toLowerCase() : real; }
function contained(root, target) { const r = relative(root, target); return r !== '' && !isAbsolute(r) && r !== '..' && !r.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`); }
function sourcePath(p) { return typeof p === 'string' && p.length > 0 && !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).some(x => x === '..' || x === '' || x === '.'); }
function parseTagAttrs(attrText) {
  const attrs = {};
  for (const a of (attrText ?? '').matchAll(/([a-z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
    attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4];
  }
  return attrs;
}
function hasClassToken(attrs, token) {
  return new RegExp(`(?:^|\\s)${token}(?:\\s|$)`).test(attrs?.class ?? '');
}
function tags(html) {
  return [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)].map(m => ({
    name: m[1].toLowerCase(),
    attrs: parseTagAttrs(m[2]),
  }));
}
function readCommit(src, path) {
  if (!sourcePath(path)) { fail('source-path', path); return null; }
  const p = spawnSync('git', ['-C', src.root, 'show', `${src.revision}:${path}`], { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024, env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1'} });
  if (p.error) { fail('git-tool', `${src.id}: ${p.error.code ?? 'execution failed'}`); return null; }
  if (p.status !== 0) { fail('source-missing-at-commit', `${src.id}:${path}`); return null; }
  return p.stdout.toString('utf8');
}
function readSource(src, path) {
  if (src.kind === 'git') return readCommit(src,path);
  if (!sourcePath(path)) { fail('source-path',path); return null; }
  const helper=resolve(dirname(fileURLToPath(import.meta.url)),'archive-read.py');
  const proc=spawnSync('python',[helper,src.archive,path],{encoding:'buffer',maxBuffer:50*1024*1024});
  if (proc.error) { fail('archive-tool',`${src.id}: ${proc.error.code ?? 'execution failed'}`); return null; }
  if (proc.status !== 0) { fail('archive-source-missing',`${src.id}:${path}`); return null; }
  const local=resolve(src.root,path);
  try {
    if (!contained(realpathSync(src.root),realpathSync(local)) || !readFileSync(local).equals(proc.stdout)) { fail('archive-source-mismatch',`${src.id}:${path}`); return null; }
  } catch { fail('archive-source-mismatch',`${src.id}:${path}`); return null; }
  return proc.stdout.toString('utf8');
}
const cliArgs = process.argv.slice(2);
const cfgPathArg = cliArgs[0];
const extraFlags = cliArgs.slice(1);
if (!cfgPathArg || extraFlags.length > 1 || (extraFlags.length === 1 && extraFlags[0] !== '--check-active-ids')) {
  console.error('usage: node check-v2.mjs <config.json> [--check-active-ids]');
  process.exit(2);
}
const checkActiveIds = extraFlags.includes('--check-active-ids');
let cfg;
try { cfg = JSON.parse(readFileSync(cfgPathArg, 'utf8')); } catch(e) { console.error(`config: ${e.message}`); process.exit(2); }
if (checkActiveIds && cfg?.contractVersion !== 3) {
  console.error('usage: --check-active-ids is supported for contractVersion 3 only');
  process.exit(2);
}
let schema, validateSchema;
try {
  const module = await import('./schema-validation.mjs');
  const inspectSchema = module.inspectSchema;
  validateSchema = module.validateSchema;
  schema = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)),`../schemas/check-v${cfg.contractVersion === 3 ? 3 : 2}.schema.json`),'utf8'));
  inspectSchema(schema);
  const mandatory = cfg.contractVersion === 3
    ? ['contractVersion','report','reportSha256','sources','diagrams','skillIdentity','workspaceMaterials']
    : ['contractVersion','report','reportSha256','sources','evidence','diagrams','skillIdentity','workspaceMaterials'];
  if (schema.$schema !== 'https://json-schema.org/draft/2020-12/schema' || schema.type !== 'object' || !Array.isArray(schema.required) || mandatory.some(k => !schema.required.includes(k) || !Object.hasOwn(schema.properties ?? {},k))) throw new Error(`v${cfg.contractVersion === 3 ? 3 : 2} schema is missing mandatory contract structure`);
} catch(e) { console.log(JSON.stringify({contractVersion:cfg?.contractVersion ?? null,status:'FAIL',failures:[{category:'schema-tool',detail:e.message}]})); process.exit(2); }
const schemaErrors = validateSchema(schema,cfg);
if (schemaErrors.length) {
  const failures=schemaErrors.map(detail=>({category:'schema-input',detail})), oldCategories=new Set();
  for (const error of schemaErrors) {
    const m=/^\$\.sources\[(\d+)\]/.exec(error);
    if (m) { const source=Array.isArray(cfg?.sources) ? cfg.sources[Number(m[1])] : null; oldCategories.add(source?.kind==='archive' ? 'archive-identity' : source?.kind==='git' || !source?.kind ? 'source-identity' : 'source-kind'); }
    if (/^\$\.diagrams\[\d+\]/.test(error)) oldCategories.add('diagram-config');
    if (/^\$\.interactiveDiagrams\[\d+\]/.test(error)) oldCategories.add('interactive-diagram-config');
    if (/^\$\.skillIdentity(?:\.|:)/.test(error)) oldCategories.add('skill-identity');
    if (/^\$\.workspaceMaterials\[\d+\]/.test(error)) oldCategories.add('workspace-identity');
  }
  failures.push(...[...oldCategories].map(category=>({category,detail:'input rejected by schema'})));
  console.log(JSON.stringify({contractVersion:cfg?.contractVersion ?? null,status:'FAIL',failures})); process.exit(2);
}
const base = resolve(process.cwd()), report = resolve(base, cfg.report), reportDir = dirname(report);
const sourceMap = new Map();
for (const s of cfg.sources) {
  if (!s.id || sourceMap.has(s.id)) { fail('source-identity', 'missing or duplicate source id'); continue; }
  if (s.kind === 'git') {
    if (!/^[0-9a-f]{40}$/.test(s.revision ?? '') || !s.root || !/^https?:\/\//.test(s.origin ?? '') || /\/\/[^/]*@/.test(s.origin)) { fail('source-identity', s.id); continue; }
    s.root = resolve(base, s.root);
    const exists = spawnSync('git', ['-C', s.root, 'cat-file', '-e', `${s.revision}^{commit}`], { stdio:'ignore', env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1'} });
    if (exists.error) fail('git-tool',`${s.id}: ${exists.error.code ?? 'execution failed'}`);
    else if (exists.status !== 0) fail('commit-missing', s.id);
  } else if (s.kind === 'archive') {
    if (!s.archive || !s.root || !s.version || !/^[a-f0-9]{64}$/.test(s.sha256 ?? '')) { fail('archive-identity', s.id); continue; }
    s.archive = resolve(base, s.archive); s.root=resolve(base,s.root); if (!existsSync(s.archive) || sha256(s.archive) !== s.sha256) fail('archive-identity', s.id);
  } else fail('source-kind', s.id);
  sourceMap.set(s.id, s);
}
let html = '';
try { html = readFileSync(report, 'utf8'); } catch(e) { fail('report-missing', e.message); }
if (html && sha256(report) !== cfg.reportSha256) fail('report-identity', cfg.report);
let v3Parsed, v3Styles, citationInspect, makeCitation;
if (cfg.contractVersion === 3) {
  try {
    const mod = await import('./citation-v3.mjs');
    citationInspect = mod.inspect;
    makeCitation = mod.citation;
    if (html) {
      const result = citationInspect(html, cfg.sources, reportDir, base);
      failures.push(...result.failures); cfg.evidence = result.evidence; v3Parsed = result.tags; v3Styles = result.styles ?? [];
    } else if (!Array.isArray(cfg.evidence)) {
      cfg.evidence = [];
    }
  } catch (e) { fail('citation-tool', e.message); cfg.evidence = []; }
}
const parsed = v3Parsed ?? tags(html), ids = new Set(parsed.map(t => t.attrs.id).filter(Boolean));
if (checkActiveIds && cfg.contractVersion === 3 && Array.isArray(v3Parsed)) {
  const activeIdCounts = new Map();
  for (const t of v3Parsed) {
    if (t.inert) continue;
    const idVal = t.attrs?.id;
    if (typeof idVal !== 'string' || idVal === '') continue;
    activeIdCounts.set(idVal, (activeIdCounts.get(idVal) ?? 0) + 1);
  }
  for (const [idVal, count] of activeIdCounts) {
    if (count > 1) fail('anchor-duplicate', `${idVal} (${count} active occurrences)`);
  }
}
const links = parsed.filter(t => t.name === 'a' && t.attrs.href);
const validatedSourceLinksByFile = new Map();
const interactiveList = cfg.contractVersion === 3 ? (cfg.interactiveDiagrams ?? []) : [];
const v3HtmlCache = new Map();
const htmlIdCache = new Map();
if (html && cfg.contractVersion === 3 && Array.isArray(v3Parsed) && existsSync(report)) {
  try { v3HtmlCache.set(canonicalPath(report), { tags: v3Parsed, styles: v3Styles ?? [] }); } catch {}
}

function hasFragmentId(idSet, rawFrag, allowPercentDecode) {
  if (idSet.has(rawFrag)) return true;
  if (!allowPercentDecode) return false;
  try { return idSet.has(decodeURIComponent(rawFrag)); } catch { return false; }
}

function parseV3HtmlFile(targetFile) {
  const key = canonicalPath(targetFile);
  if (v3HtmlCache.has(key)) return v3HtmlCache.get(key);
  const parserPath = resolve(dirname(fileURLToPath(import.meta.url)), 'html-citations.py');
  const proc = spawnSync('python', [parserPath], { input: readFileSync(targetFile, 'utf8'), encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  if (proc.error || proc.status !== 0) {
    fail('citation-tool', `HTML parser failed on ${targetFile}: ${proc.error?.message ?? proc.stderr}`);
    const empty = { tags: [], styles: [] };
    v3HtmlCache.set(key, empty);
    return empty;
  }
  const parsedTarget = JSON.parse(proc.stdout);
  const out = { tags: parsedTarget.tags ?? [], styles: parsedTarget.styles ?? [] };
  v3HtmlCache.set(key, out);
  return out;
}

function getHtmlFragmentTargetIds(targetFile) {
  const key = canonicalPath(targetFile);
  if (htmlIdCache.has(key)) return htmlIdCache.get(key);
  let idSet;
  if (cfg.contractVersion === 3) {
    idSet = new Set(parseV3HtmlFile(targetFile).tags.filter(t => !t.inTemplateOrCode).map(t => t.attrs?.id).filter(Boolean));
  } else {
    idSet = new Set(tags(readFileSync(targetFile, 'utf8')).map(t => t.attrs.id).filter(Boolean));
  }
  htmlIdCache.set(key, idSet);
  return idSet;
}

function resolveReportLocalBase(filePath, parsedTags) {
  const fallback = { ok: true, baseDir: dirname(filePath), baseDocument: filePath };
  if (cfg.contractVersion !== 3 || interactiveList.length > 0) return fallback;
  const bases = parsedTags.filter(t => !t.inTemplateOrCode && t.name === 'base');
  if (bases.length > 1) fail('base-multiple', 'only the first base href is effective');
  if (!bases.length) return fallback;
  const rawHref = String(bases[0].attrs?.href ?? '').trim().replace(/[\t\n\r]/g, '');
  if (!rawHref || rawHref.startsWith('#')) return fallback;
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawHref) || rawHref.startsWith('//')) {
    fail('unsupported-base', rawHref);
    return { ok: false, baseDir: dirname(filePath), baseDocument: filePath };
  }
  const pathPart = rawHref.split('#')[0].split('?')[0];
  if (!pathPart) return fallback;
  let decoded;
  try { decoded = decodeURIComponent(pathPart); } catch {
    fail('base-outside-report', rawHref);
    return { ok: false, baseDir: dirname(filePath), baseDocument: filePath };
  }
  const target = resolve(dirname(filePath), decoded);
  const candidateDir = pathPart.endsWith('/') ? target : dirname(target);
  const insideDir = candidateDir === reportDir || contained(reportDir, candidateDir);
  if (!insideDir) {
    fail('base-outside-report', rawHref);
    return { ok: false, baseDir: dirname(filePath), baseDocument: filePath };
  }
  if (!existsSync(target)) {
    fail('asset-missing', `base document: ${target}`);
    return { ok: false, baseDir: candidateDir, baseDocument: target };
  }
  try {
    const realRoot = realpathSync(reportDir);
    const realCand = realpathSync(candidateDir);
    const realTarget = realpathSync(target);
    if ((realCand !== realRoot && !contained(realRoot, realCand)) || (realTarget !== realRoot && !contained(realRoot, realTarget))) {
      fail('base-outside-report', rawHref);
      return { ok: false, baseDir: dirname(filePath), baseDocument: filePath };
    }
  } catch {
    fail('base-outside-report', rawHref);
    return { ok: false, baseDir: dirname(filePath), baseDocument: filePath };
  }
  return { ok: true, baseDir: candidateDir, baseDocument: target };
}

function verifyFileCitations(filePath, fileBaseDir, parsedTags, evidenceEntries, failPrefix = '', fileBase = null) {
  const validLinks = new Set();
  const nonTplTags = parsedTags.filter(t => !t.inTemplateOrCode);
  const fileIds = new Set(nonTplTags.map(t => t.attrs.id).filter(Boolean));
  const fileLinks = nonTplTags.filter(t => t.name === 'a' && t.attrs.href);
  const pfx = detail => failPrefix ? `${failPrefix}${detail}` : detail;
  const allowDecode = cfg.contractVersion === 3;
  for (const link of fileLinks) {
    const h = link.attrs.href;
    if (h.startsWith('#')) {
      const rawFrag = h.slice(1);
      if (fileBase && fileBase.baseDocument !== filePath) {
        if (!fileBase.ok) continue;
        if (!existsSync(fileBase.baseDocument) || !statSync(fileBase.baseDocument).isFile()) {
          fail('asset-missing', pfx(`base document for ${h}: ${fileBase.baseDocument}`));
        } else if (!/\.html?$/i.test(fileBase.baseDocument)) {
          if (rawFrag) fail('anchor-target-unsupported', pfx(fileBase.baseDocument));
        } else if (rawFrag && !hasFragmentId(getHtmlFragmentTargetIds(fileBase.baseDocument), rawFrag, allowDecode)) {
          fail('anchor-missing', pfx(h));
        }
        continue;
      }
      if (!hasFragmentId(fileIds, rawFrag, allowDecode)) fail('anchor-missing', pfx(h));
      continue;
    }
    // Old report links can be bound by the exact href only when the evidence
    // manifest yields one unique entry. Ambiguity must never pick a source.
    const matchingEvidence = evidenceEntries.filter(e => e.href === h);
    const srcId = link.attrs['data-source-id'] ?? (matchingEvidence.length === 1 ? matchingEvidence[0].sourceId : undefined);
    if (!srcId) {
      if (/^https?:/.test(h) && /\/blob\//.test(h)) fail('source-evidence', pfx(h));
      else if (!/^[a-z][a-z0-9+.-]*:/i.test(h)) {
        const pathOnly = h.split('#')[0].split('?')[0];
        if (!pathOnly) continue;
        let target;
        try { target = resolve(fileBaseDir, decodeURIComponent(pathOnly)); } catch { fail('source-binding', pfx(h)); continue; }
        const sourceRoots = [...sourceMap.values()].filter(s => s.kind === 'git' || s.kind === 'archive').map(s => s.root);
        const explicitlyEvidence = evidenceEntries.some(e => { const s=sourceMap.get(e.sourceId); return s?.root && sourcePath(e.path) && resolve(s.root,e.path) === target; });
        const nestedSource = sourceRoots.some(root => contained(reportDir,root) && contained(root,target));
        const outsideReport = sourceRoots.some(root => contained(root,target) && !contained(reportDir,target));
        if (/#L\d+(?:-L\d+)?$/.test(h) || explicitlyEvidence || nestedSource || outsideReport) fail('source-evidence', pfx(h));
      }
      continue;
    }
    const src = sourceMap.get(srcId), entries = evidenceEntries.filter(e => e.sourceId === srcId && e.href === h);
    if (!src || !['git','archive'].includes(src.kind) || entries.length !== 1) { fail('source-evidence', pfx(h)); continue; }
    const e = entries[0], m = /#L(\d+)(?:-L(\d+))?$/.exec(h);
    if (!m || +m[1] !== e.start || +(m[2] ?? m[1]) !== e.end || !Number.isInteger(e.start) || !Number.isInteger(e.end) || e.start < 1 || e.end < e.start) { fail('source-anchor', pfx(h)); continue; }
    let decoded; try { decoded = decodeURIComponent(h.slice(0, h.lastIndexOf('#'))); } catch { fail('source-binding', pfx(h)); continue; }
    if (/^https?:/.test(h)) {
      if (src.kind !== 'git') { fail('source-binding', pfx(h)); continue; }
      if (!src.repoWeb || decoded !== `${src.repoWeb.replace(/\/$/, '')}/blob/${src.revision}/${e.path}`) { fail('source-binding', pfx(h)); continue; }
    } else {
      const target = resolve(fileBaseDir, decoded), expected = resolve(src.root, e.path);
      if (target !== expected || !sourcePath(e.path) || !contained(src.root, target)) { fail('source-binding', pfx(h)); continue; }
      try { if (!contained(realpathSync(src.root), realpathSync(target))) { fail('source-binding', pfx(h)); continue; } } catch { fail('source-binding', pfx(h)); continue; }
    }
    const text = readSource(src, e.path); if (text === null) continue;
    const lineCount = text.length ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
    if (e.end > lineCount) fail('source-range', pfx(h));
    else validLinks.add(h);
  }
  if (existsSync(filePath)) {
    try { validatedSourceLinksByFile.set(canonicalPath(filePath), validLinks); } catch {}
  }
  return validLinks;
}

const reportBase = html ? resolveReportLocalBase(report, parsed) : { ok: true, baseDir: reportDir, baseDocument: report };
if (html) verifyFileCitations(report, reportBase.baseDir, parsed, cfg.evidence, '', reportBase);

// Interactive architecture diagrams (contractVersion: 3 only; verified before visit() so
// verified archive source links inside child diagrams are whitelisted identically to report).
const allDiagramIds = new Set();
const allAssetKeys = new Set();
if (html && existsSync(report)) { try { allAssetKeys.add(canonicalPath(report)); } catch {} }

function checkScenario(diagram, inspect, validLinks, fileDir, checkScriptUrls) {
  const { id } = diagram;
  const tags = inspect.tags.filter(t => !t.inert);
  const active = tags.filter(t => !t.isInertShell);
  const canvasError = detail => fail('interactive-diagram-canvas', `${id}: ${detail}`);
  const bindingError = detail => fail('interactive-diagram-node-binding', `${id}: ${detail}`);
  const readerError = detail => fail('interactive-diagram-reader-step', `${id}: ${detail}`);
  const runtimeError = detail => fail('interactive-diagram-scenario-runtime', `${id}: ${detail}`);
  const metaError = detail => fail('interactive-diagram-script-source-url', `${id}: #scenario-meta ${detail}`);
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const sameSet = (a, b) => a.size === b.size && [...a].every(key => b.has(key));

  const stages = active.filter(t => t.diagramKindAttr);
  const stage = stages.length === 1 && stages[0].attrs['data-diagram-kind'] === 'interactive-scenario'
    ? stages[0] : null;
  if (!stage || stage.attrs['data-diagram-id'] !== id || stage.attrs['data-citation-mode'] !== 'v3-strict'
      || stage.attrs['data-geometry-contract'] !== '1') {
    canvasError('scenario requires a single active interactive-scenario stage with matching data-diagram-id, v3-strict citations, and geometry contract 1');
  }
  const inStage = t => stage !== null && t.stageIndex === stage.stageIndex && !t.inSourceIndex;
  const svgs = active.filter(t => inStage(t) && t.name === 'svg' && hasClassToken(t.attrs, 'arch-svg'));
  if (svgs.length !== 1) canvasError(`scenario stage requires exactly one active svg.arch-svg (found ${svgs.length})`);
  const inCanvas = t => svgs.length === 1 && inStage(t) && t.svgIndex === svgs[0].svgIndex;

  const idCounts = new Map();
  for (const { attrs } of tags) {
    if (attrs.id) idCounts.set(attrs.id, (idCounts.get(attrs.id) ?? 0) + 1);
  }
  const roots = active.filter(t => t.isExactSourceIndexRoot);
  if (roots.length !== 1 || roots[0].name !== 'details' || idCounts.get('diagram-source-index') !== 1) {
    bindingError('scenario requires exactly one active <details id="diagram-source-index">');
  }

  const prefixByKind = new Map([['node', 'node:'], ['mechanism', 'mech:'], ['edge', 'edge:']]);
  const articles = new Map();
  const ownersByFragment = new Map();
  for (const t of active.filter(t => t.isSourceArticle)) {
    const owner = t.attrs['data-item-id'];
    const fragment = t.attrs.id;
    const kind = t.attrs['data-owner-kind'];
    const prefix = prefixByKind.get(kind);
    if (!prefix || !owner?.startsWith(prefix) || !nonempty(owner.slice(prefix.length))
        || articles.has(owner) || !/^idx-\S+$/.test(fragment ?? '') || idCounts.get(fragment) !== 1) {
      bindingError(`invalid or duplicate scenario index article (data-item-id=${owner}, id=${fragment}, data-owner-kind=${kind})`);
      continue;
    }
    articles.set(owner, new Set());
    ownersByFragment.set(fragment, owner);
  }

  const nodes = new Set();
  const edges = new Set();
  for (const t of active) {
    const at = t.attrs;
    const itemId = at['data-item-id'];
    if (hasClassToken(at, 'node-group')) {
      const nodeId = at['data-node-id'];
      if (!inCanvas(t) || !nonempty(nodeId) || itemId !== `node:${nodeId}` || nodes.has(itemId)) {
        canvasError(`invalid or duplicate scenario .node-group (data-node-id=${nodeId}, data-item-id=${itemId})`);
      } else {
        nodes.add(itemId);
      }
    } else if (!t.isSourceArticle && Object.hasOwn(at, 'data-item-id')) {
      canvasError(`scenario <${t.name}> outside index articles or node groups carries data-item-id=${itemId}`);
    }
    if (hasClassToken(at, 'edge-group')) {
      const edgeId = at['data-edge-id'];
      if (!inCanvas(t) || !nonempty(edgeId) || edges.has(edgeId)) {
        canvasError(`invalid or duplicate scenario .edge-group (data-edge-id=${edgeId})`);
      } else {
        edges.add(edgeId);
      }
    }

    const owner = at['data-owner-id'];
    if (hasClassToken(at, 'node-head-trigger')
        && (!inCanvas(t) || !owner?.startsWith('node:') || owner !== t.nodeGroupItemId || !articles.has(owner))) {
      bindingError(`scenario node head owner ${owner} does not match its .node-group owner ${t.nodeGroupItemId}`);
    }
    if (hasClassToken(at, 'slot-item') && Object.hasOwn(at, 'data-owner-id')
        && (!inStage(t) || !owner?.startsWith('mech:') || !articles.has(owner))) {
      bindingError(`scenario slot owner ${owner} must bind to a mechanism in the stage`);
    }
    if (hasClassToken(at, 'msg-capsule') && typeof owner === 'string' && owner.length > 0
        && (!inStage(t) || !(owner.startsWith('edge:') || owner.startsWith('mech:')) || !articles.has(owner))) {
      bindingError(`scenario message capsule owner ${owner} must bind to an edge or mechanism in the stage`);
    }
    if (at.id === 'active-mech-btn' && Object.hasOwn(at, 'data-popover-ref')) {
      const ref = at['data-popover-ref'];
      if (!inStage(t) || !ref?.startsWith('mech:') || !articles.has(ref)) {
        bindingError(`scenario active mechanism ${ref} must bind to a mechanism in the stage`);
      }
    }
  }
  if (nodes.size < 2) canvasError('scenario canvas requires at least two distinct node groups');
  for (const owner of nodes) {
    if (!articles.has(owner)) bindingError(`scenario canvas node ${owner} missing an index article`);
  }
  for (const owner of articles.keys()) {
    if ((owner.startsWith('node:') && !nodes.has(owner)) || (owner.startsWith('edge:') && !edges.has(owner.slice(5)))) {
      bindingError(`orphan scenario index article ${owner}`);
    }
  }

  const readerMechanisms = new Map();
  for (const t of active.filter(t => t.isReaderStep)) {
    const stepId = t.readerStepId;
    if (!nonempty(stepId) || readerMechanisms.has(stepId) || t.inSourceArticle) {
      readerError(`invalid or duplicate scenario reader step ${stepId}`);
    } else {
      readerMechanisms.set(stepId, new Set());
    }
  }
  for (const a of inspect.anchors) {
    const at = a.attrs;
    const href = at.href ?? '';
    const marked = Object.keys(at).some(k => k.startsWith('data-source-')
      || ['data-path', 'data-start', 'data-end', 'data-revision', 'data-version', 'data-digest'].includes(k));
    const cite = hasClassToken(at, 'cite');
    const refLink = hasClassToken(at, 'ref-link');
    if (hasClassToken(at, 'reader-mech-link')) {
      const owner = href.startsWith('#') ? ownersByFragment.get(href.slice(1)) : null;
      const mechanisms = readerMechanisms.get(a.readerStepId);
      if (a.inert || !a.inExactSourceIndex || a.inSourceArticle || !a.inReaderStep
          || !mechanisms || marked || cite || refLink || !owner?.startsWith('mech:')) {
        readerError(`scenario reader mechanism link must resolve inside its indexed step to a mechanism article (${href})`);
      } else {
        mechanisms.add(owner.slice(5));
      }
    } else if (a.inExactSourceIndex) {
      const hrefs = articles.get(a.articleItemId);
      if (!a.inSourceArticle || !hrefs) {
        bindingError(`scenario index anchor outside a valid article (${href})`);
      } else if (!cite || !marked || refLink) {
        fail('interactive-diagram-cite-class', `${id}: scenario index article ${a.articleItemId} only allows marked a.cite anchors (${href})`);
      } else if (!a.inert && validLinks.has(href)) {
        // The file-wide href set proves source lines, while the exact anchor proves per-owner attribution.
        const source = sourceMap.get(at['data-source-id']);
        const evidence = inspect.evidence.find(e => e.href === href && e.sourceId === source?.id);
        if (evidence) {
          const expected = makeCitation(source, evidence.path, evidence.start, evidence.end, fileDir, base);
          const forbidden = source.kind === 'git' ? ['data-version', 'data-digest'] : ['data-revision'];
          if (Object.entries(expected.attrs).every(([key, value]) => at[key] === value)
              && !forbidden.some(key => Object.hasOwn(at, key)) && !Object.values(at).includes(null)
              && a.text === expected.label) hrefs.add(href);
        }
      }
    } else if (marked || cite || refLink || /^https?:/i.test(href.replace(/[\x00-\x1f]/g, '').trim())) {
      bindingError(`scenario citation or external navigation outside #diagram-source-index (${href})`);
    }
  }
  for (const [owner, hrefs] of articles) {
    if (!hrefs.size) bindingError(`scenario index article ${owner} has 0 valid verified a.cite citations`);
  }

  const scripts = inspect.tags.filter(t => t.name === 'script');
  const readJsonScript = (scriptId, reportError) => {
    const matches = scripts.filter(s => s.attrs.id === scriptId);
    const s = matches[0];
    if (matches.length !== 1 || idCounts.get(scriptId) !== 1 || s.inert || !s.inHtmlNamespace
        || s.attrs.type?.trim().toLowerCase() !== 'application/json' || Object.hasOwn(s.attrs, 'src')) {
      reportError(`requires exactly one non-executable <script id="${scriptId}" type="application/json">`);
      return {};
    }
    if (s.duplicateJsonKey) {
      reportError('JSON contains duplicate keys');
      return {};
    }
    try {
      const value = JSON.parse(s.scriptBody);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        reportError(`#${scriptId} JSON must be an object`);
        return {};
      }
      return { script: s, value };
    } catch {
      reportError(`invalid #${scriptId} JSON`);
      return {};
    }
  };

  const runtime = readJsonScript('scenario-runtime', runtimeError);
  const steps = runtime.value?.steps;
  if (!Array.isArray(steps) || steps.length < 2) {
    runtimeError('#scenario-runtime requires at least two steps');
  } else {
    const remainingSteps = new Set(readerMechanisms.keys());
    const stepIds = new Set();
    for (const step of steps) {
      const stepId = step?.id;
      if (!nonempty(stepId) || stepIds.has(stepId)) {
        runtimeError(`missing or duplicate runtime step id ${stepId}`);
        continue;
      }
      stepIds.add(stepId);
      remainingSteps.delete(stepId);
      const mids = step.mechanismIds;
      if (!Array.isArray(mids) || !mids.length || mids.some(m => !nonempty(m) || !articles.has(`mech:${m}`))) {
        runtimeError(`step ${stepId} must reference indexed mechanisms in mechanismIds`);
        continue;
      }
      const mechanismIds = new Set(mids);
      const fromReader = readerMechanisms.get(stepId);
      if (!fromReader || !sameSet(fromReader, mechanismIds)) {
        readerError(`reader step ${stepId} mechanism links differ from runtime mechanismIds`);
      }
      if (!Array.isArray(step.hops)) {
        runtimeError(`step ${stepId} is missing its hops array`);
        continue;
      }
      for (const hop of step.hops) {
        const edgeOwner = `edge:${hop?.edgeId}`;
        const expectedOwner = articles.has(edgeOwner) ? edgeOwner : `mech:${hop?.mechanismId}`;
        if (!edges.has(hop?.edgeId) || !mechanismIds.has(hop?.mechanismId) || hop?.ownerId !== expectedOwner) {
          runtimeError(`step ${stepId} hop ${hop?.id ?? '(missing id)'} must bind an existing edge, a mechanism in this step, and owner ${expectedOwner}`);
        }
      }
    }
    for (const stepId of remainingSteps) readerError(`reader step ${stepId} has no matching runtime step`);
  }

  const meta = readJsonScript('scenario-meta', metaError);
  let sanitizedMeta = meta.value;
  if (meta.value) {
    const { diagramKind, citationMode, expectedOwnerIds, expectedLinksByOwner } = meta.value;
    const owners = new Set(articles.keys());
    const linksObject = expectedLinksByOwner && typeof expectedLinksByOwner === 'object' && !Array.isArray(expectedLinksByOwner);
    if (diagramKind !== 'interactive-scenario' || citationMode !== 'v3-strict'
        || !Array.isArray(expectedOwnerIds) || expectedOwnerIds.length !== owners.size
        || !sameSet(new Set(expectedOwnerIds), owners) || !linksObject
        || !sameSet(new Set(Object.keys(expectedLinksByOwner)), owners)) {
      metaError('diagram kind, citation mode, and owner sets must match the strict scenario index');
    } else {
      const sanitizedLinks = new Map();
      for (const [owner, entries] of Object.entries(expectedLinksByOwner)) {
        if (!Array.isArray(entries) || !entries.length) {
          metaError(`expectedLinksByOwner[${owner}] must be a non-empty array`);
          sanitizedLinks.set(owner, entries);
          continue;
        }
        sanitizedLinks.set(owner, entries.map(entry => {
          if (entry?.kind !== 'cite' || !articles.get(owner).has(entry.href)) {
            metaError(`expectedLinksByOwner[${owner}] contains an unverified or non-cite URL`);
            return entry;
          }
          return { ...entry, href: '[verified-cite-href]' };
        }));
      }
      sanitizedMeta = { ...meta.value, expectedLinksByOwner: Object.fromEntries(sanitizedLinks) };
    }
  }
  for (const script of scripts) {
    const body = script === meta.script ? JSON.stringify(sanitizedMeta) : script.scriptBody;
    const foundLiteral = checkScriptUrls(body ?? '', script.attrs.id);
    if (!foundLiteral && script === runtime.script) checkScriptUrls(JSON.stringify(runtime.value), 'scenario-runtime (decoded)');
  }
}

function isRelativePackageRef(ref) {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || /^[A-Za-z]:/.test(trimmed)) return false;
  return true;
}

function resolveRelativeTarget(baseDir, ref, { allowFragment = true } = {}) {
  if (!isRelativePackageRef(ref)) return null;
  const trimmed = ref.trim();
  const hashIdx = trimmed.indexOf('#');
  if (!allowFragment && hashIdx !== -1 && trimmed.slice(hashIdx + 1).length > 0) return null;
  const name = trimmed.split('#')[0].split('?')[0];
  if (!name) return null;
  try {
    const decoded = decodeURIComponent(name);
    if (isAbsolute(decoded) || /^[A-Za-z]:/.test(decoded)) return null;
    return resolve(baseDir, decoded);
  } catch { return null; }
}

function stripCssComments(css) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < css.length) {
        const c = css[i];
        out += c;
        i += 1;
        if (c === '\\' && i < css.length) {
          out += css[i];
          i += 1;
        } else if (c === quote || c === '\n' || c === '\r' || c === '\f') {
          break;
        }
      }
    } else if (ch === '/' && css[i + 1] === '*') {
      i += 2;
      while (i < css.length && !(css[i] === '*' && css[i + 1] === '/')) i += 1;
      if (i < css.length) i += 2;
      out += ' ';
    } else if (
      (ch === 'u' || ch === 'U')
      && css.slice(i, i + 4).toLowerCase() === 'url('
      && !(i > 0 && /[A-Za-z0-9_\\-]|[^\x00-\x7F]/.test(css[i - 1]))
    ) {
      let j = i + 4;
      while (j < css.length && /[ \t\n\r\f]/.test(css[j])) j += 1;
      out += css.slice(i, j);
      i = j;
      if (i < css.length && css[i] !== '"' && css[i] !== "'") {
        while (i < css.length) {
          const c = css[i];
          out += c;
          i += 1;
          if (c === '\\' && i < css.length) {
            out += css[i];
            i += 1;
          } else if (c === ')') {
            break;
          }
        }
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function extractCssRefs(css) {
  const uncommented = stripCssComments(css);
  const out = [];
  const pat = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)|@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^;\s)'"]+))/gi;
  for (const m of uncommented.matchAll(pat)) {
    const val = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '').trim();
    if (val) out.push(val);
  }
  return out;
}

function checkNoBaseHref(parsedTags, label) {
  for (const t of parsedTags) {
    // Reject <base href> in BOTH JS-on and JS-off (<noscript>) trees; skip only script/style/template.
    if (t.name === 'base' && !t.inTemplateOrCode && Object.hasOwn(t.attrs, 'href')) {
      fail('unsupported-base', `${label}: <base href="${t.attrs.href ?? ''}">`);
    }
  }
}

function isInlineHtmlResourceRef(ref) {
  const trimmed = (ref ?? '').trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  return /^data:/i.test(trimmed);
}

function isInlineCssResourceRef(ref) {
  const trimmed = (ref ?? '').trim();
  if (!trimmed) return false;
  return trimmed.startsWith('#') || /^data:/i.test(trimmed);
}

function checkSelfContained(diagramHtml, parsedTags, diagramId, parsedStyles = null) {
  for (const t of parsedTags) {
    if (t.inTemplateOrCode) continue;
    const attrs = t.attrs ?? {};
    if (t.name === 'script' && Object.hasOwn(attrs, 'src') && !isInlineHtmlResourceRef(attrs.src)) {
      fail('interactive-diagram-not-self-contained', `${diagramId}: <script src="${attrs.src ?? ''}">`);
    }
    if (t.name === 'link' && Object.hasOwn(attrs, 'href') && !isInlineHtmlResourceRef(attrs.href)) {
      fail('interactive-diagram-not-self-contained', `${diagramId}: <link href="${attrs.href ?? ''}">`);
    }
    if (['img', 'source', 'iframe', 'embed', 'audio', 'video', 'track'].includes(t.name) && Object.hasOwn(attrs, 'src') && !isInlineHtmlResourceRef(attrs.src)) {
      fail('interactive-diagram-not-self-contained', `${diagramId}: <${t.name} src="${attrs.src ?? ''}">`);
    }
    if (t.name === 'object' && Object.hasOwn(attrs, 'data') && !isInlineHtmlResourceRef(attrs.data)) {
      fail('interactive-diagram-not-self-contained', `${diagramId}: <object data="${attrs.data ?? ''}">`);
    }
    for (const k of ['data-src', 'data-light', 'data-dark', 'poster']) {
      if (Object.hasOwn(attrs, k) && !isInlineHtmlResourceRef(attrs[k])) {
        fail('interactive-diagram-not-self-contained', `${diagramId}: <${t.name} ${k}="${attrs[k] ?? ''}">`);
      }
    }
    if (attrs.srcset !== undefined) {
      const parts = (attrs.srcset ?? '').split(',').map(p => p.trim().split(/\s+/)[0]).filter(Boolean);
      if (!parts.length || parts.some(u => !isInlineHtmlResourceRef(u))) {
        fail('interactive-diagram-not-self-contained', `${diagramId}: <${t.name} srcset="${attrs.srcset ?? ''}">`);
      }
    }
    if (attrs.style) {
      for (const ref of extractCssRefs(attrs.style)) {
        if (!isInlineCssResourceRef(ref)) fail('interactive-diagram-not-self-contained', `${diagramId}: style url(${ref})`);
      }
    }
  }
  const styleBlocks = Array.isArray(parsedStyles)
    ? parsedStyles
    : [...diagramHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map(m => m[1]);
  for (const cssText of styleBlocks) {
    for (const ref of extractCssRefs(cssText)) {
      if (!isInlineCssResourceRef(ref)) fail('interactive-diagram-not-self-contained', `${diagramId}: css ${ref}`);
    }
  }
}

if (cfg.contractVersion === 3 && interactiveList.length > 0 && html) {
  checkNoBaseHref(parsed, 'report');
}

const interactiveHtmlFilesToVisit = [];
for (const d of interactiveList) {
  if (allDiagramIds.has(d.id)) { fail('interactive-diagram-ambiguous', `duplicate id ${d.id}`); continue; }
  allDiagramIds.add(d.id);
  const htmlPath = resolve(base, d.html);
  if (!existsSync(htmlPath)) { fail('interactive-diagram-file', `${d.id}: missing ${d.html}`); continue; }
  let lst;
  try { lst = lstatSync(htmlPath); } catch (e) { fail('interactive-diagram-file', `${d.id}: ${e.message}`); continue; }
  if (lst.isSymbolicLink()) { fail('interactive-diagram-path', `${d.id}: symlink ${d.html}`); continue; }
  if (!lst.isFile()) { fail('interactive-diagram-file', `${d.id}: not a regular file ${d.html}`); continue; }
  let realReportDir, realHtmlPath, htmlKey;
  try {
    realReportDir = realpathSync(reportDir);
    realHtmlPath = realpathSync(htmlPath);
    if (!contained(realReportDir, realHtmlPath)) { fail('interactive-diagram-path', `${d.id}: outside report directory ${d.html}`); continue; }
    htmlKey = canonicalPath(htmlPath);
  } catch (e) { fail('interactive-diagram-path', `${d.id}: ${e.message}`); continue; }
  if (allAssetKeys.has(htmlKey)) { fail('interactive-diagram-ambiguous', `${d.id}: shared asset ${d.html}`); continue; }
  allAssetKeys.add(htmlKey);
  if (sha256(htmlPath) !== d.sha256) fail('interactive-diagram-identity', `${d.id}: sha256 mismatch`);

  // Report active-DOM paired embed + full-screen link inside same <figure>, excluding srcdoc and inert trees.
  const embedFigures = new Set();
  const linkFigures = new Set();
  let hasActiveEmbed = false;
  let hasActiveLink = false;
  for (const t of parsed) {
    if (t.inert) continue;
    if (t.name === 'iframe' && Object.hasOwn(t.attrs, 'src') && !Object.hasOwn(t.attrs, 'srcdoc')) {
      const target = resolveRelativeTarget(reportDir, t.attrs.src);
      if (target && existsSync(target)) {
        try {
          if (canonicalPath(target) === htmlKey) {
            hasActiveEmbed = true;
            if (t.figureIndex !== null && t.figureIndex !== undefined) embedFigures.add(t.figureIndex);
          }
        } catch {}
      }
    }
    if (t.name === 'a' && Object.hasOwn(t.attrs, 'href')) {
      // Standalone full-screen entry must NOT carry a non-empty #fragment (e.g. #diagram-source-index).
      const target = resolveRelativeTarget(reportDir, t.attrs.href, { allowFragment: false });
      if (target && existsSync(target)) {
        try {
          if (canonicalPath(target) === htmlKey) {
            hasActiveLink = true;
            if (t.figureIndex !== null && t.figureIndex !== undefined) linkFigures.add(t.figureIndex);
          }
        } catch {}
      }
    }
  }
  if (!hasActiveEmbed) fail('interactive-diagram-embed', `${d.id}: missing active <iframe src> (without srcdoc) to ${d.html}`);
  if (!hasActiveLink) fail('interactive-diagram-link', `${d.id}: missing active <a href> to ${d.html}`);
  if (hasActiveEmbed && hasActiveLink) {
    const sharedFigure = [...embedFigures].some(idx => linkFigures.has(idx));
    if (!sharedFigure) fail('interactive-diagram-embed', `${d.id}: <iframe src> and standalone <a href> must share an active <figure>`);
  }

  let diagramHtml = '';
  try { diagramHtml = readFileSync(htmlPath, 'utf8'); } catch (e) { fail('interactive-diagram-file', `${d.id}: ${e.message}`); continue; }
  let diagramInspect;
  try {
    diagramInspect = citationInspect(diagramHtml, cfg.sources, dirname(htmlPath), base);
  } catch (e) { fail('citation-tool', `${d.id}: ${e.message}`); continue; }
  for (const f of diagramInspect.failures) fail(f.category, `${d.id}: ${f.detail}`);
  checkNoBaseHref(diagramInspect.tags, d.id);
  checkSelfContained(diagramHtml, diagramInspect.tags, d.id, diagramInspect.styles);

  const diagramValidLinks = verifyFileCitations(htmlPath, dirname(htmlPath), diagramInspect.tags, diagramInspect.evidence, `${d.id}: `);

  // Bidirectional canvas item/node <-> #diagram-source-index binding + strict v3 citation check.
  const diagramKind = ['class', 'lifecycle', 'sequence', 'scenario'].includes(d.kind) ? d.kind : 'flow';
  const validCiteHrefsByItem = new Map();
  let exactIndexItemSet = null;

  const checkScriptUrls = (body, contextLabel = '') => {
    const hit = /\/blob\/[0-9a-f]{7,40}\//i.exec(body) ?? /(?:https?:\/\/|\/blob\/)[^"'`\s<>]*#L\d+/i.exec(body)
      ?? (diagramKind === 'scenario' ? /(?:^|[^\p{L}\p{N}_./%\\-])((?:(?:[\p{L}\p{N}_.@%+~()-]+[\\/])+[\p{L}\p{N}_.@%+~()-]+|[\p{L}\p{N}_@%+~()-]+(?:\.[\p{L}\p{N}_@%+~()-]+)+)#L\d+)/iu.exec(body) : null);
    if (hit) fail('interactive-diagram-script-source-url', `${d.id}${contextLabel ? ` (${contextLabel})` : ''}: hardcoded source URL literal in <script>: ${hit[0]}`);
    return Boolean(hit);
  };

  if (diagramKind === 'scenario') {
    checkScenario(d, diagramInspect, diagramValidLinks, dirname(htmlPath), checkScriptUrls);
    interactiveHtmlFilesToVisit.push(htmlPath);
    continue;
  }

  if (diagramKind === 'lifecycle' || diagramKind === 'sequence') {
    const expectedStageAttr = diagramKind === 'lifecycle' ? 'interactive-lifecycle' : 'interactive-sequence';
    const stageTags = diagramInspect.tags.filter(t => !t.inert && !t.isInertShell && !t.inSourceIndex && t.diagramKindAttr);
    let activeStageIdx = null;
    if (stageTags.length !== 1 || stageTags[0].diagramKindAttr !== expectedStageAttr) {
      fail('interactive-diagram-canvas', `${d.id}: ${diagramKind} diagram requires exactly 1 active data-diagram-kind="${expectedStageAttr}" stage (found ${stageTags.length}: ${stageTags.map(t => t.diagramKindAttr).join(', ') || 'none'})`);
    } else {
      activeStageIdx = stageTags[0].stageIndex;
      if (stageTags[0].attrs?.['data-citation-mode'] !== 'v3-strict') {
        fail('interactive-diagram-canvas', `${d.id}: ${diagramKind} stage must declare data-citation-mode="v3-strict"`);
      }
    }

    const exactIdxRoots = diagramInspect.tags.filter(t => !t.inert && !t.isInertShell && t.isExactSourceIndexRoot === true);
    if (exactIdxRoots.length !== 1 || exactIdxRoots[0].name !== 'details') {
      fail('interactive-diagram-node-binding', `${d.id}: ${diagramKind} diagram requires exactly 1 active <details id="diagram-source-index"> element (found ${exactIdxRoots.length}${exactIdxRoots.length ? `: ${exactIdxRoots.map(t => `<${t.name}>`).join(', ')}` : ''})`);
    }

    const indexEntryCounts = new Map();
    const indexArticleCertainty = new Map();
    for (const t of diagramInspect.tags) {
      if (t.inert || t.isInertShell || t.isSourceArticle !== true) continue;
      if (!t.articleItemId) {
        fail('interactive-diagram-node-binding', `${d.id}: #diagram-source-index <article> missing non-empty data-item-id`);
        continue;
      }
      indexEntryCounts.set(t.articleItemId, (indexEntryCounts.get(t.articleItemId) ?? 0) + 1);
      if (diagramKind === 'sequence' && t.articleItemId.startsWith('msg:')) {
        indexArticleCertainty.set(t.articleItemId, t.attrs?.['data-certainty'] ?? null);
      }
    }

    const canvasItemIds = new Set();
    const seenPanelItems = new Set();
    const canvasMetaByItem = new Map();
    for (const t of diagramInspect.tags) {
      if (t.inert || t.isInertShell || t.inSourceIndex || t.inExactSourceIndex) continue;
      const isTriggerCls = diagramKind === 'lifecycle'
        ? (hasClassToken(t.attrs, 'state-node') || hasClassToken(t.attrs, 'tr-trigger'))
        : (hasClassToken(t.attrs, 'part-node') || hasClassToken(t.attrs, 'msg-label-trigger') || hasClassToken(t.attrs, 'frag-tag-trigger'));
      const hasRawItemAttr = typeof t.attrs?.['data-item-id'] === 'string';
      if (!isTriggerCls && !hasRawItemAttr) continue;

      const rawId = typeof t.attrs?.['data-item-id'] === 'string' ? t.attrs['data-item-id'].trim() : '';
      if (!isTriggerCls) {
        fail('interactive-diagram-canvas', `${d.id}: non-trigger <${t.name}> cannot carry data-item-id="${rawId}"`);
        continue;
      }
      if (!rawId) {
        fail('interactive-diagram-canvas', `${d.id}: ${diagramKind} canvas trigger <${t.name}> missing non-empty data-item-id`);
        continue;
      }
      if (activeStageIdx === null || t.stageIndex !== activeStageIdx || !t.inSvg || t.svgIndex === null) {
        fail('interactive-diagram-canvas', `${d.id}: ${diagramKind} trigger ${rawId} must reside inside an <svg> panel within the single ${expectedStageAttr} stage`);
        continue;
      }
      const panelKey = `${t.svgIndex}\0${rawId}`;
      if (seenPanelItems.has(panelKey)) {
        fail('interactive-diagram-node-binding', `${d.id}: duplicate canvas trigger ${rawId} within <svg> panel #${t.svgIndex}`);
      }
      seenPanelItems.add(panelKey);
      canvasItemIds.add(rawId);

      if (diagramKind === 'lifecycle') {
        const isState = hasClassToken(t.attrs, 'state-node');
        const isTr = hasClassToken(t.attrs, 'tr-trigger');
        if (isState && isTr) {
          fail('interactive-diagram-canvas', `${d.id}: trigger ${rawId} cannot combine .state-node and .tr-trigger`);
          continue;
        }
        if (isState) {
          const role = (t.attrs?.['data-state-role'] ?? '').trim();
          if (!rawId.startsWith('state:') || !role) {
            fail('interactive-diagram-canvas', `${d.id}: .state-node ${rawId} requires state: prefix and non-empty data-state-role`);
          }
          const prev = canvasMetaByItem.get(rawId);
          if (!prev) canvasMetaByItem.set(rawId, { kind: 'state', role, allUnverified: false });
          else if (prev.kind !== 'state' || prev.role !== role) {
            fail('interactive-diagram-node-binding', `${d.id}: inconsistent .state-node metadata across views for ${rawId}`);
          }
        } else {
          const cert = (t.attrs?.['data-certainty'] ?? '').trim();
          const hasUnvCls = hasClassToken(t.attrs, 'edge-unverified');
          if (!rawId.startsWith('tr:') || !['verified', 'unverified'].includes(cert) || hasUnvCls !== (cert === 'unverified')) {
            fail('interactive-diagram-canvas', `${d.id}: .tr-trigger ${rawId} requires tr: prefix and consistent data-certainty + .edge-unverified pairing`);
          }
          const validUnv = cert === 'unverified' && hasUnvCls;
          const prev = canvasMetaByItem.get(rawId);
          if (!prev) canvasMetaByItem.set(rawId, { kind: 'tr', certainty: cert, allUnverified: validUnv });
          else if (prev.kind !== 'tr' || prev.certainty !== cert) {
            fail('interactive-diagram-node-binding', `${d.id}: inconsistent .tr-trigger certainty across views for ${rawId}`);
            prev.allUnverified = false;
          } else {
            prev.allUnverified = prev.allUnverified && validUnv;
          }
        }
      } else {
        const isPart = hasClassToken(t.attrs, 'part-node');
        const isMsg = hasClassToken(t.attrs, 'msg-label-trigger');
        const isFrag = hasClassToken(t.attrs, 'frag-tag-trigger');
        if ([isPart, isMsg, isFrag].filter(Boolean).length !== 1) {
          fail('interactive-diagram-canvas', `${d.id}: sequence trigger ${rawId} must have exactly one trigger role class`);
          continue;
        }
        if (isPart) {
          if (!rawId.startsWith('part:')) fail('interactive-diagram-canvas', `${d.id}: .part-node ${rawId} must use part: prefix`);
          const prev = canvasMetaByItem.get(rawId);
          if (!prev) canvasMetaByItem.set(rawId, { kind: 'part', allUnverified: false });
          else if (prev.kind !== 'part') fail('interactive-diagram-node-binding', `${d.id}: conflicting trigger kind for ${rawId}`);
        } else if (isFrag) {
          if (!rawId.startsWith('frag:')) fail('interactive-diagram-canvas', `${d.id}: .frag-tag-trigger ${rawId} must use frag: prefix`);
          const prev = canvasMetaByItem.get(rawId);
          if (!prev) canvasMetaByItem.set(rawId, { kind: 'frag', allUnverified: false });
          else if (prev.kind !== 'frag') fail('interactive-diagram-node-binding', `${d.id}: conflicting trigger kind for ${rawId}`);
        } else {
          const cert = (t.attrs?.['data-certainty'] ?? '').trim();
          const hasUnvCls = hasClassToken(t.attrs, 'is-unverified');
          if (!rawId.startsWith('msg:') || !['verified', 'unverified'].includes(cert) || hasUnvCls !== (cert === 'unverified')) {
            fail('interactive-diagram-canvas', `${d.id}: .msg-label-trigger ${rawId} requires msg: prefix and consistent data-certainty + .is-unverified pairing`);
          }
          const idxCert = indexArticleCertainty.get(rawId);
          if (idxCert !== cert) {
            fail('interactive-diagram-node-binding', `${d.id}: sequence #diagram-source-index <article data-item-id="${rawId}"> data-certainty (${idxCert ?? 'missing'}) mismatches canvas (${cert})`);
          }
          const validUnv = cert === 'unverified' && hasUnvCls && idxCert === 'unverified';
          const prev = canvasMetaByItem.get(rawId);
          if (!prev) canvasMetaByItem.set(rawId, { kind: 'msg', certainty: cert, allUnverified: validUnv });
          else if (prev.kind !== 'msg' || prev.certainty !== cert) {
            fail('interactive-diagram-node-binding', `${d.id}: inconsistent .msg-label-trigger certainty across views for ${rawId}`);
            prev.allUnverified = false;
          } else {
            prev.allUnverified = prev.allUnverified && validUnv;
          }
        }
      }
    }

    if (!canvasItemIds.size) fail('interactive-diagram-node-binding', `${d.id}: no active ${diagramKind} triggers with data-item-id`);
    for (const [iid, count] of indexEntryCounts.entries()) {
      if (count !== 1) fail('interactive-diagram-node-binding', `${d.id}: duplicate source-index <article> for ${iid}`);
      if (!canvasItemIds.has(iid)) fail('interactive-diagram-node-binding', `${d.id}: orphan source-index <article> ${iid}`);
    }
    for (const iid of canvasItemIds) {
      if (!indexEntryCounts.has(iid)) fail('interactive-diagram-node-binding', `${d.id}: canvas trigger ${iid} missing #diagram-source-index <article>`);
    }
    exactIndexItemSet = new Set(indexEntryCounts.keys());

    const validCitationsByItem = new Map();
    for (const a of diagramInspect.anchors ?? []) {
      if (a.inert) continue;
      const at = a.attrs ?? {};
      const marked = Object.keys(at).some(k => k.startsWith('data-source-') || ['data-path','data-start','data-end','data-revision','data-version','data-digest'].includes(k));
      const hasCiteClass = hasClassToken(at, 'cite');
      if (a.inSourceIndex || a.inExactSourceIndex) {
        if (!a.inExactSourceIndex || !a.inSourceArticle || !a.articleItemId || !canvasItemIds.has(a.articleItemId)) {
          fail('interactive-diagram-node-binding', `${d.id}: index anchor must reside inside an active #diagram-source-index <article data-item-id> bound to a canvas trigger (${at.href ?? a.text})`);
          continue;
        }
        if (!marked || !hasCiteClass) {
          fail('interactive-diagram-cite-class', `${d.id}: v3-strict ${diagramKind} index <article data-item-id="${a.articleItemId}"> forbids plain/unmarked anchors (${at.href ?? a.text})`);
          continue;
        }
        if (diagramValidLinks.has(at.href)) {
          validCitationsByItem.set(a.articleItemId, (validCitationsByItem.get(a.articleItemId) ?? 0) + 1);
          if (!validCiteHrefsByItem.has(a.articleItemId)) validCiteHrefsByItem.set(a.articleItemId, new Set());
          validCiteHrefsByItem.get(a.articleItemId).add(at.href);
        }
      } else if (marked) {
        fail('interactive-diagram-node-binding', `${d.id}: citation anchor outside #diagram-source-index (${at.href ?? a.text})`);
      }
    }

    for (const iid of canvasItemIds) {
      const meta = canvasMetaByItem.get(iid);
      const allowZeroCite = meta?.allUnverified === true;
      if (!allowZeroCite && (validCitationsByItem.get(iid) ?? 0) < 1) {
        fail('interactive-diagram-node-binding', `${d.id}: ${diagramKind} trigger ${iid} has 0 valid verified a.cite citations`);
      }
    }
  } else {
    const forbiddenStageKind = diagramKind === 'class'
      ? new Set(['interactive-lifecycle', 'interactive-sequence', 'interactive-scenario'])
      : new Set(['interactive-class', 'interactive-lifecycle', 'interactive-sequence', 'interactive-scenario']);
    for (const t of diagramInspect.tags) {
      if (!t.inert && !t.isInertShell && !t.inSourceIndex && t.diagramKindAttr && forbiddenStageKind.has(t.diagramKindAttr)) {
        fail('interactive-diagram-canvas', `${d.id}: ${diagramKind} diagram cannot declare data-diagram-kind="${t.diagramKindAttr}"`);
      }
    }

    let activeClassStageIdx = null;
    if (diagramKind === 'class') {
      const classStages = diagramInspect.tags.filter(t => t.isClassStage === true);
      if (classStages.length !== 1) {
        fail('interactive-diagram-canvas', `${d.id}: interactive-class diagram requires exactly 1 active data-diagram-kind="interactive-class" stage (found ${classStages.length})`);
      } else {
        activeClassStageIdx = classStages[0].classStageIndex;
        const hasStageRelSvg = diagramInspect.tags.some(
          t => !t.inert && !t.inSourceIndex && t.name === 'svg' && t.classStageIndex === activeClassStageIdx
            && hasClassToken(t.attrs, 'rel-layer'),
        );
        if (!hasStageRelSvg) {
          fail('interactive-diagram-canvas', `${d.id}: interactive-class stage must contain an active <svg class="rel-layer"> relationship layer`);
        }
      }
    }

    const canvasNodeIds = new Set();
    const canvasNodeCounts = new Map();
    const indexEntryCounts = new Map();
    for (const t of diagramInspect.tags) {
      if (t.inert || t.isInertShell) continue;
      const rawId = t.attrs?.['data-node-id'];
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      const nid = rawId.trim();
      if (t.inSourceIndex) indexEntryCounts.set(nid, (indexEntryCounts.get(nid) ?? 0) + 1);
      else {
        canvasNodeIds.add(nid);
        canvasNodeCounts.set(nid, (canvasNodeCounts.get(nid) ?? 0) + 1);
        if (diagramKind === 'class') {
          const isEntityCard = hasClassToken(t.attrs, 'entity-card') && typeof t.attrs?.['data-entity-id'] === 'string' && t.attrs['data-entity-id'].trim().length > 0;
          const isMemberRow = hasClassToken(t.attrs, 'member-row') && t.inClassCard === true;
          if (activeClassStageIdx === null || t.classStageIndex !== activeClassStageIdx || (!isEntityCard && !isMemberRow)) {
            fail('interactive-diagram-canvas', `${d.id}: active class node ${nid} must be an .entity-card or nested .member-row inside the single interactive-class stage`);
          }
        } else if (!t.inSvg) {
          fail('interactive-diagram-canvas', `${d.id}: active canvas node ${nid} must reside inside an <svg> architecture canvas`);
        }
      }
    }
    if (diagramKind === 'class') {
      for (const [nid, count] of canvasNodeCounts.entries()) {
        if (count !== 1) fail('interactive-diagram-node-binding', `${d.id}: duplicate active class canvas node ${nid} (${count} times)`);
      }
    }
    if (!canvasNodeIds.size) fail('interactive-diagram-node-binding', `${d.id}: no active canvas nodes with data-node-id`);
    for (const [nid, count] of indexEntryCounts.entries()) {
      if (count !== 1) fail('interactive-diagram-node-binding', `${d.id}: duplicate source-index entry for ${nid}`);
      if (!canvasNodeIds.has(nid)) fail('interactive-diagram-node-binding', `${d.id}: orphan source-index entry ${nid}`);
    }
    for (const nid of canvasNodeIds) {
      if (!indexEntryCounts.has(nid)) fail('interactive-diagram-node-binding', `${d.id}: canvas node ${nid} missing source-index entry`);
    }

    const validCitationsByNode = new Map();
    for (const a of diagramInspect.anchors ?? []) {
      const at = a.attrs ?? {};
      const marked = Object.keys(at).some(k => k.startsWith('data-source-') || ['data-path','data-start','data-end','data-revision','data-version','data-digest'].includes(k));
      if (!marked) continue;
      const hasCiteClass = hasClassToken(at, 'cite');
      if (!hasCiteClass) fail('interactive-diagram-cite-class', `${d.id}: citation anchor missing class="cite" (${at.href ?? a.text})`);
      if (a.inert || !a.inSourceIndex || !a.nodeId || !canvasNodeIds.has(a.nodeId)) {
        fail('interactive-diagram-node-binding', `${d.id}: citation anchor not bound to an active canvas node entry (${at.href ?? a.text})`);
        continue;
      }
      if (hasCiteClass && diagramValidLinks.has(at.href)) {
        validCitationsByNode.set(a.nodeId, (validCitationsByNode.get(a.nodeId) ?? 0) + 1);
      }
    }
    for (const nid of canvasNodeIds) {
      if ((validCitationsByNode.get(nid) ?? 0) < 1) {
        fail('interactive-diagram-node-binding', `${d.id}: canvas node ${nid} has 0 valid verified a.cite citations`);
      }
    }
  }

  // Literal-URL regression guardrail inside <script> blocks (narrow exception ONLY for unique sequence-meta expectedLinks).
  const scriptMatches = [...diagramHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map(m => ({
    attrs: parseTagAttrs(m[1]),
    body: m[2],
  }));
  const seqMetaScripts = scriptMatches.filter(s => s.attrs.id === 'sequence-meta' && (s.attrs.type ?? '').toLowerCase() === 'application/json');
  const sanitizeExpectedLinksMap = (linksMap, scopeLabel) => {
    if (!linksMap || typeof linksMap !== 'object' || Array.isArray(linksMap)) {
      fail('interactive-diagram-script-source-url', `${d.id}: #sequence-meta ${scopeLabel}.expectedLinks must be an object`);
      return linksMap;
    }
    const sanitized = {};
    for (const [itemId, entries] of Object.entries(linksMap)) {
      if (!exactIndexItemSet?.has(itemId) || !Array.isArray(entries)) {
        fail('interactive-diagram-script-source-url', `${d.id}: #sequence-meta ${scopeLabel}.expectedLinks references invalid or non-index item ${itemId}`);
        sanitized[itemId] = entries;
        continue;
      }
      const allowedHrefs = validCiteHrefsByItem.get(itemId);
      sanitized[itemId] = entries.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.kind !== 'cite' || typeof entry.href !== 'string' || !allowedHrefs?.has(entry.href)) {
          fail('interactive-diagram-script-source-url', `${d.id}: #sequence-meta ${scopeLabel}.expectedLinks[${itemId}] contains unverified or non-cite URL`);
          return entry;
        }
        return { ...entry, href: '[verified-cite-href]' };
      });
    }
    return sanitized;
  };
  for (const s of scriptMatches) {
    const isUniqueSeqMeta = diagramKind === 'sequence'
      && s.attrs.id === 'sequence-meta'
      && (s.attrs.type ?? '').toLowerCase() === 'application/json'
      && seqMetaScripts.length === 1;
    if (!isUniqueSeqMeta) {
      checkScriptUrls(s.body);
      continue;
    }
    let meta;
    try { meta = JSON.parse(s.body); } catch (e) {
      fail('interactive-diagram-script-source-url', `${d.id}: invalid #sequence-meta JSON (${e.message})`);
      continue;
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      fail('interactive-diagram-script-source-url', `${d.id}: #sequence-meta JSON must be an object`);
      continue;
    }
    const sanitizedMeta = { ...meta };
    if (Object.hasOwn(meta, 'expectedLinks')) {
      sanitizedMeta.expectedLinks = sanitizeExpectedLinksMap(meta.expectedLinks, 'global');
    }
    if (Array.isArray(meta.panels)) {
      sanitizedMeta.panels = meta.panels.map((p, idx) => {
        if (p && typeof p === 'object' && Object.hasOwn(p, 'expectedLinks')) {
          return { ...p, expectedLinks: sanitizeExpectedLinksMap(p.expectedLinks, `panels[${idx}]`) };
        }
        return p;
      });
    }
    checkScriptUrls(JSON.stringify(sanitizedMeta), '#sequence-meta');
  }

  interactiveHtmlFilesToVisit.push(htmlPath);
}

// Follow local HTML/CSS dependencies; source links are checked separately above.
const seen = new Set();
function visit(file) {
  let fileKey = file;
  try { if (existsSync(file)) fileKey = canonicalPath(file); } catch {}
  if (seen.has(fileKey)) return; seen.add(fileKey);
  if (!existsSync(file) || !statSync(file).isFile()) { fail('asset-missing', file); return; }
  if (!['.html', '.htm', '.css'].includes(extname(file).toLowerCase())) return;
  const data = readFileSync(file, 'utf8'); let refs = [];
  // Keep legacy v2 CSS regex untouched; v3 uses comment-stripping & quoted-URL extractor.
  const cssRefs = cfg.contractVersion === 3
    ? css => extractCssRefs(css).map(ref => ({ref,externalAllowed:false}))
    : css => [...css.matchAll(/url\(\s*['"]?([^)'"\s]+)['"]?\s*\)|@import\s+['"]([^'"]+)['"]/gi)].map(m => ({ref:m[1] ?? m[2],externalAllowed:false}));
  const validForFile = validatedSourceLinksByFile.get(fileKey);
  const isReportFile = file === report;
  if (/\.css$/i.test(file)) refs = cssRefs(data);
  else {
    const v3File = cfg.contractVersion === 3 ? parseV3HtmlFile(file) : null;
    const ts = v3File ? v3File.tags.filter(t => !t.inTemplateOrCode) : tags(data);
    refs=ts.flatMap(t => ['src','data-src','data-light','data-dark','href'].flatMap(k => {
      if (cfg.contractVersion === 3 && t.name === 'base' && k === 'href') return [];
      const ref = t.attrs[k];
      const evidenceLink = t.name === 'a' && k === 'href' && Boolean(validForFile?.has(ref));
      return ref && !evidenceLink ? [{ref,externalAllowed:t.name==='a' && k==='href'}] : [];
    }).concat(cssRefs(t.attrs.style ?? '')));
    for (const t of ts) {
      if (t.name === 'object' && t.attrs.data) refs.push({ref:t.attrs.data,externalAllowed:false});
      if (t.attrs.srcset !== undefined) {
        // Support unambiguous URL candidates with one optional width/density descriptor.
        // Complex data URLs and unsupported syntax are rejected instead of silently skipped.
        if (!t.attrs.srcset.trim() || /data:/i.test(t.attrs.srcset)) { fail('asset-srcset',`${file}: unsupported or empty srcset`); continue; }
        for (const part of t.attrs.srcset.split(',')) {
          const fields = part.trim().split(/\s+/);
          if (!part.trim() || fields.length > 2 || (fields[1] && !/^(?:[1-9]\d*w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(fields[1]))) { fail('asset-srcset',`${file}: invalid srcset candidate`); continue; }
          refs.push({ref:fields[0],externalAllowed:false});
        }
      }
    }
    if (v3File) {
      for (const cssText of v3File.styles) refs.push(...cssRefs(cssText));
    } else {
      for (const m of data.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) refs.push(...cssRefs(m[1]));
    }
  }
  if (isReportFile && !reportBase.ok) return;
  const resolveDir = isReportFile ? reportBase.baseDir : dirname(file);
  for (const {ref,externalAllowed} of refs) {
    if (/^(?:#|data:|mailto:|javascript:)/i.test(ref)) continue;
    if (/^https?:/i.test(ref)) { if (!externalAllowed) fail('external-asset',ref); continue; }
    const [beforeHash, frag] = ref.split('#');
    const pathOnly = beforeHash.split('?')[0];
    if (!pathOnly) {
      if (cfg.contractVersion === 3) {
        const docTarget = isReportFile ? reportBase.baseDocument : file;
        if (!existsSync(docTarget) || !statSync(docTarget).isFile()) {
          fail('asset-missing', ref);
        } else if (frag) {
          if (!/\.html?$/i.test(docTarget)) fail('anchor-target-unsupported', docTarget);
          else if (!hasFragmentId(getHtmlFragmentTargetIds(docTarget), frag, true)) fail('anchor-missing', ref);
        }
      }
      continue;
    }
    let target; try { target = resolve(resolveDir, decodeURIComponent(pathOnly)); } catch { fail('asset-path', ref); continue; }
    if (!contained(reportDir, target)) { fail('asset-path', ref); continue; }
    if (!existsSync(target)) { fail('asset-missing', ref); continue; }
    try { if (!contained(realpathSync(reportDir), realpathSync(target))) { fail('asset-path', ref); continue; } } catch { fail('asset-path', ref); continue; }
    if (frag && /\.html?$/i.test(target) && !hasFragmentId(getHtmlFragmentTargetIds(target), frag, cfg.contractVersion === 3)) {
      fail('anchor-missing', ref);
    }
    visit(target);
  }
}
if (html) {
  visit(report);
  if (cfg.contractVersion === 3 && reportBase.ok && reportBase.baseDocument !== report && existsSync(reportBase.baseDocument) && statSync(reportBase.baseDocument).isFile()) {
    visit(reportBase.baseDocument);
  }
}
for (const htmlPath of interactiveHtmlFilesToVisit) visit(htmlPath);
// Diagram contract: explicit paths, fixed repository, native receipts and screenshots.
const collections = { class:'types', architecture:'components', lifecycle:'states', sequence:'participants', dataflow:'nodes', workflow:'nodes', erd:'entities', tree:'nodes' };
function load(path, kind, id) {
  try { return JSON.parse(readFileSync(resolve(base, path), 'utf8')); } catch(e) { fail(`${kind}-missing`, `${id}: ${e.message}`); return null; }
}
const hrefs = new Set(links.map(x => x.attrs.href));
const allRefs = new Set(parsed.flatMap(t => [t.attrs.href,t.attrs.src,t.attrs['data-src'],t.attrs['data-light'],t.attrs['data-dark']].filter(Boolean)));
function reportRef(path) { return relative(reportDir, resolve(base,path)).split('\\').join('/'); }
const allowEmptyDiagrams = cfg.contractVersion === 3 && cfg.allowNoDiagrams === true;
if (!allowEmptyDiagrams && cfg.diagrams.length + interactiveList.length === 0) fail('diagram-missing','no diagrams declared');
for (const d of cfg.diagrams) {
  if (cfg.contractVersion === 3) {
    if (d.id) {
      if (allDiagramIds.has(d.id)) fail('interactive-diagram-ambiguous', `duplicate id ${d.id}`);
      allDiagramIds.add(d.id);
    }
    if (d.html && existsSync(resolve(base, d.html))) {
      try {
        const k = canonicalPath(resolve(base, d.html));
        if (allAssetKeys.has(k)) fail('interactive-diagram-ambiguous', `shared asset ${d.html}`);
        allAssetKeys.add(k);
      } catch {}
    }
  }
  if (!d.id || !d.spec || !d.html || !d.delivery || !d.finalize || !d.browser || !d.visual || !d.sourceId || !d.previews?.light || !d.previews?.dark) { fail('diagram-config', d.id ?? 'unknown'); continue; }
  for (const p of [d.spec,d.html]) if (!hrefs.has(reportRef(p))) fail('diagram-link', `${d.id}: ${p}`);
  for (const theme of ['light','dark']) if (!allRefs.has(reportRef(d.previews[theme]))) fail('preview-missing', `${d.id}: ${theme}`);
  const spec = load(d.spec,'spec',d.id), del = load(d.delivery,'delivery',d.id), fin = load(d.finalize,'finalize',d.id), bc = load(d.browser,'browser',d.id), vc = load(d.visual,'visual',d.id);
  if (!spec || !del || !fin || !bc || !vc || !existsSync(resolve(base,d.html))) { fail('diagram-file',d.id); continue; }
  const src = sourceMap.get(d.sourceId), key = collections[spec.diagram_type];
  if (src?.kind === 'archive') fail('diagram-archive-native-unsupported',`${d.id}: native provenance support not verified`);
  if (!key) fail('diagram-type',`${d.id}: ${spec.diagram_type}`);
  if (spec.meta?.quality_profile !== (d.quality ?? 'showcase')) fail('diagram-quality',d.id);
  if (!src || (src.kind === 'git' && (spec.meta?.repository?.url !== src.origin || spec.meta?.repository?.revision !== src.revision)) || (src.kind === 'archive' && (spec.meta?.archive?.version !== src.version || spec.meta?.archive?.sha256 !== src.sha256)) || !['git','archive'].includes(src.kind)) fail('diagram-source-identity',d.id);
  if (key && (!Array.isArray(spec[key]) || !spec[key].length)) fail('diagram-elements',d.id);
  if (key && ['git','archive'].includes(src?.kind)) for (const element of spec[key] ?? []) {
    if (!Array.isArray(element.sources) || !element.sources.length) { fail('diagram-evidence',d.id); continue; }
    for (const ref of element.sources) {
      const data = readSource(src,ref.path); if (data === null) continue;
      const a = ref.line, b = ref.end_line ?? a, total = data.length ? data.split('\n').length - (data.endsWith('\n') ? 1 : 0) : 0;
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > total) fail('diagram-source-range',`${d.id}: ${ref.path} ${a}-${b}`);
    }
  }
  const specHash = sha256(resolve(base,d.spec)), htmlHash = sha256(resolve(base,d.html));
  // Additional cross-repository evidence is external to the native spec.
  // Archify still validates only meta.repository and its native sources.
  if (d.supplement) {
    let extra;
    try {
      const file=resolve(base,d.supplement.path);
      if (sha256(file)!==d.supplement.sha256) throw new Error('supplement hash mismatch');
      extra=JSON.parse(readFileSync(file,'utf8'));
    } catch(e) { fail('supplement-identity',`${d.id}: ${e.message}`); }
    if (extra) {
      if (extra.specSha256!==specHash || extra.diagramId!==d.id || !Array.isArray(extra.entries) || !extra.entries.length) fail('supplement-identity',d.id);
      else {
        const elements=spec[key] ?? [], ids=elements.map(e=>e.id), seen=new Set(), used=new Set(), observedBindings=new Set();
        const declared=d.supplement.bindings.map(x=>JSON.stringify([x.elementId,x.sourceId]));
        if (new Set(declared).size!==declared.length) fail('supplement-ambiguous',`${d.id}: duplicate binding`);
        if (new Set(ids).size!==ids.length || ids.some(x=>!x)) fail('supplement-element',`${d.id}: ambiguous native element IDs`);
        for (const ref of extra.entries) {
          const source=sourceMap.get(ref.sourceId), elementCount=ids.filter(id=>id===ref.elementId).length;
          const identity=JSON.stringify([ref.elementId,ref.sourceId,ref.path,ref.line,ref.end_line ?? ref.line]);
          if (seen.has(identity)) { fail('supplement-ambiguous',identity); continue; } seen.add(identity);
          if (elementCount!==1) { fail('supplement-element',String(ref.elementId)); continue; }
          if (!source || source.kind!=='git') { fail('supplement-source',String(ref.sourceId)); continue; }
          if (ref.revision!==source.revision) { fail('supplement-revision',String(ref.sourceId)); continue; }
          const binding=JSON.stringify([ref.elementId,ref.sourceId]);
          if (!declared.includes(binding)) { fail('supplement-binding',binding); continue; }
          observedBindings.add(binding);
          used.add(ref.sourceId);
          const content=readSource(source,ref.path); if (content===null) continue;
          const end=ref.end_line ?? ref.line, count=content.length ? content.split('\n').length-(content.endsWith('\n')?1:0) : 0;
          if (!Number.isInteger(ref.line) || !Number.isInteger(end) || ref.line<1 || end<ref.line || end>count) fail('supplement-range',`${ref.sourceId}:${ref.path}`);
        }
        for (const binding of declared) if (!observedBindings.has(binding)) fail('supplement-binding',`${d.id}: missing ${binding}`);
        if (!used.has(d.sourceId) || used.size<2) fail('supplement-coverage',`${d.id}: primary and another source required`);
      }
    }
  }
  for (const [name, r] of [['delivery',del],['finalize',fin]]) {
    if (!['pass','current'].includes(r.status) || r.specification?.sha256 !== specHash || r.artifact?.sha256 !== htmlHash) fail('diagram-identity',`${d.id}: ${name}`);
  }
  for (const name of ['validate','deliver','check','browser-check']) if (fin.stages?.[name]?.status !== 'pass' || fin.stages?.[name]?.exitCode !== 0 || fin.stages?.[name]?.ok === false || fin.stages?.[name]?.receipt?.ok === false) fail('finalize-stage',`${d.id}: ${name}`);
  for (const [name,r] of [['browser',bc],['visual',vc]]) if (r.status !== 'pass' || r.provenance !== 'current' || r.artifact?.sha256 !== htmlHash || !del.receiptId || r.deliveryReceiptId !== del.receiptId) fail('receipt-identity',`${d.id}: ${name}`);
  const required = new Set(['1440x900:light','1440x900:dark','2048x1320:light','2048x1320:dark']), seenShots = new Set();
  for (const shot of vc.captures?.screenshots ?? []) {
    const combo = `${shot.width}x${shot.height}:${shot.theme}`; if (seenShots.has(combo)) fail('capture-duplicate',`${d.id}: ${combo}`); seenShots.add(combo);
    if (!sourcePath(shot.file)) { fail('capture-path',`${d.id}: ${shot.file}`); continue; }
    const file = resolve(dirname(resolve(base,d.visual)),shot.file), side = vc.sidecars?.files?.find(f => f.file === shot.file);
    if (!existsSync(file)) { fail('capture-file-missing',`${d.id}: ${shot.file}`); continue; }
    if (!side?.sha256 || sha256(file) !== side.sha256) { fail('capture-hash',`${d.id}: ${shot.file}`); continue; }
    try { if (!contained(realpathSync(dirname(resolve(base,d.visual))),realpathSync(file))) { fail('capture-path',`${d.id}: ${shot.file}`); continue; } } catch { fail('capture-path',`${d.id}: ${shot.file}`); continue; }
    const b = readFileSync(file); if (b.length < 24 || !b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) || b.readUInt32BE(12) !== 0x49484452 || b.readUInt32BE(16) !== shot.width || b.readUInt32BE(20) !== shot.height) fail('capture-size',`${d.id}: ${shot.file}`);
  }
  for (const combination of required) if (!seenShots.has(combination)) fail('capture-missing',`${d.id}: ${combination}`);
  for (const theme of ['light','dark']) {
    const preview = resolve(base,d.previews[theme]);
    const allowed = (vc.captures?.screenshots ?? []).filter(s => s.theme === theme).map(s => vc.sidecars?.files?.find(f => f.file === s.file)?.sha256).filter(Boolean);
    if (!existsSync(preview) || !allowed.includes(sha256(preview))) fail('preview-identity',`${d.id}: ${theme}`);
  }
}
if (!cfg.skillIdentity.name || !cfg.skillIdentity.root || !/^[a-f0-9]{64}$/.test(cfg.skillIdentity.packageSha256 ?? '') || !Array.isArray(cfg.skillIdentity.files) || !cfg.skillIdentity.files.length) fail('skill-identity','missing skill file identities');
else for (const f of cfg.skillIdentity.files) if (!f.path || !/^[a-f0-9]{64}$/.test(f.sha256 ?? '') || !existsSync(resolve(base,f.path)) || sha256(resolve(base,f.path)) !== f.sha256) fail('skill-identity',f.path ?? 'missing path');
if (cfg.skillIdentity.root && cfg.skillIdentity.packageSha256) {
  const root = resolve(base,cfg.skillIdentity.root), items = [];
  function walk(dir) { for (const ent of readdirSync(dir,{withFileTypes:true})) { const path=resolve(dir,ent.name); if (ent.isSymbolicLink()) { fail('skill-identity',`symlink ${path}`); continue; } if (ent.isDirectory()) walk(path); else if (ent.isFile()) items.push(`${relative(root,path).split('\\').join('/')}\0${sha256(path)}\n`); } }
  try { walk(root); items.sort(); const hash=createHash('sha256').update(items.join('')).digest('hex'); if(hash!==cfg.skillIdentity.packageSha256) fail('skill-identity','package digest mismatch'); } catch(e) { fail('skill-identity',e.message); }
}
for (const f of cfg.workspaceMaterials) {
  if (!f.path || !/^[a-f0-9]{64}$/.test(f.sha256 ?? '')) { fail('workspace-identity', `${f.path ?? 'missing path'}: invalid path or sha256 format`); continue; }
  const target = resolve(base, f.path);
  if (!existsSync(target)) { fail('workspace-identity', `${f.path}: file missing`); continue; }
  let actual;
  try {
    if (!statSync(target).isFile()) { fail('workspace-identity', `${f.path}: not a regular file`); continue; }
    actual = sha256(target);
  } catch (e) {
    fail('workspace-identity', `${f.path}: unreadable (${e.code ?? e.message})`);
    continue;
  }
  if (actual !== f.sha256) fail('workspace-identity', `${f.path}: sha256 mismatch (expected ${f.sha256}, actual ${actual}; rebuild check.json after editing workspaceMaterials)`);
}
const includeInteractiveIdentity = cfg.contractVersion === 3 && (cfg.interactiveDiagrams !== undefined || cfg.expectedIdentity?.interactiveDiagrams !== undefined);
const interactiveIdentity = interactiveList.map(d => {
  const htmlDigest = d.html && existsSync(resolve(base, d.html)) ? sha256(resolve(base, d.html)) : null;
  return ['lifecycle', 'sequence', 'scenario'].includes(d.kind)
    ? { id: d.id, html: htmlDigest, kind: d.kind }
    : { id: d.id, html: htmlDigest };
});
const identity={reportSha256:html ? sha256(report) : null, checkerSha256:sha256(new URL(import.meta.url)), skillPackageSha256:cfg.skillIdentity.packageSha256, sources:cfg.sources.map(s=>({id:s.id,kind:s.kind,revision:s.revision,version:s.version,sha256:s.sha256})), diagrams:cfg.diagrams.map(d=>({id:d.id,files:Object.fromEntries(['spec','html','delivery','finalize','browser','visual'].map(k=>[k,d[k] && existsSync(resolve(base,d[k])) ? sha256(resolve(base,d[k])) : null])),...(d.supplement ? {supplement:{sha256:d.supplement.sha256,bindings:d.supplement.bindings}} : {})})), ...(includeInteractiveIdentity ? {interactiveDiagrams: interactiveIdentity} : {})};
if (cfg.expectedIdentity) {
  for (const key of ['reportSha256','checkerSha256','skillPackageSha256','sources','diagrams']) if (JSON.stringify(cfg.expectedIdentity[key]) !== JSON.stringify(identity[key])) fail('incremental-identity',key);
  if (cfg.contractVersion === 3 && (interactiveList.length > 0 || cfg.expectedIdentity.interactiveDiagrams !== undefined)) {
    if (JSON.stringify(cfg.expectedIdentity.interactiveDiagrams) !== JSON.stringify(interactiveIdentity)) fail('incremental-identity', 'interactiveDiagrams');
  }
}
console.log(JSON.stringify({contractVersion:cfg.contractVersion, status:failures.length ? 'FAIL' : 'PASS', scope:'automated checks only', limitations:['v3 citation detection cannot exhaust natural-language implications, prove CSS visibility, or establish semantic entailment','Interactive diagram declarative self-containment and <script> literal URL scans are regression guardrails; runtime zero-resource isolation, popover href/location parity, iframe sizing, theme sync, keyboard/WCAG 1.4.13 behavior and no-JS readability require headless browser verification','Native diagram provenance covers its declared primary repository only; supplemental repository identities and ranges are checked externally, not by the native tool','Supplemental bindings and source lines do not prove semantic entailment','Archive-backed diagram metadata may not be supported by the native diagram tool','Native tool receipt validity and semantics require independent verification','Legacy negative suite is not executed by this contract','Manual visual and source semantic review is required'], failures, identity, configSha256:sha256(process.argv[2]), skillIdentity:cfg.skillIdentity}, null, 2));
process.exit(failures.length ? 1 : 0);
