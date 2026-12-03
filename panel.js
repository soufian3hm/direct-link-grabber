"use strict";

const HOST = "fuckingfast.co";
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 3;
const SCAN_TIMEOUT_MS = 20000;
const SCAN_POLL_MS = 700;

const $ = (id) => document.getElementById(id);
const els = {
  source: $("source"), meter: $("meterFill"), sTotal: $("sTotal"), sOk: $("sOk"), sFail: $("sFail"),
  actions: $("actions"), copyAll: $("copyAll"), saveTxt: $("saveTxt"), retry: $("retry"),
  rescan: $("rescan"), empty: $("empty"), list: $("list"), toast: $("toast"),
};

/** @type {{id:string, page:string, name:string, state:"pending"|"work"|"ok"|"fail", direct:string, error:string, row:HTMLLIElement|null}[]} */
let items = [];
let runToken = 0; // bumped on every rescan so stale workers stop touching the UI
let ruleCounter = 1;

/* ---------- scanning ---------- */

// Runs inside the page. Must be self-contained.
function collectInPage() {
  const seen = new Map();
  const re = /https?:\/\/fuckingfast\.co\/[^\s"'<>)\]]+/g;
  const add = (u) => { if (u && !seen.has(u)) seen.set(u, true); };
  document.querySelectorAll("a[href]").forEach((a) => { if (/fuckingfast\.co\//.test(a.href)) add(a.href); });
  const text = document.body ? document.body.innerText || "" : "";
  (text.match(re) || []).forEach(add);
  return [...seen.keys()];
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function grabLinks(tabId) {
  const res = await chrome.scripting.executeScript({ target: { tabId }, func: collectInPage });
  return (res && res[0] && res[0].result) || [];
}

function parseLink(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== HOST) return null;
    const id = u.pathname.split("/").filter(Boolean)[0];
    if (!id || id === "dl" || id === "f") return null;
    let name = "";
    if (u.hash.length > 1) { try { name = decodeURIComponent(u.hash.slice(1)); } catch { name = u.hash.slice(1); } }
    return { id, page: `https://${HOST}/${id}` + u.hash, name: name || id };
  } catch { return null; }
}

async function scan() {
  const token = ++runToken;
  items = [];
  render();
  const tab = await activeTab();
  if (!tab || !tab.url || !/^https?:/.test(tab.url)) { showEmpty("Open a FitGirl paste", "Open a page that lists fuckingfast.co links, then reopen or rescan."); return; }
  els.source.textContent = tab.url.replace(/#.*$/, "");
  els.source.title = tab.url.replace(/#.*$/, "");

  const isPaste = /paste\.fitgirl-repacks\.site/.test(tab.url);
  const deadline = Date.now() + (isPaste ? SCAN_TIMEOUT_MS : 0);
  let raw = [];
  // PrivateBin decrypts in the browser after load, so poll until links appear.
  for (;;) {
    try { raw = await grabLinks(tab.id); } catch (e) {
      showEmpty("Can't read this tab", "Click the extension icon on the page you want to scan (Chrome only allows access after a click).");
      return;
    }
    if (token !== runToken) return;
    if (raw.length || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, SCAN_POLL_MS));
  }
  if (token !== runToken) return;

  const byId = new Map();
  for (const u of raw) { const p = parseLink(u); if (p && !byId.has(p.id)) byId.set(p.id, p); }
  items = [...byId.values()].map((p) => ({ ...p, state: "pending", direct: "", error: "", row: null }));
  if (!items.length) { showEmpty("No fuckingfast.co links found", "Make sure the paste has finished loading, then press Rescan."); return; }
  render();
  resolveAll(token);
}

/* ---------- resolving ---------- */

async function withHeaderRule(id, referer, fn) {
  const ruleId = ruleCounter++;
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [{
      id: ruleId, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [
        { header: "Origin", operation: "set", value: `https://${HOST}` },
        { header: "Referer", operation: "set", value: referer },
      ] },
      condition: { urlFilter: `||${HOST}/f/${id}/go`, resourceTypes: ["xmlhttprequest"], tabIds: [-1] },
    }],
  });
  try { return await fn(); }
  finally { chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {}); }
}

async function resolveOne(it) {
  const pageUrl = it.page;
  // The site sets a session cookie on the file page; the python plugin does the same GET first.
  try { await fetch(pageUrl, { credentials: "include", cache: "no-store" }); } catch { /* POST can still work */ }

  return withHeaderRule(it.id, pageUrl.replace(/#.*$/, ""), async () => {
    const res = await fetch(`https://${HOST}/f/${it.id}/go`, {
      method: "POST", body: "", credentials: "include", cache: "no-store",
      headers: {
        "Accept": "*/*",
        "Content-Type": "application/x-www-form-urlencoded",
        "HX-Request": "true",
        "HX-Current-URL": pageUrl,
        "HX-Target": "body",
      },
    });
    const loc = res.headers.get("hx-redirect") || res.headers.get("HX-Redirect");
    if (loc) return new URL(loc.trim(), `https://${HOST}`).href;
    throw new Error(`No hx-redirect (HTTP ${res.status})`);
  });
}

async function work(it, token) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (token !== runToken) return;
    setState(it, "work");
    try {
      it.direct = await resolveOne(it);
      it.error = "";
      if (token === runToken) setState(it, "ok");
      return;
    } catch (e) {
      it.error = String((e && e.message) || e);
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  if (token === runToken) setState(it, "fail");
}

async function resolveAll(token, only) {
  const queue = (only || items).filter((i) => i.state !== "ok");
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (token === runToken && next < queue.length) await work(queue[next++], token);
  });
  await Promise.all(workers);
  if (token === runToken) updateStats();
}

/* ---------- rendering ---------- */

function showEmpty(title, body) {
  els.empty.querySelector(".empty-h").textContent = title;
  els.empty.querySelector("p:not(.empty-h)").textContent = body;
  els.empty.hidden = false; els.list.hidden = true; els.actions.hidden = true;
  els.sTotal.textContent = els.sOk.textContent = els.sFail.textContent = "0";
  els.meter.style.width = "0";
}

function render() {
  els.list.textContent = "";
  els.empty.hidden = items.length > 0;
  els.list.hidden = items.length === 0;
  els.actions.hidden = items.length === 0;
  items.forEach((it, i) => {
    const li = document.createElement("li");
    li.className = "row";
    const idx = Object.assign(document.createElement("span"), { className: "idx", textContent: String(i + 1) });
    const body = document.createElement("div");
    body.append(
      Object.assign(document.createElement("div"), { className: "name", textContent: it.name }),
      Object.assign(document.createElement("a"), { className: "link", target: "_blank", rel: "noopener noreferrer" }),
      Object.assign(document.createElement("div"), { className: "state" }),
    );
    const act = document.createElement("div");
    act.className = "row-actions";
    const copy = Object.assign(document.createElement("button"), { className: "ghost", textContent: "Copy", title: "Copy this direct link" });
    copy.addEventListener("click", () => it.direct && copyText(it.direct, "Link copied"));
    const redo = Object.assign(document.createElement("button"), { className: "ghost", textContent: "Retry", title: "Resolve again" });
    redo.addEventListener("click", () => { const t = runToken; resolveAll(t, [it]); });
    act.append(copy, redo);
    li.append(idx, body, act);
    it.row = li;
    els.list.append(li);
    paint(it);
  });
  updateStats();
}

function setState(it, state) { it.state = state; paint(it); updateStats(); }

function paint(it) {
  const li = it.row; if (!li) return;
  li.className = `row ${it.state}`;
  const link = li.querySelector(".link"), st = li.querySelector(".state");
  const [copy, redo] = li.querySelectorAll("button");
  link.textContent = it.state === "ok" ? it.direct : "";
  if (it.state === "ok") link.href = it.direct; else link.removeAttribute("href");
  link.hidden = it.state !== "ok";
  const label = { pending: "Queued", work: "Resolving", ok: "", fail: `Failed: ${it.error}` }[it.state];
  st.className = `state ${it.state}`;
  st.textContent = "";
  if (label) { st.append(Object.assign(document.createElement("span"), { className: "dot" }), document.createTextNode(label)); }
  st.hidden = !label;
  copy.hidden = it.state !== "ok";
  redo.hidden = it.state !== "fail";
}

function updateStats() {
  const ok = items.filter((i) => i.state === "ok").length;
  const fail = items.filter((i) => i.state === "fail").length;
  els.sTotal.textContent = items.length; els.sOk.textContent = ok; els.sFail.textContent = fail;
  els.meter.style.width = items.length ? `${((ok + fail) / items.length) * 100}%` : "0";
  els.copyAll.disabled = ok === 0;
  els.saveTxt.disabled = ok === 0;
  els.copyAll.textContent = ok === items.length ? `Copy all ${ok} links` : `Copy ${ok} ready link${ok === 1 ? "" : "s"}`;
  els.retry.hidden = fail === 0;
}

/* ---------- actions ---------- */

const readyLinks = () => items.filter((i) => i.state === "ok").map((i) => i.direct);

let toastTimer = 0;
function toast(msg) {
  els.toast.textContent = msg; els.toast.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => els.toast.classList.remove("show"), 1600);
}
async function copyText(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch {
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); toast(msg);
  }
}

els.copyAll.addEventListener("click", () => { const l = readyLinks(); if (l.length) copyText(l.join("\n"), `Copied ${l.length} links`); });
els.saveTxt.addEventListener("click", () => {
  const l = readyLinks(); if (!l.length) return;
  const url = URL.createObjectURL(new Blob([l.join("\n") + "\n"], { type: "text/plain" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: "direct-links.txt" });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
els.retry.addEventListener("click", () => resolveAll(runToken, items.filter((i) => i.state === "fail")));
els.rescan.addEventListener("click", scan);

// Follow the user around: rescan when the active tab or its URL changes.
let debounce = 0;
const schedule = () => { clearTimeout(debounce); debounce = setTimeout(scan, 350); };
chrome.tabs.onActivated.addListener(schedule);
chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (tab.active && info.status === "complete") schedule(); });

scan();
