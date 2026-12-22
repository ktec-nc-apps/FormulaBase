<?php
/** The templates corrected in December 2026 against template_corrections_expected.json, in the PHP engine. */
declare(strict_types=1);
require __DIR__ . '/boot.php';

$dir = (getenv('FORMULABASE_TEMPLATES') ?: __DIR__ . '/../data/templates') . '/';
$fc = new OCA\FormulaBase\Service\FormulaCompiler();
$all = [];
foreach (json_decode((string)file_get_contents($dir . 'manifest.json'), true) as $file) {
	foreach (json_decode((string)file_get_contents($dir . $file), true) as $t) {
		$all[$t['name']] = $t;
	}
}
foreach (json_decode((string)file_get_contents(__DIR__ . '/template_corrections_expected.json'), true) as $c) {
	$what = $c['name'] . ' ' . json_encode($c['values']);
	$t = $all[$c['name']] ?? null;
	if ($t === null) {
		check($what, false, 'no such template');
		continue;
	}
	$scope = [];
	foreach ($t['variables'] as $v) {
		$scope[$v['key']] = $fc->parseValue((string)($c['values'][$v['key']] ?? $v['default']));
	}
	$got = (float)$fc->evaluate($fc->parse($t['expression']), $scope);
	check($what, $c['want'] === 'inf' ? $got === INF : abs($got - $c['want']) <= $c['tol'] * abs($c['want']), "got $got, want {$c['want']}");
}
finish();
