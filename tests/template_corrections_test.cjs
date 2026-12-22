// The templates corrected in December 2026 against template_corrections_expected.json.
//   node template_corrections_test.cjs        (FORMULABASE_TEMPLATES: another data/templates)
const fs = require('fs'), path = require('path');
const fb = require('./js_load.cjs').load();
const dir = process.env.FORMULABASE_TEMPLATES || path.join(__dirname, '..', 'data', 'templates');
const all = {};
for (const file of Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'))))) for (const t of JSON.parse(fs.readFileSync(path.join(dir, file)))) all[t.name] = t;
let failed = 0;
const check = (name, ok, got) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  (' + got + ')')); if (!ok) failed++; };
for (const c of JSON.parse(fs.readFileSync(path.join(__dirname, 'template_corrections_expected.json')))) {
  const what = c.name + ' ' + JSON.stringify(c.values), t = all[c.name];
  if (!t) { check(what, false, 'no such template'); continue; }
  const scope = {};
  for (const v of t.variables) scope[v.key] = fb.parseValue(String(c.values[v.key] ?? v.default));
  const got = fb.evalTop(fb.parseAST(t.expression), scope);
  check(what, c.want === 'inf' ? got === Infinity : Math.abs(got - c.want) <= c.tol * Math.abs(c.want), `got ${got}, want ${c.want}`);
}
// what the text says about where a formula comes from
const says = (name, field, re) => check(`${name}: ${field}`, !!all[name] && re.test(all[name][field]), all[name] && all[name][field]);
for (const sex of ['male', 'female']) { says(`BMR (Harris-Benedict, ${sex})`, 'description', /revised by Roza and Shizgal in 1984/); check(`${sex}: not called the 1919 formula`, !/the (classic )?1919 formula/.test(all[`BMR (Harris-Benedict, ${sex})`].notes)); }
says('Gestational Age from Crown–Rump Length (Robinson)', 'notes', /1\.037/);
says('Optimal Fixed PV Tilt (Chang)', 'description', /Chang \(2009\)/);
check('no template takes Nsw for the SPT N-value', !Object.values(all).some((t) => /30 ?\+ ?0\.6/.test(t.expression) && /blow count/i.test(JSON.stringify(t.variables))));
console.log(failed ? '\n' + failed + ' FAILED' : '\nALL PASS');
process.exit(failed ? 1 : 0);
