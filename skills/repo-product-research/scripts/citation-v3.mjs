import { relative, resolve, dirname, isAbsolute } from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
export function validPath(p) { return typeof p==='string' && !!p && !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.includes('\\') && !p.split('/').some(x=>!x || x==='.' || x==='..'); }
function encodedPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }
export function citation(source, path, start, end, reportDir, base=process.cwd()) {
 if (!source || !source.id || !validPath(path) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start) throw Error('invalid citation inputs');
 let href, identity;
 if (source.kind==='git' && /^[a-f0-9]{40}$/.test(source.revision??'') && /^https?:\/\//.test(source.repoWeb??'')) {
  href=`${source.repoWeb.replace(/\/$/,'')}/blob/${source.revision}/${encodedPath(path)}#L${start}-L${end}`;
  identity={'data-revision':source.revision};
 } else if (source.kind==='archive' && source.version && /^[a-f0-9]{64}$/.test(source.sha256??'') && source.root) {
  let rel=relative(reportDir,resolve(base,source.root,path)).split('\\').join('/');
  if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw Error('archive source must be on report volume');
  href=`${encodedPath(rel)}#L${start}-L${end}`; identity={'data-version':source.version,'data-digest':source.sha256};
 } else throw Error('invalid fixed source');
 const attrs={'href':href,'data-source-id':source.id,'data-path':path,'data-start':String(start),'data-end':String(end),...identity};
 const label=`${source.id} ${path} L${start}-L${end}`;
 const attrText=Object.entries(attrs).map(([k,v])=>`${k}="${esc(v)}"`).join(' ');
 const html=`<a ${attrText} class="cite"><span class="cite-id">${esc(source.id)}</span><span class="cite-rest" cite-prefix="${esc(source.id)}"> ${esc(path)} L${start}-L${end}</span></a>`;
 return {attrs,label,html};
}
export function inspect(html, sources, reportDir, base=process.cwd()) {
 const p=spawnSync('python',[resolve(dirname(fileURLToPath(import.meta.url)),'html-citations.py')],{input:html,encoding:'utf8',maxBuffer:50*1024*1024});
 if (p.error || p.status!==0) throw Error(`HTML parser failed: ${p.error?.message ?? p.stderr}`);
 const parsed=JSON.parse(p.stdout), failures=parsed.errors.map(x=>({category:'citation-html',detail:x})), evidence=[];
 const fail=(category,detail)=>failures.push({category,detail});
 const knownExts='ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|kts|cs|cpp|cc|cxx|c|h|hpp|rb|php|swift|scala|lua|zig|sql|sh|bash|zsh|ps1|psm1|bat|cmd|json|jsonc|json5|yaml|yml|toml|ini|cfg|conf|env|xml|html|htm|css|scss|less|vue|svelte|md|mdx|txt|rst|proto|graphql|gql|tf|hcl|dockerfile|mk|cmake|gradle|lock|sum|mod|csv|tsv';
 const knownBasenames='(?:Dockerfile|Containerfile|Makefile|GNUmakefile|Justfile|Rakefile|Gemfile|Podfile|Procfile|Vagrantfile|Brewfile|Jenkinsfile|Tiltfile|Earthfile|Caddyfile|Fastfile|Appfile|Matchfile|Cartfile|Buildfile|CMakeLists|BUILD|WORKSPACE|MODULE|README|LICENSE|LICENCE|NOTICE|CHANGELOG|HISTORY|AUTHORS|CONTRIBUTING|CODEOWNERS|OWNERS|SECURITY)(?:\\.[\\p{L}\\p{N}_-]+)?|\\.(?:env|gitignore|gitattributes|dockerignore|npmrc|nvmrc|eslintrc|prettierrc|babelrc|editorconfig)(?:\\.[\\p{L}\\p{N}_-]+)?';
 const hanOrDelimStart='(?:^|[^\\p{L}\\p{N}_.\\/\\\\-]|\\p{Script=Han})';
 const unicodeStart='(?:^|[^\\p{L}\\p{N}_.\\/\\\\-])';
 const uniSeg='[\\p{L}\\p{N}_.@+()[\\]-]+';
 const lineSuffix='(?:\\s*:\\s*L?\\d+|\\s+L\\d+)(?:\\s*[-–]\\s*L?\\d+)?';
 const textPattern=new RegExp(
  `(?:${hanOrDelimStart}(?:[A-Za-z_.][A-Za-z0-9_.@+()[\\]-]*(?:[\\/\\\\]${uniSeg})+|[A-Za-z_.][A-Za-z0-9_.@+()[\\]-]*\\.(?:${knownExts})|(?:${knownBasenames}))|${unicodeStart}(?:[\\p{L}_.][\\p{L}\\p{N}_.@+()[\\]-]*(?:[\\/\\\\]${uniSeg})+|[\\p{L}_.][\\p{L}\\p{N}_.@+()[\\]-]*\\.(?:${knownExts})))${lineSuffix}`,
  'giu',
 );
 if (textPattern.test(parsed.text)) fail('citation-unmarked','path and line text outside a citation');
 textPattern.lastIndex=0;
 for (const t of parsed.tags) if (t.name !== 'a' && Object.keys(t.attrs).some(k=>k.startsWith('data-source-') || ['data-path','data-start','data-end','data-revision','data-version','data-digest'].includes(k))) fail('citation-html', 'citation attributes require an anchor');
 const byId=new Map(sources.map(s=>[s.id,s]));
 for (const a of parsed.anchors) {
  const at=a.attrs; const marked=Object.keys(at).some(k=>k.startsWith('data-source-') || ['data-path','data-start','data-end','data-revision','data-version','data-digest'].includes(k));
  if (!marked) { if (textPattern.test(' '+a.text) || /#L\d+/i.test(at.href??'')) fail('citation-unmarked',a.text); textPattern.lastIndex=0; continue; }
  if (Object.values(at).some(v=>v===null)) { fail('citation-attribute','attribute without value'); continue; }
  const src=byId.get(at['data-source-id']); const start=Number(at['data-start']),end=Number(at['data-end']);
  if (!/^[1-9]\d*$/.test(at['data-start']??'') || !/^[1-9]\d*$/.test(at['data-end']??'')) { fail('citation-attribute','invalid line attributes'); continue; }
  let expected;
  try { expected=citation(src,at['data-path'],start,end,reportDir,base); } catch(e) { fail('citation-attribute',e.message); continue; }
  const forbidden=src.kind==='git'?['data-version','data-digest']:['data-revision'];
  if (forbidden.some(k=>k in at) || Object.entries(expected.attrs).some(([k,v])=>at[k]!==v)) { fail('citation-binding',`${at['data-source-id']??''} ${at['data-path']??''}`); continue; }
  if (a.text!==expected.label) { fail('citation-label',a.text); continue; }
  evidence.push({sourceId:src.id,path:at['data-path'],start,end,href:at.href});
 }
 if (!evidence.length) fail('citation-missing','no valid marked citations');
 const unique=[...new Map(evidence.map(e=>[JSON.stringify(e),e])).values()];
 return {tags:parsed.tags, anchors:parsed.anchors, styles:parsed.styles ?? [], evidence:unique, failures};
}
if (isMainModule(import.meta.url)) {
 try {
  const [cfgfile,id,path,s,e]=process.argv.slice(2); if (!e) throw Error('usage: node citation-v3.mjs config.json sourceId path start end');
  const cfg=JSON.parse(readFileSync(cfgfile,'utf8')); const source=cfg.sources.find(x=>x.id===id);
  console.log(citation(source,path,Number(s),Number(e),dirname(resolve(cfg.report))).html);
 } catch(e) { console.error(e.message); process.exit(2); }
}
