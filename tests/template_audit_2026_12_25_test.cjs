// The templates corrected after the read-through of 25 December 2026: results against
// template_audit_2026_12_25_expected.json, example values that must fit together, and the corrected texts,
// which must be there in every language.
//   node template_audit_2026_12_25_test.cjs        (FORMULABASE_TEMPLATES: another data/templates)
const fs = require('fs'), path = require('path'), vm = require('vm');
const fb = require('./js_load.cjs').loadFast();
const dir = process.env.FORMULABASE_TEMPLATES || path.join(__dirname, '..', 'data', 'templates');
const read = (...p) => JSON.parse(fs.readFileSync(path.join(...p)));
const all = {};
for (const file of Object.values(read(dir, 'manifest.json'))) for (const t of read(dir, file)) all[t.name] = t;
let failed = 0, passed = 0;
const check = (name, ok, got) => { if (ok) passed++; else { failed++; console.log('FAIL  ' + name + '  (' + got + ')'); } };
const scopeOf = (t, values) => { const s = {}; for (const v of t.variables) s[v.key] = fb.parseValue(String(values[v.key] ?? v.default)); return s; };

const want = read(__dirname, 'template_audit_2026_12_25_expected.json');
for (const c of want.cases) {
  const what = c.name + ' ' + JSON.stringify(c.values), t = all[c.name];
  if (!t) { check(what, false, 'no such template'); continue; }
  let got; try { got = fb.evalTop(fb.parseAST(t.expression), scopeOf(t, c.values)); } catch (e) { got = e.message; }
  const ok = c.want === 'none' ? Number.isNaN(got) : Math.abs(got - c.want) <= c.tol * (Math.abs(c.want) || 1);
  check(what, ok, `got ${got}, want ${c.want}`);
}
for (const r of want.rules) {
  const t = all[r.name];
  check(r.name + ': example values: ' + r.holds, !!t && fb.evalTop(fb.parseAST(r.holds), scopeOf(t, {})) === 1, t && JSON.stringify(t.variables.map((v) => v.default)));
}

const texts = read(__dirname, 'template_audit_2026_12_25_texts.json');
// the example must not lose its value to the number of decimals shown
for (const name of texts.shown) {
  const t = all[name], v = t ? fb.evalTop(fb.parseAST(t.expression), scopeOf(t, {})) : NaN, f = Math.pow(10, t ? t.decimals : 0);
  check(name + ': decimals', Math.abs(Math.round(v * f) / f / v - 1) < 0.005 && Math.round(v * f) / f !== 1, t && `${v} with ${t.decimals} decimals`);
}
for (const u of texts.units) {
  const t = all[u.name], got = t && (u.input ? (t.variables.find((v) => v.key === u.input) || {}).unit : t.result_unit);
  check(`${u.name}: unit${u.input ? ' of ' + u.input : ''}`, got === u.want, got);
}
// corrected texts: the wrong one is gone from the template, the new one is translated everywhere
const langs = fs.readdirSync(path.join(__dirname, '..', 'l10n')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
const l10n = {};
for (const g of langs) {
  let js = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'l10n', g + '.js'), 'utf8'), { OC: { L10N: { register: (app, d) => { js = d; } } } });
  l10n[g] = [read(__dirname, '..', 'l10n', g + '.json').translations, js];
}
const index = {};
for (const t of read(dir, 'index.json')) index[t.name] = t;
for (const c of texts.texts) {
  const t = all[c.name], of = (x) => c.input ? ((x.variables.find((v) => v.key === c.input) || {}).label) : x[c.field];
  check(`${c.name}: ${c.input || c.field}`, !!t && of(t) === c.text, t && of(t));
  if (c.input || c.field === 'name') check(`${c.name}: ${c.input || c.field} in index.json`, !!index[c.name] && of(index[c.name]) === c.text, 'differs');
  for (const g of langs) l10n[g].forEach((d, i) => {
    const tr = d[c.text];
    check(`${c.name}: ${c.input || c.field} in ${g}.${i ? 'js' : 'json'}`, typeof tr === 'string' && tr !== '' && (g === 'en' ? tr === c.text : c.same || tr !== c.text), tr);
  });
}
for (const t of Object.values(index)) if (!all[t.name] || all[t.name].expression !== t.expression) check(t.name + ': index.json', false, 'not the same as in its category file');
// a control character is a lost punctuation mark
for (const g of langs) l10n[g].forEach((d, i) => {
  const bad = Object.keys(d).filter((k) => /[\x00-\x08\x0b-\x1f]/.test(d[k]));
  check(`no control characters in ${g}.${i ? 'js' : 'json'}`, bad.length === 0, bad.length + ' texts');
});
console.log(passed + ' passed' + (failed ? ', ' + failed + ' FAILED' : ', ALL PASS'));
process.exit(failed ? 1 : 0);
