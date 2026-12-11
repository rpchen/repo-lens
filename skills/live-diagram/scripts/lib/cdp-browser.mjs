/**
 * Shared headless Chromium CDP driver, browser discovery, and safe receipt CLI
 * helpers for live-diagram checkers. Zero external dependencies (Node.js >= 22.4).
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, rmSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve, dirname, basename, join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const BROWSER_ENV_PRIORITY = [
  'LIVE_DIAGRAM_BROWSER_PATH',
  'CHROME_PATH',
  'CHROMIUM_PATH',
  'EDGE_PATH',
  'RPR_BROWSER_PATH',
];

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function samePath(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Checks whether outPath resolves to the same file identity as inputPath,
 * guarding against Windows case differences, symlinks/junctions, and hardlinks.
 */
export function isSameFileIdentity(inputPath, outPath) {
  if (samePath(inputPath, outPath)) return true;
  try {
    const realIn = realpathSync(inputPath);
    if (existsSync(outPath)) {
      const realOut = realpathSync(outPath);
      if (samePath(realIn, realOut)) return true;
      const stIn = statSync(realIn, { bigint: true });
      const stOut = statSync(realOut, { bigint: true });
      if (stIn.ino !== 0n && stOut.ino !== 0n && stIn.dev === stOut.dev && stIn.ino === stOut.ino) {
        return true;
      }
    } else {
      const parentDir = dirname(resolve(outPath));
      if (existsSync(parentDir)) {
        const cand = resolve(realpathSync(parentDir), basename(outPath));
        if (samePath(realIn, cand)) return true;
      }
    }
  } catch {}
  return false;
}

export function parseCheckCli(argv, usageLine) {
  let diagramPath = null;
  let browserPath = null;
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--browser') {
      if (browserPath !== null) return { error: 'duplicate option: --browser' };
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) return { error: 'option --browser requires a non-empty path argument' };
      browserPath = val;
      i += 1;
    } else if (a === '--out') {
      if (outPath !== null) return { error: 'duplicate option: --out' };
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) return { error: 'option --out requires a non-empty path argument' };
      outPath = val;
      i += 1;
    } else if (a.startsWith('-')) {
      return { error: `unknown option: ${a}` };
    } else if (!diagramPath) {
      diagramPath = a;
    } else {
      return { error: `unexpected argument: ${a}` };
    }
  }
  if (!diagramPath) return { error: usageLine, reason: 'invalid-cli-args' };
  const resolvedDiagram = resolve(diagramPath);
  const resolvedOut = outPath ? resolve(outPath) : null;
  if (resolvedOut && isSameFileIdentity(resolvedDiagram, resolvedOut)) {
    return {
      error: '--out resolves to the same file identity as the input diagram',
      reason: 'output-aliases-input',
      diagramPath: resolvedDiagram,
      outPath: resolvedOut,
    };
  }
  return { diagramPath: resolvedDiagram, browserPath, outPath: resolvedOut };
}

export function formatUnverifiedCliReceipt(reason, detail, extra = {}) {
  return {
    status: 'UNVERIFIED',
    reason,
    ...extra,
    detail,
    violations: [],
  };
}

/**
 * Safely writes a JSON receipt to outPath without overwriting the input diagram
 * (even via hardlink/symlink aliases). Returns { ok, receipt }.
 */
export function writeReceiptSafe(receipt, outPath, diagramPath) {
  if (!outPath) return { ok: true, receipt };
  if (diagramPath && isSameFileIdentity(diagramPath, outPath)) {
    return {
      ok: false,
      receipt: {
        status: 'UNVERIFIED',
        reason: 'output-aliases-input',
        diagramPath,
        outPath,
        detail: '--out resolves to the same file identity as the input diagram',
        violations: [],
      },
    };
  }
  const text = JSON.stringify(receipt, null, 2);
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, 'utf8');
    return { ok: true, receipt };
  } catch (err) {
    return {
      ok: false,
      receipt: {
        status: 'UNVERIFIED',
        reason: 'output-write-failed',
        diagramPath,
        outPath,
        detail: err.message,
        violations: [],
      },
    };
  }
}

export function chromiumCacheDirectories(names) {
  return names.filter(name => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
}

export function linuxBrowserCandidates(paths, realpath = realpathSync) {
  const regular = [];
  const snap = [];
  for (const path of paths) {
    try {
      const target = realpath(path);
      (target.startsWith('/snap/') ? snap : regular).push(path);
    } catch {}
  }
  return [...regular, ...snap];
}

export function linuxBrowserFlags(platform, uid, noSandbox) {
  if (platform !== 'linux') return [];
  return ['--disable-dev-shm-usage', ...(uid === 0 || noSandbox === '1' ? ['--no-sandbox'] : [])];
}

export function discoverBrowser(explicitPath) {
  if (explicitPath) {
    try { return existsSync(explicitPath) && statSync(explicitPath).isFile() ? explicitPath : null; } catch { return null; }
  }
  for (const envKey of BROWSER_ENV_PRIORITY) {
    const val = process.env[envKey];
    try { if (val && existsSync(val) && statSync(val).isFile()) return val; } catch {}
  }

  const cacheRoots = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) cacheRoots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    cacheRoots.push(join(process.env.LOCALAPPDATA, 'ms-playwright'));
  } else if (process.platform === 'darwin') {
    cacheRoots.push(join(homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else {
    cacheRoots.push(join(homedir(), '.cache', 'ms-playwright'));
  }

  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    try {
      const dirs = chromiumCacheDirectories(readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory()).map(entry => entry.name));
      for (const dir of dirs) {
        const candidates = process.platform === 'win32'
          ? [join(root, dir, 'chrome-win64', 'chrome.exe'), join(root, dir, 'chrome-win', 'chrome.exe')]
          : process.platform === 'darwin'
            ? [
                join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
                join(root, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
              ]
            : [join(root, dir, 'chrome-linux', 'chrome')];
        for (const c of candidates) {
          if (existsSync(c)) return c;
        }
      }
    } catch {}
  }

  const systemCandidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : linuxBrowserCandidates(['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium', 'microsoft-edge']
          .map(name => '/usr/bin/' + name));

  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

const traceFile = process.env.LIVE_DIAGRAM_TRACE_FILE;
const traceIdentity = traceFile && (() => {
  let ctx;
  try { ctx = JSON.parse(process.env.LIVE_DIAGRAM_TRACE_CTX ?? '{}'); } catch {}
  return {
    v: 1,
    run: typeof ctx?.run === 'string' && ctx.run ? ctx.run : String(process.pid),
    pid: process.pid,
    ppid: process.ppid,
    ...(typeof ctx?.suite === 'string' && { suite: ctx.suite }),
    ...(typeof ctx?.case === 'string' && { case: ctx.case }),
  };
})();

function endSpan(start, kind, ok, method, extra) {
  if (start === undefined) return;
  const ms = performance.now() - start;
  try {
    appendFileSync(traceFile, JSON.stringify({
      ...traceIdentity, kind, method, ms, ok, t0: performance.timeOrigin + start, extra,
    }) + '\n');
  } catch {
    // Timing is best effort. A trace sink must never affect the browser or receipt.
  }
}

function observeSpan(promise, start, kind, method) {
  if (start !== undefined) {
    promise.then(
      () => endSpan(start, kind, true, method),
      () => endSpan(start, kind, false, method),
    );
  }
  return promise;
}

function cdpKind(method) {
  switch (method) {
    case 'Target.createBrowserContext':
    case 'Target.disposeBrowserContext':
      return 'context';
    case 'Target.createTarget':
    case 'Target.attachToTarget':
    case 'Target.closeTarget':
      return 'page';
    case 'Page.navigate':
      return 'navigate';
    case 'Page.captureScreenshot':
      return 'flush';
    default:
      return 'cdp';
  }
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.eventListeners = new Map();
    this.closed = false;
  }
  _rejectAll(reason) {
    this.closed = true;
    for (const { rej, timer } of this.pending.values()) {
      clearTimeout(timer);
      rej(new Error(reason));
    }
    this.pending.clear();
    for (const list of this.eventWaiters.values()) {
      for (const { rej, timer } of list) {
        clearTimeout(timer);
        rej(new Error(reason));
      }
    }
    this.eventWaiters.clear();
  }
  connect(timeoutMs = 10000) {
    const start = traceFile ? performance.now() : undefined;
    const connection = new Promise((resolveConn, rejectConn) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          rejectConn(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolveConn();
        }
      });
      ws.addEventListener('error', err => {
        const msg = err?.message || 'CDP WebSocket error';
        this.lastClose = {
          event: 'error',
          code: err?.code ?? null,
          reason: err?.reason || null,
          wasClean: typeof err?.wasClean === 'boolean' ? err.wasClean : null,
          message: err?.error?.message || msg,
          at: Date.now(),
        };
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConn(new Error(msg));
        }
        this._rejectAll(msg);
      });
      ws.addEventListener('close', ev => {
        this.lastClose = {
          event: 'close',
          code: ev?.code ?? null,
          reason: ev?.reason || null,
          wasClean: typeof ev?.wasClean === 'boolean' ? ev.wasClean : null,
          message: ev?.message || null,
          at: Date.now(),
        };
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConn(new Error('CDP WebSocket closed before open'));
        }
        this._rejectAll('CDP WebSocket closed');
      });
      ws.addEventListener('message', ev => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { res, rej, timer: cmdTimer } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(cmdTimer);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        } else if (msg.method) {
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) for (const fn of listeners) fn(msg.params, msg.sessionId);
          if (this.eventWaiters.has(msg.method)) {
            const list = this.eventWaiters.get(msg.method);
            const remaining = [];
            for (const waiter of list) {
              if (!waiter.matches || waiter.matches(msg.params, msg.sessionId)) {
                clearTimeout(waiter.timer);
                waiter.res(msg.params);
              } else remaining.push(waiter);
            }
            if (remaining.length) this.eventWaiters.set(msg.method, remaining);
            else this.eventWaiters.delete(msg.method);
          }
        }
      });
    });
    return observeSpan(connection, start, 'connect');
  }
  onEvent(method, fn) {
    const list = this.eventListeners.get(method) ?? [];
    list.push(fn);
    this.eventListeners.set(method, list);
  }
  offEvent(method, fn) {
    const remaining = (this.eventListeners.get(method) ?? []).filter(listener => listener !== fn);
    if (remaining.length) this.eventListeners.set(method, remaining);
    else this.eventListeners.delete(method);
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    const start = traceFile ? performance.now() : undefined;
    const kind = traceFile ? cdpKind(method) : undefined;
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return observeSpan(Promise.reject(new Error(`CDP session not open for ${method}`)), start, kind, method);
    }
    const command = new Promise((res, rej) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { res, rej, timer });
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(err);
      }
    });
    return observeSpan(command, start, kind, method);
  }
  waitForEvent(method, timeoutMs = 15000, matches) {
    const start = traceFile ? performance.now() : undefined;
    const kind = method === 'Page.loadEventFired' || method === 'Page.lifecycleEvent' ? 'navigate' : 'wait';
    if (this.closed) {
      return observeSpan(Promise.reject(new Error(`CDP session closed before event ${method}`)), start, kind, method);
    }
    const event = new Promise((res, rej) => {
      const timer = setTimeout(() => {
        const list = this.eventWaiters.get(method);
        if (list) this.eventWaiters.set(method, list.filter(x => x.timer !== timer));
        rej(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const list = this.eventWaiters.get(method) ?? [];
      list.push({ res, rej, timer, matches });
      this.eventWaiters.set(method, list);
    });
    return observeSpan(event, start, kind, method);
  }
  async eval(expression, sessionId = undefined, timeoutMs = 15000) {
    const out = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, timeoutMs);
    if (out.exceptionDetails) {
      const msg = out.exceptionDetails.exception?.description || out.exceptionDetails.text || 'Runtime evaluation error';
      throw new Error(msg);
    }
    return out.result?.value;
  }
  close() {
    try { this.ws?.close(); } catch {}
    this._rejectAll('CDP session closed by caller');
  }
}

function waitForProcessExit(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(res => {
    let done = false;
    const finish = ok => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('close', onExit);
        res(ok);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const onExit = () => finish(true);
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

export async function terminateBrowserAndCleanProfile(child, session, profileDir) {
  const start = traceFile ? performance.now() : undefined;
  let exited = true;
  let exitedBeforeKill = null;
  let killUsed = false;
  let taskkillUsed = false;
  if (session && !session.closed) {
    try { await session.send('Browser.close', {}, undefined, 2000); } catch {}
    session.close();
  }
  if (child) {
    exited = await waitForProcessExit(child, 2000);
    exitedBeforeKill = exited;
    if (!exited) {
      killUsed = true;
      try { child.kill(); } catch {}
      exited = await waitForProcessExit(child, 2500);
    }
    if (!exited && process.platform === 'win32' && child.pid) {
      taskkillUsed = true;
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      exited = await waitForProcessExit(child, 1500);
    }
  }
  if (session || child) endSpan(start, 'teardown', exited);
  if (profileDir && existsSync(profileDir)) {
    const removeStart = traceFile ? performance.now() : undefined;
    let attempts = 0;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      attempts += 1;
      try {
        rmSync(profileDir, { recursive: true, force: true });
        if (!existsSync(profileDir)) break;
      } catch {}
      await sleep(100);
    }
    if (traceFile) endSpan(removeStart, 'rmdir', !existsSync(profileDir), undefined, { retries: attempts - 1 });
  }
  return {
    exited,
    exitedBeforeKill,
    killUsed,
    taskkillUsed,
    exitCode: child?.exitCode ?? null,
    signalCode: child?.signalCode ?? null,
  };
}

export function launchBrowser(browserExe, userDataDir, timeoutMs = 15000) {
  const start = traceFile ? performance.now() : undefined;
  const launch = new Promise((resolveLaunch, rejectLaunch) => {
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--allow-file-access-from-files',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,960',
      ...linuxBrowserFlags(process.platform, process.getuid?.(), process.env.LIVE_DIAGRAM_NO_SANDBOX),
      'about:blank',
    ];
    const child = spawn(browserExe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = Buffer.alloc(0);
    const getStderrTail = () => stderr.toString('utf8');
    let settled = false;
    const failLaunch = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err.child = child;
      rejectLaunch(err);
    };
    const timer = setTimeout(() => {
      failLaunch(new Error(`Browser launch timed out; stderr=${getStderrTail().slice(-400)}`));
    }, timeoutMs);
    child.on('error', err => failLaunch(err));
    child.stderr.on('data', chunk => {
      const tail = chunk.length >= 4096 ? chunk : Buffer.concat([stderr, chunk]);
      stderr = Buffer.from(tail.subarray(-4096));
      if (settled) return;
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(getStderrTail());
      if (m) {
        settled = true;
        clearTimeout(timer);
        const wsUrl = m[1];
        const portMatch = /:(\d+)\//.exec(wsUrl);
        resolveLaunch({ child, browserWsUrl: wsUrl, port: portMatch ? Number(portMatch[1]) : null, getStderrTail });
      }
    });
    child.on('exit', code => {
      failLaunch(new Error(`Browser exited prematurely (${code}); stderr=${getStderrTail().slice(-400)}`));
    });
  });
  return observeSpan(launch, start, 'launch');
}

export async function evalInBrowser(htmlPath, expression, opts = {}) {
  const host = opts.host;
  if (host && !opts.fresh && process.env.LIVE_DIAGRAM_HOST !== 'cold'
      && (!opts.browserPath || samePath(opts.browserPath, host.browserExe))) {
    return host.withPage({
      ...opts,
      url: pathToFileURL(resolve(htmlPath)).href,
      timeoutMs: Number.isFinite(opts.navTimeoutMs) ? opts.navTimeoutMs : 15000,
      fallback: () => evalInBrowser(htmlPath, expression, { ...opts, host: null }),
    }, (session, sessionId) => typeof opts.run === 'function' ? opts.run(session, sessionId)
      : session.eval(expression, sessionId, Number.isFinite(opts.evalTimeoutMs) ? opts.evalTimeoutMs : 10000));
  }
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('node-websocket-unavailable');
  }
  const absPath = resolve(htmlPath);
  const browserExe = discoverBrowser(opts.browserPath ?? null);
  if (!browserExe) throw new Error('browser-not-found');
  const profileDir = mkdtempSync(join(tmpdir(), 'live-diagram-profile-'));
  let child = null;
  let session = null;
  const connectTimeout = Number.isFinite(opts.connectTimeoutMs) ? opts.connectTimeoutMs : 10000;
  const navTimeout = Number.isFinite(opts.navTimeoutMs) ? opts.navTimeoutMs : 15000;
  const evalTimeout = Number.isFinite(opts.evalTimeoutMs) ? opts.evalTimeoutMs : 10000;
  try {
    const launched = await launchBrowser(browserExe, profileDir, navTimeout);
    child = launched.child;
    session = new CdpSession(launched.browserWsUrl);
    await session.connect(connectTimeout);
    const { targetId } = await session.send('Target.createTarget', { url: 'about:blank' }, undefined, connectTimeout);
    const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: true }, undefined, connectTimeout);
    await session.send('Page.enable', {}, sessionId, connectTimeout);
    await session.send('Runtime.enable', {}, sessionId, connectTimeout);
    if (opts.enableNetwork) {
      await session.send('Network.enable', {}, sessionId, connectTimeout);
    }
    if (opts.viewport && opts.viewport.width > 0 && opts.viewport.height > 0) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: opts.viewport.width,
        height: opts.viewport.height,
        deviceScaleFactor: 1,
        mobile: opts.viewport.width <= 480,
      }, sessionId, connectTimeout);
    }
    if (typeof opts.beforeNavigate === 'function') {
      await opts.beforeNavigate(session, sessionId);
    }
    const navUrl = pathToFileURL(absPath).href + (opts.hash ? (opts.hash.startsWith('#') ? opts.hash : `#${opts.hash}`) : '');
    const loaded = session.waitForEvent('Page.loadEventFired', navTimeout);
    await Promise.all([
      loaded,
      session.send('Page.navigate', { url: navUrl }, sessionId, navTimeout),
    ]);
    if (typeof opts.run === 'function') return await opts.run(session, sessionId);
    return await session.eval(expression, sessionId, evalTimeout);
  } catch (err) {
    if (!child && err?.child) child = err.child;
    throw err;
  } finally {
    await terminateBrowserAndCleanProfile(child, session, profileDir);
  }
}


const defaultHostIo = {
  launch: launchBrowser,
  session: url => new CdpSession(url),
  mkdirProfile: root => mkdtempSync(join(root, 'live-diagram-host-')),
  remove: path => rm(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }),
  processExists: pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  },
  killTree: child => new Promise(resolveKill => {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      killer.kill();
      resolveKill(false);
    }, 1500);
    killer.once('error', () => { clearTimeout(timer); resolveKill(false); });
    killer.once('exit', code => { clearTimeout(timer); resolveKill(code === 0); });
  }),
  platform: process.platform,
};

function isAlive(child) {
  return Boolean(child?.pid) && child.exitCode === null && child.signalCode === null;
}

async function within(promise, ms, timeoutValue) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolveTimeout => {
      timer = setTimeout(resolveTimeout, ms, timeoutValue);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanHost(snapshot, io) {
  const start = performance.now();
  const { child, control, profileDir } = snapshot;
  let taskkillUsed = false;
  let taskkillOk;
  try {
    if (isAlive(child)) {
      if (control && !control.closed) {
        void control.send('Browser.close', {}, undefined, 2000).catch(() => {});
      }
      await waitForProcessExit(child, 2000);
      if (isAlive(child) && io.platform === 'win32') {
        taskkillUsed = true;
        const killDeadline = performance.now() + 1500;
        taskkillOk = await within(io.killTree(child).catch(() => false), 1500, false);
        const remaining = killDeadline - performance.now();
        if (isAlive(child) && io.processExists(child.pid) && remaining > 0) {
          await waitForProcessExit(child, remaining);
        }
      } else if (isAlive(child)) {
        try { child.kill(); } catch {}
        await waitForProcessExit(child, 1500);
      }
    }
  } finally {
    control?.close();
  }
  // Windows can report taskkill success before Node delivers the child exit event.
  // A successful taskkill alone does not confirm the process has stopped.
  const exitConfirmed = () => !isAlive(child) || (taskkillUsed && !io.processExists(child.pid));
  const exitedBeforeRemoval = exitConfirmed();
  endSpan(traceFile ? start : undefined, 'teardown', exitedBeforeRemoval, undefined, { taskkillUsed, taskkillOk });
  const removeStart = traceFile ? performance.now() : undefined;
  const removed = await within(Promise.resolve().then(() => io.remove(profileDir)).then(() => true, () => false), 2500, null);
  endSpan(removeStart, 'rmdir', removed === true, undefined, { rmTimedOut: removed === null });
  return { exited: exitedBeforeRemoval || exitConfirmed(), taskkillUsed, ...(taskkillUsed && { taskkillOk }), profileRemoved: removed === true,
    rmTimedOut: removed === null, cleanupMs: performance.now() - start };
}

export class Lease {
  #targetId;
  #pageOpened = false;
  #lifecycleEnabled = false;

  constructor(session, browserContextId, timeoutMs) {
    const send = session.send.bind(session);
    session.send = (method, ...args) => {
      if (method === 'Browser.close') throw new Error('Browser.close is forbidden on a browser lease');
      return send(method, ...args);
    };
    this.session = session;
    this.browserContextId = browserContextId;
    this.timeoutMs = timeoutMs;
  }

  async newPage({ viewport, enableNetwork, beforeNavigate } = {}) {
    if (this.#pageOpened) throw new Error('A browser lease may attach only one page');
    this.#pageOpened = true;
    const { session, timeoutMs, browserContextId } = this;
    const { targetId } = await session.send('Target.createTarget', { url: 'about:blank', browserContextId }, undefined, timeoutMs);
    this.#targetId = targetId;
    const { sessionId } = await session.send('Target.attachToTarget', { targetId, flatten: true }, undefined, timeoutMs);
    await session.send('Page.enable', {}, sessionId, timeoutMs);
    await session.send('Runtime.enable', {}, sessionId, timeoutMs);
    if (enableNetwork) await session.send('Network.enable', {}, sessionId, timeoutMs);
    if (viewport?.width > 0 && viewport?.height > 0) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: viewport.height,
        deviceScaleFactor: 1, mobile: viewport.width <= 480,
      }, sessionId, timeoutMs);
    }
    if (typeof beforeNavigate === 'function') await beforeNavigate(session, sessionId);
    return { targetId, sessionId };
  }

  async navigate(sessionId, url, { hash, timeoutMs = 15000 } = {}) {
    const absoluteUrl = url + (hash ? (hash.startsWith('#') ? hash : '#' + hash) : '');
    const { session } = this;
    const deadline = performance.now() + timeoutMs;
    const remainingMs = () => Math.max(1, deadline - performance.now());
    if (!this.#lifecycleEnabled) {
      await session.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId, remainingMs());
      this.#lifecycleEnabled = true;
    }
    // Chrome can emit load before the navigate reply. Correlate the exact document,
    // including fast loads and later events from about:blank or an embedded frame.
    const loads = [];
    const record = (event, id) => {
      if (id === sessionId && event.name === 'load') loads.push(event);
    };
    session.onEvent('Page.lifecycleEvent', record);
    try {
      const { frameId, loaderId, errorText } = await session.send('Page.navigate', { url: absoluteUrl }, sessionId, remainingMs());
      if (errorText) throw new Error(errorText);
      if (!loaderId) return; // Same-document navigation has no new load event.
      const matchesDocument = event => event.name === 'load'
        && event.frameId === frameId && event.loaderId === loaderId;
      if (!loads.some(matchesDocument)) {
        await session.waitForEvent('Page.lifecycleEvent', remainingMs(),
          (event, id) => id === sessionId && matchesDocument(event));
      }
    } finally {
      session.offEvent('Page.lifecycleEvent', record);
    }
  }

  async close() {
    const { session, browserContextId } = this;
    try {
      if (this.#targetId && !session.closed) {
        await session.send('Target.closeTarget', { targetId: this.#targetId }, undefined, 1500).catch(() => {});
      }
      if (!session.closed) {
        await session.send('Target.disposeBrowserContext', { browserContextId }, undefined, 1500).catch(() => {});
      }
    } finally {
      session.close();
    }
  }
}

export class BrowserHost {
  #options;
  #io;
  #snapshot;
  #state = 'restarting';
  #pending;
  #closing;
  #counts = { launches: 0, restarts: 0, leasesOpened: 0, leasesActive: 0, contextFallbacks: 0 };
  #cleanups = [];
  #leases = new Set();

  constructor(options, io = defaultHostIo) {
    this.#options = options;
    this.#io = io;
  }

  get state() { return this.#state; }
  get browserExe() { return this.#options.browserPath; }
  get browserVersion() { return this.#snapshot?.browserVersion; }
  get wsUrl() { return this.#snapshot?.wsUrl; }
  get profileDir() { return this.#snapshot?.profileDir; }
  get child() { return this.#snapshot?.child; }

  stats() { return { ...this.#counts }; }

  #cleanup(snapshot) {
    if (!snapshot) return undefined;
    if (!snapshot.cleanup) {
      snapshot.cleanup = cleanHost(snapshot, this.#io);
      this.#cleanups.push(snapshot.cleanup);
    }
    return snapshot.cleanup;
  }

  async #launch() {
    const { browserPath, profileRoot, launchTimeoutMs } = this.#options;
    const snapshot = { profileDir: this.#io.mkdirProfile(profileRoot), crashed: false };
    try {
      const { child, browserWsUrl } = await this.#io.launch(browserPath, snapshot.profileDir, launchTimeoutMs);
      snapshot.child = child;
      snapshot.wsUrl = browserWsUrl;
      snapshot.control = this.#io.session(browserWsUrl);
      child.once('exit', () => this.#crash(snapshot));
      await snapshot.control.connect(launchTimeoutMs);
      snapshot.browserVersion = (await snapshot.control.send('Browser.getVersion', {}, undefined, launchTimeoutMs)).product;
      if (!isAlive(child)) throw new Error('browser-crashed');
      this.#counts.launches += 1;
      return snapshot;
    } catch (error) {
      snapshot.child ??= error.child;
      await this.#cleanup(snapshot);
      throw error;
    }
  }

  #crash(snapshot) {
    snapshot.crashed = true;
    for (const lease of this.#leases) {
      if (lease.snapshot === snapshot) lease.cancel('browser-crashed');
    }
    if (this.#state !== 'active' || this.#snapshot !== snapshot) return;
    this.#state = this.#counts.restarts < 1 ? 'restarting' : 'closed';
    this.#cleanup(snapshot);
  }

  #start() {
    const pending = (async () => {
      try {
        const snapshot = await this.#launch();
        this.#snapshot = snapshot;
        if (this.#state === 'closing') await this.#cleanup(snapshot);
        else this.#state = 'active';
        return snapshot;
      } catch (error) {
        if (this.#state !== 'closing') this.#state = 'closed';
        throw error;
      } finally {
        this.#pending = undefined;
      }
    })();
    this.#pending = pending;
    return pending;
  }

  async initialize() {
    if (!this.#snapshot && !this.#pending && this.#state === 'restarting') await this.#start();
    return this;
  }

  async #borrow() {
    if (this.#state === 'active' && !isAlive(this.#snapshot.child)) this.#crash(this.#snapshot);
    if (this.#state === 'restarting') {
      if (!this.#pending) {
        this.#counts.restarts += 1;
        this.#start();
      }
      await this.#pending;
    }
    if (this.#state !== 'active') throw new Error('browser-host-' + this.#state);
    return this.#snapshot;
  }

  async lease(fn, { connectTimeoutMs = 10000, fallback } = {}) {
    const snapshot = await this.#borrow();
    if (this.#state !== 'active') throw new Error('browser-host-' + this.#state);
    if (!isAlive(snapshot.child)) throw new Error('browser-crashed');
    const session = this.#io.session(snapshot.wsUrl);
    let lease;
    let rejectCrash;
    const crashed = new Promise((_, reject) => { rejectCrash = reject; });
    const inFlight = {
      snapshot, cancel: reason => {
        rejectCrash(new Error(reason));
        session.close();
      },
    };
    this.#leases.add(inFlight);
    let fallbackError;
    let result;
    try {
      const run = async () => {
        await session.connect(connectTimeoutMs);
        let context;
        try {
          context = await session.send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, connectTimeoutMs);
        } catch (error) {
          if (!fallback || session.closed || snapshot.crashed || this.#state !== 'active') throw error;
          session.close();
          this.#counts.contextFallbacks += 1;
          fallbackError = error;
          return undefined;
        }
        if (this.#state !== 'active') throw new Error('browser-host-' + this.#state);
        lease = new Lease(session, context.browserContextId, connectTimeoutMs);
        this.#counts.leasesOpened += 1;
        this.#counts.leasesActive += 1;
        return fn(lease);
      };
      result = await Promise.race([run(), crashed]);
    } catch (error) {
      if (snapshot.crashed || !isAlive(snapshot.child)) throw new Error('browser-crashed', { cause: error });
      if (session.closed && error instanceof Error) error.browserLeaseDisconnected = true;
      throw error;
    } finally {
      this.#leases.delete(inFlight);
      if (lease) {
        try { await lease.close(); } finally { this.#counts.leasesActive -= 1; }
      } else session.close();
    }
    return fallbackError ? fallback(fallbackError) : result;
  }

  withPage(pageOpts, fn) {
    return this.lease(async lease => {
      const { sessionId } = await lease.newPage(pageOpts);
      if (pageOpts.url) await lease.navigate(sessionId, pageOpts.url, pageOpts);
      return fn(lease.session, sessionId, lease);
    }, pageOpts);
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#state = 'closing';
    const pending = this.#pending;
    this.#closing = (async () => {
      try {
        await pending?.catch(() => {});
        for (const lease of this.#leases) lease.cancel('browser-host-closing');
        await this.#cleanup(this.#snapshot);
        const results = await Promise.all(this.#cleanups);
        const escalated = results.filter(result => result.taskkillUsed);
        return {
          exited: results.every(result => result.exited),
          taskkillUsed: escalated.length > 0,
          ...(escalated.length && { taskkillOk: escalated.every(result => result.taskkillOk) }),
          profileRemoved: results.every(result => result.profileRemoved),
          rmTimedOut: results.some(result => result.rmTimedOut),
          cleanupMs: results.reduce((sum, result) => sum + result.cleanupMs, 0),
        };
      } finally {
        this.#state = 'closed';
      }
    })();
    return this.#closing;
  }
}

export async function createBrowserHost(opts = {}) {
  if (typeof globalThis.WebSocket !== 'function') throw new Error('node-websocket-unavailable');
  const browserPath = discoverBrowser(opts.browserPath);
  if (!browserPath) throw new Error('browser-not-found');
  const options = { browserPath, profileRoot: resolve(opts.profileRoot ?? tmpdir()), launchTimeoutMs: opts.launchTimeoutMs ?? 15000 };
  return new BrowserHost(options).initialize();
}

export async function withBrowser(opts, fn) {
  if (process.env.LIVE_DIAGRAM_HOST === 'cold' || opts.fresh) return fn(null);
  if (opts.host && (!opts.browserPath || samePath(opts.browserPath, opts.host.browserExe))) return fn(opts.host);
  const opening = createBrowserHost(opts);
  const stop = code => () => {
    opening.then(host => host.close()).catch(() => {}).finally(() => process.exit(code));
  };
  const interrupt = stop(130);
  const terminate = stop(143);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  let host;
  try {
    host = await opening;
    return await fn(host);
  } finally {
    try {
      if (host) {
        const closed = await host.close();
        // Cleanup has its own receipt and residual-directory gate. It must not
        // replace the callback's verdict or its original browser error.
        opts.onClose?.({ stats: host.stats(), close: closed });
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  }
}

function defaultFlushMode() {
  return process.env.LIVE_DIAGRAM_FLUSH_MODE ?? 'png';
}

function flushWithTimeout(session, sessionId, mode, timeoutMs) {
  if (mode === 'raf') {
    const start = traceFile ? performance.now() : undefined;
    return observeSpan(session.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))', sessionId, timeoutMs),
      start, 'flush', 'double-rAF');
  }
  const screenshot = mode === 'clip-jpeg'
    ? { format: 'jpeg', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }
    : { format: 'png' };
  return session.send('Page.captureScreenshot', screenshot, sessionId, timeoutMs);
}

export async function flushFrame(session, sessionId, mode = defaultFlushMode()) {
  return flushWithTimeout(session, sessionId, mode, 15000);
}

// Poll in the page so a short condition does not need repeated CDP round trips.
export async function pollPageCondition(test, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (test()) return true;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(12, remaining)));
  }
}

// A condition timeout is an observation, not a browser failure. The next
// DOM sample still goes through the caller's original assertions.
export function waitForPageCondition(session, sessionId, expression, timeoutMs) {
  return session.eval('(' + pollPageCondition.toString() + ')(() => (' + expression + '), ' + timeoutMs + ')', sessionId);
}

export async function waitFor(session, sessionId, predicateExpr, { timeoutMs, intervalMs = 50, flush = false }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (flush) await flushWithTimeout(session, sessionId, defaultFlushMode(), Math.max(1, deadline - performance.now()));
    const available = deadline - performance.now();
    if (available <= 0) break;
    const value = await session.eval(predicateExpr, sessionId, available);
    if (value) return value;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await sleep(Math.min(remaining, intervalMs));
  }
  throw new Error('Browser predicate timed out after ' + timeoutMs + 'ms');
}
