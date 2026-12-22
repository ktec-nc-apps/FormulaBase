// The page's own steps around solving and saving, run without a screen (js_load.cjs loadPage).
//   node page_test.cjs [path/to/formulabase.js]
const { loadPage } = require('./js_load.cjs');
let failed = 0;
const check = (what, ok, detail) => { console.log((ok ? 'PASS  ' : 'FAIL  ') + what + (ok || detail === undefined ? '' : '  (' + detail + ')')); if (!ok) failed++; };
const wait = (ms) => new Promise((go) => setTimeout(go, ms));
const num = (key, d) => ({ key, label: key, unit: '', default: String(d) });
const formula = (id, expression, variables, more) => Object.assign({ id, name: 'F' + id, expression, description: '', variables, result_unit: '', decimals: 6, notes: '', updated_at: '2026-01-02T03:04:05Z' }, more);

(async () => {
  const stored = [
    formula(1, 'a / (b - a)', [num('a', 4), num('b', 7)]),
    formula(2, 'x^2', [num('x', 3)]),
    formula(3, 'sum(k, 0, 20000, x / (k + 1)^2) + x^3', [num('x', 2)]),
  ];
  const sent = [];
  const page = loadPage(process.argv[2], async (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'PUT') {
      const f = stored.find((x) => path === 'formulas/' + x.id);
      if (body._baseUpdatedAt && body._baseUpdatedAt !== f.updated_at) return { status: 409, body: { error: 'The formula was changed after it was opened.' } };
      Object.assign(f, body, { updated_at: f.updated_at + '+' });
      return { status: 200, body: f };
    }
    return { status: 200, body: /formulas$/.test(path) ? stored : [] };
  });
  page.t = page.t || ((s) => s);
  const notes = []; page.notify = (m, kind) => notes.push([kind, m]);
  await page.selectCollection(1);
  const get = (id) => page.formulas.find((f) => f.id === id);
  const settle = async () => { for (let i = 0; i < 400; i++) { await wait(10); if (!Object.values(page.solveWait || {}).some(Boolean) && i > 45) return; } };

  // pressing Solve changes nothing: the input keeps the value it holds
  page.toggleSolve(get(1), 'a'); await settle();
  check('solving for an input whose result is on the screen leaves it as it is', Number(page.inputs[1].a) === 4, page.inputs[1].a);
  page.toggleSolve(get(1), 'a'); await settle();
  page.inputs[2].x = '-3'; page.solveTarget[2] = '';
  page.toggleSolve(get(2), 'x'); await settle();
  check('of two answers the one held now is kept', Number(page.inputs[2].x) === -3, page.inputs[2].x);

  // a target nothing gives
  page.setTarget(get(2), '-5'); await settle();
  check('no answer: the box is empty and says so', page.inputs[2].x === '' && !!page.solveErr[2], JSON.stringify([page.inputs[2].x, page.solveErr[2]]));
  const r = page.result(get(2));
  check('no answer: no result is worked out from the default instead', r.ok === false, JSON.stringify(r));
  page.toggleSolve(get(2), 'x'); await settle();
  check('leaving it puts the value back', Number(page.inputs[2].x) === -3 && page.inputs[2].x !== '', page.inputs[2].x);

  // typing a target digit by digit
  page.toggleSolve(get(2), 'x'); await settle();
  for (const part of ['1', '10', '100']) { page.setTarget(get(2), part); await wait(30); }
  check('while the target is being typed no result is shown for a mixture of old and new', page.result(get(2)).ok === false);
  await settle();
  check('when the typing stops, the answer to what was typed appears', Math.abs(Number(page.inputs[2].x) + 10) < 1e-9, page.inputs[2].x);

  // a slow formula must not hold the page up
  page.toggleSolve(get(3), 'x'); await settle();
  let busy = 0; const beat = setInterval(() => { if ((page.solveWait || {})[3] === 'busy') busy++; }, 1);
  page.setTarget(get(3), '40'); await settle(); clearInterval(beat);
  const x = Number(page.inputs[3].x);
  check('a slow formula is solved', Math.abs(x ** 3 + x * (Math.PI ** 2 / 6) - 40) < 1e-2, page.inputs[3].x);
  check('and the page gets its turn while it is being solved', busy >= 1, busy);

  // two editors
  page.openFormulaModal(get(1)); page.fForm.expression = 'a + b';
  Object.assign(stored[0], { expression: 'a * b', updated_at: '2026-01-02T03:04:09Z' }); // someone else
  await page.saveFormula();
  check('a formula changed meanwhile is not written over', stored[0].expression === 'a * b', stored[0].expression);
  check('the window stays open with what was typed', page.modal === 'formula' && page.fForm.expression === 'a + b');
  check('and says why', /changed elsewhere/.test(page.fForm.saveError || ''), page.fForm.saveError);
  check('the list shows the formula as it is now', get(1).expression === 'a * b');
  page.openFormulaModal(get(1)); page.fForm.expression = 'a + b + 1'; await page.saveFormula();
  check('opened again it can be saved', stored[0].expression === 'a + b + 1' && page.modal === null, stored[0].expression);
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
