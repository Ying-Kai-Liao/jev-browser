// Offline tests for browser_login: the person signs in in the window, Jev (mocked) only answers
// "signed in?", and only when the page changed. No real Jev calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { JevBrowser } from "../src/session.mjs";

const PAGES = {
  "/login": `<!doctype html><title>Sign in</title><form action="/home"><input name="user" aria-label="Username"><input type="password" aria-label="Password"><button>Log in</button></form>`,
  "/home": `<!doctype html><title>Home</title><nav><a href="/me">Your profile</a><button>Sign out</button></nav><p>Your feed</p>`,
};

let server, base, browser, b, asked;
before(async () => {
  server = createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGES[req.url.split("?")[0]] ?? ""); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  b = await JevBrowser.launch({ browser });
  // stands in for Jev: "signed in" exactly when the page shows a sign-out button
  b.ask = async state => {
    asked.push(state);
    const yes = state.page.elements.some(e => /sign out/i.test(e.text ?? ""));
    return { answers: { q: { noul: yes ? 0.97 : 0.03 } }, ms: 1, tokens: 1 };
  };
});
after(async () => { await b.close(); await browser.close(); server.close(); });

test("browser_login: already signed in returns at once, with one Jev call", async () => {
  asked = []; b.headed = true;
  const r = await b.login(`${base}/home`, { pollMs: 50, timeoutMs: 2000 });
  assert.equal(r.status, "already_logged_in");
  assert.equal(r.jev_calls, 1);
});

test("browser_login: a hidden window can't be signed in to", async () => {
  asked = []; b.headed = false;
  const r = await b.login(`${base}/login`, { pollMs: 50, timeoutMs: 2000 });
  assert.equal(r.status, "needs_headed");
  assert.match(r.info, /JEV_BROWSER_HEADED/);
});

test("browser_login: waits for the person, asks Jev only when the page changes", async () => {
  asked = []; b.headed = true;
  const signIn = (async () => {
    await new Promise(r => setTimeout(r, 600));   // several polls on an unchanged sign-in page
    await b.page.getByLabel("Username").fill("ada");
    await b.page.getByLabel("Password").fill("hunter2-secret");
    await b.page.getByRole("button", { name: "Log in" }).click();
  })();
  const r = await b.login(`${base}/login`, { pollMs: 50, timeoutMs: 5000 });
  await signIn;
  assert.equal(r.status, "logged_in");
  assert.ok(r.url.includes("/home"));
  // first look, maybe one more while typing (field values change the page), then the home page;
  // not one per poll
  assert.ok(asked.length <= 4, `asked ${asked.length} times`);
  // what the person typed into the password field never reaches Jev
  assert.ok(!JSON.stringify(asked).includes("hunter2-secret"));
  // the banner is gone afterwards
  assert.equal(await b.page.locator("[data-jev-login]").count(), 0);
});

test("browser_login: the waiting banner is not part of what Jev reads", async () => {
  asked = []; b.headed = true;
  const look = (async () => {
    await b.page.locator("[data-jev-login]").waitFor({ state: "attached", timeout: 3000 });
    return b.snapshot();
  })();
  const r = await b.login(`${base}/login`, { pollMs: 50, timeoutMs: 3500 });
  const snap = await look;
  assert.equal(r.status, "timeout");
  assert.match(r.info, /call browser_login again/);
  assert.ok(!/sign in here/i.test(JSON.stringify(snap)), "banner text leaked into the snapshot");
  assert.ok(!snap.elements.some(e => e.covered), "banner covers a page control");
});

test("browser_login: a cancelled call stops waiting at once", async () => {
  asked = []; b.headed = true;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  const r = await b.login(`${base}/login`, { pollMs: 10_000, timeoutMs: 60_000, signal: ac.signal });
  assert.equal(r.status, "cancelled");
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);   // not the 10 s poll, not the 60 s timeout
  assert.equal(await b.page.locator("[data-jev-login]").count(), 0);
});

test("browser_login: a timeout says whether anyone used the page", async () => {
  asked = []; b.headed = true;
  const r = await b.login(`${base}/login`, { pollMs: 50, timeoutMs: 1500 });
  assert.equal(r.status, "timeout");
  assert.equal(r.page_changes, 0);
  assert.match(r.info, /never changed/);
});
