<?php

declare(strict_types=1);

namespace OCA\FormulaBase\Service;

/**
 * A PHP port of the expression engine in js/formulabase.js (tokenizer + recursive-descent
 * parser + evaluator), plus an AST -> OpenDocument-formula compiler. Grammar, precedence,
 * function set and constants MUST stay in sync with the JS engine so a spreadsheet exported
 * from a formula recomputes to the same number the app shows.
 *
 * Values are floats, lists/matrices (PHP arrays) or complex numbers (Cx). Comparisons give 1/0;
 * if()/piecewise() evaluate only the branch taken; sum/prod/integral/deriv/solve bind a variable.
 *
 * OpenFormula (ODF) notes: arguments are ';'-separated, cell refs are '[.B2]', and '^' is
 * always compiled to POWER(a;b) — never emitted as an infix operator — because '^' associativity
 * differs between spreadsheet apps (left-assoc) and this engine (right-assoc); POWER() sidesteps
 * the ambiguity entirely. '%' likewise has no infix spreadsheet equivalent, so it becomes MOD(a;b).
 * A part with no spreadsheet function (Σ, isprime, …) is written as the number it comes to.
 */
class FormulaCompiler {
	/** Named constants — the same table as CONST/PCONST in the JS engine. */
	private const CONSTS = [
		'pi' => M_PI, 'e' => M_E, 'tau' => M_PI * 2, 'infinity' => INF,
		'c_light' => 299792458.0, 'h_planck' => 6.62607015e-34, 'h_bar' => 1.054571817e-34, 'g_newton' => 6.67430e-11,
		'k_boltz' => 1.380649e-23, 'n_avo' => 6.02214076e23, 'r_gas' => 8.314462618, 'q_e' => 1.602176634e-19,
		'm_e' => 9.1093837015e-31, 'm_p' => 1.67262192369e-27, 'm_n' => 1.67492749804e-27, 'u_amu' => 1.66053906660e-27,
		'eps_0' => 8.8541878128e-12, 'mu_0' => 1.25663706212e-6, 'k_coulomb' => 8.9875517923e9, 'sigma_sb' => 5.670374419e-8,
		'alpha_fs' => 7.2973525693e-3, 'a_bohr' => 5.29177210903e-11, 'r_inf' => 10973731.568160, 'f_faraday' => 96485.33212,
		'g_std' => 9.80665, 'atm_pa' => 101325.0, 'au_m' => 149597870700.0, 'ly_m' => 9460730472580800.0, 'pc_m' => 3.0856775814913673e16,
		'm_sun' => 1.98847e30, 'm_earth' => 5.9722e24, 'r_earth' => 6371000.0, 'ev_j' => 1.602176634e-19, 'cal_j' => 4.184,
		'euler_gamma' => 0.5772156649015329, 'golden_ratio' => 1.618033988749895, 'catalan_c' => 0.915965594177219, 'apery_c' => 1.2020569031595942,
	];

	/** Scalar functions (lifted over lists). */
	private const BASE = [
		'sqrt', 'cbrt', 'abs', 'round', 'floor', 'ceil', 'trunc', 'sign', 'exp', 'ln', 'log', 'log2',
		'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'pow', 'mod', 'hypot', 'root', 'logb', 'roundto', 'frac', 'clamp',
		'deg', 'rad', 'sec', 'csc', 'cot', 'and', 'or', 'xor', 'not',
	];
	/** How many values each scalar function takes [least, most]: an extra one used to be dropped
	 *  without a word -- round(2.675, 2) gave 3, log(8, 2) the common logarithm. */
	private const BASE_ARITY = [
		'round' => [1, 2], 'roundto' => [2, 2], 'pow' => [2, 2], 'mod' => [2, 2], 'root' => [2, 2], 'logb' => [2, 2],
		'and' => [2, 2], 'or' => [2, 2], 'xor' => [2, 2], 'clamp' => [3, 3], 'hypot' => [1, PHP_INT_MAX],
	];
	private const COMPLEX_OK = ['sqrt', 'abs', 'exp', 'ln', 'log', 'sin', 'cos', 'tan', 'sinh', 'cosh', 'tanh', 'pow'];
	/** Forms evaluated specially (binders and branches). */
	private const SPECIAL = ['integral', 'deriv', 'solve', 'if', 'piecewise'];
	private const BINDER_ARITY = ['sum' => [4], 'prod' => [4], 'integral' => [4], 'deriv' => [3, 4], 'solve' => [3, 4]];
	private const CMP = ['<', '<=', '>', '>=', '==', '!='];

	private function isFunction(string $name): bool {
		return in_array($name, self::BASE, true) || in_array($name, self::SPECIAL, true)
			|| in_array($name, MathLib::NAMES, true) || in_array($name, Values::AGGREGATES, true);
	}

	/** @throws \RuntimeException on a malformed expression */
	/**
	 * How much one calculation may ask for. One formula -- a sum inside a sum, or
	 * besselj(0, 1e12) -- held a PHP worker for hours, and a handful of them at once
	 * took the whole instance down (REVIEW P1).
	 */
	private const MAX_EXPR = 10000;
	private const MAX_DEPTH = 300;
	private const MAX_STEPS = 50000000;
	private const MAX_SECONDS = 15.0;
	// One clock for the whole engine: the evaluator and the long loops in MathLib,
	// Special and Values all read it (static, so the static libraries can reach it).
	private static int $steps = 0;
	private static int $ticks = 0;
	private static int $nextCheck = 1024;
	private static float $until = 0.0;

	/** True once the formula has used its time; the clock starts on the first look. */
	private static function overdue(): bool {
		if (self::$until === 0.0) {
			self::$until = microtime(true) + self::MAX_SECONDS;
		}
		return microtime(true) > self::$until;
	}

	private function spend(): void {
		if (self::$steps > self::MAX_STEPS || self::overdue()) {
			throw new \RuntimeException('The calculation is too large to finish.');
		}
	}

	/**
	 * Called once per turn by the long loops of MathLib, Special and Values. The time
	 * limit used to be checked only between evaluation steps, so a single call --
	 * primepi(1e11) twenty times over, or partitions(100000) -- held a PHP worker for
	 * minutes (REVIEW 2026-10-04 高1). The clock is read once per 1024 units of work, so
	 * the check costs the loops nothing measurable; a turn that itself runs a long inner
	 * loop passes that loop's length as $work, so the clock is read as often there.
	 */
	public static function tick(int $work = 1): void {
		self::$ticks += $work;
		if (self::$ticks >= self::$nextCheck) {
			self::$nextCheck = self::$ticks + 1024;
			if (self::overdue()) {
				throw new \RuntimeException('The calculation is too large to finish.');
			}
		}
	}

	public function parse(string $src): array {
		if (mb_strlen($src) > self::MAX_EXPR) {
			throw new \RuntimeException('The formula is too long.');
		}
		self::$steps = 0;
		self::$ticks = 0;
		self::$nextCheck = 1024;
		self::$until = 0.0;
		$depth = 0;
		$toks = $this->tokenize($src);
		$p = 0;
		$peek = function () use (&$toks, &$p) { return $toks[$p] ?? null; };
		$next = function () use (&$toks, &$p) { return $toks[$p++] ?? null; };
		$expect = function (string $v) use ($next) {
			$t = $next();
			if (!$t || $t['v'] !== $v) {
				throw new \RuntimeException('expected "' . $v . '"');
			}
		};
		$isOp = fn ($t, array $ops) => $t && $t['t'] === 'op' && in_array($t['v'], $ops, true);

		$pPrimary = null; $pPow = null; $pUnary = null; $pMul = null; $pAdd = null; $pCmp = null; $pExpr = null;

		$pPrimary = function () use ($peek, $next, $expect, &$pExpr): array {
			$t = $next();
			if (!$t) {
				throw new \RuntimeException('unexpected end');
			}
			if ($t['t'] === 'num') {
				return !empty($t['imag']) ? ['type' => 'num', 'v' => $t['v'], 'imag' => true] : ['type' => 'num', 'v' => $t['v']];
			}
			if ($t['t'] === 'op' && $t['v'] === '(') {
				$e = $pExpr();
				$expect(')');
				return $e;
			}
			if ($t['t'] === 'id') {
				if ($peek() && $peek()['t'] === 'op' && $peek()['v'] === '(') {
					$next();
					$args = [];
					if (!($peek() && $peek()['v'] === ')')) {
						$args[] = $pExpr();
						while ($peek() && $peek()['v'] === ',') {
							$next();
							$args[] = $pExpr();
						}
					}
					$expect(')');
					$fn = mb_strtolower($t['v']);
					if (!$this->isFunction($fn)) {
						throw new \RuntimeException('unknown function "' . $t['v'] . '"');
					}
					if (in_array($fn, self::BASE, true) || in_array($fn, ['sinh', 'cosh', 'tanh'], true)) {
						[$lo, $hi] = self::BASE_ARITY[$fn] ?? [1, 1];
						if (count($args) < $lo || count($args) > $hi) {
							throw new \RuntimeException('wrong number of values for "' . $t['v'] . '"');
						}
					}
					return ['type' => 'call', 'name' => $t['v'], 'args' => $args];
				}
				if (array_key_exists(mb_strtolower($t['v']), self::CONSTS)) {
					return ['type' => 'const', 'name' => $t['v']];
				}
				return ['type' => 'var', 'name' => $t['v']];
			}
			throw new \RuntimeException('unexpected "' . $t['v'] . '"');
		};
		$pPow = function () use ($pPrimary, $peek, $next, &$pUnary): array {
			$l = $pPrimary();
			if ($peek() && $peek()['t'] === 'op' && $peek()['v'] === '^') {
				$next();
				return ['type' => 'bin', 'op' => '^', 'l' => $l, 'r' => $pUnary()];
			}
			return $l;
		};
		$pUnary = function () use ($peek, $next, $pPow, &$pUnary, &$depth): array {
			if (++$depth > self::MAX_DEPTH) {
				throw new \RuntimeException('The formula is nested too deeply.');
			}
			try {
				$t = $peek();
				if ($t && $t['t'] === 'op' && ($t['v'] === '+' || $t['v'] === '-')) {
					$next();
					return ['type' => 'unary', 'op' => $t['v'], 'arg' => $pUnary()];
				}
				return $pPow();
			} finally {
				$depth--;
			}
		};
		$pMul = function () use ($pUnary, $peek, $next, $isOp): array {
			$l = $pUnary();
			while ($isOp($peek(), ['*', '/', '%'])) {
				$op = $next()['v'];
				$l = ['type' => 'bin', 'op' => $op, 'l' => $l, 'r' => $pUnary()];
			}
			return $l;
		};
		$pAdd = function () use ($pMul, $peek, $next, $isOp): array {
			$l = $pMul();
			while ($isOp($peek(), ['+', '-'])) {
				$op = $next()['v'];
				$l = ['type' => 'bin', 'op' => $op, 'l' => $l, 'r' => $pMul()];
			}
			return $l;
		};
		$pCmp = function () use ($pAdd, $peek, $next, $isOp): array {
			// A chain reads as in mathematics: 3 > 2 > 1 is 3 > 2 and 2 > 1 (owner, 2026-11-06),
			// not (3 > 2) > 1, which compared the 1 of "true" with 1 and gave 0.
			$l = $pAdd();
			$out = null;
			while ($isOp($peek(), self::CMP)) {
				$op = $next()['v'];
				$r = $pAdd();
				$c = ['type' => 'bin', 'op' => $op, 'l' => $l, 'r' => $r];
				$out = $out === null ? $c : ['type' => 'call', 'name' => 'and', 'args' => [$out, $c]];
				$l = $r;
			}
			return $out ?? $l;
		};
		$pExpr = function () use ($pCmp): array { return $pCmp(); };

		$ast = $pExpr();
		if ($p < count($toks)) {
			throw new \RuntimeException('unexpected "' . $toks[$p]['v'] . '"');
		}
		return $ast;
	}

	/** @return list<array{t:string,v:mixed}> */
	private function tokenize(string $s): array {
		$toks = [];
		$n = mb_strlen($s);
		// Split once: reading one character at a time with mb_substr took time in
		// the square of the formula's length (REVIEW P1).
		$chars = mb_str_split($s);
		$ch = fn (int $k) => $chars[$k] ?? '';
		$i = 0;
		while ($i < $n) {
			$c = $ch($i);
			if (preg_match('/\s/u', $c)) {
				$i++;
				continue;
			}
			if (($c >= '0' && $c <= '9') || $c === '.') {
				$j = $i + 1;
				while ($j < $n && preg_match('/[0-9.]/', $ch($j))) {
					$j++;
				}
				if ($j < $n && in_array($ch($j), ['e', 'E'], true) && preg_match('/[0-9+-]/', $ch($j + 1))) {
					$j++;
					if ($j < $n && in_array($ch($j), ['+', '-'], true)) {
						$j++;
					}
					while ($j < $n && preg_match('/[0-9]/', $ch($j))) {
						$j++;
					}
				}
				$numStr = mb_substr($s, $i, $j - $i);
				if (!is_numeric($numStr)) {
					throw new \RuntimeException('bad number');
				}
				if ($ch($j) === 'i' && !preg_match('/[\p{L}\p{N}_]/u', $ch($j + 1))) {
					$toks[] = ['t' => 'num', 'v' => (float)$numStr, 'imag' => true];
					$i = $j + 1;
					continue;
				}
				$toks[] = ['t' => 'num', 'v' => (float)$numStr];
				$i = $j;
				continue;
			}
			if (preg_match('/[\p{L}_]/u', $c)) {
				$j = $i + 1;
				while ($j < $n && preg_match('/[\p{L}\p{N}_]/u', $ch($j))) {
					$j++;
				}
				$toks[] = ['t' => 'id', 'v' => mb_substr($s, $i, $j - $i)];
				$i = $j;
				continue;
			}
			$two = $c . $ch($i + 1);
			if (in_array($two, ['<=', '>=', '==', '!='], true)) {
				$toks[] = ['t' => 'op', 'v' => $two];
				$i += 2;
				continue;
			}
			if (strpos('+-*/%^(),<>', $c) !== false) {
				$toks[] = ['t' => 'op', 'v' => $c];
				$i++;
				continue;
			}
			throw new \RuntimeException('unexpected "' . $c . '"');
		}
		return $toks;
	}

	private function isBinder(array $n, ?array $scope = null): bool {
		if ($n['type'] !== 'call') {
			return false;
		}
		$kind = mb_strtolower($n['name']);
		$ar = self::BINDER_ARITY[$kind] ?? null;
		if (!($ar !== null && in_array(count($n['args']), $ar, true) && $n['args'][0]['type'] === 'var')) {
			return false;
		}
		// sum(a, b, c, d) with four values is the total of the four, not Σ: a counter
		// always appears in the expression it counts through (REVIEW P7/C1).
		if (($kind === 'sum' || $kind === 'prod') && !$this->mentionsVar($n['args'][3], $n['args'][0]['name'])) {
			// sum(k, 1, n, 1) is still Σ when there is no value named k to add up.
			return $scope !== null && !array_key_exists($n['args'][0]['name'], $scope);
		}
		return true;
	}

	/** Whether a node mentions the name anywhere inside it. */
	private function mentionsVar($n, string $name): bool {
		if (!is_array($n)) {
			return false;
		}
		if (($n['type'] ?? null) === 'var' && ($n['name'] ?? null) === $name) {
			return true;
		}
		foreach ($n as $v) {
			if (is_array($v) && $this->mentionsVar($v, $name)) {
				return true;
			}
		}
		return false;
	}

	private function binderBody(array $n): array {
		return mb_strtolower($n['name']) === 'deriv' ? $n['args'][2] : $n['args'][count($n['args']) - 1];
	}

	/** Whether a formula is slow to evaluate: another sum, product, integral, derivative or equation inside it, or a function that is one. */
	private function isSlow(array $n): bool {
		if ($n['type'] === 'call') {
			if ($this->isBinder($n) || preg_match('/^(bessel|polylog)/i', $n['name'])) {
				return true;
			}
			foreach ($n['args'] as $a) {
				if ($this->isSlow($a)) {
					return true;
				}
			}
			return false;
		}
		return $n['type'] === 'unary' ? $this->isSlow($n['arg']) : ($n['type'] === 'bin' && ($this->isSlow($n['l']) || $this->isSlow($n['r'])));
	}

	/**
	 * Whether an integrand found to be 0 wherever it was looked at can be taken to be 0: a factor of it is, or nothing
	 * in it fades to 0 the way exp(−x²) does (which is 0 in floating point nearly everywhere, and still has an area).
	 */
	private function mayBeZero(array $n, string $k, array $scope): bool {
		return $this->hasZeroFactor($n, $k, $scope) || self::isSteady($n);
	}

	private const NO_FADING = ['if', 'piecewise', 'min', 'max', 'abs', 'sign', 'floor', 'ceil', 'trunc', 'round', 'roundto', 'frac', 'mod', 'clamp', 'sqrt', 'and', 'or', 'xor', 'not'];

	private function hasZeroFactor(array $m, string $k, array $scope): bool {
		if (!$this->mentionsVar($m, $k)) {
			$v = $this->evaluate($m, $scope);
			return is_float($v) && $v == 0;
		}
		if ($m['type'] === 'unary') {
			return $this->hasZeroFactor($m['arg'], $k, $scope);
		}
		if ($m['type'] !== 'bin') {
			return false;
		}
		return match ($m['op']) {
			'*' => $this->hasZeroFactor($m['l'], $k, $scope) || $this->hasZeroFactor($m['r'], $k, $scope),
			'/' => $this->hasZeroFactor($m['l'], $k, $scope),
			'+', '-' => $this->hasZeroFactor($m['l'], $k, $scope) && $this->hasZeroFactor($m['r'], $k, $scope),
			default => false,
		};
	}

	private static function isSteady(array $m): bool {
		if ($m['type'] === 'unary') {
			return self::isSteady($m['arg']);
		}
		if ($m['type'] === 'bin') {
			return self::isSteady($m['l']) && self::isSteady($m['r']) && ($m['op'] !== '^' || $m['r']['type'] === 'num');
		}
		if ($m['type'] !== 'call') {
			return $m['type'] === 'num' || $m['type'] === 'const' || $m['type'] === 'var';
		}
		foreach ($m['args'] as $a) {
			if (!self::isSteady($a)) {
				return false;
			}
		}
		return in_array(mb_strtolower($m['name']), self::NO_FADING, true);
	}

	/** How many sums, integrals and the like are being worked out, one inside another. */
	private int $binderDepth = 0;

	private function evalBinder(array $n, array $scope): mixed {
		$this->binderDepth++;
		try {
			return $this->evalBinderIn($n, $scope);
		} finally {
			$this->binderDepth--;
		}
	}

	private function evalBinderIn(array $n, array $scope): mixed {
		$k = $n['args'][0]['name'];
		$kind = mb_strtolower($n['name']);
		$body = $this->binderBody($n);
		$f = function ($x) use ($body, $scope, $k) {
			$scope[$k] = (float)$x;
			$v = $this->evaluate($body, $scope);
			return is_float($v) || is_int($v) ? (float)$v : NAN;
		};
		if ($kind === 'sum' || $kind === 'prod') {
			$a = $this->evaluate($n['args'][1], $scope);
			$b = $this->evaluate($n['args'][2], $scope);
			if (!is_float($a) || !is_float($b) || !is_finite($a) || !is_finite($b) || $b - $a > 1000000) {
				return NAN;
			}
			$acc = $kind === 'sum' ? 0.0 : 1.0;
			for ($i = ceil($a); $i <= $b; $i++) {
				$scope[$k] = $i;
				$acc = Values::bin($kind === 'sum' ? '+' : '*', $acc, $this->evaluate($body, $scope));
			}
			return $acc;
		}
		if ($kind === 'integral') {
			$a = $this->evaluate($n['args'][1], $scope);
			$b = $this->evaluate($n['args'][2], $scope);
			if (!is_float($a) || !is_float($b)) {
				return NAN;
			}
			return Special::integrate($f, $a, $b, $this->binderDepth > 1 || $this->isSlow($body), $this->mayBeZero($body, $k, $scope));
		}
		if ($kind === 'deriv') {
			$x0 = $this->evaluate($n['args'][1], $scope);
			$ord = count($n['args']) === 4 ? $this->evaluate($n['args'][3], $scope) : 1.0;
			return is_float($x0) && is_float($ord) ? Special::derivative($f, $x0, $ord) : NAN;
		}
		$g = $this->evaluate($n['args'][1], $scope);
		$h = count($n['args']) === 4 ? $this->evaluate($n['args'][2], $scope) : null;
		if (!is_float($g) || ($h !== null && !is_float($h))) {
			return NAN;
		}
		return Special::findRoot($f, $g, $h);
	}

	private static function truthy(mixed $v): bool {
		if ($v instanceof Cx) {
			return $v->re != 0 || $v->im != 0;
		}
		// like JS: a list counts as true
		return is_array($v) || (!is_nan((float)$v) && (float)$v != 0);
	}

	/** Evaluate a parsed AST against a variable scope (mirrors evalAST in formulabase.js). */
	public function evaluate(array $n, array $scope): mixed {
		if ((++self::$steps & 1023) === 0) {
			$this->spend();
		}
		switch ($n['type']) {
			case 'num':
				return !empty($n['imag']) ? Values::simp(new Cx(0.0, (float)$n['v'])) : (float)$n['v'];
			case 'const':
				return self::CONSTS[mb_strtolower($n['name'])];
			case 'var':
				if (!array_key_exists($n['name'], $scope)) {
					throw new \RuntimeException('unknown variable "' . $n['name'] . '"');
				}
				$v = $scope[$n['name']];
				return (is_array($v) || $v instanceof Cx) ? $v : (is_numeric($v) ? (float)$v : NAN);
			case 'unary':
				$a = $this->evaluate($n['arg'], $scope);
				return $n['op'] === '-' ? Values::neg($a) : $a;
			case 'bin':
				return Values::bin($n['op'], $this->evaluate($n['l'], $scope), $this->evaluate($n['r'], $scope));
			case 'call':
				$name = mb_strtolower($n['name']);
				if ($this->isBinder($n, $scope)) {
					return $this->evalBinder($n, $scope);
				}
				if ($name === 'if') {
					if (count($n['args']) !== 3) {
						return NAN;
					}
					$c = $this->evaluate($n['args'][0], $scope);
					if (is_array($c)) {
						return Values::bin('+', Values::bin('*', $c, $this->evaluate($n['args'][1], $scope)), Values::bin('*', Values::bin('-', 1.0, $c), $this->evaluate($n['args'][2], $scope)));
					}
					return self::truthy($c) ? $this->evaluate($n['args'][1], $scope) : $this->evaluate($n['args'][2], $scope);
				}
				if ($name === 'piecewise') {
					$args = $n['args'];
					for ($i = 0; $i + 1 < count($args); $i += 2) {
						if (self::truthy($this->evaluate($args[$i], $scope))) {
							return $this->evaluate($args[$i + 1], $scope);
						}
					}
					return count($args) % 2 ? $this->evaluate($args[count($args) - 1], $scope) : NAN;
				}
				$args = array_map(fn ($a) => $this->evaluate($a, $scope), $n['args']);
				return $this->callFn($name, $args);
		}
		throw new \RuntimeException('bad node');
	}

	/**
	 * Call a function by name: aggregates take lists whole; scalar ones are applied item by item.
	 *
	 * Where JavaScript quietly gives ∞ or NaN -- 1/0, a missing argument, a complex
	 * number where a real one is needed -- PHP 8 throws (DivisionByZeroError, TypeError).
	 * The browser showed a value for such a formula, so its export must not fail with
	 * 400 or lose the result row: those errors become NaN here (REVIEW 2026-10-04 5).
	 * The engine's own RuntimeException (time, unknown function) still passes.
	 */
	public function callFn(string $name, array $a): mixed {
		try {
			return $this->callFnRaw($name, $a);
		} catch (\ArithmeticError | \TypeError | \ValueError $e) {
			return NAN;
		}
	}

	private function callFnRaw(string $name, array $a): mixed {
		if (in_array($name, Values::AGGREGATES, true)) {
			return Values::call($name, $a);
		}
		if ($name === 'gcd' || $name === 'lcm') {
			// of numbers or of a whole list, like min/max
			return MathLib::call($name, Values::flat($a));
		}
		foreach ($a as $i => $v) {
			if (is_array($v)) {
				return array_map(function ($x) use ($a, $i, $name) { self::tick(); $b = $a; $b[$i] = $x; return $this->callFn($name, $b); }, $v);
			}
		}
		foreach ($a as $v) {
			if ($v instanceof Cx) {
				return in_array($name, self::COMPLEX_OK, true) ? (Values::complexFn($name, $a) ?? NAN) : NAN;
			}
		}
		$a = array_map('floatval', $a);
		$x = $a[0] ?? NAN;
		// fdiv() divides the way JavaScript does: 1/0 is ∞, 0/0 is NaN, never an error.
		return match ($name) {
			'sqrt' => $x < 0 ? NAN : sqrt($x), 'cbrt' => ($x >= 0 ? 1 : -1) * (abs($x) ** (1 / 3)),
			'abs' => abs($x), 'round' => Values::roundDec($x, $a[1] ?? 0.0), 'floor' => floor($x), 'ceil' => ceil($x),
			'trunc' => $x >= 0 ? floor($x) : ceil($x), 'sign' => is_nan($x) ? NAN : (float)($x <=> 0),
			'exp' => exp($x), 'ln' => $x < 0 ? NAN : ($x == 0 ? -INF : log($x)), 'log' => $x < 0 ? NAN : ($x == 0 ? -INF : log10($x)),
			'log2' => $x < 0 ? NAN : ($x == 0 ? -INF : log($x, 2)),
			'sin' => sin($x), 'cos' => cos($x), 'tan' => tan($x),
			'asin' => asin($x), 'acos' => acos($x), 'atan' => atan($x),
			'pow' => Values::rpow($x, $a[1] ?? NAN), 'mod' => Values::modFloor($x, $a[1] ?? NAN),
			'hypot' => sqrt(array_sum(array_map(fn ($v) => $v * $v, $a))),
			'root' => Values::root($x, $a[1] ?? NAN),
			'logb' => (($a[1] ?? NAN) == 1.0 ? NAN : fdiv(log($x), log($a[1] ?? NAN))), 'roundto' => Values::roundDec($x, $a[1] ?? NAN),
			'frac' => $x - ($x >= 0 ? floor($x) : ceil($x)), 'clamp' => min(max($x, $a[1] ?? NAN), $a[2] ?? NAN),
			'deg' => $x * 180 / M_PI, 'rad' => $x * M_PI / 180,
			'sec' => fdiv(1, cos($x)), 'csc' => fdiv(1, sin($x)), 'cot' => fdiv(1, tan($x)),
			'and' => (float)(self::truthy($x) && self::truthy($a[1] ?? NAN)), 'or' => (float)(self::truthy($x) || self::truthy($a[1] ?? NAN)),
			'xor' => (float)(self::truthy($x) !== self::truthy($a[1] ?? NAN)), 'not' => (float)!self::truthy($x),
			default => MathLib::call($name, $a),
		};
	}

	/** A value typed into an input (a bare i is the imaginary unit here only): a number, a list "1, 2, 3", a matrix "1, 2; 3, 4" or a complex number "3+4i". */
	public function parseValue(mixed $raw): mixed {
		if (is_array($raw) || $raw instanceof Cx || is_float($raw) || is_int($raw)) {
			return is_int($raw) ? (float)$raw : $raw;
		}
		$s = trim((string)$raw);
		if ($s === '' || mb_strlen($s) > self::MAX_EXPR) {
			// a value longer than any formula may be is not a value: it would be split
			// into millions of items before any of them was looked at (REVIEW 2026-10-04 中2)
			return NAN;
		}
		if (preg_match('/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/', $s)) {
			return (float)$s;
		}
		$one = function (string $x) {
			$t = trim($x);
			if ($t === '') {
				return NAN;
			}
			try {
				return $this->evaluate($this->parse($t), ['i' => new Cx(0.0, 1.0)]);
			} catch (\Throwable $e) {
				return NAN;
			}
		};
		$split = fn (string $row) => array_values(array_filter(preg_split('/[,\s]+/', trim($row)), fn ($x) => $x !== ''));
		if (str_contains($s, ';')) {
			return array_map(fn ($row) => array_map($one, $split($row)), explode(';', $s));
		}
		if (str_contains($s, ',') || preg_match('/\d\s+[-+]?\d/', $s)) {
			return array_map($one, $split($s));
		}
		return $one($s);
	}

	/** What a variable holds (mirrors vkind in formulabase.js). */
	public static function variableKind(array $v): string {
		$t = $v['type'] ?? '';
		if (in_array($t, ['list', 'matrix', 'complex'], true)) {
			return $t;
		}
		$d = isset($v['default']) ? (string)$v['default'] : '';
		if (str_contains($d, ';')) {
			return 'matrix';
		}
		if (str_contains($d, ',')) {
			return 'list';
		}
		if (preg_match('/(^|[\d+-])i$/', preg_replace('/\s+/', '', $d))) {
			return 'complex';
		}
		return 'number';
	}

	/** A result of any kind as text (numbers are left to the caller's own formatting). */
	public function formatValue(mixed $v): string {
		if (is_array($v)) {
			$m = Values::isM($v);
			return '[' . implode($m ? '; ' : ', ', array_map(fn ($x) => is_array($x) ? implode(', ', array_map([$this, 'formatValue'], $x)) : $this->formatValue($x), $v)) . ']';
		}
		if ($v instanceof Cx) {
			return $this->formatValue($v->re) . ($v->im < 0 ? ' − ' : ' + ') . $this->formatValue(abs($v->im)) . 'i';
		}
		$f = (float)$v;
		if (!is_finite($f)) {
			return is_nan($f) ? 'NaN' : ($f > 0 ? '∞' : '−∞');
		}
		$s = sprintf('%.15G', $f);
		if (str_contains($s, 'E')) {
			[$m, $e] = explode('E', $s);
			return (str_contains($m, '.') ? rtrim(rtrim($m, '0'), '.') : $m) . 'E' . (int)$e;
		}
		return str_contains($s, '.') ? rtrim(rtrim($s, '0'), '.') : $s;
	}

	/**
	 * Compile a parsed AST into an OpenFormula body (no leading "of:="), resolving each
	 * variable name through $cellMap (name -> cell address, e.g. "B4").
	 * @param array<string,string> $cellMap
	 * @throws \RuntimeException if a variable has no assigned cell
	 */
	public function toOdf(array $n, array $cellMap, ?array $scope = null): string {
		$this->odfScope = $scope;
		$this->odfFixed = false;
		foreach ($scope ?? [] as $v) {
			if (is_array($v) || $v instanceof Cx) {
				// a list/matrix/complex input sits in its cell as text, which no spreadsheet formula can
				// read — so the whole result is written as the value it comes to
				return $this->literalOf($n);
			}
		}
		if ($this->needsLiteral($n)) {
			return $this->literalOf($n);
		}
		return $this->odf($n, $cellMap);
	}

	/** Values to put in place of a call that has no spreadsheet function (see callToOdf). */
	private ?array $odfScope = null;
	/** Set by toOdf() when a part that depends on the inputs had to be written as its value. */
	private bool $odfFixed = false;

	/**
	 * True when the last toOdf() wrote a part that depends on the inputs as the value it comes to:
	 * that part does not follow a changed input in the spreadsheet, and the export says so.
	 */
	public function odfHasFixedValue(): bool {
		return $this->odfFixed;
	}

	private function odf(array $n, array $cellMap): string {
		if ($this->hasListPart($n)) {
			// a list or complex number part: no spreadsheet cell can hold it, so write the value
			return $this->literalOf($n);
		}
		switch ($n['type']) {
			case 'num':
				if (!empty($n['imag'])) {
					return $this->literalOf($n);
				}
				return $this->numLiteral((float)$n['v']);
			case 'const':
				$c = mb_strtolower($n['name']);
				return match ($c) {
					'pi' => 'PI()', 'e' => 'EXP(1)', 'tau' => '(2*PI())',
					default => $this->numLiteral(self::CONSTS[$c]),
				};
			case 'var':
				if (!isset($cellMap[$n['name']])) {
					throw new \RuntimeException('unmapped variable "' . $n['name'] . '"');
				}
				return '[.' . $cellMap[$n['name']] . ']';
			case 'unary':
				return $n['op'] . $this->wrap($n['arg'], $cellMap);
			case 'bin':
				if ($n['op'] === '^') {
					return $this->guard($this->powToOdf($n['l'], $n['r'], $cellMap), $n);
				}
				if ($n['op'] === '%') {
					// MOD has the sign of the divisor, like the app's % and mod()
					return 'MOD(' . $this->odf($n['l'], $cellMap) . ';' . $this->odf($n['r'], $cellMap) . ')';
				}
				if (in_array($n['op'], self::CMP, true)) {
					// 1/0 like the app, with the app's tolerance: equal means within 1e-12 of each other
					// (a spreadsheet's own = is looser: about 4e-15)
					$l = $this->wrap($n['l'], $cellMap);
					$r = $this->wrap($n['r'], $cellMap);
					$same = 'ABS(' . $l . '-' . $r . ')<=1E-12*MAX(ABS(' . $l . ');ABS(' . $r . '))';
					$diff = 'ABS(' . $l . '-' . $r . ')>1E-12*MAX(ABS(' . $l . ');ABS(' . $r . '))';
					$s = match ($n['op']) {
						'==' => 'IF(' . $same . ';1;0)',
						'!=' => 'IF(' . $same . ';0;1)',
						'<' => 'IF(AND(' . $l . '<' . $r . ';' . $diff . ');1;0)',
						'>' => 'IF(AND(' . $l . '>' . $r . ';' . $diff . ');1;0)',
						'<=' => 'IF(OR(' . $l . '<' . $r . ';' . $same . ');1;0)',
						default => 'IF(OR(' . $l . '>' . $r . ';' . $same . ');1;0)',
					};
					return $this->guard($s, $n);
				}
				return $this->wrap($n['l'], $cellMap) . $n['op'] . $this->wrap($n['r'], $cellMap);
			case 'call':
				return $this->callToOdf($n, $cellMap);
		}
		throw new \RuntimeException('bad node');
	}

	/**
	 * A formula that grows past what a cell should hold (the wrappers below repeat their operands)
	 * is written as the value it comes to instead.
	 */
	private function guard(string $s, array $n): string {
		return (strlen($s) > 4000 && $this->odfScope !== null) ? $this->literalOf($n) : $s;
	}

	/**
	 * a^b: POWER, but for a base that may be negative and an exponent that may be fractional the
	 * formula gives what the app gives -- the real odd root for an exponent 1/n with n odd, otherwise
	 * an error -- where a spreadsheet's POWER would be lenient or fail differently.
	 */
	private function powToOdf(array $l, array $r, array $cellMap): string {
		$a = $this->odf($l, $cellMap);
		$b = $this->odf($r, $cellMap);
		$plain = 'POWER(' . $a . ';' . $b . ')';
		$wholeExp = $r['type'] === 'num' && empty($r['imag']) && floor((float)$r['v']) == (float)$r['v'];
		$nonNegBase = $l['type'] === 'const' || ($l['type'] === 'num' && (float)$l['v'] >= 0)
			|| ($l['type'] === 'call' && in_array(mb_strtolower($l['name']), ['exp', 'abs', 'sqrt', 'cosh', 'hypot'], true));
		if ($wholeExp || $nonNegBase) {
			return $plain;
		}
		$n = 'ROUND(1/(' . $b . ');0)';
		return 'IF(AND((' . $a . ')<0;(' . $b . ')-INT(' . $b . ')<>0);'
			. 'IF(AND(ABS(1/(' . $b . ')-' . $n . ')<=1E-9*ABS(' . $n . ');MOD(' . $n . ';2)=1);-POWER(-(' . $a . ');' . $b . ');NA());'
			. $plain . ')';
	}

	/** Wrap a binary-operation operand in parentheses (leaves and calls never need it). */
	private function wrap(array $n, array $cellMap): string {
		$s = $this->odf($n, $cellMap);
		return ($n['type'] === 'bin' && $n['op'] !== '^' && $n['op'] !== '%' && !in_array($n['op'], self::CMP, true)) ? '(' . $s . ')' : $s;
	}

	private function numLiteral(float $v): string {
		if (!is_finite($v)) {
			return is_nan($v) ? 'NA()' : ($v > 0 ? '(1E308*10)' : '(-1E308*10)');
		}
		return self::exactNumber($v);
	}

	/** The shortest text that reads back as the same number (1/3 keeps all 17 of its digits). */
	public static function exactNumber(float $v): string {
		if ($v == 0) {
			return '0';
		}
		for ($p = 15; $p <= 17; $p++) {
			$s = sprintf('%.' . $p . 'G', $v);
			if ((float)$s === $v) {
				break;
			}
		}
		if (str_contains($s, 'E')) {
			[$m, $e] = explode('E', $s);
			$m = str_contains($m, '.') ? rtrim(rtrim($m, '0'), '.') : $m;
			return $m . 'E' . (int)$e;
		}
		return str_contains($s, '.') ? rtrim(rtrim($s, '0'), '.') : $s;
	}

	/** True when this node, or one of its direct parts, comes to a list or a complex number. */
	private function hasListPart(array $n): bool {
		if ($this->odfScope === null || $n['type'] === 'num' || $n['type'] === 'const' || $n['type'] === 'var' || $this->isBinder($n, $this->odfScope)) {
			return false;
		}
		$parts = $n['type'] === 'bin' ? [$n['l'], $n['r']] : ($n['type'] === 'unary' ? [$n['arg']] : $n['args']);
		foreach (array_merge([$n], $parts) as $p) {
			try {
				$v = $this->evaluate($p, $this->odfScope);
			} catch (\Throwable $e) {
				continue;
			}
			if (is_array($v) || $v instanceof Cx) {
				return true;
			}
		}
		return false;
	}

	/** True when the formula holds something no spreadsheet can hold: ∞ or an imaginary number. */
	private function needsLiteral(array $n): bool {
		if (($n['type'] === 'num' && !empty($n['imag'])) || ($n['type'] === 'const' && mb_strtolower($n['name']) === 'infinity')) {
			return true;
		}
		foreach (['arg', 'l', 'r'] as $k) {
			if (isset($n[$k]) && $this->needsLiteral($n[$k])) {
				return true;
			}
		}
		foreach ($n['args'] ?? [] as $a) {
			if ($this->needsLiteral($a)) {
				return true;
			}
		}
		return false;
	}

	/** A sub-expression written as the value it comes to (needs the export's scope). */
	private function literalOf(array $n): string {
		if ($this->odfScope === null) {
			throw new \RuntimeException('no spreadsheet function for this part of the formula');
		}
		$v = $this->evaluate($n, $this->odfScope);
		// a part with no input in it comes to the same value whatever the inputs are
		if ($this->collectVars($n) !== []) {
			$this->odfFixed = true;
		}
		if (is_float($v) || is_int($v)) {
			return $this->numLiteral((float)$v);
		}
		return '"' . str_replace('"', '""', $this->formatValue($v)) . '"';
	}

	private const ODF_NEW = [
		'gcd' => 'GCD', 'lcm' => 'LCM', 'fact' => 'FACT', 'binom' => 'COMBIN', 'perm' => 'PERMUT',
		'gamma' => 'GAMMA', 'lgamma' => 'GAMMALN', 'erf' => 'ERF', 'erfc' => 'ERFC',
		'sinh' => 'SINH', 'cosh' => 'COSH', 'tanh' => 'TANH', 'asinh' => 'ASINH', 'acosh' => 'ACOSH', 'atanh' => 'ATANH',
		'and' => 'AND', 'or' => 'OR', 'xor' => 'XOR', 'not' => 'NOT',
	];

	/** How many values each function below takes [least, most]; another count is written as its value. */
	private const ODF_DIST_ARITY = [
		'clamp' => [3, 3], 'logb' => [2, 2], 'sec' => [1, 1], 'csc' => [1, 1], 'cot' => [1, 1],
		'normpdf' => [1, 3], 'normcdf' => [2, 3], 'lognpdf' => [1, 3], 'logncdf' => [1, 3],
		'exppdf' => [2, 2], 'expcdf' => [2, 2], 'expinv' => [2, 2], 'weibpdf' => [3, 3], 'weibcdf' => [3, 3], 'weibinv' => [3, 3],
		'geompdf' => [2, 2], 'geomcdf' => [2, 2],
	];

	/**
	 * The few functions and distributions a spreadsheet computes to the app's value (Special::call,
	 * MathLib::call), each giving 0 or NA() exactly where the app gives 0 or NaN -- a spreadsheet
	 * function fails, or cuts a fraction off, at other edges. The rest stay values: the app's
	 * incomplete gamma/beta, log-gamma and inverse functions part from the spreadsheet's beyond
	 * 1e-9 for large parameters or far tails (chi2cdf(1e5, 1e5), binompdf(k, 1e6, p), tinv(p, ν) at
	 * p near 0.5), and TDIST, FDIST, CHISQDIST cut a fractional degree of freedom.
	 * null: not one of them (or another number of values).
	 */
	private function distToOdf(string $name, array $args, array $cellMap): ?string {
		$ar = self::ODF_DIST_ARITY[$name] ?? null;
		if ($ar === null || count($args) < $ar[0] || count($args) > $ar[1]) {
			return null;
		}
		// each value parenthesised: it stands inside sums and products below
		$v = array_map(fn ($x) => '(' . $this->odf($x, $cellMap) . ')', $args);
		[$x, $y, $z] = [$v[0], $v[1] ?? null, $v[2] ?? null];
		$m = $y ?? '0';
		$s = $z ?? '1';
		$ifPos = fn (array $pos, string $body) => 'IF(AND(' . implode(';', array_map(fn ($t) => $t . '>0', $pos)) . ');' . $body . ';NA())';
		// (1-p)^e, also where it is too small for POWER (which fails below 2.2E-308, where the app goes on to 0)
		$q = '(1-' . $y . ')';
		$powQ = fn (string $e) => 'IF(' . $e . '*LN' . $q . '<-708;EXP(' . $e . '*LN' . $q . ');POWER(' . $q . ';' . $e . '))';
		return match ($name) {
			'clamp' => 'MIN(MAX(' . $x . ';' . $y . ');' . $z . ')',
			// log(x)/log(0) is 0 for x > 0 in the app; LN(0) fails
			'logb' => 'IF(' . $y . '=0;IF(' . $x . '>0;0;NA());LN(' . $x . ')/LN(' . $y . '))',
			'sec' => '(1/COS(' . $x . '))',
			'csc' => '(1/SIN(' . $x . '))',
			'cot' => '(1/TAN(' . $x . '))',
			'normpdf' => 'NORMDIST(' . $x . ';' . $m . ';' . $s . ';0)',
			'normcdf' => 'NORMDIST(' . $x . ';' . $m . ';' . $s . ';1)',
			'lognpdf' => $ifPos([$s], 'IF(' . $x . '<=0;0;LOGNORMDIST(' . $x . ';' . $m . ';' . $s . ';0))'),
			'logncdf' => $ifPos([$s], 'IF(' . $x . '<=0;0;LOGNORMDIST(' . $x . ';' . $m . ';' . $s . ';1))'),
			'exppdf' => $ifPos([$y], 'IF(' . $x . '<0;0;EXPONDIST(' . $x . ';' . $y . ';0))'),
			'expcdf' => $ifPos([$y], 'IF(' . $x . '<0;0;EXPONDIST(' . $x . ';' . $y . ';1))'),
			'expinv' => 'IF(AND(' . $y . '>0;' . $x . '>=0;' . $x . '<1);-LN(1-' . $x . ')/' . $y . ';NA())',
			'weibpdf' => $ifPos([$y, $z], 'IF(' . $x . '<0;0;WEIBULL(' . $x . ';' . $y . ';' . $z . ';0))'),
			'weibcdf' => $ifPos([$y, $z], 'IF(' . $x . '<0;0;WEIBULL(' . $x . ';' . $y . ';' . $z . ';1))'),
			'weibinv' => 'IF(AND(' . $y . '>0;' . $z . '>0;' . $x . '>=0;' . $x . '<1);' . $z . '*POWER(-LN(1-' . $x . ');1/' . $y . ');NA())',
			'geompdf' => 'IF(AND(' . $x . '-INT(' . $x . ')=0;' . $y . '>0;' . $y . '<=1);IF(' . $x . '<1;0;IF(' . $q . '=0;IF(' . $x . '=1;' . $y . ';0);'
				. $powQ('(' . $x . '-1)') . '*' . $y . '));NA())',
			'geomcdf' => 'IF(AND(' . $y . '>0;' . $y . '<=1);IF(' . $x . '<1;0;IF(' . $q . '=0;1;1-' . $powQ('INT(' . $x . ')') . '));NA())',
		};
	}

	private function callToOdf(array $n, array $cellMap): string {
		$name = mb_strtolower($n['name']);
		$args = $n['args'];
		$a = fn () => array_map(fn ($x) => $this->odf($x, $cellMap), $args);
		if ($this->isBinder($n, $this->odfScope)) {
			return $this->literalOf($n);
		}
		if (in_array($name, ['fact', 'binom', 'perm', 'gcd', 'lcm'], true)) {
			// these take whole numbers only (a spreadsheet cuts a fraction off and goes on), and the app's
			// gcd/lcm take any sign and its binom/perm give 0 for a k outside 0..n, where the spreadsheet's fail
			$v = $a();
			$count = count($v);
			if (($name === 'fact' && $count !== 1) || (($name === 'binom' || $name === 'perm') && $count !== 2) || $count < 1) {
				return $this->literalOf($n);
			}
			$conds = array_map(fn ($x) => '(' . $x . ')-INT(' . $x . ')=0', $v);
			if ($name === 'binom' || $name === 'perm') {
				$conds[] = '(' . $v[0] . ')>=0';
			}
			$cond = $count > 1 || count($conds) > 1 ? 'AND(' . implode(';', $conds) . ')' : $conds[0];
			$abs = fn () => implode(';', array_map(fn ($x) => 'ABS(' . $x . ')', $v));
			$body = match ($name) {
				'fact' => 'FACT(' . $v[0] . ')',
				'binom' => 'IF(OR((' . $v[1] . ')<0;(' . $v[1] . ')>(' . $v[0] . '));0;COMBIN(' . $v[0] . ';' . $v[1] . '))',
				'perm' => 'IF(OR((' . $v[1] . ')<0;(' . $v[1] . ')>(' . $v[0] . '));0;PERMUT(' . $v[0] . ';' . $v[1] . '))',
				'gcd' => 'GCD(' . $abs() . ')',
				default => 'LCM(' . $abs() . ')',
			};
			return $this->guard('IF(' . $cond . ';' . $body . ';NA())', $n);
		}
		if ($name === 'lgamma' && count($args) === 1) {
			// log|Γ(x)|: GAMMALN stops at 0, the app goes on for negative x that is not a whole number
			$x = $a()[0];
			return $this->guard('IF((' . $x . ')<0;IF((' . $x . ')-INT(' . $x . ')=0;NA();LN(PI()/ABS(SIN(PI()*(' . $x . '))))-GAMMALN(1-(' . $x . ')));GAMMALN(' . $x . '))', $n);
		}
		$dist = $this->distToOdf($name, $args, $cellMap);
		if ($dist !== null) {
			return $this->guard($dist, $n);
		}
		if ($name === 'pow' && count($args) === 2) {
			return $this->guard($this->powToOdf($args[0], $args[1], $cellMap), $n);
		}
		if ($name === 'root' && count($args) === 2) {
			// n-th root on the reals: none for n = 0, nor for x < 0 unless n is an odd whole number
			[$x, $k] = $a();
			return $this->guard('IF((' . $k . ')=0;NA();IF((' . $x . ')>=0;POWER(' . $x . ';1/(' . $k . '));'
				. 'IF(AND((' . $k . ')-INT(' . $k . ')=0;MOD(' . $k . ';2)=1);-POWER(-(' . $x . ');1/(' . $k . '));NA())))', $n);
		}
		if ($name === 'round' || $name === 'roundto') {
			// the spreadsheet's ROUND rounds the same way as the app (Values::roundDec)
			$v = $a();
			return 'ROUND(' . $v[0] . ';' . ($v[1] ?? '0') . ')';
		}
		if (isset(self::ODF_NEW[$name])) {
			$inner = self::ODF_NEW[$name] . '(' . implode(';', $a()) . ')';
			return in_array($name, ['and', 'or', 'xor', 'not'], true) ? 'IF(' . $inner . ';1;0)' : $inner;
		}
		if ($name === 'if' && count($args) === 3) {
			$v = $a();
			return 'IF(' . $v[0] . '<>0;' . $v[1] . ';' . $v[2] . ')';
		}
		if ($name === 'piecewise' && count($args) >= 2) {
			$v = $a();
			$out = count($v) % 2 ? $v[count($v) - 1] : 'NA()';
			for ($i = intdiv(count($v), 2) * 2 - 2; $i >= 0; $i -= 2) {
				$out = 'IF(' . $v[$i] . '<>0;' . $v[$i + 1] . ';' . $out . ')';
			}
			return $out;
		}
		if ($name === 'atan2' && count($args) === 2) {
			// OpenFormula ATAN2 takes (x; y), the reverse of atan2(y, x)
			$v = $a();
			return 'ATAN2(' . $v[1] . ';' . $v[0] . ')';
		}
		if ($name === 'normcdf' && count($args) === 1) {
			return 'LEGACY.NORMSDIST(' . $a()[0] . ')';
		}
		if ($name === 'norminv' && count($args) === 1) {
			return 'LEGACY.NORMSINV(' . $a()[0] . ')';
		}
		$simple = [
			'sqrt' => 'SQRT', 'abs' => 'ABS', 'sign' => 'SIGN', 'exp' => 'EXP', 'ln' => 'LN', 'log' => 'LOG10',
			'sin' => 'SIN', 'cos' => 'COS', 'tan' => 'TAN', 'asin' => 'ASIN', 'acos' => 'ACOS', 'atan' => 'ATAN',
			'deg' => 'DEGREES', 'rad' => 'RADIANS',
		];
		if (isset($simple[$name]) && count($args) === 1) {
			return $simple[$name] . '(' . $a()[0] . ')';
		}
		$v = in_array($name, ['sqrt', 'cbrt', 'abs', 'round', 'floor', 'ceil', 'trunc', 'sign', 'exp', 'ln', 'log', 'log2', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'min', 'max', 'pow', 'mod', 'hypot', 'root'], true) ? $a() : null;
		return match ($name) {
			// parenthesised: these stand where a single value would (x / cbrt(y))
			'cbrt' => '(SIGN(' . $v[0] . ')*POWER(ABS(' . $v[0] . ');1/3))',
			'floor' => 'INT(' . $v[0] . ')',
			'ceil' => '-INT(-(' . $v[0] . '))',
			'trunc' => 'TRUNC(' . $v[0] . ';0)',
			'log2' => 'LOG(' . $v[0] . ';2)',
			'min' => 'MIN(' . implode(';', $v) . ')',
			'max' => 'MAX(' . implode(';', $v) . ')',
			'pow' => 'POWER(' . $v[0] . ';' . $v[1] . ')',
			'mod' => 'MOD(' . $v[0] . ';' . $v[1] . ')',
			'hypot' => 'SQRT(SUMSQ(' . implode(';', $v) . '))',
			'root' => '(SIGN(' . $v[0] . ')*POWER(ABS(' . $v[0] . ');1/(' . $v[1] . ')))',
			default => $this->literalOf($n),
		};
	}

	/** Variable names referenced by the AST, in first-appearance order (no duplicates). */
	public function collectVars(array $n, array &$out = [], array &$seen = []): array {
		switch ($n['type']) {
			case 'var':
				if (!isset($seen[$n['name']])) {
					$seen[$n['name']] = true;
					$out[] = $n['name'];
				}
				break;
			case 'unary':
				$this->collectVars($n['arg'], $out, $seen);
				break;
			case 'bin':
				$this->collectVars($n['l'], $out, $seen);
				$this->collectVars($n['r'], $out, $seen);
				break;
			case 'call':
				if ($this->isBinder($n)) {
					$bi = mb_strtolower($n['name']) === 'deriv' ? 2 : count($n['args']) - 1;
					$body = $n['args'][$bi];
					$k = $n['args'][0]['name'];
					foreach ($n['args'] as $ai => $arg) {
						if ($ai !== 0 && $ai !== $bi) {
							$this->collectVars($arg, $out, $seen);
						}
					}
					$was = isset($seen[$k]);
					$seen[$k] = true;
					$this->collectVars($body, $out, $seen);
					if (!$was) {
						unset($seen[$k]);
					}
					break;
				}
				foreach ($n['args'] as $arg) {
					$this->collectVars($arg, $out, $seen);
				}
				break;
		}
		return $out;
	}
}
