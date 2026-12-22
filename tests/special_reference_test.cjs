// gamma() and besseli() against mpmath (special_reference.json, made by special_reference.py): right to 1e-10.
//   node special_reference_test.cjs [path/to/formulabase.js]
const fs = require('fs'), path = require('path');
const fb = require('./js_load.cjs').loadFast(process.argv[2]);
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'special_reference.json'), 'utf8'));
let failed = 0, worst = 0;
for (const c of cases) {
  let got; try { got = fb.evalTop(fb.parseAST(c.expr), {}); } catch (e) { got = NaN; }
  const err = Math.abs(got - c.want) / Math.abs(c.want);
  if (err <= 1e-10) worst = Math.max(worst, err); else { failed++; console.log('FAIL  ' + c.expr + '  got ' + got + ', want ' + c.want); }
}
console.log(cases.length + ' cases, ' + (failed ? failed + ' FAILED' : 'ALL PASS') + ', largest error among the passes ' + worst.toExponential(1));
process.exit(failed ? 1 : 0);
