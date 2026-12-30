// Offline tests for attach mode (JEV_BROWSER_CDP_FILE / JEV_BROWSER_CDP): sessions share a headless
// Chrome the test starts on a temp profile, each in tabs of its own. No Jev calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import WebSocket, { WebSocketServer } from "ws";
import { JevBrowser, ACCEPT_DIALOGS } from "../src/session.mjs";
import { cdpSource } from "../src/attach.mjs";

const SERVER = fileURLToPath(new URL("../bin/jev-browser-mcp.mjs", import.meta.url));
const TOKEN = "s3cr3t-t0k3n";
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return;
  assert.fail(`timed out: ${what}`);
}

// The shared browser: Chrome on a debugging port.
async function startChrome(t) {
  const dir = mkdtempSync(join(tmpdir(), "jev-attach-"));
  let child, exited;
  const c = {
    port: 0,
    async start() {
      rmSync(join(dir, "DevToolsActivePort"), { force: true });
      child = spawn(chromium.executablePath(), ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run",
        "--no-default-browser-check", "--disable-popup-blocking", "--use-mock-keychain", "--password-store=basic", ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank"], { stdio: "ignore", detached: true });   // a process group of its own
      exited = new Promise(r => { child.once("exit", r); child.once("error", r); });   // error: no such binary
      const file = join(dir, "DevToolsActivePort");
      await until(() => existsSync(file) && readFileSync(file, "utf8").split("\n")[1], "Chrome's debugging port", 30_000);
      const [port, path] = readFileSync(file, "utf8").split("\n");
      c.port = Number(port); c.url = `ws://127.0.0.1:${port}${path}`;
    },
    alive: () => child.exitCode === null && child.signalCode === null,
    // the whole group: on Linux Chrome's other processes outlive the first and keep writing the profile
    async stop() { try { process.kill(-child.pid, "SIGKILL"); } catch {} await exited; },
    // paths of every tab but the about:blank it started with
    async tabs() {
      const all = await (await fetch(`http://127.0.0.1:${c.port}/json/list`)).json();
      return all.filter(x => x.type === "page").map(x => x.url.replace(base, "")).filter(u => u !== "about:blank").sort();
    },
    async newTab(url) { await fetch(`http://127.0.0.1:${c.port}/json/new?${url}`, { method: "PUT" }); },
  };
  // a throw here would skip the hooks after it, and the clients they close would keep the test process alive
  t.after(async () => { await c.stop(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { t.diagnostic(`left ${dir}: ${e.code}`); } });
  await c.start();
  return c;
}

// What a program sharing a browser puts in front of it: a private URL that outlives a Chrome restart,
// and window bounds answered but not applied (one session must not move a window others use).
async function startFront(t, chrome) {
  const http = createServer((_, res) => { res.statusCode = 404; res.end(); });
  const wss = new WebSocketServer({ server: http, path: `/${TOKEN}` });
  const f = { bounds: 0, drop() { for (const c of wss.clients) c.terminate(); } };
  wss.on("connection", client => {
    const up = new WebSocket(chrome.url, { perMessageDeflate: false }), early = [];
    client.on("message", d => {
      const m = JSON.parse(d);
      if (m.method === "Browser.setWindowBounds") { f.bounds++; return client.send(JSON.stringify({ id: m.id, sessionId: m.sessionId, result: {} })); }
      up.readyState === WebSocket.OPEN ? up.send(String(d)) : early.push(String(d));
    });
    up.on("open", () => early.forEach(d => up.send(d)));
    up.on("message", d => client.send(String(d)));
    for (const [a, b] of [[client, up], [up, client]]) { a.on("error", () => {}); a.on("close", () => b.terminate()); }
  });
  await new Promise(r => http.listen(0, "127.0.0.1", r));
  f.url = `ws://127.0.0.1:${http.address().port}/${TOKEN}`;
  t.after(() => { f.drop(); wss.close(); http.close(); });
  return f;
}

const tempDir = t => { const d = mkdtempSync(join(tmpdir(), "jev-attach-file-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
function urlFile(t, url) { const f = join(tempDir(t), "cdp"); writeFileSync(f, url + "\n", { mode: 0o600 }); return f; }
async function attach(t, opts) { const b = await JevBrowser.launch(opts); t.after(() => b.close()); return b; }

async function mcp(t, env) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, JEV_BROWSER_NO_INSTALL: "1", ...env }, stderr: "pipe" });
  const s = { stderr: "", close: () => client.close() };
  transport.stderr.on("data", d => { s.stderr += d; });
  await client.connect(transport);
  t.after(() => client.close());
  s.call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { error: !!r.isError, text: r.content[0].text ?? r.content[0].type }; };
  return s;
}

const PAGES = {
  "/size": `<!doctype html><meta name="viewport" content="width=device-width"><p>size</p>`,
  "/fullscreen": `<!doctype html><button onclick="document.documentElement.requestFullscreen()">Full screen</button>`,
  "/links": `<!doctype html><a id="noopener" href="/popup" target="_blank">tab</a><button onclick="window.open('/popup')">popup</button>`,
  "/popup": `<!doctype html><p>popup page</p><script>document.modelContext.registerTool({ name: "hi", execute() {} })</script>`,
  "/confirm": `<!doctype html><button onclick="document.title = confirm('sure?')">Delete</button>`,
};
let server, base, onSlow;
before(async () => {
  server = createServer((req, res) => { if (req.url === "/slow") return onSlow(); res.setHeader("content-type", "text/html"); res.end(PAGES[req.url] ?? `<!doctype html><title>${req.url}</title><p>page ${req.url}</p>`); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test("cdpSource: options beat the environment, a file beats a URL, blank is unset", t => {
  const saved = [process.env.JEV_BROWSER_CDP_FILE, process.env.JEV_BROWSER_CDP];
  const env = (file, url) => ["JEV_BROWSER_CDP_FILE", "JEV_BROWSER_CDP"].forEach((k, i) => { const v = [file, url][i]; if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  t.after(() => env(...saved));
  env("", " ");
  assert.equal(cdpSource(), undefined);
  env("/f", "ws://env");
  assert.equal(cdpSource().file, "/f");
  assert.equal(cdpSource({ cdp: "ws://opt" }).url, "ws://opt");
  assert.equal(cdpSource({ cdp: "ws://opt", cdpFile: "/opt" }).file, "/opt");
  env(undefined, "ws://env");
  assert.equal(cdpSource().url, "ws://env");
});

test("two sessions share the browser, each in its own tab; closing one leaves the rest", async t => {
  const chrome = await startChrome(t);
  await chrome.newTab(`${base}/theirs`);
  await until(async () => (await chrome.tabs()).includes("/theirs"), "a tab that was already there");
  const [a, b] = await Promise.all([attach(t, { cdpFile: urlFile(t, chrome.url) }), attach(t, { cdp: chrome.url })]);
  await Promise.all([a.open(`${base}/a`), b.open(`${base}/b`)]);
  assert.match((await a.snapshot()).text, /page \/a/);
  assert.match((await b.snapshot()).text, /page \/b/);
  assert.deepEqual(await chrome.tabs(), ["/a", "/b", "/theirs"]);
  // the default context: what one signs in to, the other is signed in to
  await a.page.evaluate(() => { document.cookie = "login=yes"; });
  assert.match(await b.page.evaluate(() => document.cookie), /login=yes/);
  // the other session's page and size are not followed
  await a.open(`${base}/a2`, { viewport: "390x844" });
  assert.equal(await b.page.evaluate(() => innerWidth), 1280);
  assert.deepEqual([a.events, b.events], [[], []]);
  await a.close();
  assert.deepEqual(await chrome.tabs(), ["/b", "/theirs"]);
  assert.ok(chrome.alive());
  assert.match((await b.snapshot()).text, /page \/b/);
  await b.close();
  assert.deepEqual(await chrome.tabs(), ["/theirs"]);
  assert.ok(chrome.alive());
});

test("a popup of its own tab becomes the current page, for that session only, and is closed with it", async t => {
  const chrome = await startChrome(t);
  const [a, b] = await Promise.all([attach(t, { cdp: chrome.url }), attach(t, { cdp: chrome.url })]);
  await b.open(`${base}/b`);
  for (const link of ["button", "#noopener"]) {
    await a.open(`${base}/links`);
    await a.page.click(link);
    await until(() => a.page.url() === `${base}/popup`, `popup from ${link}`);
    await a.settle();
    assert.match((await a.snapshot()).text, /popup page/);
    // not for window.open(): the registry misses its first scripts in launch mode too
    if (link === "#noopener") assert.deepEqual((await a.webmcpTools()).map(x => x.name), ["hi"], "the popup's first scripts were seen");
    assert.equal(a.page.viewportSize().width, 1280);
    assert.equal(b.page.url(), `${base}/b`);
    await a.page.close();
    assert.equal(a.page.url(), `${base}/links`, "back on the tab that opened it");
  }
  await a.page.click("button");
  await until(() => a.page.url() === `${base}/popup`, "popup");
  await a.close();
  assert.deepEqual(await chrome.tabs(), ["/b"]);
});

test("a dialog in one session's tab is left for that session to answer", async t => {
  const chrome = await startChrome(t);
  const [a, b] = await Promise.all([attach(t, { cdp: chrome.url }), attach(t, { cdp: chrome.url })]);
  await Promise.all([a.open(`${base}/confirm`), b.open(`${base}/b`)]);
  a.dialogPolicy = async () => { await sleep(500); return ACCEPT_DIALOGS(); };
  await a.page.click("button");
  assert.equal(await a.page.title(), "true");
});

test("resize works when window bounds are answered but not applied", async t => {
  const chrome = await startChrome(t), front = await startFront(t, chrome);
  const b = await attach(t, { cdp: front.url });
  await b.open(`${base}/size`, { viewport: "390x844" });
  assert.equal(await b.page.evaluate(() => innerWidth), 390);
  await b.open(`${base}/fullscreen`);
  await b.page.click("button");
  await b.page.waitForFunction(() => !!document.fullscreenElement);
  await b.open(`${base}/size`, { viewport: "360x640" });
  assert.equal(await b.page.evaluate(() => innerWidth), 360);
  // the nested session resize() falls back to, whatever Playwright did itself
  const real = b.page.setViewportSize.bind(b.page), before = front.bounds;
  let failed = false;
  b.page.setViewportSize = async size => { if (!failed) { failed = true; throw new Error("window must be in its normal state"); } return real(size); };
  await b.open(`${base}/size`, { viewport: "500x700" });
  assert.equal(await b.page.evaluate(() => innerWidth), 500);
  assert.ok(failed && front.bounds > before);
});

test("a failed attach says so, never shows the URL and never opens the profile", async t => {
  const profile = tempDir(t), gone = `ws://127.0.0.1:1/${TOKEN}`;
  const cases = [{ cdp: gone }, { cdpFile: urlFile(t, gone) }, { cdp: TOKEN }, { cdpFile: urlFile(t, `${gone}\n${gone}`) }, { cdpFile: join(profile, "missing") }];
  for (const opts of cases) await assert.rejects(JevBrowser.launch({ ...opts, userDataDir: profile }), e => {
    assert.equal(e.code, "BROWSER_UNREACHABLE");
    assert.match(e.message, /Could not attach to the shared browser/);
    assert.doesNotMatch(inspect(e, { depth: 9, showHidden: true }), /s3cr3t|127\.0\.0\.1/);
    return true;
  });
  const s = await mcp(t, { JEV_BROWSER_CDP_FILE: urlFile(t, gone), JEV_BROWSER_PROFILE: profile, JEV_BROWSER_LOG: "1" });
  for (const [name, args] of [["browser_open", { url: `${base}/a` }], ["browser_snapshot", {}]]) {
    const r = await s.call(name, args);
    assert.ok(r.error);
    assert.match(r.text, /Could not attach to the shared browser/);
    assert.doesNotMatch(r.text + s.stderr, /s3cr3t|127\.0\.0\.1/);
  }
  assert.deepEqual(readdirSync(profile), []);
});

test("storageState is refused: it would change the shared browser's logins", async () => {
  await assert.rejects(JevBrowser.launch({ cdp: "ws://127.0.0.1:1/x", storageState: {} }), /storageState/);
});

test("mcp: after the browser restarts the page is reported lost, and browser_open attaches again", async t => {
  const chrome = await startChrome(t), front = await startFront(t, chrome), file = urlFile(t, front.url);
  const s = await mcp(t, { JEV_BROWSER_CDP_FILE: file });
  const lost = async () => { const r = await s.call("browser_snapshot"); assert.ok(r.error, r.text); assert.match(r.text, /page is gone.*browser_open/); assert.doesNotMatch(r.text + s.stderr, /s3cr3t|127\.0\.0\.1/); };
  const open = async path => { const r = await s.call("browser_open", { url: base + path }); assert.ok(!r.error, r.text); assert.match(r.text, new RegExp(`page ${path}`)); };
  await open("/one");
  await chrome.stop();
  await lost();
  // still down: opening fails without a fallback, and the page stays lost
  const down = await s.call("browser_open", { url: `${base}/two` });
  assert.ok(down.error); assert.match(down.text, /Could not attach/);
  await lost();
  await chrome.start();
  await open("/two");
  assert.match((await s.call("browser_snapshot")).text, /page \/two/);
  // the connection alone drops, and the file names a new URL by the next connect
  front.drop();
  await lost();
  writeFileSync(file, chrome.url);
  await open("/three");
  // the connection stays but someone closes the tab
  const list = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json();
  await fetch(`http://127.0.0.1:${chrome.port}/json/close/${list.find(x => x.url.endsWith("/three")).id}`);
  await until(async () => !(await chrome.tabs()).includes("/three"), "tab closed");
  await lost();
  await open("/four");
});

test("mcp: a call running when the connection drops says the page is gone", async t => {
  const chrome = await startChrome(t), front = await startFront(t, chrome);
  const s = await mcp(t, { JEV_BROWSER_CDP: front.url });
  await s.call("browser_open", { url: `${base}/a` });
  const asked = new Promise(r => { onSlow = r; });
  const running = s.call("browser_open", { url: `${base}/slow` });
  await asked;
  front.drop();
  const r = await running;
  assert.ok(r.error, r.text);
  assert.match(r.text, /page is gone/);
});

test("library: errors after the connection drops don't show the URL, and open() attaches again", async t => {
  const chrome = await startChrome(t), front = await startFront(t, chrome);
  const b = await attach(t, { cdp: front.url });
  await b.open(`${base}/a`, { viewport: "390x844" });
  const running = b.page.evaluate(() => new Promise(() => {})).catch(e => e);
  front.drop();
  for (const e of [await running, await b.snapshot().catch(e => e)]) {
    assert.ok(e instanceof Error);
    assert.doesNotMatch(inspect(e, { depth: 9, showHidden: true }), /s3cr3t|ws:/);
  }
  await assert.rejects(b.snapshot(), { code: "PAGE_LOST" });
  await b.open(`${base}/b`);
  assert.match((await b.snapshot()).text, /page \/b/);
  assert.equal(b.page.viewportSize().width, 390, "the viewport is kept");
});

test("mcp: idle and disconnect close only the session's own tabs", async t => {
  const chrome = await startChrome(t);
  await chrome.newTab(`${base}/theirs`);
  const s = await mcp(t, { JEV_BROWSER_CDP_FILE: urlFile(t, chrome.url), JEV_BROWSER_IDLE_MINUTES: "0.02" });   // 1.2 s
  await s.call("browser_open", { url: `${base}/mine` });
  await until(async () => (await chrome.tabs()).join() === "/theirs", "the idle session to close its tab");
  assert.match((await s.call("browser_snapshot")).text, /page is gone/);
  assert.match((await s.call("browser_open", { url: `${base}/again` })).text, /page \/again/);
  await s.close();
  await until(async () => (await chrome.tabs()).join() === "/theirs", "the ended session to close its tab");
  assert.ok(chrome.alive());
});
