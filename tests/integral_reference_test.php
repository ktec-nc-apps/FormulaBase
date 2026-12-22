<?php
/**
 * integral() against values worked out with mpmath (integral_reference.json, made by integral_reference.py).
 * Every number shown must be right to 1e-8; an integral that has a value must not be called divergent;
 * one that has none must not be given a number. The JS engine is asked the same (integral_reference_test.cjs).
 *   php integral_reference_test.php     LIST=1 prints every result, FORMULABASE_LIB as in boot.php
 */
declare(strict_types=1);
ini_set('memory_limit', '512M');
require __DIR__ . '/boot.php';

use OCA\FormulaBase\Service\FormulaCompiler;
use OCA\FormulaBase\Service\Special;

$fc = new FormulaCompiler();
$cases = json_decode((string)file_get_contents($argv[1] ?? __DIR__ . '/integral_reference.json'), true);
$old = !method_exists(Special::class, 'takeImprecise');
$failed = 0;
$tally = [];
foreach ($cases as $c) {
	$say = '';
	Special::takeDiverged();
	$old || Special::takeImprecise();
	$t0 = microtime(true);
	try {
		$got = $fc->evaluate($fc->parse($c['expr']), []);
	} catch (\Throwable $e) {
		$got = NAN;
		$say = str_contains($e->getMessage(), 'too large') ? 'too large' : 'error ' . $e->getMessage();
	}
	$ms = (int)(1000 * (microtime(true) - $t0));
	$diverged = Special::takeDiverged();
	$imprecise = !$old && Special::takeImprecise();
	if ($say === '' && is_nan($got)) {
		$say = $diverged ? 'diverges' : ($imprecise ? 'imprecise' : 'undefined');
	}
	if (is_string($c['want'])) {
		$ok = $say === $c['want'];
	} else {
		$ok = $say === '' && abs($got - $c['want']) <= max(1e-8 * abs($c['want']), $c['abs'] ?? ($c['want'] == 0 ? 1e-12 : 0));
		$ok = $ok || ($c['group'] === 'hard' && in_array($say, ['imprecise', 'too large'], true));
	}
	$k = $c['group'] . ' ' . ($ok ? 'pass' : 'FAIL');
	$tally[$k] = ($tally[$k] ?? 0) + 1;
	$failed += $ok ? 0 : 1;
	if (!$ok || getenv('LIST')) {
		echo($ok ? 'PASS  ' : 'FAIL  ') . $c['expr'] . '  got ' . ($say ?: json_encode($got)) . ', want ' . json_encode($c['want']) . ($ms > 500 ? "  [$ms ms]" : '') . "\n";
	}
}
echo json_encode($tally) . "\n" . count($cases) . ' cases, ' . ($failed ? "$failed FAILED" : 'ALL PASS') . "\n";
exit($failed ? 1 : 0);
