// FormulaBase's own JS engine (js/formulabase.js, or the file given), read from disk, unchanged.
const fs = require('fs'), vm = require('vm');
exports.load = function (file) {
  let src = fs.readFileSync(file || process.env.FORMULABASE_JS || require('path').join(__dirname, '..', 'js', 'formulabase.js'), 'utf8');
  const end = src.lastIndexOf('})();');
  src = src.slice(0, end) + 'globalThis.__fb = { parseAST, evalTop, parseValue, solveVar, ML };\n' + src.slice(end);
  const chain = new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : chain, apply: () => chain });
  const win = { __FormulaBaseVue: { createApp: () => chain, reactive: (x) => x, ref: (x) => ({ value: x }), computed: (f) => ({ value: undefined }), watch: () => {}, nextTick: (f) => f && f(), h: () => null }, OC: null, t: undefined, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const ctx = { window: win, document: { getElementsByTagName: () => [], addEventListener() {}, documentElement: { setAttribute() {}, style: {} }, querySelector: () => null, createElement: () => chain, body: chain }, navigator: { language: 'en' }, localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {} }, console, setTimeout, clearTimeout, setInterval: () => 0, fetch: async () => ({ ok: false, headers: { get: () => '' } }), Date, Math, JSON, Number, String, Array, Object, Error, Map, Set, Symbol, Proxy, RegExp, isFinite, isNaN, parseFloat, parseInt, BigInt, Intl, Promise };
  ctx.globalThis = ctx; ctx.self = win;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const fb = ctx.__fb;
  return fb;
};
// The same engine as an ordinary function: as fast as in a browser (a vm context slows every use of Math).
exports.loadFast = function (file) {
  let src = fs.readFileSync(file || process.env.FORMULABASE_JS || require('path').join(__dirname, '..', 'js', 'formulabase.js'), 'utf8');
  const a = src.indexOf('/* ---------- Safe expression engine'), b = src.indexOf('  function fmtV(v)');
  return new Function(src.slice(a, b) + '\nreturn { parseAST, evalTop, parseValue, solveVar, extractVars, vkind, inputValue, ML };')();
};
// The page itself without a screen: its data, computed values and methods on a plain object.
// `answer(method, path, body)` stands for the server and returns { status, body }.
exports.loadPage = function (file, answer) {
  const src = fs.readFileSync(file || process.env.FORMULABASE_JS || require('path').join(__dirname, '..', 'js', 'formulabase.js'), 'utf8');
  const chain = new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : chain, set: () => true, apply: () => chain });
  let options = null;
  const store = { getItem: () => null, setItem() {}, removeItem() {} };
  const doc = { getElementsByTagName: () => [], addEventListener() {}, removeEventListener() {}, documentElement: { setAttribute() {}, removeAttribute() {}, style: {}, lang: 'en' }, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => chain, body: chain, head: chain };
  const win = { __FormulaBaseVue: { createApp: (o) => { options = options || o; return chain; } }, OC: null, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), confirm: () => true, location: { href: '', search: '', hash: '', pathname: '/' }, innerWidth: 1200, document: doc, localStorage: store, sessionStorage: store };
  const fetch = async (url, o) => {
    const r = await answer((o.method || 'GET').toUpperCase(), String(url).replace(/^.*api\//, ''), o.body ? JSON.parse(o.body) : null);
    return { ok: r.status < 400, status: r.status, statusText: '', headers: { get: () => 'application/json' }, json: async () => JSON.parse(JSON.stringify(r.body)), text: async () => '' };
  };
  new Function('window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'fetch', 'setInterval', 'location', src)(win, doc, { language: 'en', userAgent: '' }, store, store, fetch, () => 0, win.location);
  const page = {};
  Object.assign(page, options.data.call(page));
  for (const [k, f] of Object.entries(options.methods)) page[k] = f.bind(page);
  for (const [k, c] of Object.entries(options.computed || {})) Object.defineProperty(page, k, { get: (typeof c === 'function' ? c : c.get).bind(page), configurable: true });
  page.$nextTick = (f) => { if (f) f(); return Promise.resolve(); };
  page.$refs = {}; page.$el = chain;
  return page;
};
