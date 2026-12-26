// web/app.mjs evaluated in a fake page (the loader of audit6/restore/lib.mjs, with more of the page's
// internal functions exposed and a setter for the IceRoot finality the waiting steps show).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
export * from "../../audit6/restore/lib.mjs";
const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.listeners = {}; this.value = ""; this.textContent = ""; this.hidden = false; this.className = ""; this.disabled = false; }
  append(...k) { this.children.push(...k); }
  replaceChildren(...k) { this.children = k; }
  setAttribute(k, v) { this.attrs[k] = v; if (k === "id") this.id = v; }
  addEventListener(k, f) { this.listeners[k] = f; }
  querySelectorAll() { return []; }
  click() {}
  remove() {}
  /** All text under this node (what the user reads). */
  get text() { return [this.textContent, ...this.children.map((c) => (c instanceof FakeNode ? c.text : String(c.data ?? c)))].join(" "); }
}

/**
 * Evaluates web/app.mjs (without its imports and without the final init()) with a fake page.
 * Imports are resolved from the file's own import lines, so a patched app with new imports loads too.
 * Returns { app (its internal functions), set (setters for its module state), page }.
 */
export async function loadAppMore({ storage = {}, confirm = () => true, coreWeb = null, more = [] } = {}) {
  const file = resolve(ROOT_DIR, "web/app.mjs");
  let src = readFileSync(file, "utf8");
  const deps = {};
  const lines = src.split("\n");
  const body = [];
  for (const line of lines) {
    let mm;
    if ((mm = /^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";\s*$/.exec(line))) {
      const mod = await import(pathToFileURL(resolve(dirname(file), mm[2])).href).catch(async () => import(mm[2]));
      for (const part of mm[1].split(",").map((s) => s.trim()).filter(Boolean)) {
        const [name, alias] = part.split(/\s+as\s+/);
        deps[alias ?? name] = mod[name];
      }
    } else if ((mm = /^import\s+(\w+)\s+from\s+"([^"]+)"\s+with\s+\{\s*type:\s*"json"\s*\};\s*$/.exec(line))) {
      deps[mm[1]] = JSON.parse(readFileSync(resolve(dirname(file), mm[2]), "utf8"));
    } else if (/^init\(\)\.catch/.test(line)) {
      // the page's start: not run here
    } else body.push(line);
  }
  src = body.join("\n").replace(/await import\("\.\.\/src\/iceroot\/core-web\.mjs"\)/g, "await __coreWeb()");

  const els = new Map();
  const page = {
    els, confirms: [], timers: [],
    $: (id) => { if (!els.has(id)) els.set(id, new FakeNode("div")); return els.get(id); },
  };
  const store = new Map(Object.entries(storage).map(([k, v]) => [`tidelock/v1/${k}`, JSON.stringify(v)]));
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  page.put = (k, v) => localStorage.setItem(`tidelock/v1/${k}`, JSON.stringify(v));
  page.stored = (k) => { const v = localStorage.getItem(`tidelock/v1/${k}`); return v == null ? null : JSON.parse(v); };
  const document = {
    getElementById: page.$,
    createElement: (t) => new FakeNode(t),
    createTextNode: (s) => Object.assign(new FakeNode("#text"), { textContent: s, data: s }),
    body: new FakeNode("body"),
  };
  const window = { confirm: (t) => (page.confirms.push(t), confirm(t)), top: null, self: null, ethereum: null };
  const navigator = { locks: { request: (n, o, cb) => cb(null) }, clipboard: { writeText: async () => {} } };
  const env = {
    document, window, localStorage, navigator, Node: FakeNode, location: { pathname: "/" },
    setTimeout: (f, ms) => (page.timers.push({ f, ms }), 0), setInterval: () => 0, clearInterval: () => {},
    __coreWeb: async () => ({ loadCoreWeb: async () => coreWeb }),
    URL, Blob: class {},
  };
  const names = [...Object.keys(deps), ...Object.keys(env)];
  const expose = ["restoreFromFile", "ensureTestKey", "renderTestKey", "sendTerms", "sendMax", "sendFromTestKey", "refreshStart", "save", "swaps", "setIceMode", ...more];
  const tail = `
return {
  app: { ${expose.map((n) => `${n}: typeof ${n} === "undefined" ? undefined : ${n}`).join(", ")} },
  set: { cfg: (v) => (cfg = v), m: (v) => (m = v), ice: (v) => (ice = v), iceAll: (v) => (iceAll = v), testKey: (v) => (testKey = v), iceMode: (v) => (iceMode = v), account: (v) => (account = v), finality: (v) => (finality = v) },
  get: { testKey: () => testKey, iceMode: () => iceMode },
};`;
  // eslint-disable-next-line no-new-func
  const make = new Function(...names, `"use strict";\n${src}\n${tail}`);
  const out = make(...names.map((n) => (n in deps ? deps[n] : env[n])));
  return { ...out, page };
}

