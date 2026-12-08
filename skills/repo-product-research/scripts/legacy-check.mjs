#!/usr/bin/env node
/**
 * check-report.mjs — 调研报告的链接、源码引用、Archify 回执与截图验收（fail closed）。
 *
 * 用法：node check-report.mjs <config.json>
 * config（路径相对仓库根，即运行时 cwd）：
 *   {
 *     "report":     "docs/research/<project>-platform-research.html",
 *     "diagramDir": "docs/research/<project>/diagrams",   // <id>.json + <id>.html + <id>.delivery.json
 *     "receiptDir": ".tmp/<task>/receipts-rN",             // <id>.finalize.json + <id>.browser-check.json
 *     "visualDir":  ".tmp/<task>/visual-rN",               // <id>/<id>.visual-check.json + PNG
 *     "upstream":   "opensource/<name>",
 *     "sha":        "<40 位 SHA>",
 *     "origin":     "https://github.com/<owner>/<repo>.git",
 *     "repoWeb":    "https://github.com/<owner>/<repo>",
 *     "quality":    "showcase"                              // 可选，图源 meta.quality_profile
 *   }
 * 图清单从 diagramDir 自动发现（同时有 .json 和 .html 的 id）。
 *
 * 正向：报告直达每图 HTML / JSON；页内锚点与 other.html#fragment 存在；源码链接为
 * 固定 SHA + 行号且在本地源文件范围内；图源 meta.repository 与 sources 行号；
 * finalize 四阶段 pass 且 exitCode=0、哈希等于当前文件；delivery、browser-check、
 * visual-check 哈希与 provenance 当前，且后两者指向当前 delivery；截图覆盖
 * 1440×900 / 2048×1320 × light / dark，PNG 实际尺寸与回执一致。
 * 负向：内存中篡改一份副本，每个用例都必须被拦截，否则非零退出。
 */
import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { dirname, resolve, join, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { normalizeLegacy } from './legacy-convert.mjs';

const configPath = process.argv[2];
if (!configPath) { console.error("usage: node check-report.mjs <config.json>"); process.exit(2); }
const cfg = normalizeLegacy(JSON.parse(readFileSync(configPath, "utf8")));
for (const k of ["report", "diagramDir", "receiptDir", "visualDir", "upstream", "sha", "origin", "repoWeb"]) {
  if (!cfg[k]) { console.error(`config missing ${k}`); process.exit(2); }
}
if (!/^[0-9a-f]{40}$/.test(cfg.sha)) { console.error("config.sha must be a full 40-char SHA"); process.exit(2); }

const ROOT = resolve(process.cwd());
const REPORT = resolve(ROOT, cfg.report);
const REPORT_DIR = dirname(REPORT);
const DIAGRAM_DIR = resolve(ROOT, cfg.diagramDir);
const RECEIPT_DIR = resolve(ROOT, cfg.receiptDir);
const VISUAL_ROOT = resolve(ROOT, cfg.visualDir);
const UPSTREAM = resolve(ROOT, cfg.upstream);
const { sha: SHA, origin: ORIGIN } = cfg;
const REPO_WEB = cfg.repoWeb.replace(/\/$/, "");
const QUALITY = cfg.quality ?? "showcase";
const REPOS = cfg.repositories.map(r => ({...r, root: resolve(ROOT, r.upstream)}));
const inside = (root, path) => {const rel=relative(root,path); return rel!=="" && !isAbsolute(rel) && rel!==".." && !rel.startsWith("..\\") && !rel.startsWith("../");};
const safeSource = (root,p) => !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes("..") && inside(root,resolve(root,p));

const REQUIRED_STAGES = ["validate", "deliver", "check", "browser-check"];
const REQUIRED_CAPTURES = ["1440x900:light", "1440x900:dark", "2048x1320:light", "2048x1320:dark"];
/** PNG 实际像素尺寸（IHDR）。 */
const pngSize = (p) => { const b = readFileSync(p); return b.length >= 24 && b.readUInt32BE(12) === 0x49484452 ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null; };

const diagrams = readdirSync(DIAGRAM_DIR)
  .filter((f) => f.endsWith(".json") && !f.endsWith(".delivery.json"))
  .map((f) => f.slice(0, -5))
  .filter((id) => existsSync(join(DIAGRAM_DIR, `${id}.html`)))
  .sort();
if (diagrams.length === 0) { console.error(`no diagrams in ${cfg.diagramDir}`); process.exit(1); }

const toHref = (abs) => relative(REPORT_DIR, abs).split("\\").join("/");
const paths = (id) => ({
  html: join(DIAGRAM_DIR, `${id}.html`),
  json: join(DIAGRAM_DIR, `${id}.json`),
  delivery: join(DIAGRAM_DIR, `${id}.delivery.json`),
  finalize: join(RECEIPT_DIR, `${id}.finalize.json`),
  browser: join(RECEIPT_DIR, `${id}.browser-check.json`),
  visual: join(VISUAL_ROOT, id, `${id}.visual-check.json`),
});

const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const lines = (p) => { const s = readFileSync(p, "utf8"); return s.length ? s.split("\n").length : 0; };
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 最小 HTML 属性解析：单引号、双引号、无引号；跳过注释。 */
function parseHtml(html) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "");
  const tags = [];
  const tagRe = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = tagRe.exec(clean))) {
    const attrs = {};
    const attrRe = /([a-zA-Z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let a;
    while ((a = attrRe.exec(m[2]))) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    tags.push({ tag: m[1].toLowerCase(), attrs });
  }
  return tags;
}
const hrefsOf = (html) => parseHtml(html).filter((t) => t.tag === "a" && t.attrs.href).map((t) => t.attrs.href);
const idsOf = (html) => new Set(parseHtml(html).filter((t) => t.attrs.id).map((t) => t.attrs.id));

function loadContext() {
  const ctx = { report: readFileSync(REPORT, "utf8"), receipts: {}, specs: Object.fromEntries(diagrams.map(id=>[id,readJson(paths(id).json)])) };
  for (const id of diagrams) {
    const p = paths(id);
    for (const kind of ["delivery", "finalize", "browser", "visual"]) {
      if (!existsSync(p[kind])) throw new Error(`missing ${kind} receipt for ${id}: ${relative(ROOT, p[kind])}`);
      ctx.receipts[`${kind}:${id}`] = readJson(p[kind]);
    }
  }
  return ctx;
}

function audit(ctx) {
  const failures = [];
  const notes = [];
  const hrefs = hrefsOf(ctx.report);
  const ids = idsOf(ctx.report);
  notes.push(`hrefs=${hrefs.length} ids=${ids.size}`);

  for (const id of diagrams) {
    for (const kind of ["html", "json"]) {
      const want = toHref(paths(id)[kind]);
      if (!hrefs.includes(want)) failures.push(`report does not link ${kind} for ${id}: ${want}`);
    }
  }

  let relativeChecked = 0;
  for (const href of hrefs) {
    if (href.startsWith("#")) {
      if (!ids.has(href.slice(1))) failures.push(`anchor not found: ${href}`);
      continue;
    }
    if (/^(https?:|mailto:)/.test(href)) continue;
    const [clean, frag] = href.split("#");
    if (!clean) continue;
    relativeChecked += 1;
    const target = resolve(REPORT_DIR, clean);
    if (!existsSync(target)) { failures.push(`relative link missing: ${href}`); continue; }
    if (frag && !idsOf(readFileSync(target, "utf8")).has(frag)) failures.push(`fragment #${frag} not found in ${clean}`);
  }
  notes.push(`relative=${relativeChecked}`);

  const sourceLinks = hrefs.filter(h=>/https:\/\/github\.com\/[^/]+\/[^/]+\/blob\//.test(h) || REPOS.some(r=>h.startsWith(r.repoWeb+"/")));
  for(const r of REPOS) if(!sourceLinks.some(h=>h.startsWith(r.repoWeb+"/blob/"+r.sha+"/"))) failures.push("repository has no baseline sources: "+r.repoWeb);
  for (const href of sourceLinks) {
    const rr=REPOS.find(r=>href.startsWith(r.repoWeb+"/"));
    if(!rr){failures.push("unknown repository: "+href);continue;}
    const {sha:SHA,root:UPSTREAM,repoWeb:REPO_WEB}=rr;
    const prefix = `${REPO_WEB}/blob/`;
    if (!href.startsWith(prefix)) { failures.push(`source link not /blob/: ${href}`); continue; }
    const rest = href.slice(prefix.length);
    const hashAt = rest.indexOf("#");
    const pathPart = hashAt === -1 ? rest : rest.slice(0, hashAt);
    const hashPart = hashAt === -1 ? "" : rest.slice(hashAt + 1);
    const slash = pathPart.indexOf("/");
    const sha = slash === -1 ? pathPart : pathPart.slice(0, slash);
    const repoPath = slash === -1 ? "" : decodeURIComponent(pathPart.slice(slash + 1));
    if (sha !== SHA) { failures.push(`non-baseline SHA: ${href}`); continue; }
    const local = resolve(UPSTREAM, repoPath);
    if (!safeSource(UPSTREAM,repoPath) || !existsSync(local) || !statSync(local).isFile()) { failures.push(`source file missing: ${repoPath}`); continue; }
    const m = /^L(\d+)(?:-L(\d+))?$/.exec(hashPart);
    if (!m) { failures.push(`source link without line anchor: ${href}`); continue; }
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    const total = lines(local);
    if (a < 1 || b < a) failures.push(`invalid range L${a}-L${b}: ${repoPath}`);
    if (b > total) failures.push(`range L${a}-L${b} exceeds ${repoPath} (${total})`);
  }
  notes.push(`sources=${sourceLinks.length}`);

  const collections = { class: ["types"], architecture: ["components"], lifecycle: ["states"], sequence: ["participants"], dataflow: ["nodes"], workflow: ["nodes"], erd: ["entities"], tree: ["nodes"] };
  for (const id of diagrams) {
    const p = paths(id);
    const htmlSha = sha256(p.html);
    const jsonSha = sha256(p.json);
    let spec;
    try { spec = ctx.specs[id]; } catch (e) { failures.push(`${id}: invalid JSON ${e.message}`); continue; }

    const repo = spec?.meta?.repository;
    const rr=REPOS.find(r=>repo?.url===r.origin);
    if(!rr || repo.revision!==rr.sha || (cfg.legacyMulti && cfg.diagramRepositories[id]!==rr.origin) || (!cfg.legacyMulti && rr.origin!==ORIGIN)) failures.push(`${id}: meta.repository mismatch`);
    const UPSTREAM=rr?.root ?? resolve(ROOT,"__unknown_repository__");
    if (spec?.meta?.quality_profile !== QUALITY) failures.push(`${id}: quality_profile != ${QUALITY}`);
    const keys = collections[spec.diagram_type];
    if (!keys) failures.push(`${id}: unknown diagram_type=${spec.diagram_type}`);
    for (const key of keys ?? []) {
      for (const [i, entry] of (spec[key] ?? []).entries()) {
        const list = entry?.sources;
        if (!Array.isArray(list) || list.length === 0) { failures.push(`${id}.${key}[${i}] missing sources`); continue; }
        for (const s of list) {
          if (!s?.path) { failures.push(`${id}.${key}[${i}] source without path`); continue; }
          const local = resolve(UPSTREAM, s.path);
          if (!safeSource(UPSTREAM,s.path) || !existsSync(local) || !statSync(local).isFile()) { failures.push(`${id}.${key}[${i}] missing ${s.path}`); continue; }
          const a = s.line ?? 1;
          const b = s.end_line ?? a;
          const total = lines(local);
          if (a < 1 || b < a || b > total) failures.push(`${id}.${key}[${i}] range ${a}-${b} invalid for ${s.path} (${total})`);
        }
      }
    }

    const fin = ctx.receipts[`finalize:${id}`];
    if (!fin) failures.push(`${id}: finalize receipt missing`);
    else {
      if (fin.status !== "pass") failures.push(`${id}: finalize status=${fin.status}`);
      const stages = fin.stages;
      if (!stages || typeof stages !== "object") failures.push(`${id}: finalize has no stages`);
      else for (const name of REQUIRED_STAGES) {
        const st = stages[name];
        if (!st) { failures.push(`${id}: finalize stage ${name} missing`); continue; }
        const ok = st.status === "pass" && st.exitCode === 0 && st.ok !== false && st.receipt?.ok !== false;
        if (!ok) failures.push(`${id}: finalize stage ${name} not pass (status=${st.status}, exitCode=${st.exitCode}, ok=${st.ok})`);
      }
      if (fin.specification?.sha256 !== jsonSha) failures.push(`${id}: finalize specification hash mismatch/missing`);
      if (fin.artifact?.sha256 !== htmlSha) failures.push(`${id}: finalize artifact hash mismatch/missing`);
    }

    const del = ctx.receipts[`delivery:${id}`];
    if (!del) failures.push(`${id}: delivery receipt missing`);
    else {
      if (del.status !== "current" && del.status !== "pass") failures.push(`${id}: delivery status=${del.status}`);
      if (del.specification?.sha256 !== jsonSha) failures.push(`${id}: delivery specification hash missing/mismatch`);
      if (del.artifact?.sha256 !== htmlSha) failures.push(`${id}: delivery artifact hash missing/mismatch`);
    }

    const bc = ctx.receipts[`browser:${id}`];
    if (!bc) failures.push(`${id}: browser-check missing`);
    else {
      if (bc.status !== "pass") failures.push(`${id}: browser-check status=${bc.status}`);
      if (bc.provenance !== "current") failures.push(`${id}: browser-check provenance=${bc.provenance}`);
      if (!bc.artifact?.sha256 || bc.artifact.sha256 !== htmlSha) failures.push(`${id}: browser-check hash missing/mismatch`);
      if (!del?.receiptId || bc.deliveryReceiptId !== del.receiptId) failures.push(`${id}: browser-check deliveryReceiptId does not match current delivery`);
    }

    const vc = ctx.receipts[`visual:${id}`];
    if (!vc) failures.push(`${id}: visual-check missing`);
    else {
      if (vc.status !== "pass") failures.push(`${id}: visual-check status=${vc.status}`);
      if (vc.provenance !== "current") failures.push(`${id}: visual-check provenance=${vc.provenance}`);
      if (!vc.artifact?.sha256 || vc.artifact.sha256 !== htmlSha) failures.push(`${id}: visual-check hash missing/mismatch`);
      if (!del?.receiptId || vc.deliveryReceiptId !== del.receiptId) failures.push(`${id}: visual-check deliveryReceiptId does not match current delivery`);
      const shots = vc.captures?.screenshots;
      if (!Array.isArray(shots) || shots.length < 4) failures.push(`${id}: fewer than 4 captures`);
      else {
        const seen = new Set();
        for (const s of shots) {
          if (!s?.file) { failures.push(`${id}: capture without file`); continue; }
          const key = `${s.width}x${s.height}:${s.theme}`;
          if (seen.has(key)) failures.push(`${id}: duplicate capture ${key}`);
          seen.add(key);
          const abs = join(dirname(p.visual), s.file);
          if (!existsSync(abs)) { failures.push(`${id}: capture file missing ${s.file}`); continue; }
          const side=vc.sidecars?.files?.find(f=>f.file===s.file);
          if(cfg.legacyMulti && (!side?.sha256 || side.sha256!==sha256(abs))) failures.push(`${id}: capture hash missing/mismatch ${s.file}`);
          const size = pngSize(abs);
          if (!size || size.w !== Number(s.width) || size.h !== Number(s.height)) failures.push(`${id}: capture ${s.file} is ${size ? size.w + "x" + size.h : "not a PNG"}, receipt says ${s.width}x${s.height}`);
        }
        for (const k of REQUIRED_CAPTURES) if (!seen.has(k)) failures.push(`${id}: captures missing ${k}`);
      }
    }
  }
  return { failures, notes };
}

let ctx;
try { ctx = loadContext(); } catch (e) { console.error("FATAL: " + e.message); process.exit(1); }

const positive = audit(ctx);
if(cfg.hashManifest){const manifest=readJson(resolve(ROOT,cfg.hashManifest)); for(const p of [REPORT,...diagrams.flatMap(id=>{const p=paths(id);const v=ctx.receipts[`visual:${id}`];return [p.json,p.html,p.delivery,p.finalize,p.browser,p.visual,...v.captures.screenshots.map(s=>join(dirname(p.visual),s.file))];})]) {const key=relative(ROOT,p).split("\\").join("/"); if(manifest[key]!==sha256(p)) positive.failures.push("manifest missing/hash mismatch: "+key);}}
else if(cfg.legacyMulti) positive.failures.push("hashManifest missing");
console.log("== check-report（正向） ==");
for (const n of positive.notes) console.log("  · " + n);
console.log(`  · diagrams=${diagrams.length} (${diagrams.join(", ")})  failures=${positive.failures.length}`);

const cloneCtx = () => ({ report: ctx.report, receipts: structuredClone(ctx.receipts), specs: structuredClone(ctx.specs) });
const first = diagrams[0];
const last = diagrams[diagrams.length - 1];
const firstAnchor = hrefsOf(ctx.report).find((h) => h.startsWith("#") && h.length > 1);
const htmlHref = (id) => toHref(paths(id).html);
const jsonHref = (id) => toHref(paths(id).json);
const shaRe = new RegExp(escapeRe(`${REPO_WEB}/blob/${SHA}/`));

// 每个用例只篡改一处，未被拦截说明断言过弱。
const negatives = [
  ["移除图源 JSON 链接", (c) => { c.report = c.report.split(jsonHref(first)).join("x.json"); }],
  ["移除图 HTML 链接", (c) => { c.report = c.report.split(htmlHref(first)).join("x.html"); }],
  ["finalize 回执缺失", (c) => { delete c.receipts[`finalize:${first}`]; }],
  ["破坏本地锚点", (c) => { if (firstAnchor) c.report = c.report.replace(`href="${firstAnchor}"`, `href="${firstAnchor}-missing"`); }],
  ["破坏跨文件片段", (c) => { c.report = c.report.replace(`href="${htmlHref(first)}"`, `href="${htmlHref(first)}#no-such-id"`); }],
  ["源码链接改为 floating main（单引号）", (c) => { c.report = c.report.replace(shaRe, `${REPO_WEB}/blob/main/`).replace(/href="(https:[^"]*\/blob\/main\/[^"]*)"/, "href='$1'"); }],
  ["篡改 finalize 哈希", (c) => { c.receipts[`finalize:${first}`].artifact.sha256 = "0".repeat(64); }],
  ["finalize 阶段表为空", (c) => { c.receipts[`finalize:${last}`].stages = {}; }],
  ["删除 finalize check 阶段", (c) => { delete c.receipts[`finalize:${last}`].stages.check; }],
  ["finalize 子阶段失败", (c) => { const s = c.receipts[`finalize:${last}`].stages; s.validate = { ...s.validate, status: "fail", exitCode: 1, ok: false }; }],
  ["ok=true 抵消非零 exitCode", (c) => { const s = c.receipts[`finalize:${last}`].stages.check; s.status = "pass"; s.ok = true; s.exitCode = 1; }],
  ["delivery 缺图源哈希", (c) => { delete c.receipts[`delivery:${first}`].specification; }],
  ["browser provenance 过期", (c) => { c.receipts[`browser:${first}`].provenance = "stale"; }],
  ["browser-check 指向别批 delivery", (c) => { c.receipts[`browser:${last}`].deliveryReceiptId = "wrong-batch"; }],
  ["删除 visual 哈希", (c) => { delete c.receipts[`visual:${first}`].artifact.sha256; }],
  ["截图文件缺失", (c) => { for (const s of c.receipts[`visual:${last}`].captures.screenshots) s.file = "missing-" + s.file; }],
  ["截图主题覆盖不足", (c) => { for (const s of c.receipts[`visual:${first}`].captures.screenshots) s.theme = "light"; }],
  ["两种组合各重复两次凑数", (c) => { const v = c.receipts[`visual:${last}`].captures; const [a, b] = [v.screenshots[0], v.screenshots[v.screenshots.length - 1]]; v.screenshots = [a, structuredClone(a), b, structuredClone(b)]; }],
  ["截图尺寸与 PNG 不符", (c) => { for (const s of c.receipts[`visual:${last}`].captures.screenshots) s.height = 1; }],
];

// Multi-source extensions need multiple owners and a sidecar-enabled input.
if (cfg.legacyMulti) {
for(const repo of REPOS) {
 const href=hrefsOf(ctx.report).find(h=>h.startsWith(repo.repoWeb+"/blob/"+repo.sha+"/"));
 if(!href) throw new Error("mutation target missing: "+repo.repoWeb);
 const prefix=repo.repoWeb+"/blob/"+repo.sha+"/";
 for(const [name,replacement,expected] of [
  ["SHA",href.replace(repo.sha,"0".repeat(40)),"non-baseline SHA"],
  ["missing",prefix+"__missing_source__.py#L1","source file missing"],
  ["line",href.replace(/#.*$/,"#L999999"),"exceeds"],
  ["parent",prefix+"../escape.py#L1","source file missing"],
  ["absolute",prefix+encodeURIComponent(repo.root+"/LICENSE")+"#L1","source file missing"],
  ["adjacent",prefix+"../"+repo.upstream.split("/").at(-1)+"-adjacent/LICENSE#L1","source file missing"]
 ]) negatives.push([repo.repoWeb+" "+name,c=>{if(!c.report.includes(href))throw new Error("mutation not hit");c.report=c.report.replace(href,replacement);},expected]);
}
negatives.push(["unknown repository",c=>{const h=hrefsOf(c.report).find(h=>h.includes("/blob/")); const owner=REPOS.find(r=>h?.startsWith(r.repoWeb+'/')); if(!h || !owner) throw new Error('mutation target missing'); c.report=c.report.replace(h,h.replace(owner.repoWeb,'https://github.com/__unknown__/__unknown__'));},"unknown repository"]);
negatives.push(["unknown diagram type",c=>{c.specs[first].diagram_type="unknown";},"unknown diagram_type"]);
negatives.push(["diagram owner",c=>{const old=c.specs[first].meta.repository.url; const other=REPOS.find(r=>r.origin!==old); if(!other) throw new Error('two distinct repositories required'); c.specs[first].meta.repository={url:other.origin,revision:other.sha};},"meta.repository mismatch"]);
for(const [name,path] of [["parent","../escape.py"],["absolute",REPOS[0].root+"/LICENSE"],["adjacent","../"+REPOS[0].upstream.split(/[\\/]/).at(-1)+"-adjacent/LICENSE"]]) negatives.push(["diagram path "+name,c=>{const spec=c.specs[first];const keys={class:'types',architecture:'components',sequence:'participants',lifecycle:'states',dataflow:'nodes',workflow:'nodes',erd:'entities',tree:'nodes'};spec[keys[spec.diagram_type]][0].sources[0].path=path;},"missing"]);
negatives.push(["screenshot hash mismatch",c=>{const v=c.receipts[`visual:${first}`];v.sidecars.files.find(f=>f.file.endsWith(".png")).sha256="0".repeat(64);},"capture hash"]);
negatives.push(["screenshot hash missing",c=>{const v=c.receipts[`visual:${first}`];delete v.sidecars.files.find(f=>f.file.endsWith(".png")).sha256;},"capture hash"]);
}
let boundaryCount=0;
for(const r of REPOS){
 for(const [p,want] of [[resolve(r.root,"LICENSE"),true],[r.root+"-adjacent/LICENSE",false],[resolve(r.root,"../escape"),false],[r.root,false]]) {
  const actual=inside(r.root,p); boundaryCount++; console.log(`boundary ${boundaryCount}: inside root=${r.root} path=${p} expected=${want} actual=${actual}`);
  if(actual!==want) throw new Error("directory-boundary unit failed: "+p);
 }
 for(const p of [resolve(r.root,"LICENSE"),"../"+r.upstream.split(/[\\/]/).at(-1)+"-adjacent/LICENSE"]) { const actual=safeSource(r.root,p); boundaryCount++; console.log(`boundary ${boundaryCount}: safeSource root=${r.root} path=${p} expected=false actual=${actual}`); if(actual) throw new Error("absolute/adjacent containment failed"); }
}
console.log(`directory-boundary units: ${boundaryCount} pass (including existing-prefix neighbors and absolute paths)`);
let negativesOk = true;
console.log("\n== check-report（负向自检，内存中） ==");
const expectedFailures = ["report does not link json", "report does not link html", "finalize receipt missing", "anchor not found", "fragment #", "non-baseline SHA", "finalize artifact hash", "finalize stage", "finalize stage check missing", "finalize stage validate not pass", "finalize stage check not pass", "delivery specification hash", "browser-check provenance", "browser-check deliveryReceiptId", "visual-check hash", "capture file missing", "captures missing", "duplicate capture", "receipt says"];
let negativeIndex = 0;
for (const [name, mutate, suppliedExpected] of negatives) {
  const expected = suppliedExpected ?? expectedFailures[negativeIndex];
  negativeIndex++;
  const c = cloneCtx();
  try { mutate(c); } catch (e) { console.log(`  ✗ ${name} → 用例无法施加: ${e.message}`); negativesOk = false; continue; }
  const r = audit(c);
  const changed=JSON.stringify(c)!==JSON.stringify(ctx); const caught = changed && !!expected && r.failures.some(f=>!positive.failures.includes(f) && f.includes(expected));
  if (!caught) negativesOk = false;
  console.log(`  ${caught ? "✓" : "✗"} ${name} changed=${changed} expected=${expected}${caught ? " → 被拦截: " + r.failures.find((f) => !positive.failures.includes(f) && f.includes(expected)) : " → 未被预期类别拦截"}`);
}

if (positive.failures.length > 0) {
  console.error("\nFAILED:");
  for (const f of positive.failures) console.error("  ✗ " + f);
}
if (!negativesOk) console.error("\nFAILED: negative self-test missed a mutation.");
if (positive.failures.length > 0 || !negativesOk) process.exit(1);
console.log(`\nOK: links/anchors/sources/receipts/screenshots and ${negatives.length} negative self-tests all pass.`);
