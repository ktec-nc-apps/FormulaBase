<?php
/** gamma() and besseli() against mpmath (special_reference.json, made by special_reference.py): right to 1e-10. */
declare(strict_types=1);
require __DIR__ . '/boot.php';

use OCA\FormulaBase\Service\FormulaCompiler;

$fc = new FormulaCompiler();
$cases = json_decode((string)file_get_contents(__DIR__ . '/special_reference.json'), true);
$failed = 0;
$worst = 0.0;
foreach ($cases as $c) {
	try {
		$got = $fc->evaluate($fc->parse($c['expr']), []);
	} catch (\Throwable $e) {
		$got = NAN;
	}
	$err = abs($got - $c['want']) / abs($c['want']);
	if ($err <= 1e-10) {
		$worst = max($worst, $err);
	} else {
		$failed++;
		echo 'FAIL  ' . $c['expr'] . "  got $got, want " . $c['want'] . "\n";
	}
}
echo count($cases) . ' cases, ' . ($failed ? "$failed FAILED" : 'ALL PASS') . ', largest error among the passes ' . sprintf('%.1e', $worst) . "\n";
exit($failed ? 1 : 0);
