#!/usr/bin/env node
/**
 * Unified thin CLI for live-diagram.
 * Dispatches diagram rendering and headless verification by registered type.
 *
 * Usage:
 *   node scripts/cli.mjs --version
 *   node scripts/cli.mjs types
 *   node scripts/cli.mjs render <flow|class|lifecycle|sequence|scenario> <spec.json> <output.html>
 *   node scripts/cli.mjs check  <flow|class|lifecycle|sequence|scenario> <diagram.html> [--browser <exe>] [--out <receipt.json>]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isMainModule } from './lib/is-main.mjs';
import { parseCheckCli, isSameFileIdentity, writeReceiptSafe, formatUnverifiedCliReceipt } from './lib/cdp-browser.mjs';
import { renderFlowDiagram, analyzeFlowLayout } from './render-flow.mjs';
import { verifyFlowGeometry } from './check-flow.mjs';
import { renderClassDiagram } from './render-class.mjs';
import { verifyClassDiagramLayout } from './check-class.mjs';
import { renderLifecycleDiagram, analyzeLifecycleLayout } from './render-lifecycle.mjs';
import { verifyLifecycleDiagram } from './check-lifecycle.mjs';
import { renderSequenceDiagram, analyzeSequenceLayout } from './render-sequence.mjs';
import { verifySequenceDiagram } from './check-sequence.mjs';
import { renderScenarioDiagram, analyzeScenarioLayout } from './render-scenario.mjs';
import { verifyScenarioDiagram } from './check-scenario.mjs';

export const SKILL_VERSION = '1.6.1';
export const CONTRACT_VERSION = '1.0.0';

export const DIAGRAM_REGISTRY = Object.freeze(Object.assign(Object.create(null), {
  flow: {
    description: '多视角动态架构流程图（SVG 2D 分域、流向粒子、节点机制浮窗、无头几何校验）',
    render: (spec, opts) => {
      const html = renderFlowDiagram(spec, opts);
      const { layoutMetrics, advisories } = analyzeFlowLayout(spec);
      return {
        html,
        meta: {
          diagramId: spec.diagramId,
          citationMode: spec.citationMode ?? 'optional',
          layoutMode: spec.layoutMode ?? 'tabs',
          views: spec.views.length,
          layoutMetrics,
          advisories,
        },
      };
    },
    check: (diagramPath, opts) => verifyFlowGeometry(diagramPath, opts),
  },
  class: {
    description: '双语交互实体类图（自动行列网格、正交 SVG UML 连线、中文释义与枚举表浮窗、双视口布局校验）',
    render: (spec, opts) => {
      const html = renderClassDiagram(spec, opts);
      return {
        html,
        meta: {
          diagramId: spec.diagramId,
          citationMode: spec.citationMode ?? 'optional',
          types: spec.types.length,
          relationships: (spec.relationships ?? []).length,
        },
      };
    },
    check: (diagramPath, opts) => verifyClassDiagramLayout(diagramPath, opts),
  },
  lifecycle: {
    description: '高严谨度状态-守卫-正交轴生命周期交互状态图（显式状态角色、四向自环校验、状态/转换双挂浮窗与源码双模式）',
    render: (spec, opts) => {
      const html = renderLifecycleDiagram(spec, opts);
      const { layoutMetrics, advisories } = analyzeLifecycleLayout(spec, opts);
      return {
        html,
        meta: {
          diagramId: spec.diagramId,
          citationMode: spec.citationMode ?? 'optional',
          layoutMode: spec.layoutMode ?? 'tabs',
          views: spec.views.length,
          layoutMetrics,
          advisories,
        },
      };
    },
    check: (diagramPath, opts) => verifyLifecycleDiagram(diagramPath, opts),
  },
  sequence: {
    description: '严格时序图（泳道生命线、互斥激活条、参与者生灭、统一动效语义、alt/opt/loop/par/break/critical 组合片段与三挂点浮窗）',
    render: (spec, opts) => {
      const html = renderSequenceDiagram(spec, opts);
      const { layoutMetrics, advisories } = analyzeSequenceLayout(spec, opts);
      return {
        html,
        meta: {
          diagramId: spec.diagramId,
          citationMode: spec.citationMode ?? 'optional',
          layoutMode: spec.layoutMode ?? 'tabs',
          views: spec.views.length,
          layoutMetrics,
          advisories,
        },
      };
    },
    check: (diagramPath, opts) => verifySequenceDiagram(diagramPath, opts),
  },
  scenario: {
    description: '场景推演动态交互图（固定列拓扑、双向消息走廊、锁定高度状态/上下文块、真机制与示意场景双层分离、单播放入口与全步无头实测）',
    render: (spec, opts) => {
      const html = renderScenarioDiagram(spec, opts);
      const { layoutMetrics, advisories } = analyzeScenarioLayout(spec, opts);
      return {
        html,
        meta: {
          diagramId: spec.diagramId,
          citationMode: spec.citationMode ?? 'optional',
          steps: spec.steps.length,
          layoutMetrics,
          advisories,
        },
      };
    },
    check: (diagramPath, opts) => verifyScenarioDiagram(diagramPath, opts),
  },
}));

function lookupDiagramType(type) {
  return typeof type === 'string' && Object.hasOwn(DIAGRAM_REGISTRY, type)
    ? DIAGRAM_REGISTRY[type]
    : null;
}

function usage() {
  const names = Object.keys(DIAGRAM_REGISTRY).join('|');
  return [
    'Usage:',
    '  node scripts/cli.mjs --version',
    '  node scripts/cli.mjs types',
    `  node scripts/cli.mjs render <${names}> <spec.json> <output.html>`,
    `  node scripts/cli.mjs check <${names}> <diagram.html> [--browser <exe>] [--out <receipt.json>]`,
  ].join('\n');
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') {
    console.error(usage());
    return 2;
  }

  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    if (rest.length > 0) {
      console.error('unexpected arguments for version');
      return 2;
    }
    console.log(JSON.stringify({
      status: 'OK',
      skill: 'live-diagram',
      version: SKILL_VERSION,
      contractVersion: CONTRACT_VERSION,
      types: Object.keys(DIAGRAM_REGISTRY),
    }, null, 2));
    return 0;
  }

  if (cmd === 'types') {
    if (rest.length > 0) {
      console.error('unexpected arguments for types');
      return 2;
    }
    const types = Object.entries(DIAGRAM_REGISTRY).map(([type, entry]) => ({
      type,
      description: entry.description,
    }));
    console.log(JSON.stringify({ status: 'OK', types }, null, 2));
    return 0;
  }

  if (cmd === 'render') {
    const [type, specArg, outArg, ...extra] = rest;
    if (!type || !specArg || !outArg || extra.length > 0) {
      console.error(`Usage: node scripts/cli.mjs render <${Object.keys(DIAGRAM_REGISTRY).join('|')}> <spec.json> <output.html>`);
      return 2;
    }
    const entry = lookupDiagramType(type);
    if (!entry) {
      console.error(`Unknown diagram type "${type}". Supported: ${Object.keys(DIAGRAM_REGISTRY).join(', ')}`);
      return 2;
    }
    const specPath = resolve(specArg);
    const outPath = resolve(outArg);
    if (isSameFileIdentity(specPath, outPath)) {
      console.error(`Refusing to overwrite input spec file: output "${outPath}" resolves to the same file identity as input "${specPath}"`);
      return 2;
    }
    let spec;
    try {
      spec = JSON.parse(readFileSync(specPath, 'utf8'));
    } catch (err) {
      console.error(`Failed to read or parse spec: ${err.message}`);
      return 2;
    }
    let rendered;
    try {
      rendered = entry.render(spec, { outputDir: dirname(outPath) });
    } catch (err) {
      console.error(err.message);
      return 1;
    }
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, rendered.html, 'utf8');
    } catch (err) {
      console.error(`Failed to write output HTML: ${err.message}`);
      return 2;
    }
    console.log(JSON.stringify({
      status: 'OK',
      type,
      ...rendered.meta,
      output: outPath,
      bytes: Buffer.byteLength(rendered.html, 'utf8'),
    }));
    return 0;
  }

  if (cmd === 'check') {
    const [type, ...checkArgs] = rest;
    if (!type) {
      console.log(JSON.stringify(
        formatUnverifiedCliReceipt('invalid-cli-args', `Usage: node scripts/cli.mjs check <${Object.keys(DIAGRAM_REGISTRY).join('|')}> <diagram.html> [--browser <exe>] [--out <receipt.json>]`),
        null,
        2,
      ));
      return 2;
    }
    const entry = lookupDiagramType(type);
    if (!entry) {
      console.log(JSON.stringify(
        formatUnverifiedCliReceipt('unknown-diagram-type', `Unknown diagram type "${type}". Supported: ${Object.keys(DIAGRAM_REGISTRY).join(', ')}`),
        null,
        2,
      ));
      return 2;
    }
    const parsed = parseCheckCli(
      checkArgs,
      `Usage: node scripts/cli.mjs check ${type} <diagram.html> [--browser <exe>] [--out <receipt.json>]`,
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
      return 2;
    }
    const receipt = await entry.check(parsed.diagramPath, { browserPath: parsed.browserPath });
    if (parsed.outPath) {
      const written = writeReceiptSafe(receipt, parsed.outPath, parsed.diagramPath);
      if (!written.ok) {
        console.log(JSON.stringify(written.receipt, null, 2));
        return 2;
      }
    }
    console.log(JSON.stringify(receipt, null, 2));
    return receipt.status === 'PASS' ? 0 : receipt.status === 'FAIL' ? 1 : 2;
  }

  console.error(`Unknown command "${cmd}".\n${usage()}`);
  return 2;
}

if (isMainModule(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
