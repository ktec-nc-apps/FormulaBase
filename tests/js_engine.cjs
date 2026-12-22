// Evaluate cases with FormulaBase's own JS engine (js/formulabase.js, or FORMULABASE_JS), read from disk, unchanged.
// node js_engine.cjs cases.json out.json   (cases: [{id, expr, vars}] -> {id: number | 'NaN' | 'INF' | '-INF' | 'ERR:..'})
const fs = require('fs');
const fb = require('./js_load.cjs').load();
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = {};
const enc = (v) => {
  if (typeof v === 'number') return Number.isNaN(v) ? 'NaN' : v === Infinity ? 'INF' : v === -Infinity ? '-INF' : v;
  if (Array.isArray(v)) return 'LIST';
  if (v && typeof v === 'object' && 're' in v) return 'CX';
  if (typeof v === 'boolean') return v ? 1 : 0;
  return 'OTHER:' + String(v);
};
for (const c of cases) {
  try {
    const scope = {};
    for (const [k, v] of Object.entries(c.vars || {})) scope[k] = typeof v === 'number' ? v : fb.parseValue(String(v));
    out[c.id] = enc(fb.evalTop(fb.parseAST(c.expr), scope));
  } catch (e) { out[c.id] = 'ERR:' + String(e.message || e).slice(0, 60); }
}
fs.writeFileSync(process.argv[3], JSON.stringify(out));
