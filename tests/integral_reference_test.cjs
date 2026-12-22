// integral() against values worked out with mpmath (integral_reference.json, made by integral_reference.py).
// Every number shown must be right to 1e-8; an integral that has a value must not be called divergent;
// one that has none must not be given a number. The PHP engine is asked the same (integral_reference_test.php).
//   node integral_reference_test.cjs [path/to/formulabase.js]     LIST=1 prints every result
const fs = require('fs'), path = require('path');
const fb = require('./js_load.cjs').loadFast(process.argv[2]);
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'integral_reference.json'), 'utf8'));
let failed = 0; const tally = {};
for (const c of cases) {
  let got, say = '';
  fb.ML._takeDiverged(); if (fb.ML._takeImprecise) fb.ML._takeImprecise();
  const t0 = Date.now();
  try { got = fb.evalTop(fb.parseAST(c.expr), {}); } catch (e) { got = NaN; say = e.budget ? 'too large' : 'error ' + e.message; }
  const ms = Date.now() - t0;
  const diverged = fb.ML._takeDiverged(), imprecise = fb.ML._takeImprecise ? fb.ML._takeImprecise() : false;
  if (Number.isNaN(got) && !say) say = diverged ? 'diverges' : imprecise ? 'imprecise' : 'undefined';
  let ok;
  if (typeof c.want === 'number') {
    const right = !say && Math.abs(got - c.want) <= Math.max(1e-8 * Math.abs(c.want), c.abs || (c.want === 0 ? 1e-12 : 0));
    ok = right || (c.group === 'hard' && (say === 'imprecise' || say === 'too large'));
  } else ok = say === c.want;
  const k = c.group + ' ' + (ok ? 'pass' : 'FAIL'); tally[k] = (tally[k] || 0) + 1;
  if (!ok) failed++;
  if (!ok || process.env.LIST) console.log((ok ? 'PASS  ' : 'FAIL  ') + c.expr + '  got ' + (say || got) + ', want ' + c.want + (ms > 200 ? '  [' + ms + ' ms]' : ''));
}
console.log(JSON.stringify(tally));
console.log(cases.length + ' cases, ' + (failed ? failed + ' FAILED' : 'ALL PASS'));
process.exit(failed ? 1 : 0);
