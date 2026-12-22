// Bulk check of reverse solving: for every template and every numeric input, ask for the result the
// defaults give and judge what comes back by the result alone (nothing of the solver's own criteria).
//   node reverse_solve_check.cjs [path/to/formulabase.js]
const { load } = require('./js_load.cjs');
const fs = require('fs'), path = require('path');
const fb = load(process.argv[2]);
const dir = path.join(__dirname, '..', 'data', 'templates');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const count = { right: 0, wrong: 0, none: 0, skipped: 0 };
const wrong = [];
for (const file of Object.values(manifest)) {
  for (const t of JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))) {
    const scope = {}; let usable = true;
    for (const v of t.variables) {
      const n = Number(v.default);
      if (v.type || v.default === '' || Number.isNaN(n)) usable = false;
      scope[v.key] = n;
    }
    if (!usable) continue;
    let ast, target;
    const value = (s) => { try { const r = fb.evalTop(ast, s); return typeof r === 'number' ? r : NaN; } catch (e) { return NaN; } };
    try { ast = fb.parseAST(t.expression); target = value(scope); } catch (e) { continue; }
    if (!Number.isFinite(target)) continue;
    for (const v of t.variables) {
      const others = Object.assign({}, scope); delete others[v.key];
      const at = (x) => value(Object.assign({}, others, { [v.key]: x }));
      // leave out inputs the result does not depend on here: any value would do
      const x0 = scope[v.key];
      if ([x0 * 1.1 + (x0 ? 0 : 0.1), x0 * 0.9 - (x0 ? 0 : 0.1)].every((x) => at(x) === target)) { count.skipped++; continue; }
      let x = null;
      try { x = fb.solveVar(t.expression, others, v.key, target); } catch (e) { x = null; }
      if (x === null || !Number.isFinite(x)) { count.none++; continue; }
      const got = at(x);
      const off = Math.abs(got - target);
      const ok = target !== 0 ? off <= 1e-6 * Math.abs(target) : got === 0 || off <= 1e-6 * Math.abs(at(x0 * 1.001 + (x0 ? 0 : 0.001)));
      if (ok) count.right++; else { count.wrong++; wrong.push(`${t.name} [${v.key}] target ${target} x ${x} gives ${got}`); }
    }
  }
}
console.log(JSON.stringify(count));
if (process.env.LIST) console.log(wrong.join('\n'));
process.exit(count.wrong ? 1 : 0);
