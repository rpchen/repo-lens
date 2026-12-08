/**
 * Shared headless Chromium CDP driver, browser discovery, and safe receipt CLI
 * helpers for live-diagram checkers. Zero external dependencies (Node.js >= 22.4).
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, rmSync, mkdirSync, statSync, realpathSync } from 'node:fs';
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
      const dirs = readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^chromium-\d+/.test(d.name))
        .map(d => d.name)
        .sort()
        .reverse();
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
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge'];

  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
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
    return new Promise((resolveConn, rejectConn) => {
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
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConn(new Error(msg));
        }
        this._rejectAll(msg);
      });
      ws.addEventListener('close', () => {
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
            this.eventWaiters.delete(msg.method);
            for (const { res, timer: evTimer } of list) {
              clearTimeout(evTimer);
              res(msg.params);
            }
          }
        }
      });
    });
  }
  onEvent(method, fn) {
    const list = this.eventListeners.get(method) ?? [];
    list.push(fn);
    this.eventListeners.set(method, list);
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP session not open for ${method}`));
    }
    return new Promise((res, rej) => {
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
  }
  waitForEvent(method, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error(`CDP session closed before event ${method}`));
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        const list = this.eventWaiters.get(method);
        if (list) this.eventWaiters.set(method, list.filter(x => x.timer !== timer));
        rej(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const list = this.eventWaiters.get(method) ?? [];
      list.push({ res, rej, timer });
      this.eventWaiters.set(method, list);
    });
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
        res(ok);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', () => finish(true));
    child.once('close', () => finish(true));
  });
}

export async function terminateBrowserAndCleanProfile(child, session, profileDir) {
  if (session && !session.closed) {
    try { await session.send('Browser.close', {}, undefined, 2000); } catch {}
    session.close();
  }
  if (child) {
    let exited = await waitForProcessExit(child, 2000);
    if (!exited) {
      try { child.kill(); } catch {}
      exited = await waitForProcessExit(child, 2500);
    }
    if (!exited && process.platform === 'win32' && child.pid) {
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      await waitForProcessExit(child, 1500);
    }
  }
  if (profileDir && existsSync(profileDir)) {
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        rmSync(profileDir, { recursive: true, force: true });
        if (!existsSync(profileDir)) break;
      } catch {}
      await sleep(100);
    }
  }
}

export function launchBrowser(browserExe, userDataDir, timeoutMs = 15000) {
  return new Promise((resolveLaunch, rejectLaunch) => {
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
      'about:blank',
    ];
    const child = spawn(browserExe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const failLaunch = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err.child = child;
      rejectLaunch(err);
    };
    const timer = setTimeout(() => {
      failLaunch(new Error(`Browser launch timed out; stderr=${stderr.slice(-400)}`));
    }, timeoutMs);
    child.on('error', err => failLaunch(err));
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        const wsUrl = m[1];
        const portMatch = /:(\d+)\//.exec(wsUrl);
        resolveLaunch({ child, browserWsUrl: wsUrl, port: portMatch ? Number(portMatch[1]) : null });
      }
    });
    child.on('exit', code => {
      failLaunch(new Error(`Browser exited prematurely (${code}); stderr=${stderr.slice(-400)}`));
    });
  });
}

export async function evalInBrowser(htmlPath, expression, opts = {}) {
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
