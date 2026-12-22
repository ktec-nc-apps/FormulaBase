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
