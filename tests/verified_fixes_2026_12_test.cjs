// The same fixes in the JS engine, and reverse solving of small and large quantities.
//   node verified_fixes_2026_12_test.cjs
const fs = require('fs'), path = require('path');
const fb = require('./js_load.cjs').load();
const dir = path.join(__dirname, '..', 'data', 'templates');
const all = {};
for (const file of Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'))))) for (const t of JSON.parse(fs.readFileSync(path.join(dir, file)))) all[t.name] = t;
let failed = 0;
const check = (name, ok, got) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + got + ')')); if (!ok) failed++; };
const run = (e, s) => fb.evalTop(fb.parseAST(e), s || {});

for (const c of JSON.parse(fs.readFileSync(path.join(__dirname, 'verified_fixes_2026_12_expected.json')))) {
  const t = all[c.name], scope = {};
  for (const v of t.variables) scope[v.key] = fb.parseValue(String(c.values[v.key] ?? v.default));
  const got = run(t.expression, scope);
  check(c.name + ' ' + JSON.stringify(c.values), Math.abs(got - c.want) <= c.tol * Math.abs(c.want), `got ${got}, want ${c.want}`);
}
for (const e of ['integral(x, 0, 1, 1/x)', 'integral(x, 1, infinity, 1/x)', 'integral(x, 0, 1, 1/x^2)', 'integral(x, 0, 1, 1/(x-0.3))', 'integral(x, 0, 1, 1/(1-x))', 'integral(x, 0, infinity, 1)', 'integral(x, -1, 2, 1/x)']) {
  fb.ML._takeDiverged(); const r = run(e); check('diverges: ' + e, Number.isNaN(r) && fb.ML._takeDiverged(), r);
}
for (const [e, want, tol] of [['integral(x, 0, 1, 1/sqrt(x))', 2, 1e-5], ['integral(x, 0, 1, ln(x))', -1, 1e-9], ['integral(x, 1, infinity, 1/x^2)', 1, 1e-9], ['integral(x, 0, infinity, exp(-x))', 1, 1e-9],
  ['integral(x, -infinity, infinity, 1/(1+x^2))', Math.PI, 1e-9], ['integral(x, 0.000001, 1, 1/x)', 6 * Math.log(10), 1e-9], ['integral(x, 0, 1, 1/(x+0.001))', Math.log(1001), 1e-9], ['integral(x, 0, pi, sin(x))', 2, 1e-12]]) {
  const r = run(e); check('converges: ' + e, Math.abs(r - want) <= tol * Math.abs(want), r);
}
for (const e of ['solve(x, 1, 3, 1/(x-2))', 'solve(x, 1, 2, tan(x))', 'solve(x, 1.9, 1/(x-2))', 'solve(x, 0, 2, floor(x) - 0.5)']) { const r = run(e); check('no root: ' + e, Number.isNaN(r), r); }
for (const [e, want] of [['solve(x, 1, x^2 - 2)', Math.SQRT2], ['solve(x, 0, 2, x^3 - 1)', 1], ['solve(x, 1, (x-2)^2)', 2], ['solve(x, 3, 4, sin(x))', Math.PI]]) { const r = run(e); check('root: ' + e, Math.abs(r - want) <= 1e-6, r); }

// reverse solving: [expression, unknown, the others, target, the answer by hand]
const h = 6.62607015e-34, q = 1.602176634e-19;
for (const [e, key, s, target, want] of [
  ['h*f', 'h', { f: 5e14 }, h * 5e14, h],
  ['h*f', 'f', { h }, h * 5e14, 5e14],
  ['q*V', 'q', { V: 12 }, q * 12, q],
  ['h*c/lam', 'lam', { h, c: 299792458 }, h * 299792458 / 500e-9, 500e-9],
  ['h*c/lam', 'h', { c: 299792458, lam: 500e-9 }, h * 299792458 / 500e-9, h],
  ['G*m1*m2/r^2', 'G', { m1: 5.97e24, m2: 7.35e22, r: 3.84e8 }, 6.6743e-11 * 5.97e24 * 7.35e22 / 3.84e8 ** 2, 6.6743e-11],
  ['m*c^2', 'm', { c: 299792458 }, 1.5e-10, 1.5e-10 / 299792458 ** 2],
  ['a*x + b', 'x', { a: 2, b: -6 }, 0, 3],
  ['x - 5', 'x', {}, -5, 0],
  ['x^2', 'x', {}, 1e-30, 1e-15],
  ['exp(-x)', 'x', {}, 1e-20, 20 * Math.log(10)],
]) {
  const got = fb.solveVar(e, s, key, target);
  check(`reverse ${e} for ${key} = ${want}`, got !== null && Math.abs(got - want) <= 1e-9 * Math.abs(want), got);
}
for (const [e, s, target, why] of [['1/x', {}, 0, 'only an asymptote'], ['1 - exp(-x)', {}, 1, 'only an asymptote'], ['1/(x-2)', {}, 0, 'a pole, not a root'],
  ['x^2 + 1', {}, 0, 'no real root'], ['a + 0*x', { a: 3 }, 4, 'no such x'], ['a + 0*x', { a: 3 }, 3, 'any x would do'], ['floor(x)', {}, 0.5, 'a jump']]) {
  const got = fb.solveVar(e, s, 'x', target);
  check(`reverse ${e} = ${target}: no solution (${why})`, got === null, got);
}
console.log(failed ? '\n' + failed + ' FAILED' : '\nALL PASS');
process.exit(failed ? 1 : 0);
