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
import { readFileSync, writeFileSync, mkdirSync, statSync, openSync, closeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { isMainModule } from './lib/is-main.mjs';
import {
  parseCheckCli, isSameFileIdentity, writeReceiptSafe, formatUnverifiedCliReceipt, createBrowserHost, discoverBrowser,
} from './lib/cdp-browser.mjs';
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

export const SKILL_VERSION = '1.7.0';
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
    '  ' + BATCH_USAGE,
    `  node scripts/cli.mjs render <${names}> <spec.json> <output.html>`,
    `  node scripts/cli.mjs check <${names}> <diagram.html> [--browser <exe>] [--out <receipt.json>]`,
  ].join('\n');
}

const BATCH_USAGE = 'node scripts/cli.mjs check-batch --item <type> <diagram.html> [--item <type> <diagram.html> ...]'
  + ' [--browser <exe>] [--out <receipt.json>] [--concurrency <1-5>]';
const TYPE_COST = Object.freeze({ scenario: 5, sequence: 4, lifecycle: 3, flow: 2, class: 1 });
const BATCH_OPTIONS = new Map([['--browser', 'browserPath'], ['--out', 'outPath'], ['--concurrency', 'concurrency']]);

function checkExit(receipt) {
  return receipt.status === 'PASS' ? 0 : receipt.status === 'FAIL' ? 1 : 2;
}

function findOutputAlias(items, outPath) {
  if (!outPath) return null;
  const itemIndex = items.findIndex(item => isSameFileIdentity(item.diagramPath, outPath));
  if (itemIndex === -1) return null;
  return {
    reason: 'output-aliases-input',
    detail: 'Output receipt path aliases input diagram path: ' + outPath,
    outPath,
    diagramPath: items[itemIndex].diagramPath,
    itemIndex,
  };
}

function parseBatchArgs(args) {
  const parsed = { items: [] };
  const invalid = detail => ({ error: formatUnverifiedCliReceipt('invalid-cli-args', detail + '\nUsage: ' + BATCH_USAGE) });
  const value = index => typeof args[index] === 'string' && args[index].trim() && !args[index].startsWith('-');
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--item') {
      if (!value(i + 1) || !value(i + 2)) return invalid('--item requires a type and an HTML path.');
      const [type, path] = args.slice(i + 1, i + 3);
      if (!lookupDiagramType(type)) {
        return { error: formatUnverifiedCliReceipt('unknown-diagram-type', 'Unknown diagram type "' + type + '".') };
      }
      parsed.items.push({ type, diagramPath: resolve(path) });
      i += 2;
    } else {
      const field = BATCH_OPTIONS.get(flag);
      if (!field) return invalid('Unexpected argument: ' + flag);
      if (Object.hasOwn(parsed, field) || !value(i + 1)) return invalid(flag + ' requires one value and may only be used once.');
      parsed[field] = args[++i];
    }
  }
  if (!parsed.items.length) return invalid('Provide at least one --item.');
  if (parsed.concurrency !== undefined && !/^[1-5]$/.test(parsed.concurrency)) {
    return invalid('--concurrency must be an integer from 1 to 5.');
  }
  parsed.concurrency = parsed.concurrency === undefined
    ? Math.min(3, Math.max(1, availableParallelism())) : Number(parsed.concurrency);
  if (parsed.outPath) parsed.outPath = resolve(parsed.outPath);
  const alias = findOutputAlias(parsed.items, parsed.outPath);
  if (alias) {
    const { reason, detail, ...extra } = alias;
    return { error: formatUnverifiedCliReceipt(reason, detail, extra) };
  }
  return parsed;
}

export function buildMissingDiagramReceipt(type, diagramPath) {
  if (type === 'class' || type === 'flow' || type === 'lifecycle') {
    return { status: 'UNVERIFIED', reason: type === 'class' ? 'file-missing' : 'diagram-missing', diagramPath, violations: [] };
  }
  const common = {
    verdict: 'UNVERIFIED', status: 'UNVERIFIED', exitCode: 2,
    summary: 'Input diagram does not exist: ' + diagramPath,
    checks: [],
  };
  const violation = { check: 'input-exists', detail: 'missing file: ' + diagramPath };
  if (type === 'sequence') {
    return {
      ...common, violations: [{ viewId: 'global', ...violation }],
      warnings: [], advisories: [], panels: [], browser: null, url: null,
    };
  }
  if (type === 'scenario') {
    return { ...common, violations: [{ stepId: 'global', ...violation }], warnings: [], steps: [], url: null };
  }
  throw new TypeError('Unknown diagram type: ' + type);
}

function preflightItem({ type, diagramPath }, { stat, open, close }) {
  try {
    if (!stat(diagramPath).isFile()) {
      return formatUnverifiedCliReceipt('invalid-input-path', 'Input path is not a regular file', { diagramPath });
    }
    close(open(diagramPath, 'r'));
    return null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return buildMissingDiagramReceipt(type, diagramPath);
    return formatUnverifiedCliReceipt('input-unreadable', error.message, { diagramPath });
  }
}

export function planBatchLanes(items, concurrency) {
  if (concurrency <= 1) return { sensitive: [], regular: [...items], regularWorkers: concurrency };
  const sensitive = [];
  const regular = [];
  for (const item of items) {
    (item.type === 'lifecycle' || item.type === 'sequence' ? sensitive : regular).push(item);
  }
  regular.sort((a, b) => TYPE_COST[b.type] - TYPE_COST[a.type]);
  return { sensitive, regular, regularWorkers: Math.min(concurrency, regular.length) };
}

export async function executeBatchItems(items, {
  concurrency: requested,
  browserPath,
  outPath,
  cold = process.env.LIVE_DIAGRAM_HOST === 'cold',
  createHost = createBrowserHost,
  check = (item, opts) => lookupDiagramType(item.type).check(item.diagramPath, opts),
  stat = statSync,
  open = openSync,
  close = closeSync,
} = {}) {
  const results = new Array(items.length);
  const runnable = [];
  function record(index, receipt) {
    const { type, diagramPath } = items[index];
    results[index] = { type, diagramPath, exitCode: checkExit(receipt), receipt };
  }
  for (const [index, item] of items.entries()) {
    const unverified = preflightItem(item, { stat, open, close });
    if (unverified) record(index, unverified);
    else runnable.push({ ...item, index });
  }

  const concurrency = Math.min(cold ? 1 : (requested ?? 1), runnable.length);
  let hostReceipt = { mode: 'none' };
  let browser = null;
  let problem;
  async function verify(host) {
    const lanes = planBatchLanes(runnable, concurrency);
    async function worker(queue) {
      for (let item; (item = queue.shift()) !== undefined;) {
        let receipt;
        try {
          receipt = await check(item, { host, browserPath: host ? host.browserExe : browserPath });
        } catch (error) {
          receipt = formatUnverifiedCliReceipt('runtime-error', error.message, { diagramPath: item.diagramPath });
        }
        record(item.index, receipt);
      }
    }
    await Promise.all(Array.from({ length: lanes.regularWorkers }, () => worker(lanes.regular)));
    await worker(lanes.sensitive);
  }

  if (concurrency && cold) {
    hostReceipt = { mode: 'cold' };
    await verify(null);
    browser = {
      path: discoverBrowser(browserPath) ?? null,
      version: results.map(({ receipt }) => receipt.browser?.version ?? receipt.browser?.product).find(Boolean) ?? null,
    };
  } else if (concurrency) {
    const opening = Promise.resolve().then(() => createHost({ browserPath }));
    let stopping = false;
    const stop = code => () => {
      if (stopping) return;
      stopping = true;
      opening.then(host => host.close()).catch(() => {}).finally(() => process.exit(code));
    };
    const interrupt = stop(130);
    const terminate = stop(143);
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    try {
      let host;
      try {
        host = await opening;
      } catch (error) {
        const detail = error.message;
        const reason = ['browser-not-found', 'node-websocket-unavailable'].includes(detail)
          ? detail : 'cdp-browser-runtime-failure';
        problem = { reason, detail };
        hostReceipt = { mode: 'shared', error: detail };
        for (const { index, diagramPath } of runnable) {
          record(index, formatUnverifiedCliReceipt(reason, detail, { diagramPath }));
        }
      }
      if (host) {
        browser = { path: host.browserExe, version: host.browserVersion ?? null };
        let closeResult = null;
        try {
          await verify(host);
        } finally {
          try {
            closeResult = await host.close();
          } catch (error) {
            problem = { reason: 'host-close-failed', detail: error.message };
          }
          hostReceipt = { mode: 'shared', stats: host.stats(), close: closeResult };
          if (problem?.reason === 'host-close-failed') hostReceipt.closeError = problem.detail;
        }
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  }

  const passed = results.filter(item => item.exitCode === 0).length;
  const failed = results.filter(item => item.exitCode === 1).length;
  const unverified = results.length - passed - failed;
  const agg = {
    status: problem || unverified ? 'UNVERIFIED' : failed ? 'FAIL' : 'PASS',
    command: 'check-batch', total: items.length, passed, failed, unverified, concurrency, browser,
    host: hostReceipt, results, ...problem,
  };
  if (!outPath) return agg;
  const alias = findOutputAlias(items, outPath);
  if (alias) return { ...agg, ...alias, status: 'UNVERIFIED' };
  const written = writeReceiptSafe(agg, outPath);
  return written.ok ? agg : {
    ...agg, status: 'UNVERIFIED', reason: written.receipt.reason, outPath, detail: written.receipt.detail,
  };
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

  if (cmd === 'check-batch') {
    const parsed = parseBatchArgs(rest);
    const receipt = parsed.error ?? await executeBatchItems(parsed.items, parsed);
    console.log(JSON.stringify(receipt, null, 2));
    return checkExit(receipt);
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
    return checkExit(receipt);
  }

  console.error(`Unknown command "${cmd}".\n${usage()}`);
  return 2;
}

if (isMainModule(import.meta.url)) {
  // Host close can return a bounded cleanup result while filesystem work is
  // still pending. Let Node drain that work and flush the receipt before exit.
  process.exitCode = await runCli(process.argv.slice(2));
}
