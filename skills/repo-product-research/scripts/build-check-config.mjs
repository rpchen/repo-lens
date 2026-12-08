#!/usr/bin/env node
/**
 * Explicit-path v3 check.json builder (zero external dependencies).
 * Computes SHA-256 digests and skillIdentity dynamically from explicit input paths
 * (never scans directories to guess latest batches) and writes UTF-8 LF JSON.
 *
 * CLI: node scripts/build-check-config.mjs <manifest-input.json> <out-check.json> [--skill-root <dir>]
 */
import { readFileSync, writeFileSync, mkdirSync, lstatSync, statSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/is-main.mjs';

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256RegularFile(absPath, label) {
  if (!existsSync(absPath)) throw new Error(`${label}: file missing (${absPath})`);
  const lst = lstatSync(absPath);
  if (lst.isSymbolicLink()) throw new Error(`${label}: symlink not allowed (${absPath})`);
  if (!lst.isFile()) throw new Error(`${label}: not a regular file (${absPath})`);
  return sha256Buf(readFileSync(absPath));
}

export function computeSkillIdentity(skillRootDir) {
  const root = resolve(skillRootDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`skillRoot is not a directory: ${root}`);
  }
  const files = [];
  const items = [];
  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = resolve(dir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`skillIdentity forbids symlink inside skill package: ${full}`);
      }
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = relative(root, full).split('\\').join('/');
        const digest = sha256Buf(readFileSync(full));
        files.push({ path: full, sha256: digest });
        items.push(`${rel}\0${digest}\n`);
      }
    }
  }
  walk(root);
  if (!files.length) throw new Error(`skillRoot contains no regular files: ${root}`);
  items.sort();
  return {
    name: 'repo-product-research',
    root,
    packageSha256: sha256Buf(items.join('')),
    files,
  };
}

export function buildCheckConfig(input, { cwd = process.cwd(), skillRoot = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('manifest-input must be a JSON object');
  }
  if (typeof input.report !== 'string' || !input.report.trim()) {
    throw new Error('manifest-input requires non-empty string "report"');
  }
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    throw new Error('manifest-input requires non-empty array "sources"');
  }

  const base = resolve(cwd);
  const reportAbs = resolve(base, input.report);
  const reportSha256 = sha256RegularFile(reportAbs, 'report');

  const sources = input.sources.map((src, idx) => {
    if (!src || typeof src !== 'object') throw new Error(`sources[${idx}] must be an object`);
    if (src.kind === 'archive' && src.archive && !src.sha256) {
      return { ...src, sha256: sha256RegularFile(resolve(base, src.archive), `sources[${idx}].archive`) };
    }
    return { ...src };
  });

  const diagrams = Array.isArray(input.diagrams)
    ? input.diagrams.map((d, idx) => {
        if (!d || typeof d !== 'object') throw new Error(`diagrams[${idx}] must be an object`);
        if (d.supplement && d.supplement.path && !d.supplement.sha256) {
          return {
            ...d,
            supplement: {
              ...d.supplement,
              sha256: sha256RegularFile(resolve(base, d.supplement.path), `diagrams[${idx}].supplement`),
            },
          };
        }
        return { ...d };
      })
    : [];

  let interactiveDiagrams;
  if (Array.isArray(input.interactiveDiagrams)) {
    const validInteractiveKinds = new Set(['flow', 'class', 'lifecycle', 'sequence', 'scenario']);
    interactiveDiagrams = input.interactiveDiagrams.map((d, idx) => {
      if (!d || typeof d !== 'object' || !d.id || !d.html) {
        throw new Error(`interactiveDiagrams[${idx}] requires id and html`);
      }
      if (d.kind !== undefined && !validInteractiveKinds.has(d.kind)) {
        throw new Error(`interactiveDiagrams[${idx}].kind must be "flow", "class", "lifecycle", "sequence", or "scenario"`);
      }
      const htmlAbs = resolve(base, d.html);
      return {
        id: d.id,
        html: d.html,
        sha256: sha256RegularFile(htmlAbs, `interactiveDiagrams[${idx}].html`),
        ...(d.kind !== undefined ? { kind: d.kind } : {}),
      };
    });
  }

  const workspaceMaterials = (input.workspaceMaterials ?? []).map((entry, idx) => {
    const p = typeof entry === 'string' ? entry : entry?.path;
    if (typeof p !== 'string' || !p.trim()) {
      throw new Error(`workspaceMaterials[${idx}] requires non-empty file path`);
    }
    return {
      path: p,
      sha256: sha256RegularFile(resolve(base, p), `workspaceMaterials[${idx}]`),
    };
  });

  const defaultSkillRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const resolvedSkillRoot = skillRoot ?? input.skillRoot ?? defaultSkillRoot;
  const skillIdentity = computeSkillIdentity(resolvedSkillRoot);

  const out = {
    contractVersion: 3,
    report: input.report,
    reportSha256,
    ...(input.allowNoDiagrams === true ? { allowNoDiagrams: true } : {}),
    sources,
    diagrams,
    ...(interactiveDiagrams !== undefined ? { interactiveDiagrams } : {}),
    skillIdentity,
    workspaceMaterials,
  };

  if (input.includeExpectedIdentity) {
    const checkerPath = resolve(resolvedSkillRoot, 'scripts', 'check-v2.mjs');
    const checkerSha256 = sha256RegularFile(checkerPath, 'check-v2.mjs');
    out.expectedIdentity = {
      reportSha256,
      checkerSha256,
      skillPackageSha256: skillIdentity.packageSha256,
      sources: sources.map(s => ({
        id: s.id,
        kind: s.kind,
        ...(s.revision !== undefined ? { revision: s.revision } : {}),
        ...(s.version !== undefined ? { version: s.version } : {}),
        ...(s.sha256 !== undefined ? { sha256: s.sha256 } : {}),
      })),
      diagrams: diagrams.map(d => ({
        id: d.id,
        files: Object.fromEntries(
          ['spec', 'html', 'delivery', 'finalize', 'browser', 'visual'].map(k => [
            k,
            sha256RegularFile(resolve(base, d[k]), `diagrams[${d.id}].${k}`),
          ]),
        ),
        ...(d.supplement
          ? { supplement: { sha256: d.supplement.sha256, bindings: d.supplement.bindings } }
          : {}),
      })),
      ...(interactiveDiagrams !== undefined
        ? {
            interactiveDiagrams: interactiveDiagrams.map(d =>
              ['lifecycle', 'sequence', 'scenario'].includes(d.kind)
                ? { id: d.id, html: d.sha256, kind: d.kind }
                : { id: d.id, html: d.sha256 },
            ),
          }
        : {}),
    };
  }

  return out;
}

function parseCli(argv) {
  let inputPath = null;
  let outPath = null;
  let skillRoot = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--skill-root') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) return { error: 'option --skill-root requires a path' };
      skillRoot = val;
      i += 1;
    } else if (a.startsWith('-')) {
      return { error: `unknown option: ${a}` };
    } else if (!inputPath) {
      inputPath = a;
    } else if (!outPath) {
      outPath = a;
    } else {
      return { error: `unexpected argument: ${a}` };
    }
  }
  if (!inputPath || !outPath) {
    return { error: 'usage: node scripts/build-check-config.mjs <manifest-input.json> <out-check.json> [--skill-root <dir>]' };
  }
  return { inputPath: resolve(inputPath), outPath: resolve(outPath), skillRoot: skillRoot ? resolve(skillRoot) : null };
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error);
    process.exit(2);
  }
  try {
    const input = JSON.parse(readFileSync(parsed.inputPath, 'utf8'));
    const cfg = buildCheckConfig(input, { cwd: process.cwd(), skillRoot: parsed.skillRoot });
    const serialized = `${JSON.stringify(cfg, null, 2)}\n`;
    mkdirSync(dirname(parsed.outPath), { recursive: true });
    writeFileSync(parsed.outPath, serialized, 'utf8');
    console.log(JSON.stringify({
      status: 'OK',
      output: parsed.outPath,
      reportSha256: cfg.reportSha256,
      skillPackageSha256: cfg.skillIdentity.packageSha256,
      diagrams: cfg.diagrams.length,
      interactiveDiagrams: cfg.interactiveDiagrams?.length ?? 0,
      workspaceMaterials: cfg.workspaceMaterials.length,
    }));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}
