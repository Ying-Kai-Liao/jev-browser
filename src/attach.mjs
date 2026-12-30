// Attach mode: use a browser that is already running and shared with others, instead of starting one.
//
//   JEV_BROWSER_CDP_FILE=/path   a file holding one line, the browser's CDP URL. Read on every
//                                connect, so whoever runs the browser can replace the URL.
//   JEV_BROWSER_CDP=ws://…       the URL itself, for use by hand (visible in the process environment)
//
// The URL gives full control of the browser, so no error made here contains it, or an error that does.
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const set = v => v?.trim() || undefined;   // plugin configs pass unset options as ""

// Where the URL comes from, or undefined for launch mode. An option beats the environment, a file beats a URL.
export function cdpSource({ cdp, cdpFile } = {}) {
  if (set(cdpFile)) return { file: set(cdpFile), name: "cdpFile" };
  if (set(cdp)) return { url: set(cdp), name: "cdp" };
  if (set(process.env.JEV_BROWSER_CDP_FILE)) return { file: set(process.env.JEV_BROWSER_CDP_FILE), name: "JEV_BROWSER_CDP_FILE" };
  if (set(process.env.JEV_BROWSER_CDP)) return { url: set(process.env.JEV_BROWSER_CDP), name: "JEV_BROWSER_CDP" };
}

const unreachable = msg => Object.assign(new Error(msg), { code: "BROWSER_UNREACHABLE" });

export const cannotAttach = source => unreachable(`Could not attach to the shared browser (${source.name}): it did not answer. Check that it is running, then try again.`);

export const pageLost = () => Object.assign(new Error("The page is gone: its tab was closed, or the connection to the shared browser ended (it restarted, or was idle). Call browser_open to open the page again."), { code: "PAGE_LOST" });

export async function connect(source, { slowMo, timeout = 15_000 } = {}) {
  let url = source.url;
  if (source.file) {
    try { url = readFileSync(source.file, "utf8").trim(); }
    catch (e) { throw unreachable(`Could not attach to the shared browser: the file named by ${source.name} could not be read (${e.code ?? "error"}).`); }
  }
  if (!/^(wss?|https?):\/\/\S+$/.test(url) || !URL.canParse(url)) throw unreachable(`Could not attach to the shared browser: ${source.name} does not hold one ws:// URL.`);
  try { return await chromium.connectOverCDP(url, { slowMo, timeout }); }
  catch { throw cannotAttach(source); }   // Playwright's error quotes the URL: not even as `cause`
}
