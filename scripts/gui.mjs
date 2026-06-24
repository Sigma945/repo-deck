#!/usr/bin/env node
// Tiny local-web GUI for explain-repo. Stdlib only (no deps, no packaging).
// Launch: `npm run gui` (or double-click start-gui.cmd). Opens in your browser.
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, rmSync, readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const slidesDir = join(workspace, 'slides');
const explainScript = join(workspace, 'scripts', 'explain.mjs');
const PORT = 8088;

let devProc = null;       // long-lived `npm run dev`
let devBase = null;       // e.g. http://localhost:5173
let devNet = null;        // LAN URL when started with --host (e.g. http://172.16.17.113:5173)

// Live in-memory tally of explain runs this GUI session.
const usage = { runs: 0, lastDurationMs: 0, lastTokens: 0, sessionTokens: 0, sessionCost: 0 };

// Real rate-limit utilization — same numbers /usage shows. There's no usage API, but a
// throwaway /v1/messages call returns `anthropic-ratelimit-unified-{5h,7d}-utilization`
// headers (0..1). ponytail: 1-token haiku ping is the cheapest way to read them; on-demand
// only (page load + after a run), never polled. Returns nulls if the token's stale/offline.
const probeRateLimit = async () => {
  try {
    const creds = JSON.parse(readFileSync(join(process.env.USERPROFILE || process.env.HOME, '.claude', '.credentials.json'), 'utf8'));
    const tok = creds.claudeAiOauth?.accessToken;
    if (!tok) return {};
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tok,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const h = r.headers;
    const num = (k) => { const v = h.get(k); return v == null ? null : Number(v); };
    return {
      sessionPct: num('anthropic-ratelimit-unified-5h-utilization') * 100,
      weeklyPct: num('anthropic-ratelimit-unified-7d-utilization') * 100,
      sessionReset: num('anthropic-ratelimit-unified-5h-reset'), // unix seconds
      weeklyReset: num('anthropic-ratelimit-unified-7d-reset'),
    };
  } catch {
    return {};
  }
};

// Kill every open-slide dev server for THIS workspace. Matches on the command line
// (workspace path + "open-slide") rather than a stored pid, because the real listener
// is a grandchild that gets reparented/orphaned when the GUI is X-closed — a pid-tree
// kill misses it. Won't touch the GUI itself (no "open-slide" in its cmdline) or other
// projects' dev servers (their cmdline lacks this workspace path).
const killWorkspaceDev = () => {
  const ws = workspace.replace(/'/g, "''");
  const ps =
    `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
    `Where-Object { $_.CommandLine -like '*open-slide*' -and $_.CommandLine -like '*${ws}*' } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try { spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' }); } catch {}
};

// Native OS folder-picker → returns the chosen absolute path (or '' if cancelled).
// ponytail: Windows-only via WinForms dialog. This GUI is already Windows-only
// (placeholder is C:\..., kill logic is PowerShell). Add darwin/linux when needed.
// async (spawn, not spawnSync): a modal dialog can block for as long as the user
// deliberates — spawnSync would freeze the entire single-threaded GUI until they pick.
// A throwaway TopMost form is passed as the dialog's owner so it surfaces ABOVE the
// browser instead of opening behind it (the original no-owner ShowDialog()).
const pickFolder = () => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve('');
  // Confirmed by testing: without an owner the dialog opens BEHIND the browser
  // (found via Alt+Tab). The TopMost owner form forces it to the foreground.
  const ps =
    `Add-Type -AssemblyName System.Windows.Forms | Out-Null; ` +
    `$owner = New-Object System.Windows.Forms.Form; ` +
    `$owner.TopMost = $true; $owner.ShowInTaskbar = $false; ` +
    `$owner.Size = New-Object System.Drawing.Size(1,1); ` +
    `$owner.StartPosition = 'CenterScreen'; $owner.Show(); $owner.Activate(); ` +
    `$d = New-Object System.Windows.Forms.FolderBrowserDialog; ` +
    `if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }; ` +
    `$owner.Dispose()`;
  let out = '';
  try {
    const child = spawn('powershell', ['-NoProfile', '-Sta', '-Command', ps]);
    child.stdout.on('data', (b) => (out += b));
    child.on('close', () => resolve(out.trim()));
    child.on('error', () => resolve(''));
  } catch {
    resolve('');
  }
});

const listDecks = () => {
  try {
    return readdirSync(slidesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
};

const openBrowser = (url) => {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
};

// Stream a child process's output to the HTTP response as plain text.
const streamChild = (res, child, onClose) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
  child.stdout?.on('data', (b) => res.write(b));
  child.stderr?.on('data', (b) => res.write(b));
  child.on('close', (code) => onClose(code, res));
  child.on('error', (e) => { res.write(`\n[spawn error] ${e.message}\n`); res.end(); });
};

const readBody = (req) =>
  new Promise((done) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { try { done(JSON.parse(b || '{}')); } catch { done({}); } });
  });

// Start the dev server once; resolve with the detected base URL.
// Always `--host` so it binds 0.0.0.0 → reachable by LAN peers; we also capture the
// printed Network URL (devNet) so the GUI can hand colleagues a link.
const ensureDev = () =>
  new Promise((done, fail) => {
    if (devBase) return done(devBase);
    devProc = spawn('npm', ['run', 'dev', '--', '--host'], { cwd: workspace, shell: true });
    const onData = (b) => {
      // open-slide wraps the port digits in ANSI color codes
      // (http://localhost:\x1b[1m5173\x1b[22m/), so strip ANSI before matching.
      const clean = String(b).replace(/\x1b\[[0-9;]*m/g, '');
      const local = clean.match(/(https?:\/\/localhost:\d+)/);
      if (local) devBase = local[1];
      // Network URL printed by --host: any http URL that isn't localhost/127.x.
      const net = clean.match(/https?:\/\/(?!localhost|127\.)[\d.]+:\d+/);
      if (net) devNet = net[0];
      if (devBase) done(devBase);
    };
    devProc.stdout.on('data', onData);
    devProc.stderr.on('data', onData);
    devProc.on('exit', () => { devProc = null; devBase = null; devNet = null; });
    setTimeout(() => devBase || fail(new Error('dev server timeout')), 60000);
  });

const server = createServer(async (req, res) => {
  const { url, method } = req;

  if (url === '/favicon.png' && method === 'GET') {
    try {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      return res.end(readFileSync(join(workspace, 'assets', 'favicon.png')));
    } catch {
      res.writeHead(404);
      return res.end();
    }
  }

  if (url === '/' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }

  if (url === '/api/decks' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ decks: listDecks() }));
  }

  if (url === '/api/explain' && method === 'POST') {
    const { target, autoOpen } = await readBody(req);
    const before = new Set(listDecks());
    const args = [explainScript];
    if (target) args.push(target);
    const child = spawn('node', args, { cwd: workspace });
    // Scan the child's stdout for explain.mjs's `[metrics] ...` line and tally it.
    let tail = '';
    child.stdout?.on('data', (b) => {
      tail = (tail + b).slice(-2000); // keep only the recent tail; metrics line is at the end
      const m = tail.match(/\[metrics\] duration_ms=(\d+) tokens=(\d+) cost_usd=([\d.]+)/);
      if (m) {
        usage.runs += 1;
        usage.lastDurationMs = +m[1];
        usage.lastTokens = +m[2];
        usage.sessionTokens += +m[2];
        usage.sessionCost += +m[3];
        tail = ''; // consumed — don't double-count
      }
    });
    return streamChild(res, child, async (code, r) => {
      r.write(`\n[explain-repo exited: ${code}]\n`);
      if (code === 0 && autoOpen) {
        const fresh = listDecks().filter((d) => !before.has(d));
        try {
          const base = await ensureDev();
          const url2 = fresh.length ? `${base}/s/${fresh[0]}` : base;
          openBrowser(url2);
          r.write(`[opened ${url2}]\n`);
        } catch (e) {
          r.write(`[auto-open failed: ${e.message}]\n`);
        }
      }
      r.end();
    });
  }

  if (url === '/api/usage' && method === 'GET') {
    const rl = await probeRateLimit();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...usage, ...rl }));
  }

  if (url === '/api/pick-folder' && method === 'POST') {
    const path = await pickFolder();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ path }));
  }

  if (url === '/api/dev' && method === 'POST') {
    const { deck } = await readBody(req);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    try {
      const base = await ensureDev();
      // The Network line may print a beat after the Local line — give it ~1.5s.
      for (let i = 0; i < 15 && !devNet; i++) await new Promise((r) => setTimeout(r, 100));
      const path = deck ? `/s/${deck}` : '';
      openBrowser(base + path);
      const out = devNet
        ? `\n區網分享連結：\n${devNet + path}\n`
        : `\n區網分享：已帶 --host 啟動，但沒讀到 Network URL（檢查防火牆，或 ipconfig 找你的 IP）\n`;
      return res.end(out);
    } catch (e) {
      return res.end(`failed: ${e.message}\n`);
    }
  }

  if (url === '/api/dev/status' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ running: !!devProc, net: devNet }));
  }

  if (url === '/api/dev/stop' && method === 'POST') {
    killWorkspaceDev();
    devProc = null; devBase = null; devNet = null;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('已關閉 dev server\n');
  }

  if (url === '/api/delete' && method === 'POST') {
    const { deck } = await readBody(req);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    // ponytail: listDecks() membership is the path-traversal guard — only a real
    // direct subfolder name passes, so `..`/abs paths can never reach rmSync.
    if (!deck || !listDecks().includes(deck)) return res.end('找不到該 deck\n');
    try {
      rmSync(join(slidesDir, deck), { recursive: true, force: true });
      return res.end(`已刪除 ${deck}\n`);
    } catch (e) {
      return res.end(`刪除失敗：${e.message}\n`);
    }
  }

  res.writeHead(404);
  res.end('not found');
});

// When the GUI exits, take its dev server down too — otherwise it orphans and piles
// up across sessions. taskkill /T kills the whole tree (npm → open-slide → vite),
// which a plain devProc.kill() leaves behind on Windows.
const killDev = () => { killWorkspaceDev(); devProc = null; devBase = null; devNet = null; };
process.on('exit', killDev);
process.on('SIGINT', () => { killDev(); process.exit(0); });
process.on('SIGTERM', () => { killDev(); process.exit(0); });

killWorkspaceDev(); // reap any dev server a previous GUI session left running
server.listen(PORT, () => {
  const url = `http://localhost:${PORT}/`;
  console.log(`RepoDeck GUI → ${url}`);
  if (!process.env.GUI_NO_OPEN) openBrowser(url);
});

const PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RepoDeck</title>
<link rel="icon" type="image/png" href="/favicon.png">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 17px/1.6 -apple-system, "Segoe UI", system-ui, sans-serif;
    background: #0a0c0d; color: #f4f7f5; display: flex; justify-content: center; padding: 56px 20px; }
  main { width: 100%; max-width: 660px; }
  h1 { font-size: 36px; letter-spacing: -0.02em; margin: 0 0 6px; }
  p.sub { color: #aab2ad; font-size: 16px; margin: 0 0 34px; }
  section { background: #151a18; border: 1px solid rgba(255,255,255,.12); border-radius: 14px;
    padding: 26px 28px; margin-bottom: 22px; }
  h2 { font-size: 15px; text-transform: uppercase; letter-spacing: .12em; color: #b6beb9; margin: 0 0 18px; }
  label { display: block; font-size: 16px; color: #e4eae6; margin: 18px 0 8px; }
  .field { position: relative; }
  input[type=text] { width: 100%; padding: 13px 44px 13px 15px; border-radius: 9px; border: 1px solid rgba(255,255,255,.18);
    background: #0a0c0d; color: #f4f7f5; font: inherit; }
  input[type=text]::placeholder { color: #7e8883; }
  .clear { display: none; position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
    width: 28px; height: 28px; align-items: center; justify-content: center; padding: 0;
    border: 0; border-radius: 7px; background: transparent; color: #aab2ad; font-size: 22px;
    line-height: 1; cursor: pointer; }
  .clear:hover { background: rgba(255,255,255,.12); color: #f4f7f5; }
  .field.has-value .clear { display: flex; }
  input[type=text]:focus { outline: none; border-color: #4fd1a5; box-shadow: 0 0 0 2px rgba(79,209,165,.25); }
  .check { display: flex; align-items: center; gap: 10px; margin-top: 18px; font-size: 16px; color: #e4eae6; cursor: pointer; }
  .check input { width: 18px; height: 18px; accent-color: #4fd1a5; }
  .row { display: flex; gap: 12px; align-items: flex-end; }
  select { flex: 1; padding: 13px 15px; border-radius: 9px; border: 1px solid rgba(255,255,255,.18);
    background: #0a0c0d; color: #f4f7f5; font: inherit; }
  button { padding: 13px 22px; border-radius: 9px; border: 0; background: #4fd1a5; color: #06120c;
    font: inherit; font-size: 16px; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  button.secondary { background: #232c29; color: #f4f7f5; border: 1px solid rgba(255,255,255,.2); }
  button.danger { background: #3a1f22; color: #ff9a9a; border: 1px solid rgba(255,120,120,.4); }
  button.danger:hover { background: #4a2529; }
  pre { background: #050707; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; padding: 16px;
    font: 14px/1.6 ui-monospace, Menlo, monospace; color: #d4ddd8; max-height: 340px; overflow: auto;
    white-space: pre-wrap; margin: 20px 0 0; min-height: 0; }
  pre:empty { display: none; }
  .head { display: flex; align-items: center; justify-content: space-between; margin: 0 0 18px; }
  .head h2 { margin: 0; }
  .mini { padding: 0; width: 34px; height: 34px; border-radius: 8px; background: #232c29;
    color: #cdd5d0; border: 1px solid rgba(255,255,255,.2); font-size: 18px; line-height: 1; }
  .mini:hover { background: #2c3733; color: #f4f7f5; }
  .mini:disabled { opacity: .5; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-bottom: 6px; }
  .stat { background: #0a0c0d; border: 1px solid rgba(255,255,255,.12); border-radius: 10px; padding: 14px 16px; }
  .stat .k { font-size: 12px; text-transform: uppercase; letter-spacing: .1em; color: #8b948f; }
  .stat .v { font-size: 24px; font-weight: 700; margin-top: 4px; }
  .stat .v small { font-size: 14px; font-weight: 400; color: #8b948f; }
  .gauge { margin-top: 18px; }
  .gauge .lbl { display: flex; justify-content: space-between; font-size: 14px; color: #cdd5d0; margin-bottom: 6px; }
  .bar { height: 9px; border-radius: 6px; background: #0a0c0d; border: 1px solid rgba(255,255,255,.12); overflow: hidden; }
  .bar > i { display: block; height: 100%; background: linear-gradient(90deg,#4fd1a5,#7fe3c1); transition: width .4s; }
  .bar > i.warn { background: linear-gradient(90deg,#e6b860,#f0d090); }
  .bar > i.hot { background: linear-gradient(90deg,#e07a7a,#f0a0a0); }
  .note { font-size: 12px; color: #7e8883; margin-top: 12px; }
</style></head><body><main>
  <h1>RepoDeck</h1>
  <p class="sub">把任一 repo 分析成一份簡報 · deck 一律產到此 workspace</p>

  <section>
    <h2>分析並生成 Deck</h2>
    <label>遠端 repo（GitHub URL 或 owner/repo）</label>
    <div class="field">
      <input type="text" id="remote" placeholder="https://github.com/owner/repo 或 owner/repo">
      <button type="button" class="clear" data-for="remote" aria-label="清除">&times;</button>
    </div>
    <label>本地路徑（絕對路徑）</label>
    <div class="row">
      <div class="field" style="flex:1">
        <input type="text" id="local" placeholder="C:\\path\\to\\project">
        <button type="button" class="clear" data-for="local" aria-label="清除">&times;</button>
      </div>
      <button type="button" class="secondary" id="browse">瀏覽…</button>
    </div>
    <label class="check"><input type="checkbox" id="autoOpen"> 完成後自動彈出簡報</label>
    <div style="margin-top:18px"><button id="run">分析並生成</button></div>
    <pre id="log"></pre>
  </section>

  <section>
    <div class="head"><h2>Token 監控</h2><button type="button" class="mini" id="refresh" title="重新整理用量" aria-label="重新整理用量">↻</button></div>
    <div class="stats">
      <div class="stat"><div class="k">上次執行時長</div><div class="v" id="u-dur">—</div></div>
      <div class="stat"><div class="k">上次耗費 Token</div><div class="v" id="u-tok">—</div></div>
      <div class="stat"><div class="k">本次 GUI 累計</div><div class="v" id="u-cost">—</div></div>
    </div>
    <div class="gauge">
      <div class="lbl"><span>Session（5h 視窗）</span><span id="u-spct">—</span></div>
      <div class="bar"><i id="u-sbar" style="width:0%"></i></div>
    </div>
    <div class="gauge">
      <div class="lbl"><span>Weekly</span><span id="u-wpct">—</span></div>
      <div class="bar"><i id="u-wbar" style="width:0%"></i></div>
    </div>
    <p class="note" id="u-note"></p>
  </section>

  <section>
    <h2>開啟現有 Deck</h2>
    <div class="row">
      <select id="deck"></select>
      <button class="secondary" id="play">開啟</button>
      <button class="danger" id="del">刪除</button>
    </div>
    <pre id="devlog"></pre>
  </section>

<script>
const $ = (id) => document.getElementById(id);
// 顯示/隱藏清除 icon
const sync = (id) => $(id).closest('.field').classList.toggle('has-value', !!$(id).value);
// 防呆：遠端與本地互斥，在一邊打字就清掉另一邊。
$('remote').addEventListener('input', () => { if ($('remote').value) $('local').value = ''; sync('remote'); sync('local'); });
$('local').addEventListener('input', () => { if ($('local').value) $('remote').value = ''; sync('remote'); sync('local'); });
document.querySelectorAll('.clear').forEach((b) => b.addEventListener('click', () => {
  const id = b.dataset.for; $(id).value = ''; sync(id); $(id).focus();
}));
$('browse').onclick = async () => {
  $('browse').disabled = true;
  try {
    const { path } = await (await fetch('/api/pick-folder', { method: 'POST' })).json();
    if (path) { $('local').value = path; $('remote').value = ''; sync('remote'); sync('local'); }
  } finally { $('browse').disabled = false; }
};
const fmtTok = (n) => n >= 1e6 ? (n/1e6).toFixed(2)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'k' : String(n);
const fmtDur = (ms) => ms >= 60000 ? (ms/60000).toFixed(1)+' 分' : (ms/1000).toFixed(1)+' 秒';
const setBar = (barId, pct) => {
  const i = $(barId); i.style.width = Math.min(100, pct) + '%';
  i.className = pct >= 90 ? 'hot' : pct >= 70 ? 'warn' : '';
};
const resetIn = (unixSec) => {
  if (!unixSec) return '';
  const t = new Date(unixSec * 1000);
  return ' · 重置 ' + t.toLocaleString('zh-Hant', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};
async function loadUsage() {
  const u = await (await fetch('/api/usage')).json();
  $('u-dur').textContent = u.runs ? fmtDur(u.lastDurationMs) : '—';
  $('u-tok').innerHTML = u.runs ? fmtTok(u.lastTokens) : '—';
  $('u-cost').innerHTML = u.runs ? fmtTok(u.sessionTokens) + ' <small>tok · $' + u.sessionCost.toFixed(2) + ' · ' + u.runs + ' 次</small>' : '—';
  const has = u.sessionPct != null;
  $('u-spct').textContent = has ? u.sessionPct.toFixed(1) + '%' + resetIn(u.sessionReset) : '無法取得';
  $('u-wpct').textContent = has ? u.weeklyPct.toFixed(1) + '%' + resetIn(u.weeklyReset) : '無法取得';
  setBar('u-sbar', u.sessionPct || 0); setBar('u-wbar', u.weeklyPct || 0);
  $('u-note').textContent = has
    ? 'Session / Weekly 為 Anthropic 即時用量（與 /usage 相同來源）；每次查詢發一個 1-token 探測呼叫。'
    : '無法讀取用量（token 過期或離線）。執行任一 claude 指令可刷新 token。';
}
$('refresh').onclick = async () => {
  $('refresh').disabled = true;
  try { await loadUsage(); } finally { $('refresh').disabled = false; }
};
async function loadDecks() {
  const { decks } = await (await fetch('/api/decks')).json();
  $('deck').innerHTML = decks.map(d => '<option>' + d + '</option>').join('') || '<option disabled>（尚無 deck）</option>';
}
async function stream(url, body, logEl) {
  logEl.textContent = '執行中…\\n';
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const reader = res.body.getReader(); const dec = new TextDecoder();
  logEl.textContent = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    logEl.textContent += dec.decode(value, { stream: true });
    logEl.scrollTop = logEl.scrollHeight;
  }
}
$('run').onclick = async () => {
  const target = $('remote').value.trim() || $('local').value.trim();
  $('run').disabled = true;
  try {
    await stream('/api/explain', { target, autoOpen: $('autoOpen').checked }, $('log'));
    await loadDecks();
    await loadUsage();
  } finally { $('run').disabled = false; }
};
// 開啟 button drives the (shared, single) dev server, context-aware on the selection:
//   idle                       → "開啟"      start server + open selected deck
//   running, same deck open    → "關閉"      kill the background shell (red)
//   running, a different deck  → "開啟此 Deck" reuse the server, just open the new deck
let devRunning = false;
let openDeck = null; // which deck the running server is currently showing (null = unknown)
const updatePlay = () => {
  const sameDeck = devRunning && $('deck').value === openDeck;
  $('play').textContent = !devRunning ? '開啟' : sameDeck ? '關閉' : '開啟此 Deck';
  $('play').classList.toggle('danger', sameDeck); // red only when the click will close
};
async function refreshDevState() {
  try {
    devRunning = (await (await fetch('/api/dev/status')).json()).running;
    if (!devRunning) openDeck = null;
    updatePlay();
  } catch {}
}
$('deck').addEventListener('change', updatePlay);
$('play').onclick = async () => {
  const deck = $('deck').value;
  $('play').disabled = true;
  try {
    if (devRunning && deck === openDeck) {
      const r = await fetch('/api/dev/stop', { method: 'POST' });
      $('devlog').textContent = await r.text();
      devRunning = false; openDeck = null;
    } else {
      await stream('/api/dev', { deck }, $('devlog')); // dev server always starts with --host
      devRunning = true; openDeck = deck;
    }
    updatePlay();
  } finally { $('play').disabled = false; }
};
$('del').onclick = async () => {
  const deck = $('deck').value;
  if (!deck) return;
  if (!confirm('刪除後需再次分析並生成，確定繼續刪除嗎?')) return;
  $('del').disabled = true;
  try {
    const r = await fetch('/api/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deck }) });
    $('devlog').textContent = await r.text();
    await loadDecks();
  } finally { $('del').disabled = false; }
};
// Usage gauges refresh only after an analysis (the only thing that consumes usage).
// The probe is itself a Claude call, so we don't fire it on page load — gauges stay
// '—' until the first analysis completes.
loadDecks();
refreshDevState();
</script>
</main></body></html>`;
