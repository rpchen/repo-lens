import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export function browserProcessLimit(raw = process.env.LD_BROWSER_PROCESS_LIMIT, fallback = 3) {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error('LD_BROWSER_PROCESS_LIMIT must be a positive integer');
  }
  return Number(raw);
}

const tempKeys = ['TEMP', 'TMP', 'TMPDIR'];
const caseTemp = new AsyncLocalStorage();
const browserLimit = browserProcessLimit();

export function systemTempDirectory() {
  return process.env.LD_TEST_SYSTEM_TEMP ?? tmpdir();
}

export function regressionTempDirs(root = tmpdir()) {
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^(live-diagram-|rpr-browser-check-|rpr-interactive-test-|ld-regression-|ld-iso-temp-|chromium_chrome_BITS_)/.test(entry.name))
    .map(entry => entry.name).sort();
}

// Keep this test helper in sync with the copy in repo-product-research.
// Each skill can be installed and tested with separately versioned scripts.
export function suiteConcurrency(raw, cpus = availableParallelism()) {
  if (raw !== undefined && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
    throw new Error('Test concurrency must be a positive integer');
  }
  return cpus === 1 ? 1 : Number(raw ?? Math.max(1, Math.min(4, cpus - 1)));
}

export function parseSuiteArgs(argv, extra = []) {
  const args = {};
  const options = new Set(['concurrency', 'shuffle', 'case', 'shard', 'plan-shards', ...extra]);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].slice(2);
    const value = argv[i + 1];
    if (argv[i] !== '--' + key || !options.has(key)) throw new Error('Unknown test option: ' + argv[i]);
    if (Object.hasOwn(args, key)) throw new Error('Duplicate test option: ' + argv[i]);
    if (!value || value.startsWith('--')) throw new Error(argv[i] + ' requires a value');
    args[key] = value;
  }
  if (args.shard !== undefined) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(args.shard);
    const [index, count] = match ? match.slice(1).map(Number) : [];
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(index) || index > count) {
      throw new Error('--shard must be i/n with 1 <= i <= n');
    }
    if (args.case !== undefined || args['plan-shards'] !== undefined) {
      throw new Error('--shard cannot be combined with --case or --plan-shards');
    }
    args.shard = { index, count };
  }
  if (args['plan-shards'] !== undefined) {
    const raw = args['plan-shards'];
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || args.case !== undefined) {
      throw new Error('--plan-shards requires a positive integer and cannot be combined with --case');
    }
    args.shardPlan = Number(raw);
    delete args['plan-shards'];
  }
  const concurrency = suiteConcurrency(args.concurrency ?? process.env.LD_TEST_CONCURRENCY);
  return { ...args, concurrency: process.env.LD_TEST_CONCURRENCY === '1' ? 1 : concurrency };
}

// Preserve cwd, env, timeout and the per-stream buffer cap. Return the
// spawnSync result fields used by the existing assertions.
export function runProcessAsync(executable, args, options) {
  const scope = caseTemp.getStore();
  const env = options?.env ?? process.env;
  // Tests for production self-cleanup may explicitly choose their own TEMP.
  if (scope && tempKeys.every(key => env[key] === process.env[key])) {
    const temp = scope.root ??= mkdtempSync(join(tmpdir(), 'ld-regression-children-'));
    options = { ...options, env: { ...env, ...Object.fromEntries(tempKeys.map(key => [key, temp])) } };
  }
  const run = () => new Promise(resolve => {
    const child = execFile(executable, args, options, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({
        pid: child.pid ?? null,
        status, signal: child.signalCode, stdout: child.pid ? stdout : null, stderr: child.pid ? stderr : null, error,
      });
    });
    child.stdin?.end();
  });
  if (process.platform !== 'win32' || executable !== process.execPath) return run();
  const launchesBrowser = args.some((arg, index) => {
    const script = basename(arg);
    return script === 'cli.mjs' ? ['check', 'check-batch'].includes(args[index + 1])
      : /^check-(flow|class|lifecycle|sequence|scenario|report-browser)\.mjs$/.test(script);
  });
  return launchesBrowser ? withBrowserProcessSlot(run) : run();
}

// Limit cold Windows browser processes independently from the case budget.
// DOM leases, renderers and other subprocesses still use the case budget.
const browserProcessWaiters = [];
let activeBrowserProcesses = 0;
async function withBrowserProcessSlot(run) {
  if (process.env.LD_TEST_COORDINATOR === '1') return withCaseSlot(false, run, 0, 'browser');
  if (activeBrowserProcesses < browserLimit) activeBrowserProcesses += 1;
  else await new Promise(resolve => browserProcessWaiters.push(resolve));
  try {
    return await run();
  } finally {
    const next = browserProcessWaiters.shift();
    if (next) next();
    else activeBrowserProcesses -= 1;
  }
}

export async function mapSeries(items, fn) {
  const results = [];
  for (const item of items) results.push(await fn(item, results.length));
  return results;
}

function shuffle(items, seed) {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.codePointAt(0), 16777619);
  for (let i = items.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

let requestId = 0;
let cancelled = false;
const requests = new Map();
const coordinated = process.env.LD_TEST_COORDINATOR === '1';

function stopQueuedCases() {
  cancelled = true;
  for (const [id, request] of requests) {
    if (request.lane !== 'case') continue;
    requests.delete(id);
    request.resolve(false);
  }
}

function onMessage(message) {
  if (message?.regression === 'cancel') {
    stopQueuedCases();
    return;
  }
  if (message?.regression !== 'grant') return;
  const request = requests.get(message.id);
  if (!request) return;
  requests.delete(message.id);
  request.resolve(true);
}

function onDisconnect() {
  for (const request of requests.values()) request.reject(new Error('Regression coordinator disconnected'));
  requests.clear();
  process.off('message', onMessage);
}

function send(message) {
  if (process.connected) process.send(message, () => {});
}

if (coordinated) {
  process.on('message', onMessage);
  process.once('disconnect', onDisconnect);
  process.channel?.unref();
}

async function withCaseSlot(serial, run, cost, lane = 'case') {
  if (cancelled && lane === 'case') return;
  if (!process.connected) throw new Error('Regression coordinator disconnected');
  const id = ++requestId;
  const granted = await new Promise((resolve, reject) => {
    // Keep IPC live while waiting for the parent to grant a slot.
    process.channel?.ref();
    requests.set(id, { resolve, reject, lane });
    process.send({ regression: 'acquire', id, serial, lane, cost }, error => {
      if (error) onDisconnect();
    });
  });
  if (!granted) return;
  try {
    if (!cancelled || lane !== 'case') return await run();
  } finally {
    const release = () => send({ regression: 'release', id, lane });
    // Dependency continuations enqueue newly eligible cases before the parent
    // can fill the freed slot. Browser slots do not unlock case dependencies.
    if (lane === 'case') setImmediate(release);
    else release();
  }
}

// Standalone suites and their nested registries share the same case slots.
function createLocalCaseGate(limit) {
  const queue = [];
  let active = 0;
  let exclusive = false;

  function dispatch() {
    while (queue.length && !exclusive && active < limit) {
      const serialIndex = queue.findIndex(entry => entry.serial);
      if (serialIndex >= 0 && active) return;
      const next = serialIndex >= 0 ? serialIndex : queue.reduce((best, entry, index) =>
        entry.cost > queue[best].cost ? index : best, 0);
      const [entry] = queue.splice(next, 1);
      active += 1;
      exclusive = entry.serial;
      entry.run().then(entry.resolve, entry.reject).finally(() => {
        // Hold the slot until newly eligible dependants have joined the queue.
        setImmediate(() => {
          active -= 1;
          exclusive = false;
          dispatch();
        });
      });
    }
  }

  return (serial, run, cost) => new Promise((resolve, reject) => {
    queue.push({ serial, run, cost, resolve, reject });
    if (queue.length === 1) queueMicrotask(dispatch);
  });
}

export function createCaseRegistry(root) {
  const cases = [];
  function add(name, run, { serial = false, nested = false, after = [], cost = 0, shardCost = cost || 5 } = {}) {
    if (cases.some(entry => entry.name === name)) throw new Error('Duplicate case group: ' + name);
    const deps = after.map(dep => {
      const found = cases.find(entry => entry.name === dep);
      if (!found) throw new Error('Case group ' + name + ' depends on unregistered ' + dep);
      return found;
    });
    cases.push({ name, run, serial, nested, deps, cost, shardCost, index: cases.length });
  }

  function partition(count) {
    // A prerequisite and its consumers may share fixture state. Put the whole
    // dependency component on one runner and execute every group exactly once.
    const components = new Map(cases.map(entry => [entry, [entry]]));
    for (const entry of cases) {
      const group = components.get(entry);
      for (const dependency of entry.deps) {
        const other = components.get(dependency);
        if (group === other) continue;
        for (const member of other) {
          group.push(member);
          components.set(member, group);
        }
      }
    }
    const weighted = [...new Set(components.values())].map(entries => ({
      entries,
      weight: entries.reduce((sum, entry) => sum + entry.shardCost, 0),
    }));
    if (!Number.isSafeInteger(count) || count < 1 || count > weighted.length) {
      throw new Error(`Shard count must be between 1 and ${weighted.length} independent case groups`);
    }
    weighted.sort((a, b) => b.weight - a.weight);
    const buckets = Array.from({ length: count }, () => ({ entries: [], weight: 0 }));
    for (const group of weighted) {
      const bucket = buckets.reduce((lightest, candidate) => candidate.weight < lightest.weight ? candidate : lightest);
      bucket.entries.push(...group.entries);
      bucket.weight += group.weight;
    }
    for (const bucket of buckets) bucket.entries.sort((a, b) => a.index - b.index);
    return buckets;
  }

  function planShards(count) {
    return {
      groups: cases.map(entry => entry.name),
      shards: partition(count).map(({ entries, weight }, offset) => ({
        index: offset + 1, groups: entries.map(entry => entry.name), weight,
      })),
    };
  }

  async function run(options, parentExecution) {
    let selected = cases;
    if (options.shard) {
      const { index, count } = options.shard;
      selected = partition(count)[index - 1].entries;
    }
    if (options.case !== undefined) {
      const matches = cases.filter(entry => entry.name === options.case || entry.name.startsWith(options.case + '/'));
      if (!matches.length) throw new Error('Unknown case group: ' + options.case);
      const needed = new Set();
      const include = entry => {
        needed.add(entry);
        entry.deps.forEach(include);
      };
      matches.forEach(include);
      selected = cases.filter(entry => needed.has(entry));
    }
    const results = new Map();
    const schedule = [];
    const { concurrency } = options;
    if (!parentExecution && coordinated) process.channel?.ref();
    const registeredOrder = concurrency === 1;
    const useCost = !registeredOrder && options.shuffle === undefined;
    const execution = parentExecution ?? {
      temp: registeredOrder ? null : {},
      slot: coordinated ? withCaseSlot : createLocalCaseGate(concurrency),
    };

    async function execute(entry) {
      const work = join(root, 'group-' + (entry.index + 1));
      const output = [];
      const timing = { name: entry.name, serial: entry.serial, nested: entry.nested };
      const task = async () => {
        if (cancelled && !entry.nested) return;
        timing.startedAt = Number(process.hrtime.bigint()) / 1e6;
        schedule.push(timing);
        let error;
        try {
          mkdirSync(work);
          const temp = entry.serial ? null : execution.temp;
          const childExecution = entry.nested && entry.cost > 0 && useCost
            ? { ...execution, nestedPriority: entry.cost }
            : execution;
          await caseTemp.run(temp, () => entry.run(output, work, childExecution));
        } catch (caught) {
          error = caught;
          throw caught;
        } finally {
          timing.finishedAt = Number(process.hrtime.bigint()) / 1e6;
          if (!entry.nested && coordinated) {
            const failed = output.filter(result => result?.passed === false);
            if (error) failed.push({ name: entry.name, error: String(error) });
            if (failed.length && process.env.LD_TEST_FAIL_FAST === '1') stopQueuedCases();
            if (process.connected) {
              await new Promise(resolve => process.send({ regression: 'case-finished', ...timing, failed }, resolve));
            }
          }
        }
      };
      // The geometry wrapper delegates its slots to the nested cases.
      if (entry.nested || (registeredOrder && !coordinated)) await task();
      else {
        const cost = useCost ? Math.max(entry.cost, execution.nestedPriority ?? 0) : 0;
        if (useCost && execution.nestedPriority && !entry.serial) execution.nestedPriority = 0;
        await execution.slot(entry.serial, task, cost);
      }
      results.set(entry, output);
    }

    let subprocessTemp;
    try {
      if (registeredOrder) {
        if (!parentExecution && coordinated) send({ regression: 'case-ready' });
        for (const entry of selected) {
          if (cancelled) break;
          await execute(entry);
        }
      } else {
        const ordered = options.shuffle === undefined ? selected : shuffle([...selected], options.shuffle);
        const pending = new Map();
        function enqueue(entry) {
          if (!pending.has(entry)) {
            pending.set(entry, Promise.all(entry.deps.map(enqueue)).then(() => execute(entry)));
          }
          return pending.get(entry);
        }
        const scheduled = ordered.map(enqueue);
        if (!parentExecution && coordinated) {
          // Initial acquires are microtasks. Send readiness after they enter IPC.
          queueMicrotask(() => send({ regression: 'case-ready' }));
        }
        const completed = await Promise.allSettled(scheduled);
        const rejected = completed.find(result => result.status === 'rejected');
        if (rejected) throw rejected.reason;
      }
    } finally {
      const tempRoot = execution.temp?.root;
      if (!parentExecution && tempRoot) {
        const remainingBeforeCleanup = regressionTempDirs(tempRoot);
        // Every registered command has settled. Keep any failure to remove this
        // owned directory visible, without sweeping the caller's TEMP.
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
        if (existsSync(tempRoot)) throw new Error('Concurrent subprocess TEMP remains: ' + tempRoot);
        subprocessTemp = { root: tempRoot, remainingBeforeCleanup, removed: true };
      }
      if (!parentExecution && coordinated) process.channel?.unref();
    }
    return { results: selected.flatMap(entry => results.get(entry) ?? []), schedule, subprocessTemp, cancelled };
  }
  return { add, run, planShards };
}
