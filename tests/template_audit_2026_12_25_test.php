<?php
/** The templates corrected after the read-through of 25 December 2026 against template_audit_2026_12_25_expected.json, in the PHP engine. */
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
$scopeOf = function (array $t, array $values) use ($fc): array {
	$scope = [];
	foreach ($t['variables'] as $v) {
		$scope[$v['key']] = $fc->parseValue((string)($values[$v['key']] ?? $v['default']));
	}
	return $scope;
};
$want = json_decode((string)file_get_contents(__DIR__ . '/template_audit_2026_12_25_expected.json'), true);
foreach ($want['cases'] as $c) {
	$what = $c['name'] . ' ' . json_encode($c['values']);
	$t = $all[$c['name']] ?? null;
	if ($t === null) {
		check($what, false, 'no such template');
		continue;
	}
	try {
		$got = (float)$fc->evaluate($fc->parse($t['expression']), $scopeOf($t, $c['values']));
	} catch (Throwable $e) {
		check($what, false, $e->getMessage());
		continue;
	}
	$ok = $c['want'] === 'none' ? is_nan($got) : abs($got - $c['want']) <= $c['tol'] * (abs($c['want']) ?: 1);
	check($what, $ok, "got $got, want {$c['want']}");
}
foreach ($want['rules'] as $r) {
	$t = $all[$r['name']] ?? null;
	check($r['name'] . ': example values: ' . $r['holds'], $t !== null && (float)$fc->evaluate($fc->parse($r['holds']), $scopeOf($t, [])) === 1.0, 'does not hold');
}
finish();
