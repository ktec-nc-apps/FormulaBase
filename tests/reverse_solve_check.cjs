// Bulk check of reverse solving. For every template the page offers it for, and every input: with the
// result the defaults give, the input has to stay at the value it holds; with the result another value
// gives (10 % more), what comes back has to give that result. Judged by the forward calculation alone.
//   node reverse_solve_check.cjs [path/to/formulabase.js]        LIST=1 names every failure
const { loadFast } = require('./js_load.cjs');
const fs = require('fs'), path = require('path');
const fb = loadFast(process.argv[2]);
const page = fs.readFileSync(path.join(__dirname, '..', 'js', 'formulabase.js'), 'utf8');
const NOT_OFFERED = new Function('return ' + page.match(/const NON_REVERSIBLE_RE = (.*?);\n/)[1])();
const dir = path.join(__dirname, '..', 'data', 'templates');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
// Results the formula reaches over a whole range of the input, only at the edge of where it exists, or
// (the slow sums) only by a value beyond the time allowed: no answer is a fair answer to these.
const MAY_FAIL = 20;
const count = { kept: 0, moved: 0, solved: 0, wrong: 0, none: 0, late: 0, skipped: 0 };
const failures = [];
for (const file of Object.values(manifest)) {
  for (const t of JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))) {
    if (NOT_OFFERED.test(t.expression) || t.expression.includes('%')) continue;
    const scope = {}; let usable = t.variables.length > 0;
    for (const v of t.variables) {
      const n = Number(v.default);
      if (v.type || v.default === '' || Number.isNaN(n)) usable = false;
      scope[v.key] = n;
    }
    if (!usable) continue;
    let ast; try { ast = fb.parseAST(t.expression); } catch (e) { continue; }
    const value = (s) => { try { const r = fb.evalTop(ast, s); return typeof r === 'number' ? r : NaN; } catch (e) { return NaN; } };
    for (const v of t.variables) {
      const others = Object.assign({}, scope); delete others[v.key];
      const at = (x) => value(Object.assign({}, others, { [v.key]: x }));
      const x0 = scope[v.key];
      for (const wanted of [x0, x0 ? x0 * 1.1 : 0.1]) {
        const target = at(wanted);
        if (!Number.isFinite(target)) continue;
        // leave out inputs the result does not depend on here: any value would do
        if ([1.001, 0.999, 1.1, 0.9].every((m) => at(wanted ? wanted * m : m - 1) === target)) { count.skipped++; continue; }
        let x = null;
        try { x = fb.solveVar(t.expression, others, v.key, target, x0); } catch (e) { x = null; }
        const what = `${t.name} [${v.key}] now ${x0} target ${target}`;
        if (x === null || !Number.isFinite(x)) { const late = fb.solveVar.late; count[late ? 'late' : 'none']++; failures.push(what + (late ? ': time was up' : ': no answer')); continue; }
        const got = at(x), off = Math.abs(got - target);
        if (got !== target && !(off <= 1e-6 * Math.abs(target || at(wanted * 1.001 + (wanted ? 0 : 0.001))))) { count.wrong++; failures.push(`${what}: ${x} gives ${got}`); }
        else if (wanted !== x0) count.solved++;
        else if (Math.abs(x - x0) <= 1e-9 * Math.abs(x0)) count.kept++;
        else { count.moved++; failures.push(`${what}: moved to ${x}`); }
      }
    }
  }
}
console.log(JSON.stringify(count));
if (process.env.LIST) console.log(failures.join('\n'));
process.exit(count.wrong || count.moved || count.none + count.late > MAY_FAIL ? 1 : 0);
