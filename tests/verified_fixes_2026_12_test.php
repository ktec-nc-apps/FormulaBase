<?php
/**
 * The fixes of December 2026. Expected values are in verified_fixes_2026_12_expected.json, worked out
 * in Python from another form of each definition (the Dirac energy for the Sommerfeld term, 2πa0/αc
 * for the Bohr period, the thermal wavelength for Saha, and so on), not from the templates.
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';

use OCA\FormulaBase\Service\AiTools;
use OCA\FormulaBase\Service\FormulaCompiler;
use OCA\FormulaBase\Service\Special;

$dir = __DIR__ . '/../data/templates/';
$fc = new FormulaCompiler();
$all = [];
foreach (json_decode((string)file_get_contents($dir . 'manifest.json'), true) as $file) {
	foreach (json_decode((string)file_get_contents($dir . $file), true) as $t) {
		$all[$t['name']] = $t;
	}
}
foreach (json_decode((string)file_get_contents(__DIR__ . '/verified_fixes_2026_12_expected.json'), true) as $c) {
	$t = $all[$c['name']];
	$scope = [];
	foreach ($t['variables'] as $v) {
		$scope[$v['key']] = $fc->parseValue((string)($c['values'][$v['key']] ?? $v['default']));
	}
	$got = (float)$fc->evaluate($fc->parse($t['expression']), $scope);
	$want = (float)$c['want'];
	check($c['name'] . ' ' . json_encode($c['values']), abs($got - $want) <= $c['tol'] * abs($want), "got $got, want $want");
}
check('IRR is shown without a % it was not multiplied by', $all['Internal Rate of Return of a Cash-Flow List']['result_unit'] === '');

$run = static fn (string $e) => $fc->evaluate($fc->parse($e), []);
foreach (['integral(x, 0, 1, 1/x)', 'integral(x, 1, infinity, 1/x)', 'integral(x, 0, 1, 1/x^2)', 'integral(x, 0, 1, 1/(x-0.3))',
	'integral(x, 0, 1, 1/(1-x))', 'integral(x, 0, infinity, 1)', 'integral(x, -1, 2, 1/x)'] as $e) {
	Special::takeDiverged();
	$r = $run($e);
	check("diverges: $e", is_nan($r) && Special::takeDiverged(), "got $r");
}
// convergent, many of them singular or unbounded in range: closed forms
foreach ([['integral(x, 0, 1, 1/sqrt(x))', 2.0, 1e-5], ['integral(x, 0, 1, ln(x))', -1.0, 1e-9], ['integral(x, 1, infinity, 1/x^2)', 1.0, 1e-9],
	['integral(x, 0, infinity, exp(-x))', 1.0, 1e-9], ['integral(x, -infinity, infinity, 1/(1+x^2))', M_PI, 1e-9],
	['integral(x, 0.000001, 1, 1/x)', 6 * log(10), 1e-9], ['integral(x, 0, 1, 1/(x+0.001))', log(1001), 1e-9], ['integral(x, 0, pi, sin(x))', 2.0, 1e-12]] as [$e, $want, $tol]) {
	$r = $run($e);
	check("converges: $e", abs($r - $want) <= $tol * abs($want), "got $r, want $want");
}
foreach (['solve(x, 1, 3, 1/(x-2))', 'solve(x, 1, 2, tan(x))', 'solve(x, 1.9, 1/(x-2))', 'solve(x, 0, 2, floor(x) - 0.5)'] as $e) {
	$r = $run($e);
	check("no root: $e", is_nan($r), "got $r");
}
foreach ([['solve(x, 1, x^2 - 2)', M_SQRT2], ['solve(x, 0, 2, x^3 - 1)', 1.0], ['solve(x, 1, (x-2)^2)', 2.0], ['solve(x, 3, 4, sin(x))', M_PI]] as [$e, $want]) {
	$r = $run($e);
	check("root: $e", abs($r - $want) <= 1e-6, "got $r");
}

// the AI tool: what cannot be read is an error, never the default
$ai = build(AiTools::class, ['compiler' => $fc]);
$calc = new ReflectionMethod(AiTools::class, 'calculate');
$vars = [['key' => 'r', 'label' => 'Radius', 'default' => '2']];
$ask = static fn (array $values, string $expr = 'pi*r^2', array $v = null) => $calc->invoke($ai, 'nobody', ['expression' => $expr, 'variables' => $v ?? $vars, 'values' => $values]);
$r = $ask(['r' => 3]);
check('AI: a number is used', $r['ok'] && abs((float)$r['result'] - 9 * M_PI) < 1e-9);
$r = $ask([]);
check('AI: a missing value takes the default', $r['ok'] && abs((float)$r['result'] - 4 * M_PI) < 1e-9);
foreach ([['r' => '3 cm'], ['r' => '1,5'], ['r' => 'abc'], ['r' => true], ['radius' => 3]] as $bad) {
	$r = $ask($bad);
	check('AI: refused ' . json_encode($bad), $r['ok'] === false, json_encode($r));
}
check('AI: no value and no default', $ask([], 'x*2', [])['ok'] === false);
check('AI: unreadable list item', $ask(['v' => '1, two, 3'], 'sum(v)', [['key' => 'v', 'type' => 'list', 'default' => '1, 2']])['ok'] === false);
check('AI: readable list', $ask(['v' => '1, 2, 3'], 'sum(v)', [['key' => 'v', 'type' => 'list', 'default' => '1']])['result'] === '6');
check('AI: divergent integral is an error', $ask([], 'integral(x, 0, 1, 1/x)', [])['ok'] === false);
check('AI: division by zero is an error', $ask(['r' => 0], '1/r')['ok'] === false);
finish();
