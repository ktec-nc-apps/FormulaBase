<?php

declare(strict_types=1);

namespace OCA\FormulaBase\Service;

/**
 * Special functions, probability distributions and the numerical calculus helpers (integration,
 * differentiation, root finding) — the PHP port of the same code in js/formulabase.js
 * (source: regibase-build/fb-mathlib.js). Both sides must give the same numbers.
 */
class Special {
	private const EG = 0.5772156649015329;

	private static function isInt(float $x): bool { return is_finite($x) && floor($x) == $x; }
	private static function nonNegInt(float $x): bool { return self::isInt($x) && $x >= 0; }

	/**
	 * @param list<float> $a  @return float|null null when the name is not one of these
	 * The loops below call FormulaCompiler::tick() so the formula's time limit holds
	 * inside them, and divide with fdiv() where a 0 can occur (REVIEW 2026-10-04 高1, 5).
	 */
	public static function call(string $name, array $a): ?float {
		FormulaCompiler::tick();
		$x = $a[0] ?? NAN;
		$y = $a[1] ?? NAN;
		$z = $a[2] ?? NAN;
		switch ($name) {
			case 'digamma': return self::digamma($x);
			case 'gammainc': return self::gammainc($x, $y);
			case 'gammaincc': return self::gammaincc($x, $y);
			case 'betainc': return self::betainc($x, $y, $z);
			case 'gammapdf': return self::gammapdf($x, $y, $a[2] ?? 1.0);
			case 'gammacdf': return self::gammacdf($x, $y, $a[2] ?? 1.0);
			case 'gammainv': return self::gammainv($x, $y, $a[2] ?? 1.0);
			case 'betapdf': return self::betapdf($x, $y, $z);
			case 'betacdf': return self::betacdf($x, $y, $z);
			case 'betainv':
				if (!($y > 0) || !($z > 0) || !($x >= 0 && $x <= 1)) { return NAN; }
				return self::betaQuantile($x, 1 - $x, $y, $z)[0];
			case 'chi2pdf': return self::gammapdf($x, $y / 2, 2.0);
			case 'chi2cdf': return self::gammacdf($x, $y / 2, 2.0);
			case 'chi2inv': return self::gammainv($x, $y / 2, 2.0);
			case 'tpdf':
				if (!($y > 0) || is_nan($x)) { return NAN; }
				return is_finite($x) ? exp(self::ltpdf($x, $y)) : 0.0;
			case 'tcdf': return self::tcdf($x, $y);
			case 'tinv': return self::tinv($x, $y);
			case 'fpdf': return self::fpdf($x, $y, $z);
			case 'fcdf': return self::fcdf($x, $y, $z);
			case 'finv':
				if (!($y > 0) || !($z > 0) || !($x >= 0 && $x <= 1)) { return NAN; }
				if ($x == 0) { return 0.0; }
				if ($x == 1) { return INF; }
				$xy = self::betaQuantile($x, 1 - $x, $y / 2, $z / 2);
				return ($z / $y) * fdiv($xy[0], $xy[1]);
			case 'binompdf':
				[$k, $n, $p] = [$x, $y, $z];
				if (!self::nonNegInt($n) || !self::isInt($k) || !($p >= 0 && $p <= 1)) { return NAN; }
				if ($k < 0 || $k > $n) { return 0.0; }
				if ($p == 0) { return $k == 0 ? 1.0 : 0.0; }
				if ($p == 1) { return $k == $n ? 1.0 : 0.0; }
				return exp(self::lbinomRaw($k, $n - $k, $p, 1 - $p));
			case 'binomcdf':
				[$k, $n, $p] = [$x, $y, $z];
				if (!self::nonNegInt($n) || !($p >= 0 && $p <= 1) || is_nan($k)) { return NAN; }
				$k = floor($k);
				if ($k < 0) { return 0.0; }
				if ($k >= $n) { return 1.0; }
				if ($p == 0) { return 1.0; }
				if ($p == 1) { return 0.0; }
				return self::betaPair(1 - $p, $p, $n - $k, $k + 1)[0];
			case 'poisspdf':
				[$k, $l] = [$x, $y];
				if (!self::isInt($k) || !($l >= 0)) { return NAN; }
				if ($k < 0) { return 0.0; }
				if ($l == 0) { return $k == 0 ? 1.0 : 0.0; }
				return exp(self::lpoisRaw($k, $l));
			case 'poisscdf':
				[$k, $l] = [$x, $y];
				if (is_nan($k) || !($l >= 0)) { return NAN; }
				$k = floor($k);
				if ($k < 0) { return 0.0; }
				if ($l == 0) { return 1.0; }
				return self::gammaPQ($k + 1, $l)[1];
			case 'exppdf': return $y > 0 ? ($x < 0 ? 0.0 : $y * exp(-$y * $x)) : NAN;
			case 'expcdf': return $y > 0 ? ($x < 0 ? 0.0 : -expm1(-$y * $x)) : NAN;
			case 'expinv': return ($y > 0 && $x >= 0 && $x < 1) ? -log1p(-$x) / $y : NAN;
			case 'lognpdf':
				[$m, $s] = [$a[1] ?? 0.0, $a[2] ?? 1.0];
				if (!($s > 0)) { return NAN; }
				if ($x <= 0) { return 0.0; }
				$zz = (log($x) - $m) / $s;
				return exp(-0.5 * $zz * $zz) / ($x * $s * sqrt(2 * M_PI));
			case 'logncdf':
				[$m, $s] = [$a[1] ?? 0.0, $a[2] ?? 1.0];
				if (!($s > 0)) { return NAN; }
				return $x <= 0 ? 0.0 : 0.5 * MathLib::erfc(-(log($x) - $m) / ($s * M_SQRT2));
			case 'logninv':
				if ($x == 0 && ($a[2] ?? 1.0) > 0) { return 0.0; }
				$zz = MathLib::norminv($x, $a[1] ?? 0.0, $a[2] ?? 1.0);
				return is_nan($zz) ? NAN : exp($zz);
			case 'weibpdf': return ($y > 0 && $z > 0) ? ($x < 0 ? 0.0 : ($y / $z) * (($x / $z) ** ($y - 1)) * exp(-(($x / $z) ** $y))) : NAN;
			case 'weibcdf': return ($y > 0 && $z > 0) ? ($x < 0 ? 0.0 : -expm1(-(($x / $z) ** $y))) : NAN;
			case 'weibinv': return ($y > 0 && $z > 0 && $x >= 0 && $x < 1) ? $z * ((-log1p(-$x)) ** (1 / $y)) : NAN;
			case 'geompdf':
				if (!(self::isInt($x) && $y > 0 && $y <= 1)) { return NAN; }
				if ($x < 1) { return 0.0; }
				if ($y == 1) { return $x == 1 ? 1.0 : 0.0; }
				return exp(($x - 1) * log1p(-$y)) * $y;
			case 'geomcdf':
				if (!(!is_nan($x) && $y > 0 && $y <= 1)) { return NAN; }
				if ($x < 1) { return 0.0; }
				return $y == 1 ? 1.0 : -expm1(floor($x) * log1p(-$y));
			case 'hygepdf':
				// through three binomial terms with the same p (as R's dhyper)
				[$k, $N, $K, $n] = [$x, $y, $z, $a[3] ?? NAN];
				foreach ([$k, $N, $K, $n] as $v) { if (!self::nonNegInt($v)) { return NAN; } }
				if ($K > $N || $n > $N) { return NAN; }
				if ($k > $K || $k > $n || $n - $k > $N - $K) { return 0.0; }
				$p = $n / $N;
				$q = ($N - $n) / $N;
				return exp(self::lbinomRaw($k, $K - $k, $p, $q) + self::lbinomRaw($n - $k, $N - $K - $n + $k, $p, $q) - self::lbinomRaw($n, $N - $n, $p, $q));
			case 'nbinpdf':
				[$k, $r, $p] = [$x, $y, $z];
				if (self::nonNegInt($k) && $r > 0 && $p == 1) { return $k == 0 ? 1.0 : 0.0; }
				return (self::nonNegInt($k) && $r > 0 && $p > 0 && $p <= 1) ? $r / ($r + $k) * exp(self::lbinomRaw($r, $k, $p, 1 - $p)) : NAN;
			case 'erfinv': return self::erfinv($x);
			case 'expint': return self::expint($x);
			case 'ei': return self::ei($x);
			case 'si': return self::si($x);
			case 'ci': return self::ci($x);
			case 'besselj': return self::besselj($x, $y);
			case 'bessely': return self::bessely($x, $y);
			case 'besseli': return self::besseli($x, $y);
			case 'besselk': return self::besselk($x, $y);
			case 'ellipk': return self::ellipk($x);
			case 'ellipe': return self::ellipe($x);
			case 'ellipf': return self::ellipf($x, $y);
			case 'ellipeinc': return self::ellipeinc($x, $y);
			case 'polylog': return self::polylog($x, $y);
		}
		return null;
	}

	public static function digamma(float $x): float {
		if (is_nan($x) || (self::isInt($x) && $x <= 0)) { return NAN; }
		if ($x < 0) { return self::digamma(1 - $x) - fdiv(M_PI, tan(M_PI * $x)); }
		$r = 0.0;
		while ($x < 6) { $r -= fdiv(1, $x); $x += 1; }
		$f = 1 / ($x * $x);
		return $r + log($x) - 0.5 / $x - $f * (1 / 12 - $f * (1 / 120 - $f * (1 / 252 - $f * (1 / 240 - $f / 132))));
	}

	// ---- the pieces every distribution is built from (the same algorithms as js/formulabase.js) ----

	private const IT_MAX = 100000; // far more than any convergent case needs (Temme takes the large-a centre)

	/** the remainder of Stirling's formula, ln Γ(x) − (x − ½) ln x + x − ln √(2π) (Loader's stirlerr), x > 0 */
	public static function lgcor(float $x): float {
		return $x >= 10 ? MathLib::lgcorBig($x) : MathLib::lgamma($x) - ($x - 0.5) * log($x) + $x - MathLib::LN_SQRT_2PI;
	}

	/** ln B(a, b), a, b > 0, without the cancellation of three log-gammas when one is large */
	public static function lbeta(float $a, float $b): float {
		$p = min($a, $b);
		$q = max($a, $b);
		$r = 1 / (1 + $q / $p); // p/(p + q) without overflow
		if ($p >= 10) {
			return -0.5 * log($q) + MathLib::LN_SQRT_2PI + MathLib::lgcorBig($p) + MathLib::lgcorBig($q) - MathLib::lgcorBig($p + $q) + ($p - 0.5) * log($r) + $q * log1p(-$r);
		}
		if ($q >= 10) {
			return MathLib::lgamma($p) + MathLib::lgcorBig($q) - MathLib::lgcorBig($p + $q) + $p - $p * (log($q) + log1p($p / $q)) + ($q - 0.5) * log1p(-$r);
		}
		return MathLib::lgamma($p) + MathLib::lgamma($q) - MathLib::lgamma($p + $q);
	}

	/** x ln(x/M) + M − x, without cancellation when x ≈ M (Loader 2000) */
	private static function bd0(float $x, float $M): float {
		if ($x == 0) { return $M; }
		$hs = 0.5 * $x + 0.5 * $M; // (x + M)/2 without overflow
		if (abs($x - $M) < 0.2 * $hs) {
			$v = (0.5 * $x - 0.5 * $M) / $hs;
			$s = ($x - $M) * $v;
			$ej = $x * $v * 2;
			$v *= $v;
			for ($j = 1; $j < 1000; $j++) {
				$ej *= $v;
				$s1 = $s + $ej / (2 * $j + 1);
				if ($s1 == $s) { return $s1; }
				$s = $s1;
			}
			return $s;
		}
		$r = fdiv($x, $M);
		return $x * ($r > 0 && $r < INF ? log($r) : log($x) - log($M)) + $M - $x;
	}

	/** a·b − p exactly, p being the rounded product a·b (Dekker); 0 where the parts would overflow */
	private static function prodErr(float $a, float $b, float $p): float {
		if (!(abs($p) < 1e290 && abs($p) > 1e-290 && abs($a) < 1e290 && abs($b) < 1e290)) { return 0.0; }
		$t = 134217729 * $a;
		$ah = $t - ($t - $a);
		$al = $a - $ah;
		$t = 134217729 * $b;
		$bh = $t - ($t - $b);
		$bl = $b - $bh;
		return (($ah * $bh - $p) + $ah * $bl + $al * $bh) + $al * $bl;
	}

	/** the change of bd0(x, M) when M moves by e (first order) */
	private static function roundFix(float $e, float $x, float $M): float {
		return $e == 0 ? 0.0 : $e * (1 - fdiv($x, $M));
	}

	/**
	 * ln( Γ(n+1)/(Γ(x+1)Γ(y+1)) p^x q^y ), n = x + y, x, y ≥ 0 (real): Loader's saddle-point form.
	 * q is 1 − p; the smaller of the two is taken as exact and the rounding of the other is allowed for.
	 */
	private static function lbinomRaw(float $x, float $y, float $p, float $q): float {
		if ($p == 0) { return $x == 0 ? 0.0 : -INF; }
		if ($q == 0) { return $y == 0 ? 0.0 : -INF; }
		$n = $x + $y;
		if ($x == 0) { return $n == 0 ? 0.0 : $n * ($p < 0.5 ? log1p(-$p) : log($q)); }
		if ($y == 0) { return $n * ($q < 0.5 ? log1p(-$q) : log($p)); }
		$np = $n * $p;
		$nq = $n * $q;
		// the rounding of n·p and n·q, taken back to first order (Dekker's exact product)
		$lc = self::lgcor($n) - self::lgcor($x) - self::lgcor($y) - self::bd0($x, $np) - self::bd0($y, $nq)
			- self::roundFix(self::prodErr($n, $p, $np), $x, $np) - self::roundFix(self::prodErr($n, $q, $nq), $y, $nq);
		$corr = $p <= $q ? ($p - (1 - $q)) * ($x - $y * $p / $q) : ($q - (1 - $p)) * ($y - $x * $q / $p);
		return $lc + $corr - 0.5 * (MathLib::LN_2PI + log($x) + log($y / $n));
	}

	/** ln( λ^x e^−λ / Γ(x+1) ), x ≥ 0 (real) */
	private static function lpoisRaw(float $x, float $lam): float {
		if ($lam == 0) { return $x == 0 ? 0.0 : -INF; }
		if (!is_finite($lam)) { return -INF; }
		if ($x == 0) { return -$lam; }
		return -self::lgcor($x) - self::bd0($x, $lam) - 0.5 * (MathLib::LN_2PI + log($x));
	}

	/** Taylor coefficients in η of Temme's c_0 … c_3 (DLMF 8.12.8–11; DiDonato & Morris's d_kn) */
	private const TEMME = [
		[-0.3333333333333333, 0.08333333333333333, -0.014814814814814815, 0.0011574074074074073, 0.0003527336860670194, -0.0001787551440329218, 3.919263178522438e-05, -2.185448510679992e-06, -1.85406221071516e-06, 8.296711340953087e-07, -1.7665952736826078e-07, 6.707853543401498e-09, 1.0261809784240309e-08, -4.382036018453353e-09, 9.14769958223679e-10, -2.5514193994946248e-11],
		[-0.001851851851851852, -0.003472222222222222, 0.0026455026455026454, -0.0009902263374485596, 0.00020576131687242798, -4.018775720164609e-07, -1.8098550334489977e-05, 7.64916091608111e-06, -1.6120900894563446e-06, 4.647127802807434e-09, 1.378633446915721e-07, -5.752545603517705e-08, 1.1951628599778148e-08, -1.7543241719747647e-11],
		[0.004133597883597883, -0.0026813271604938273, 0.0007716049382716049, 2.0093878600823047e-06, -0.0001073665322636516, 5.2923448829120125e-05, -1.2760635188618728e-05, 3.423578734096138e-08, 1.3721957309062934e-06, -6.298992138380055e-07, 1.4280614206064242e-07, -2.0477098421990866e-10],
		[0.0006494341563786008, 0.00022947209362139917, -0.0004691894943952557, 0.00026772063206283885, -7.561801671883977e-05, -2.396505113867297e-07, 1.1082654115347302e-05, -5.6749528269915965e-06, 1.4230900732435883e-06, -2.7861080291528143e-11]];

	/**
	 * [P, Q] for large a and x within 10 % of a: Temme's uniform asymptotic expansion
	 * Q = ½ erfc(η√(a/2)) + e^(−aη²/2)/√(2πa) Σ c_k(η) a^−k, η²/2 = μ − ln(1 + μ), μ = x/a − 1
	 * @return array{float, float}
	 */
	private static function gammaTemme(float $a, float $x): array {
		$mu = ($x - $a) / $a;
		$h = 0.0;
		$pw = $mu * $mu;
		for ($n = 2; $n < 60; $n++) {
			$t = $pw / $n;
			$h += $n % 2 ? -$t : $t;
			$pw *= $mu;
			if (abs($pw) < 1e-18 * $h) { break; }
		}
		$eta = $mu < 0 ? -sqrt(2 * $h) : sqrt(2 * $h);
		$R = 0.0;
		$ak = 1.0;
		foreach (self::TEMME as $c) {
			$v = 0.0;
			for ($j = count($c) - 1; $j >= 0; $j--) { $v = $v * $eta + $c[$j]; }
			$R += $v * $ak;
			$ak /= $a;
		}
		$R *= exp(-$a * $h) / sqrt(2 * M_PI * $a);
		$z = $eta * sqrt($a / 2);
		return [0.5 * MathLib::erfc(-$z) - $R, 0.5 * MathLib::erfc($z) + $R];
	}

	/**
	 * Regularised incomplete gamma: [P(a, x), Q(a, x)], each computed directly where it is the small one.
	 * Small a: P = x^a/Γ(a+1)·(1 + a Σ (−x)^n/((a+n) n!)), Q from it with expm1. Otherwise the series for P
	 * (x < a + 1) or the continued fraction for Q (modified Lentz), with the factor x^a e^−x/Γ(a+1)
	 * from Loader's saddle-point form (no cancellation between ln Γ(a) and a ln x for large a).
	 * @return array{float, float}
	 */
	private static function gammaPQ(float $a, float $x): array {
		if (is_nan($x) || is_nan($a)) { return [NAN, NAN]; }
		if ($x == 0) { return [0.0, 1.0]; }
		if ($x == INF) { return [1.0, 0.0]; }
		if ($a > 1e5 && abs($x - $a) < 0.1 * $a) { return self::gammaTemme($a, $x); }
		if ($a < 1 && $x < 1.5) {
			$T = 0.0;
			$term = 1.0;
			for ($n = 1; $n < 200; $n++) {
				$term *= -$x / $n;
				$add = $term / ($a + $n);
				$T += $add;
				if (abs($add) <= 1e-17 * abs($T)) { break; }
			}
			$lxa = $a * log($x) - MathLib::lgamma1p($a);
			$e = exp($lxa);
			return [$e * (1 + $a * $T), -expm1($lxa) - $e * $a * $T];
		}
		$lpre = self::lpoisRaw($a, $x);
		if ($x < $a + 1) {
			$sum = 1.0;
			$del = 1.0;
			$ap = $a;
			for ($n = 1; $n < self::IT_MAX; $n++) {
				$ap += 1;
				$del *= $x / $ap;
				$sum += $del;
				if ($del < 1e-17 * $sum) { break; }
				if (($n & 1023) === 0) { FormulaCompiler::tick(1024); }
			}
			$P = exp($lpre) * $sum;
			return [$P, 1 - $P];
		}
		$b = $x + 1 - $a;
		$c = 1e300;
		$d = 1 / $b;
		$h = $d;
		for ($i = 1; $i < self::IT_MAX; $i++) {
			$an = -$i * ($i - $a);
			$b += 2;
			$d = $an * $d + $b;
			if (abs($d) < 1e-300) { $d = 1e-300; }
			$c = $b + $an / $c;
			if (abs($c) < 1e-300) { $c = 1e-300; }
			$d = 1 / $d;
			$del = $d * $c;
			$h *= $del;
			if (abs($del - 1) < 3e-16) { break; }
			if (($i & 1023) === 0) { FormulaCompiler::tick(1024); }
		}
		$Q = exp($lpre + log($a)) * $h;
		return [1 - $Q, $Q];
	}

	public static function gammainc(float $a, float $x): float {
		if (!($a > 0) || !($x >= 0)) { return NAN; }
		return self::gammaPQ($a, $x)[0];
	}

	public static function gammaincc(float $a, float $x): float {
		if (!($a > 0) || !($x >= 0)) { return NAN; }
		return self::gammaPQ($a, $x)[1];
	}

	/**
	 * I_x(a, b) / (x^a y^b / B(a, b)) by the continued fraction of DiDonato & Morris (TOMS 708, BFRAC),
	 * written with λ = a − (a + b)x and y = 1 − x so that no step cancels; for x below the mean (λ ≥ 0).
	 */
	private static function bfrac(float $a, float $b, float $x, float $y, float $lam): float {
		$c = 1 + $lam;
		$c0 = $b / $a;
		$c1 = 1 + 1 / $a;
		$yp1 = $y + 1;
		$n = 0.0;
		$p = 1.0;
		$s = $a + 1;
		$an = 0.0;
		$bn = 1.0;
		$anp1 = 1.0;
		$bnp1 = $c / $c1;
		$r = $c1 / $c;
		for ($it = 1; $it < self::IT_MAX; $it++) {
			$n += 1;
			$t = $n / $a;
			$w = $n * ($b - $n) * $x;
			$e = $a / $s;
			$alpha = $p * ($p + $c0) * $e * $e * ($w * $x);
			$e = (1 + $t) / ($c1 + $t + $t);
			$beta = $n + $w / $s + $e * ($c + $n * $yp1);
			$p = 1 + $t;
			$s += 2;
			$t = $alpha * $an + $beta * $anp1;
			$an = $anp1;
			$anp1 = $t;
			$t = $alpha * $bn + $beta * $bnp1;
			$bn = $bnp1;
			$bnp1 = $t;
			$r0 = $r;
			$r = fdiv($anp1, $bnp1);
			if (!(abs($r - $r0) > 4e-16 * $r)) { break; }
			$an = fdiv($an, $bnp1);
			$bn = fdiv($bn, $bnp1);
			$anp1 = $r;
			$bnp1 = 1.0;
			if (($it & 1023) === 0) { FormulaCompiler::tick(1024); }
		}
		return $r;
	}

	/**
	 * [I_x(a, b), 1 − I_x(a, b)] with y = 1 − x passed in (the smaller of x, y exact); the factor
	 * x^a y^b / B(a, b) comes from the saddle-point form, so large a and b lose nothing.
	 * @return array{float, float}
	 */
	private static function betaPair(float $x, float $y, float $a, float $b): array {
		if (is_nan($x) || is_nan($y) || is_nan($a) || is_nan($b)) { return [NAN, NAN]; }
		if ($x <= 0) { return [0.0, 1.0]; }
		if ($y <= 0) { return [1.0, 0.0]; }
		// a shape below 1e-300: all the mass sits at that end, to double precision
		if ($a < 1e-300 || $b < 1e-300) { return [$b / ($a + $b), $a / ($a + $b)]; }
		$lam = $a > $b ? ($a + $b) * $y - $b : $a - ($a + $b) * $x;
		$swap = $lam < 0;
		if ($swap) {
			[$a, $b] = [$b, $a];
			[$x, $y] = [$y, $x];
			$lam = -$lam;
		}
		$w = exp(self::lbinomRaw($a, $b, $x, $y) + log($a * ($b / ($a + $b)))) * self::bfrac($a, $b, $x, $y, $lam);
		return $swap ? [1 - $w, $w] : [$w, 1 - $w];
	}

	public static function betainc(float $x, float $a, float $b): float {
		if (!($a > 0) || !($b > 0) || !($x >= 0 && $x <= 1)) { return NAN; }
		if ($x == 0 || $x == 1) { return $x; }
		return self::betaPair($x, 1 - $x, $a, $b)[0];
	}

	/**
	 * The root of g on (lo, hi), g increasing; $f(x) gives [g(x), g′(x)]. Newton steps, a Newton step in
	 * ln x when the plain one leaves the bracket, and bisection (geometric across orders of magnitude) last.
	 */
	private static function newtonRoot(callable $f, float $x, float $lo, float $hi): float {
		$near = 0; // steps already down at the noise of g: a few of those and x is as good as it gets
		for ($i = 0; $i < 400; $i++) {
			FormulaCompiler::tick();
			[$g, $dg] = $f($x);
			if ($g == 0) { return $x; }
			if ($g < 0 || is_nan($g)) { $lo = $x; } else { $hi = $x; }
			if (!($hi > $lo)) { return $x; }
			$xn = $x - fdiv($g, $dg);
			if (abs($xn - $x) <= 1e-14 * abs($x) || (abs($xn - $x) <= 1e-11 * abs($x) && ++$near >= 4)) { return $xn > $lo && $xn < $hi ? $xn : $x; }
			if (!($xn > $lo && $xn < $hi)) {
				$xn = $x * exp(-fdiv($g, $x * $dg));
				if (!($xn > $lo && $xn < $hi)) {
					if ($lo > 0 && $hi == INF) {
						$xn = 8 * $lo;
					} elseif ($lo <= 0 && $hi < INF) {
						$xn = $lo < 0 ? 0.5 * ($lo + $hi) : $hi / 8;
					} else {
						$xn = $lo > 0 && $hi > 4 * $lo ? sqrt($lo) * sqrt($hi) : 0.5 * ($lo + $hi);
					}
				}
			}
			if ($hi - $lo <= 4.5e-16 * abs($xn)) { return $xn; }
			$x = $xn;
		}
		return $x;
	}

	/** ln of the gamma density x^(k−1) e^−x / Γ(k) (scale 1), x > 0 */
	private static function lgammaPdf(float $x, float $k): float {
		return $k < 1 ? self::lpoisRaw($k, $x) + log($k / $x) : self::lpoisRaw($k - 1, $x);
	}

	/** ln of the beta density, 0 < x < 1 (y = 1 − x) */
	private static function lbetaPdf(float $x, float $y, float $a, float $b): float {
		if ($a <= 2 || $b <= 2) {
			return ($a - 1) * log($x) + ($b - 1) * ($y < 0.5 ? log($y) : log1p(-$x)) - self::lbeta($a, $b);
		}
		return log($a + $b - 1) + self::lbinomRaw($a - 1, $b - 1, $x, $y);
	}

	private static function gammacdf(float $x, float $k, float $th): float {
		if (!($k > 0) || !($th > 0)) { return NAN; }
		return $x <= 0 ? 0.0 : self::gammaPQ($k, $x / $th)[0];
	}

	private static function gammapdf(float $x, float $k, float $th): float {
		if (!($k > 0) || !($th > 0)) { return NAN; }
		if ($x < 0) { return 0.0; }
		if ($x == 0) { return $k == 1 ? 1 / $th : ($k < 1 ? INF : 0.0); }
		$lam = $x / $th;
		return $k < 1 ? exp(self::lpoisRaw($k, $lam)) * $k / $x : exp(self::lpoisRaw($k - 1, $lam)) / $th;
	}

	/** the quantile of the gamma distribution (scale 1): Newton on ln P (or ln Q in the upper half) */
	private static function gammaQuantile(float $p, float $k): float {
		$lower = $p <= 0.5;
		$pp = $lower ? $p : 1 - $p;
		$z = -MathLib::norminv($pp, 0.0, 1.0);
		$c = 1 - 1 / (9 * $k) + ($lower ? -$z : $z) / (3 * sqrt($k));
		$x = $k * $c * $c * $c; // Wilson–Hilferty
		if ($lower) {
			// P(x) ≤ x^k/Γ(k+1): a lower bound
			$pl = exp((log($pp) + ($k <= 1 ? MathLib::lgamma1p($k) : MathLib::lgamma($k + 1))) / $k);
			if ($pl < 1e-300) { return $pl; } // P(x) = x^k/Γ(k+1)·(1 + O(x)) there
			if ($pl < INF && !($x > $pl)) { $x = $pl; }
		} elseif (!($x > 0)) {
			$x = max(-log($pp) + ($k - 1) * log(max(1.0, -log($pp))) - MathLib::lgamma($k), 1e-3);
		}
		$lpp = log($pp);
		return self::newtonRoot(static function (float $t) use ($k, $lower, $lpp): array {
			$pq = self::gammaPQ($k, $t);
			$v = $lower ? $pq[0] : $pq[1];
			$lf = self::lgammaPdf($t, $k);
			return [$lower ? log($v) - $lpp : $lpp - log($v), exp($lf - log($v))];
		}, $x, 0.0, INF);
	}

	private static function gammainv(float $p, float $k, float $th): float {
		if (!($k > 0) || !($th > 0) || !($p >= 0 && $p <= 1)) { return NAN; }
		if ($p == 0) { return 0.0; }
		if ($p == 1) { return INF; }
		return $th * self::gammaQuantile($p, $k);
	}

	private static function betapdf(float $x, float $a, float $b): float {
		if (!($a > 0) || !($b > 0)) { return NAN; }
		if ($x < 0 || $x > 1) { return 0.0; }
		// the ends: x^(a−1)(1−x)^(b−1) is 0·∞ there; the density's limit is B(a,b)^−1 times the other factor
		if ($x == 0) { return $a < 1 ? INF : ($a == 1 ? $b : 0.0); }
		if ($x == 1) { return $b < 1 ? INF : ($b == 1 ? $a : 0.0); }
		return exp(self::lbetaPdf($x, 1 - $x, $a, $b));
	}

	private static function betacdf(float $x, float $a, float $b): float {
		if (!($a > 0) || !($b > 0)) { return NAN; }
		return $x <= 0 ? 0.0 : ($x >= 1 ? 1.0 : self::betaPair($x, 1 - $x, $a, $b)[0]);
	}

	/**
	 * The quantile of the beta distribution as [x, 1 − x], the smaller of the two solved for directly.
	 * @return array{float, float}
	 */
	private static function betaQuantile(float $p, float $q, float $a, float $b): array {
		if ($p <= 0) { return [0.0, 1.0]; }
		if ($q <= 0) { return [1.0, 0.0]; }
		// which side of ½ the root lies on: solve for the smaller of x and 1 − x
		$mid = self::betaPair(0.5, 0.5, $a, $b);
		if (is_nan($mid[0])) { return [NAN, NAN]; }
		$swap = $p > $mid[0];
		$A = $swap ? $b : $a;
		$Bp = $swap ? $a : $b;
		$P = $swap ? $q : $p;
		$Q = $swap ? $p : $q;
		// AS 109's starting value for I_x(A, B) = P
		$lowT = $P <= 0.5;
		$tp = $lowT ? $P : $Q;
		$aa = $lowT ? $A : $Bp;
		$bb = $lowT ? $Bp : $A;
		$y = -MathLib::norminv($tp, 0.0, 1.0);
		$lb = self::lbeta($aa, $bb);
		if ($aa > 1 && $bb > 1) {
			$r = ($y * $y - 3) / 6;
			$s = 1 / (2 * $aa - 1);
			$t = 1 / (2 * $bb - 1);
			$h = 2 / ($s + $t);
			$w = $y * sqrt($h + $r) / $h - ($t - $s) * ($r + 5 / 6 - 2 / (3 * $h));
			$x0 = $aa / ($aa + $bb * exp(2 * $w));
		} else {
			$r = 2 * $bb;
			$t0 = 1 / (9 * $bb);
			$t = $r * ((1 - $t0 + $y * sqrt($t0)) ** 3);
			if ($t <= 0) {
				$x0 = 1 - exp((log1p(-$tp) + log($bb) + $lb) / $bb);
			} else {
				$t2 = (4 * $aa + $r - 2) / $t;
				$x0 = $t2 <= 1 ? exp((log($tp * $aa) + $lb) / $aa) : 1 - 2 / ($t2 + 1);
			}
		}
		if (!$lowT) { $x0 = 1 - $x0; }
		$lowR = $P <= $Q;
		$lr = log($lowR ? $P : $Q);
		// I_x(A, B) = x^A/(A B(A, B))·(1 + O(x)): far below the smallest normal double that is the answer
		$xpl = exp((log($P) + log($A) + self::lbeta($A, $Bp)) / $A);
		if ($lowR && $xpl < 1e-300) { return $swap ? [1 - $xpl, $xpl] : [$xpl, 1 - $xpl]; }
		if (!($x0 > 0 && $x0 < 0.5)) { $x0 = min(0.25, max($xpl, 1e-300)); }
		$x = self::newtonRoot(static function (float $t) use ($A, $Bp, $lowR, $lr): array {
			$pr = self::betaPair($t, 1 - $t, $A, $Bp);
			$v = $lowR ? $pr[0] : $pr[1];
			$lf = self::lbetaPdf($t, 1 - $t, $A, $Bp);
			return [$lowR ? log($v) - $lr : $lr - log($v), exp($lf - log($v))];
		}, $x0, 0.0, 0.5 + 1e-9);
		return $swap ? [1 - $x, $x] : [$x, 1 - $x];
	}

	/** ln of Student's t density (Loader's form, as R's dt) */
	private static function ltpdf(float $x, float $v): float {
		$t = -self::bd0($v / 2, ($v + 1) / 2) + self::lgcor(($v + 1) / 2) - self::lgcor($v / 2);
		$x2n = $x * $x / $v;
		if (!($x2n <= 1 / 2.220446049250313e-16)) {
			$lx2n = log(abs($x)) - log($v) / 2;
			$u = $v * $lx2n;
		} elseif ($x2n > 0.2) {
			$lx2n = log(1 + $x2n) / 2;
			$u = $v * $lx2n;
		} else {
			$lx2n = log1p($x2n) / 2;
			$u = -self::bd0($v / 2, ($v + $x * $x) / 2) + $x * $x / 2;
		}
		return $t - $u - MathLib::LN_SQRT_2PI - $lx2n;
	}

	/**
	 * [P(T ≤ −|x|), P(|T| ≤ |x|)]: the one-sided tail and the central part, each direct
	 * @return array{float, float}
	 */
	private static function tParts(float $x, float $v): array {
		$t2 = $x * $x;
		if ($t2 < $v) {
			$xc = $t2 / ($v + $t2);
			$yt = 1 - $xc;
		} else {
			$yt = $t2 == INF ? $v / $x / $x : $v / ($v + $t2);
			$xc = 1 - $yt;
		}
		$pr = self::betaPair($xc, $yt, 0.5, $v / 2);
		return [0.5 * $pr[1], $pr[0]];
	}

	/** ln P(T ≤ −|x|); far out, where ν/x² is below 1e-280, I_y(ν/2, ½) = y^(ν/2)/((ν/2) B(ν/2, ½)) to double precision */
	private static function tLogTail(float $x, float $v): float {
		$ly = log($v) - 2 * log(abs($x));
		if ($ly < -644) { return $v / 2 * $ly - log($v / 2) - self::lbeta($v / 2, 0.5) - M_LN2; }
		return log(self::tParts($x, $v)[0]);
	}

	private static function tcdf(float $x, float $v): float {
		if (!($v > 0) || is_nan($x)) { return NAN; }
		if ($x == INF) { return 1.0; }
		if ($x == -INF) { return 0.0; }
		if ($v > 1e20) { return 0.5 * MathLib::erfc(-$x / M_SQRT2); } // the normal distribution to double precision
		$pt = self::tParts($x, $v);
		return $x > 0 ? ($pt[0] < 0.25 ? 1 - $pt[0] : 0.5 + 0.5 * $pt[1]) : $pt[0];
	}

	private static function tinv(float $p, float $v): float {
		if (!($v > 0) || !($p > 0 && $p < 1)) { return NAN; }
		if ($p == 0.5) { return 0.0; }
		if ($v > 1e20) { return MathLib::norminv($p, 0.0, 1.0); }
		$tail = $p < 0.5 ? $p : 1 - $p;
		$sign = $p < 0.5 ? -1.0 : 1.0;
		$useTail = $tail <= 0.25;
		$target = $useTail ? $tail : 0.5 - $tail; // 0.5 − tail is exact here
		$lt = log($target);
		// start: Cornish–Fisher from the normal quantile, capped by the power-law tail (an upper bound)
		$z = -MathLib::norminv($tail, 0.0, 1.0);
		$z3 = $z * $z * $z;
		$t0 = $z + fdiv($z3 + $z, 4 * $v) + fdiv(5 * $z3 * $z * $z + 16 * $z3 + 3 * $z, 96 * $v * $v);
		$tpl = exp((($v - 1) / 2 * log($v) - log($tail) - self::lbeta($v / 2, 0.5)) / $v);
		if (!($t0 > 0) || $tpl < $t0) { $t0 = $tpl; }
		if ($useTail && !(self::tLogTail(PHP_FLOAT_MAX, $v) < $lt)) { return $sign * INF; }
		if (!($t0 < PHP_FLOAT_MAX)) { $t0 = PHP_FLOAT_MAX; }
		$t = self::newtonRoot(static function (float $u) use ($v, $useTail, $lt): array {
			$lf = self::ltpdf($u, $v);
			if ($useTail) {
				$l = self::tLogTail($u, $v);
				return [$lt - $l, exp($lf - $l)];
			}
			$c = 0.5 * self::tParts($u, $v)[1];
			return [log($c) - $lt, fdiv(exp($lf), $c)];
		}, $t0, 0.0, INF);
		return $sign * $t;
	}

	/** F density (as R's df, through the binomial saddle-point form) */
	private static function fpdf(float $x, float $m, float $n): float {
		if (!($m > 0) || !($n > 0)) { return NAN; }
		if ($x < 0) { return 0.0; }
		if ($x == 0) { return $m == 2 ? 1.0 : ($m < 2 ? INF : 0.0); }
		$xm = $x * $m;
		if (!is_finite($xm)) { return 0.0; }
		if ($xm < $n) {
			$p = $xm / ($n + $xm);
			$q = 1 - $p;
		} else {
			$q = $n / ($n + $xm);
			$p = 1 - $q;
		}
		if ($m >= 2) { return $m * $q / 2 * exp(self::lbinomRaw(($m - 2) / 2, $n / 2, $p, $q)); }
		return fdiv($m * $m * $q, 2 * $p * ($m + $n)) * exp(self::lbinomRaw($m / 2, $n / 2, $p, $q));
	}

	private static function fcdf(float $x, float $d1, float $d2): float {
		if (!($d1 > 0) || !($d2 > 0) || is_nan($x)) { return NAN; }
		if ($x <= 0) { return 0.0; }
		// a degree of freedom beyond 1e20 is infinite to double precision (as R's pf)
		if ($d1 > 1e20 || $d2 > 1e20) {
			if ($d1 > 1e20 && $d2 > 1e20) { return $x < 1 ? 0.0 : 1.0; }
			return $d2 > 1e20 ? self::gammaPQ($d1 / 2, $d1 * $x / 2)[0] : self::gammaPQ($d2 / 2, $d2 / $x / 2)[1];
		}
		$u = $d1 * $x;
		if (!is_finite($u)) { return 1.0; }
		if ($u < $d2) {
			$px = $u / ($d2 + $u);
			$qx = 1 - $px;
		} else {
			$qx = $d2 / ($d2 + $u);
			$px = 1 - $qx;
		}
		return self::betaPair($px, $qx, $d1 / 2, $d2 / 2)[0];
	}

	/** erf⁻¹: from the normal quantile, then Newton steps on erf (or on erfc beyond ½, where 1 − y is exact) */
	private static function erfinv(float $y): float {
		if (!($y > -1 && $y < 1)) { return $y == 1 ? INF : ($y == -1 ? -INF : NAN); }
		if ($y == 0) { return $y; }
		$ay = abs($y);
		$z = $ay < 1e-8 ? $ay * 0.886226925452758 : -MathLib::norminv((1 - $ay) / 2, 0.0, 1.0) / M_SQRT2;
		for ($i = 0; $i < 2; $i++) {
			$e = $ay <= 0.5 ? MathLib::erf($z) - $ay : (1 - $ay) - MathLib::erfc($z);
			$z -= $e / (1.1283791670955126 * exp(-$z * $z));
		}
		return $y < 0 ? -$z : $z;
	}

	public static function expint(float $x): float {
		if (!($x > 0)) { return NAN; }
		if ($x <= 1) {
			$sum = 0.0;
			$term = 1.0;
			for ($k = 1; $k < 200; $k++) {
				$term *= -$x / $k;
				$add = -$term / $k;
				$sum += $add;
				if (abs($add) < 1e-17 * abs($sum)) { break; }
			}
			return -self::EG - log($x) + $sum;
		}
		$b = $x + 1;
		$c = 1 / 1e-300;
		$d = 1 / $b;
		$h = $d;
		for ($i = 1; $i < 1000; $i++) {
			$an = -$i * $i;
			$b += 2;
			$d = fdiv(1, $an * $d + $b);
			$c = $b + fdiv($an, $c);
			$del = $c * $d;
			$h *= $del;
			if (abs($del - 1) < 1e-16) { break; }
		}
		return $h * exp(-$x);
	}

	public static function ei(float $x): float {
		if ($x == 0 || is_nan($x)) { return NAN; }
		if ($x < 0) { return -self::expint(-$x); }
		if ($x < 40) {
			$sum = 0.0;
			$term = 1.0;
			for ($k = 1; $k < 500; $k++) {
				$term *= $x / $k;
				$add = $term / $k;
				$sum += $add;
				if ($add < 1e-17 * $sum) { break; }
			}
			return self::EG + log($x) + $sum;
		}
		$sum = 1.0;
		$term = 1.0;
		for ($k = 1; $k < 40; $k++) {
			$nt = $term * $k / $x;
			if ($nt > $term) { break; }
			$term = $nt;
			$sum += $term;
		}
		return exp($x) / $x * $sum;
	}

	/** @return array{0:float,1:float} E1(ix) as [re, im] */
	private static function e1i(float $x): array {
		[$bR, $bI, $cR, $cI] = [1.0, $x, 1e300, 0.0];
		$den = $bR * $bR + $bI * $bI;
		[$dR, $dI] = [$bR / $den, -$bI / $den];
		[$hR, $hI] = [$dR, $dI];
		for ($i = 1; $i < 500; $i++) {
			$an = -$i * $i;
			$bR += 2;
			$tR = $an * $dR + $bR;
			$tI = $an * $dI + $bI;
			$den = $tR * $tR + $tI * $tI;
			$dR = fdiv($tR, $den);
			$dI = fdiv(-$tI, $den);
			$den = $cR * $cR + $cI * $cI;
			$tR = $bR + fdiv($an * $cR, $den);
			$tI = $bI - fdiv($an * $cI, $den);
			$cR = $tR;
			$cI = $tI;
			$delR = $cR * $dR - $cI * $dI;
			$delI = $cR * $dI + $cI * $dR;
			$tR = $hR * $delR - $hI * $delI;
			$hI = $hR * $delI + $hI * $delR;
			$hR = $tR;
			if (abs($delR - 1) + abs($delI) < 1e-16) { break; }
		}
		[$eR, $eI] = [cos($x), -sin($x)];
		return [$hR * $eR - $hI * $eI, $hR * $eI + $hI * $eR];
	}

	public static function si(float $x): float {
		if ($x < 0) { return -self::si(-$x); }
		if ($x == 0) { return 0.0; }
		if ($x <= 4) {
			$sum = 0.0;
			$term = $x;
			for ($k = 0; $k < 100; $k++) {
				$add = $term / (2 * $k + 1);
				$sum += $add;
				if (abs($add) < 1e-17 * abs($sum)) { break; }
				$term *= -$x * $x / ((2 * $k + 2) * (2 * $k + 3));
			}
			return $sum;
		}
		return M_PI / 2 + self::e1i($x)[1];
	}

	public static function ci(float $x): float {
		if (!($x > 0)) { return NAN; }
		if ($x <= 4) {
			$sum = 0.0;
			$term = -$x * $x / 2;
			for ($k = 1; $k < 100; $k++) {
				$add = $term / (2 * $k);
				$sum += $add;
				if (abs($add) < 1e-17 * abs($sum)) { break; }
				$term *= -$x * $x / ((2 * $k + 1) * (2 * $k + 2));
			}
			return self::EG + log($x) + $sum;
		}
		return -self::e1i($x)[0];
	}

	/** Past this order the integrals below no longer converge in the work allowed. */
	private const BESSEL_MAX_ORDER = 1000.0;

	/**
	 * Σ (±1)^k (x/2)^(2k+ν) / (k! Γ(k+ν+1)): J for $sign = −1, I for +1. Exact to rounding for small x,
	 * where the integral forms lose everything to cancellation (J_10.5(0.1) is 1.8e-21).
	 */
	private static function besselSeries(float $n, float $x, int $sign): float {
		$h = $x / 2;
		$g = MathLib::gamma($n + 1);
		$t = fdiv($h ** $n, $g);
		// both parts leave the range of floating point for a high order, their quotient need not: use logarithms
		if (abs($n) > 140) { $t = ($n + 1 < 0 && fmod(floor($n + 1), 2.0) != 0 ? -1 : 1) * exp($n * log($h) - MathLib::lgamma($n + 1)); }
		$sum = $t;
		for ($k = 0; $k < 400 + 2 * $x; $k++) {
			FormulaCompiler::tick();
			$t *= $sign * $h * $h / (($k + 1) * ($k + 1 + $n));
			$sum += $t;
			if (abs($t) <= 1e-17 * abs($sum) && $k > $x) { break; }
		}
		return $sum;
	}

	/**
	 * J_n(x) for a whole n > x ≥ 0: the recurrence run downwards from a much higher order, measured against
	 * J_0 + 2 J_2 + 2 J_4 + … = 1
	 */
	private static function besseljDown(float $n, float $x): float {
		if ($x == 0) { return 0.0; }
		if ($n > 1e6) { return NAN; }
		if ($x * $x < $n + 1) { return self::besselSeries($n, $x, -1); } // no digits cancel in it here
		$up = 0.0; $v = 1.0; $sum = 0.0; $at = 0.0;
		for ($k = 2 * (int)ceil(($n + 20 + sqrt(200 * $n)) / 2); $k > 0; $k--) {
			FormulaCompiler::tick();
			$w = 2 * $k / $x * $v - $up; $up = $v; $v = $w;
			if (abs($v) > 1e250) { $v *= 1e-250; $up *= 1e-250; $sum *= 1e-250; $at *= 1e-250; }
			if ($k - 1 == $n) { $at = $v; }
			if ($k % 2 && $k > 1) { $sum += 2 * $v; }
		}
		return $at / ($sum + $v);
	}

	public static function besselj(float $n, float $x): float {
		if (is_nan($x) || is_nan($n)) { return NAN; }
		if (!self::isInt($n)) {
			// any real order, x > 0 (a negative x gives a complex value): the integral form of J_ν
			if (!($x > 0) && !($x == 0 && $n > 0) || abs($n) > self::BESSEL_MAX_ORDER) { return NAN; }
			if ($x == 0) { return 0.0; }
			if ($x <= 8) { return self::besselSeries($n, $x, -1); }
			$a = self::quadSmooth(fn ($t) => cos($n * $t - $x * sin($t)), 0.0, M_PI) / M_PI;
			$tail = sin($n * M_PI) / M_PI * self::quadSmooth(fn ($t) => exp(-$x * sinh($t) - $n * $t), 0.0, asinh(max(1, (800 + abs($n) * 20) / $x)));
			return $a - $tail;
		}
		if ($n < 0) { return (((int)$n) % 2 ? -1 : 1) * self::besselj(-$n, $x); }
		// where n > |x| the value falls away far below 1, and the mean below is right to about 1e-16 of 1 only
		if ($n > abs($x)) { return ($x < 0 && fmod($n, 2.0) != 0 ? -1 : 1) * self::besseljDown($n, abs($x)); }
		$M = max(64, (int)ceil(2 * abs($x) + 2 * $n + 64));
		// A limit on the work: besselj(0, 1e12) was 2×10¹² turns of this loop (REVIEW P1).
		if ($M > 2000000) { return NAN; }
		$s = 0.0;
		for ($k = 0; $k < $M; $k++) {
			FormulaCompiler::tick();
			$t = ($k + 0.5) * M_PI / $M;
			$s += cos($n * $t - $x * sin($t));
		}
		return $s / $M;
	}

	public static function besseli(float $n, float $x): float {
		if (is_nan($x) || is_nan($n)) { return NAN; }
		if (!self::isInt($n)) {
			if (!($x > 0) && !($x == 0 && $n > 0) || abs($n) > self::BESSEL_MAX_ORDER) { return NAN; }
			if ($x == 0) { return 0.0; }
			if ($x <= 30 || ($n > 0 && $n * $n > $x)) { return self::besselSeries($n, $x, 1); }
			if ($n < 0 && $n * $n > $x) { return self::besselSeries(-$n, $x, 1) + 2 / M_PI * sin(-$n * M_PI) * self::besselk($n, $x); }
			$a = self::quadSmooth(fn ($t) => exp($x * cos($t)) * cos($n * $t), 0.0, M_PI) / M_PI;
			$tail = sin($n * M_PI) / M_PI * self::quadSmooth(fn ($t) => exp(-$x * cosh($t) - $n * $t), 0.0, acosh(max(1, (800 + abs($n) * 20) / $x)));
			return $a - $tail;
		}
		$n = abs($n);
		$M = max(64, (int)ceil(2 * abs($x) + 2 * $n + 64));
		if ($M > 2000000) { return NAN; }
		// the sum below is right to about 1e-16 of e^x, and I_n(x) is e^(−n²/2x) times that: far less for a high order
		if ($n * $n > abs($x)) { return ($x < 0 && fmod($n, 2.0) != 0 ? -1 : 1) * self::besselSeries($n, abs($x), 1); }
		$s = 0.0;
		for ($k = 0; $k < $M; $k++) {
			FormulaCompiler::tick();
			$t = ($k + 0.5) * M_PI / $M;
			$s += exp($x * cos($t)) * cos($n * $t);
		}
		return $s / $M;
	}

	public static function besselk(float $n, float $x): float {
		// K_ν(x) = ∫ exp(−x cosh t) cosh(νt) dt holds for every real order; K_−ν = K_ν
		if (is_nan($n) || !($x > 0) || abs($n) > self::BESSEL_MAX_ORDER) { return NAN; }
		$n = abs($n);
		$h = 0.02;
		$s = 0.5 * exp(-$x);
		for ($k = 1; $k < 100000; $k++) {
			FormulaCompiler::tick();
			$t = $k * $h;
			$v = exp(-$x * cosh($t)) * cosh($n * $t);
			$s += $v;
			if ($v <= 1e-18 * $s && $x * cosh($t) > 40) { break; }
		}
		return $s * $h;
	}

	public static function bessely(float $n, float $x): float {
		if (is_nan($n) || !($x > 0) || abs($n) > self::BESSEL_MAX_ORDER) { return NAN; }
		$int = self::isInt($n);
		if ($int && $n < 0) { return (((int)$n) % 2 ? -1 : 1) * self::bessely(-$n, $x); }
		$a = self::quadSmooth(fn ($t) => sin($x * sin($t) - $n * $t), 0.0, M_PI) / M_PI;
		// cos(νπ) is ±1 for an integer order, anything in between for the others
		$sgn = $int ? (((int)$n) % 2 ? -1.0 : 1.0) : cos($n * M_PI);
		$tail = self::quadSmooth(fn ($t) => (exp($n * $t) + $sgn * exp(-$n * $t)) * exp(-$x * sinh($t)), 0.0, asinh(max(1, (800 + abs($n) * 20) / $x))) / M_PI;
		return $a - $tail;
	}

	public static function ellipk(float $k): float {
		if (!(abs($k) < 1)) { return abs($k) == 1 ? INF : NAN; }
		$a = 1.0;
		$b = sqrt(1 - $k * $k);
		for ($i = 0; $i < 60 && abs($a - $b) > 1e-16 * $a; $i++) { $t = ($a + $b) / 2; $b = sqrt($a * $b); $a = $t; }
		return M_PI / (2 * $a);
	}

	public static function ellipe(float $k): float {
		if (!(abs($k) <= 1)) { return NAN; }
		if (abs($k) == 1) { return 1.0; }
		$a = 1.0;
		$b = sqrt(1 - $k * $k);
		$sum = $k * $k / 2;
		$p = 0.5;
		for ($i = 0; $i < 60; $i++) {
			$c = ($a - $b) / 2;
			$t = ($a + $b) / 2;
			$b = sqrt($a * $b);
			$a = $t;
			$p *= 2;
			$sum += $p * $c * $c;
			if (abs($c) < 1e-17) { break; }
		}
		return M_PI / (2 * $a) * (1 - $sum);
	}

	private static function carlsonRF(float $x, float $y, float $z): float {
		for ($i = 0; $i < 100; $i++) {
			$l = sqrt($x * $y) + sqrt($y * $z) + sqrt($z * $x);
			$x = ($x + $l) / 4;
			$y = ($y + $l) / 4;
			$z = ($z + $l) / 4;
			$m = ($x + $y + $z) / 3;
			if (max(abs($x - $m), abs($y - $m), abs($z - $m)) < 1e-10 * $m) { break; }
		}
		$m = ($x + $y + $z) / 3;
		$X = 1 - $x / $m;
		$Y = 1 - $y / $m;
		$Z = -$X - $Y;
		$E2 = $X * $Y - $Z * $Z;
		$E3 = $X * $Y * $Z;
		return (1 - $E2 / 10 + $E3 / 14 + $E2 * $E2 / 24 - 3 * $E2 * $E3 / 44) / sqrt($m);
	}

	private static function carlsonRD(float $x, float $y, float $z): float {
		$sum = 0.0;
		$fac = 1.0;
		for ($i = 0; $i < 100; $i++) {
			$l = sqrt($x * $y) + sqrt($y * $z) + sqrt($z * $x);
			$sum += $fac / (sqrt($z) * ($z + $l));
			$fac /= 4;
			$x = ($x + $l) / 4;
			$y = ($y + $l) / 4;
			$z = ($z + $l) / 4;
			$m = ($x + $y + 3 * $z) / 5;
			if (max(abs($x - $m), abs($y - $m), abs($z - $m)) < 1e-10 * $m) { break; }
		}
		$m = ($x + $y + 3 * $z) / 5;
		$X = 1 - $x / $m;
		$Y = 1 - $y / $m;
		$Z = -($X + $Y) / 3;
		$ea = $X * $Y;
		$eb = $Z * $Z;
		$ec = $ea - $eb;
		$ed = $ea - 6 * $eb;
		$ee = $ed + $ec + $ec;
		return 3 * $sum + $fac * (1 + $ed * (-3 / 14 + 9 / 88 * $ed - 9 / 52 * $Z * $ee) + $Z * (1 / 6 * $ee + $Z * (-9 / 22 * $ec + $Z * 3 / 26 * $ea))) / ($m * sqrt($m));
	}

	public static function ellipf(float $phi, float $k): float {
		if (is_nan($phi) || !(abs($k) <= 1)) { return NAN; }
		$n = round($phi / M_PI);
		$r = $phi - $n * M_PI;
		$sr = sin($r);
		$cr = cos($r);
		// n = 0 is the usual case: 0 × K(±1) = 0 × ∞ must not turn it into NaN
		$whole = $n == 0 ? 0.0 : 2 * $n * self::ellipk($k);
		return $whole + $sr * self::carlsonRF($cr * $cr, 1 - $k * $k * $sr * $sr, 1.0);
	}

	public static function ellipeinc(float $phi, float $k): float {
		if (is_nan($phi) || !(abs($k) <= 1)) { return NAN; }
		$n = round($phi / M_PI);
		$r = $phi - $n * M_PI;
		$s = sin($r);
		$c = cos($r);
		$q = 1 - $k * $k * $s * $s;
		return ($n == 0 ? 0.0 : 2 * $n * self::ellipe($k)) + $s * self::carlsonRF($c * $c, $q, 1.0) - $k * $k * $s * $s * $s / 3 * self::carlsonRD($c * $c, $q, 1.0);
	}

	public static function polylog(float $s, float $z): float {
		if (is_nan($s) || !($z >= -1 && $z <= 1)) { return NAN; }
		if ($z == 0) { return 0.0; }
		if ($z == 1) { return $s > 1 ? MathLib::zeta($s) : NAN; }
		if ($z == -1) { return $s == 1 ? -M_LN2 : -(1 - 2 ** (1 - $s)) * MathLib::zeta($s); }
		if ($s == 1) { return -log(1 - $z); }
		if (abs($z) > 0.5 && $s == 2 && $z > 0) {
			$w = 1 - $z;
			return M_PI * M_PI / 6 - log($z) * log($w) - self::polylog(2.0, $w);
		}
		$sum = 0.0;
		$zk = 1.0;
		for ($k = 1; $k < 100000; $k++) {
			FormulaCompiler::tick();
			$zk *= $z;
			$add = $zk / ($k ** $s);
			$sum += $add;
			if (abs($add) < 1e-17 * abs($sum)) { break; }
		}
		return $sum;
	}

	private const XGK = [0.991455371120812639206854697526329, 0.949107912342758524526189684047851, 0.864864423359769072789712788640926, 0.741531185599394439863864773280788, 0.586087235467691130294144845693013, 0.405845151377397166906606412076961, 0.207784955007898467600689403773245, 0.0];
	private const WGK = [0.022935322010529224963732008058970, 0.063092092629978553290700663189204, 0.104790010322250183839876322541518, 0.140653259715525918745189590510238, 0.169004726639267902826583426598550, 0.190350578064785409913256402421014, 0.204432940075298892414161999234649, 0.209482141084727828012999174891714];
	private const WG = [0.129484966168869693270611432679082, 0.279705391489276667901467771423780, 0.381830050505118944950369775488975, 0.417959183673469387755102040816327];

	/** @return array{0:float,1:float} */
	private static function gk(callable $f, float $a, float $b): array {
		$c = ($a + $b) / 2;
		$h = ($b - $a) / 2;
		$fc = $f($c);
		$k = self::WGK[7] * $fc;
		$g = self::WG[3] * $fc;
		for ($j = 0; $j < 7; $j++) {
			$dx = $h * self::XGK[$j];
			$f1 = $f($c - $dx);
			$f2 = $f($c + $dx);
			$k += self::WGK[$j] * ($f1 + $f2);
			if ($j % 2 === 1) { $g += self::WG[intdiv($j - 1, 2)] * ($f1 + $f2); }
		}
		return [$k * $h, abs(($k - $g) * $h)];
	}

	/** For the Bessel functions above: a smooth, bounded integrand on a finite range. integral() uses integrate(). */
	private static function quadSmooth(callable $f, float $a, float $b): float {
		$tol = 1e-12;
		if ($a == $b) { return 0.0; }
		$whole = self::gk($f, $a, $b);
		if ($whole[1] <= $tol * max(1, abs($whole[0]))) { return $whole[0]; }
		$stack = [[$a, $b]];
		$total = 0.0;
		$n = 0;
		while ($stack && $n < 20000) {
			FormulaCompiler::tick();
			[$x0, $x1] = array_pop($stack);
			[$v, $e] = self::gk($f, $x0, $x1);
			$n++;
			if ($e <= max($tol * abs($v), 1e-15 * abs($x1 - $x0)) || abs($x1 - $x0) < 1e-12 * max(1, abs($x0))) {
				$total += $v;
			} else {
				$m = ($x0 + $x1) / 2;
				$stack[] = [$m, $x1];
				$stack[] = [$x0, $m];
			}
		}
		return $stack ? NAN : $total;
	}

	/*
	 * ---- integral(x, a, b, …) ----
	 * The range is cut into pieces. Away from its ends a piece is integrated in x; towards an end s, or towards
	 * infinity, in v with |x − s| = exp(∓v), where a power of the distance becomes an exponential: that covers
	 * every order of magnitude, so neither an unbounded end nor an unknown scale is missed. What lies past the last
	 * distance floating point can tell apart is added from the power law the integrand follows there (powerTail),
	 * or, when it oscillates for ever, from the sum of its half-waves (waveTail).
	 * The answer is a number only when the error estimate says it is right; otherwise NaN and one of two flags:
	 * diverged (it has no value) or imprecise (it could not be worked out well enough: it may or may not have one).
	 * The same algorithm as integrate() in formulabase.js; both engines must give the same answers.
	 */
	private static bool $diverged = false;
	private static bool $imprecise = false;

	public static function takeDiverged(): bool {
		$d = self::$diverged;
		self::$diverged = false;
		return $d;
	}

	public static function takeImprecise(): bool {
		$d = self::$imprecise;
		self::$imprecise = false;
		return $d;
	}

	private const INT_GOAL = 1e-10;         // relative error aimed at
	private const INT_ACCEPT = 2e-9;        // and the largest one shown as an answer
	private const INT_ROUND = 2e-14;        // the same two, relative to ∫|f| (rounding, when parts cancel)
	private const INT_ROUND_ACCEPT = 1e-13;
	private const INT_PANELS = 16000;
	private const LN16 = 2.772588722239781;
	private const LN4 = 1.3862943611198906;
	private const LN2 = 0.6931471805599453;
	/** @var list<float>|null weights that carry the four outermost nodes on to the edge of a panel (cubic through them) */
	private static ?array $edge = null;

	/**
	 * One panel: Gauss–Kronrod on [a, b] in the variable of the map [kind, s, dir]: kind 0 is x itself, kind ∓1 is
	 * v with x = s + dir·exp(kind·v). k value, e error, q the part of it that is |K − G|, s ∫|f|, top the largest
	 * |integrand|, high the largest |integrand|·exp(−v), bad how many of the 15 points gave no finite value and hole how
	 * many of those no value at all (NaN), wave whether the sign changes, from the panel this one is half of.
	 */
	private static function panel(callable $f, array $map, float $a, float $b, ?\stdClass $from = null): \stdClass {
		if (self::$edge === null) {
			self::$edge = [];
			for ($i = 0; $i < 4; $i++) {
				$p = 1.0;
				for ($j = 0; $j < 4; $j++) { if ($j !== $i) { $p = $p * (1 - self::XGK[$j]) / (self::XGK[$i] - self::XGK[$j]); } }
				self::$edge[] = $p;
			}
		}
		$c = ($a + $b) / 2;
		$h = ($b - $a) / 2;
		[$kind, $s0, $dir] = $map;
		$bad = $hole = 0;
		$top = $high = 0.0;
		$pos = $neg = false;
		$all = [];
		$at = static function (float $u, bool $edge = false) use ($f, $kind, $s0, $dir, $h, &$bad, &$hole, &$top, &$high, &$pos, &$neg, &$all): float {
			FormulaCompiler::tick();
			$x = $u;
			$w = 1.0;
			if ($kind) {
				$w = exp($kind * $u);
				$x = $s0 + $dir * $w;
				if ($s0 != 0) { $w = abs($x - $s0); } // the distance actually taken
			}
			$v = $f($x);
			// one undefined point (0/0) in an otherwise good place: take the value right beside it
			if (is_nan($v)) { $v = $kind ? $f($s0 + $dir * $w * (1 + 1e-9)) : $f($x + 1e-9 * $h); }
			$v *= $w;
			if ($edge) { return $v; }
			if (!is_finite($v)) {
				$bad++;
				if (is_nan($v)) { $hole++; }
				$v = 0.0;
			}
			$all[] = $v;
			$m = abs($v);
			$t = $kind > 0 ? fdiv($m, $w) : $m * $w;
			if ($m > $top) { $top = $m; }
			if ($t > $high) { $high = $t; }
			if ($v > 0) { $pos = true; } elseif ($v < 0) { $neg = true; }
			return $v;
		};
		$mid = $at($c);
		$k = self::WGK[7] * $mid;
		$g = self::WG[3] * $mid;
		$s = self::WGK[7] * abs($mid);
		for ($j = 0; $j < 7; $j++) {
			$dx = $h * self::XGK[$j];
			$f1 = $at($c - $dx);
			$f2 = $at($c + $dx);
			$k += self::WGK[$j] * ($f1 + $f2);
			$s += self::WGK[$j] * (abs($f1) + abs($f2));
			if ($j % 2 === 1) { $g += self::WG[intdiv($j - 1, 2)] * ($f1 + $f2); }
		}
		// the error as QUADPACK estimates it: |K − G| belongs to the 7-point rule, the 15-point one is far better once both are close
		$avg = $k / 2;
		$vary = self::WGK[7] * abs($mid - $avg);
		for ($j = 0; $j < 7; $j++) { $vary += self::WGK[$j] * (abs($all[2 * $j + 1] - $avg) + abs($all[2 * $j + 2] - $avg)); }
		// (true of a smooth integrand, where halving makes |K − G| collapse; where it does not, |K − G| is all there is to go by)
		$d = abs($k - $g);
		$rough = $from && $d * $h > 0.01 * $from->d;
		$e = $vary > 0 && !$rough ? min($d, $vary * (200 * $d / $vary) ** 1.5) : $d;
		$q = $e * $h;
		// no node lies in the outer 0.4 % at either side: a jump there shows only in the value at the edge
		for ($i = 1; $i < 3; $i++) {
			$near = 0.0;
			for ($j = 0; $j < 4; $j++) { $near += self::$edge[$j] * $all[2 * $j + $i]; }
			$miss = abs($at($i === 1 ? $a : $b, true) - $near);
			if ($miss > 1e-4 * $vary && $miss < INF) { $e += 0.0086 * $miss; }
		}
		$p = new \stdClass();
		$p->map = $map;
		$p->a = $a;
		$p->b = $b;
		$p->k = $k * $h;
		$p->e = $e * $h;
		$p->q = $q;
		$p->d = $d * $h;
		$p->rough = $rough;
		$p->s = $s * $h;
		$p->top = $top;
		$p->high = $high;
		$p->bad = $bad;
		$p->hole = $hole;
		$p->wave = $pos && $neg;
		$p->sign = $pos && !$neg ? 1 : ($neg && !$pos ? -1 : 0);
		$p->depth = $from ? $from->depth + 1 : 0;
		$p->from = $from;
		$p->turns = $p->seen = $p->done = false;
		return $p;
	}

	/**
	 * Whether halving n times has reduced the error by no more than a factor $by each: far less than at a jump (0.7),
	 * or than where the integrand is smooth (0.4: a jump, or a point where it slowly grows without bound).
	 */
	private static function slow(\stdClass $p, int $n, float $by = 0.7): bool {
		$q = $p;
		for ($i = 0; $i < $n; $i++) {
			$q = $q->from;
			if (!$q) { return false; }
		}
		return $p->q > $by ** $n * $q->q;
	}

	/** Panels from v0 outwards towards an end, until what comes is negligible (done) or cannot be evaluated (limit). */
	private static function march(callable $f, \stdClass $end, float $area, bool $eco): float {
		$map = $end->map;
		$v0 = $end->v0;
		$vMax = $end->vMax;
		$far = $map[0] > 0;
		$list = [];
		$core = $far ? ($eco ? 23 : 46) : $v0;
		$v = $v0;
		$quiet = 0;
		$state = 'limit';
		$sum = $area;
		while ($v < $vMax - 1e-9) {
			$w = $far ? ($v < 11.5 ? ($eco ? 0.5 : 0.1) : ($v < $core ? ($eco ? 1.0 : 0.35) : self::LN16)) : ($v < 46 ? ($eco ? 2.0 : 1.0) : self::LN16);
			if ($v + 1.5 * $w > $vMax) { $w = $vMax - $v; }
			$p = self::panel($f, $map, $v, $v + $w);
			if ($p->bad) {
				$end->stop = $p->hole ? 'hole' : 'overflow';
				break;
			}
			$list[] = $p;
			$sum += $p->s;
			$v += $w;
			$quiet = $p->s <= 1e-17 * $sum ? $quiet + 1 : 0;
			// (a feature on a scale not reached yet looks like nothing at all, so a stretch of zeros is followed further)
			if ($v >= $core && $quiet >= 3 && $sum > 0 && ($sum > $area || $v >= 46)) {
				$state = 'done';
				break;
			}
		}
		if ($list && $list[count($list) - 1]->s <= 1e-15 * $sum) {
			$state = 'done';
			// from something to nothing at all, 1e40 away or more: that is x² and the like passing 1e308, not the integrand ending
			$n = count($list);
			while ($n && $list[$n - 1]->s == 0) { $n--; }
			if ($n < count($list) && $n && $list[$n - 1]->b > 92 && $list[$n - 1]->s > 1e-15 * $sum) {
				$list = array_slice($list, 0, $n - 1);
				$v = $n > 1 ? $list[$n - 2]->b : $v0;
				$state = 'limit';
			}
		}
		// how far the integrand keeps changing sign while it still matters
		$span = 0.0;
		$sign = 0;
		foreach ($list as $p) {
			if ($p->wave || ($p->sign && $sign && $p->sign !== $sign)) {
				$p->turns = true;
				if ($p->s > 1e-11 * $sum) { $span += $p->b - $p->a; }
			}
			if ($p->sign) { $sign = $p->sign; }
		}
		$tail = count(array_filter(array_slice($list, -4), static fn ($p) => $p->turns));
		$end->list = $list;
		$end->vEnd = $v;
		$end->state = $state;
		$end->span = $span;
		$end->waves = $span >= 12 || ($state === 'limit' && $tail >= 2);
		return $sum - $area;
	}

	/** Growing ever faster, or steadily, right up to where floating point ends: no value. */
	private static function growing(array $list): bool {
		$l = array_slice($list, -6);
		if (count($l) < 6 || $l[0]->sign === 0) { return false; }
		foreach ($l as $p) { if ($p->sign !== $l[0]->sign) { return false; } }
		$at = static fn ($p) => $p->b - (1 - self::XGK[0]) / 2 * ($p->b - $p->a); // the outermost node, where the largest value is
		$was = 0.3;
		for ($i = 1; $i < 6; $i++) {
			$r = fdiv(log(fdiv($l[$i]->top, $l[$i - 1]->top)), $at($l[$i]) - $at($l[$i - 1]));
			if (!($r >= 0.98 * $was)) { return false; }
			$was = $r;
		}
		return true;
	}

	/**
	 * The part of an end past v: the integrand is g = q^r (c0 + c1 q + c2 q²), q = exp(−v), fitted there; its integral
	 * to v = ∞ is exact. Tried at several v, keeping the one that agrees best with the next one plus the panel between.
	 * Returns [v, k, e, s], or 'diverged' / 'imprecise' / 'undefined'.
	 */
	private static function powerTail(callable $f, \stdClass $end, float $area): array|string {
		$map = $end->map;
		$v0 = $end->v0;
		$vEnd = $end->vEnd;
		if (self::growing($end->list)) { return 'diverged'; }
		// cut short where the integrand could not be evaluated: it has no value there, or is too large a number
		if ($end->stop) { return $end->stop === 'hole' && $map[0] < 0 ? 'undefined' : 'imprecise'; }
		$fit = static function (float $v) use ($f, $map): ?array {
			// at the distances d, 2d, 4d, 8d (inwards), d being one floating point holds exactly
			$d = exp($map[0] * $v);
			if ($map[0] < 0) { $d = abs($map[1] + $map[2] * $d - $map[1]); }
			$v = $map[0] * log($d);
			$y = [];
			for ($i = 0; $i < 4; $i++) {
				$w = $d * 2.0 ** (-$map[0] * $i);
				$y[$i] = $f($map[1] + $map[2] * $w) * $w;
			}
			foreach ($y as $z) { if (!is_finite($z) || $z == 0 || ($z > 0) !== ($y[0] > 0)) { return null; } }
			$l = [];
			for ($i = 0; $i < 3; $i++) { $l[$i] = log($y[$i + 1] / $y[$i]) / self::LN2; }
			$r1 = 2 * $l[0] - $l[1];
			$r2 = 2 * $l[1] - $l[2];
			$r = (4 * $r1 - $r2) / 3;
			$z = [];
			for ($i = 0; $i < 3; $i++) { $z[$i] = $y[$i] * 2.0 ** (-$i * $r); }
			$c2 = ($z[2] - 3 * $z[1] + 2 * $z[0]) / 6;
			$c1 = $z[1] - $z[0] - 3 * $c2;
			$c0 = $z[0] - $c1 - $c2;
			return ['v' => $v, 'r' => $r, 'k' => $r > 0 ? $c0 / $r + $c1 / ($r + 1) + $c2 / ($r + 2) : NAN];
		};
		$open = $map[0] > 0 || $map[1] == 0; // floating point reaches as far as it can count, not only to the spacing around s
		$n = min($open ? 24 : 100, (int)floor(($vEnd - $v0) / self::LN4));
		$fits = [];
		for ($i = $n; $i >= 0; $i--) {
			$v = $vEnd - $i * self::LN4;
			if ($v - 3 * self::LN2 >= $v0 - 1e-9) { $fits[] = $fit($v); }
		}
		$good = array_values(array_filter($fits));
		if (count($good) < 3) { return 'imprecise'; }
		// the exponent: where two neighbouring fits agree best
		$best = null;
		for ($i = 0; $i + 1 < count($fits); $i++) {
			if ($fits[$i] && $fits[$i + 1]) {
				$d = abs($fits[$i]['r'] - $fits[$i + 1]['r']);
				if (!$best || $d < $best['d']) { $best = ['d' => $d, 'r' => $fits[$i]['r']]; }
			}
		}
		if (!$best) { return 'imprecise'; }
		if ($open) {
			$last = $good[count($good) - 1];
			$half = $fit((max($v0, 0) + $last['v']) / 2);
			if ($half && $last['v'] > 100 && abs($last['r']) > 1e-8 && abs($last['r'] - $half['r']) > 0.1 * abs($last['r'])) {
				// the exponent itself fades like m/v: the integrand is 1/(d·ln(d)^m), which has a value only for m > 1
				return $last['r'] < 0.05 && $last['r'] * $last['v'] <= 1.005 ? 'diverged' : 'imprecise';
			}
		}
		if ($best['r'] < -1e-4 && $best['d'] < 0.1 * abs($best['r'])) { return 'diverged'; }
		if ($best['r'] <= 1e-8) { return $best['d'] < 1e-6 ? 'diverged' : 'imprecise'; }
		$gap = [];
		for ($i = 0; $i + 1 < count($fits); $i++) {
			if (!$fits[$i] || !$fits[$i + 1]) {
				$gap[] = NAN;
				continue;
			}
			$p = self::panel($f, $map, $fits[$i]['v'], $fits[$i + 1]['v']);
			$gap[] = $p->bad ? NAN : abs($fits[$i]['k'] - $fits[$i + 1]['k'] - $p->k) + 1e-16 * abs($fits[$i]['k']);
		}
		// not before a place the integrand does not pass smoothly, such as a jump right beside the end (rounding of the distance apart)
		$from = -INF;
		foreach ($end->list as $p) {
			if ($p->e > max(1e-11 * $area, 2e-15 * abs($map[1]) / exp($map[0] * ($map[0] > 0 ? $p->a : $p->b)) * $p->s)) { $from = $p->b; }
		}
		$out = null;
		for ($i = 0; $i < count($gap) && !($out && $out['e'] <= 1e-12 * $area); $i++) { // the first good enough: further out there is only more rounding
			if (!is_finite($gap[$i]) || $fits[$i]['v'] < $from - 1e-9) { continue; }
			// the steps still to come add up like a geometric series
			$next = is_finite($gap[$i + 1] ?? NAN) ? $gap[$i + 1] : $gap[$i];
			$before = $i && is_finite($gap[$i - 1]) ? $gap[$i - 1] : $gap[$i];
			$rate = $gap[$i] <= 1e-12 * abs($fits[$i]['k']) ? 0.9 : min(0.9999, fdiv($gap[$i], $before));
			$e = max($gap[$i], $next) / (1 - $rate);
			if (!$out || $e < $out['e']) { $out = ['v' => $fits[$i]['v'], 'k' => $fits[$i]['k'], 'e' => $e, 's' => 0.0]; }
		}
		return $out ?? 'imprecise';
	}

	/**
	 * The part of an end where the integrand changes sign for ever: the half-waves between its zeros, summed as an
	 * alternating series (repeated means). [v, k, e, s] with v where the first zero is, or 'diverged' / 'imprecise'.
	 */
	private static function waveTail(callable $f, \stdClass $end): array|string {
		$map = $end->map;
		$list = $end->list;
		$far = $map[0] > 0;
		// t grows towards the end
		$F = static function (float $t) use ($f, $map, $far): float {
			FormulaCompiler::tick();
			return $far ? $f($map[1] + $map[2] * $t) : $f($map[1] + $map[2] / $t) / ($t * $t);
		};
		// the height of the waves (in t) along the way: no value unless it dies away, none trusted if it comes back
		$block = [];
		for ($i = 0; $i < count($list); $i += 5) {
			$m = 0.0;
			foreach (array_slice($list, $i, 5) as $p) { $m = max($m, $p->high); }
			$block[] = [$list[$i]->a, $m];
		}
		$first = null;
		foreach ($list as $p) {
			if ($p->turns) {
				$first = $p->a;
				break;
			}
		}
		if ($first === null) { return 'imprecise'; }
		$heights = [];
		foreach ($block as $x) { if ($x[0] >= $first) { $heights[] = $x[1]; } }
		if (count($heights) < 2) { return 'imprecise'; }
		$zero = static function (float $t, float $dt) use ($F): float {
			$a = $t;
			$fa = $F($a);
			for ($n = 0; $n < 4000; $n++) {
				$b = $a + $dt;
				$fb = $F($b);
				if (!is_finite($fb)) { return NAN; }
				if ($fa != 0 && $fb != 0 && ($fa > 0) !== ($fb > 0)) {
					for ($i = 0; $i < 80; $i++) {
						$m = ($a + $b) / 2;
						if ($m <= $a || $m >= $b) { break; }
						$fm = $F($m);
						if (($fm > 0) === ($fa > 0) && $fm != 0) { $a = $m; } else { $b = $m; }
					}
					return ($a + $b) / 2;
				}
				$a = $b;
				$fa = $fb;
			}
			return NAN;
		};
		$t0 = exp(max($end->v0, $first));
		$dt = $t0 * 0.02;
		$z0 = $gap = NAN;
		$found = false;
		for ($i = 0; $i < 14 && !$found; $i++) {
			$z0 = $zero($t0, $dt);
			if (is_nan($z0)) { return 'imprecise'; }
			$z1 = $zero($z0 + 0.05 * $dt, $dt);
			$z2 = $zero($z0 + 0.007 * $dt, $dt / 7);
			$gap = $z1 - $z0;
			if ($gap >= 4 * $dt && abs($z1 - $z2) <= 1e-6 * $gap) { $found = true; } else { $dt = min($dt / 5, $gap > 0 ? $gap / 6 : $dt / 5); }
		}
		if (!$found) { return 'imprecise'; }
		$N = 48;
		$part = $sums = [];
		$z = $z0;
		$sum = $area = $err = 0.0;
		for ($i = 0; $i < $N; $i++) {
			$nz = $zero($z + 0.05 * $gap, $gap / 6);
			if (is_nan($nz)) { return 'imprecise'; }
			$m = ($z + $nz) / 2;
			$p = self::gk($F, $z, $m);
			$q = self::gk($F, $m, $nz);
			$I = $p[0] + $q[0];
			if (!is_finite($I) || $I == 0 || ($i && ($I > 0) === ($part[$i - 1] > 0))) { return 'imprecise'; }
			$gap = $nz - $z;
			$z = $nz;
			$sum += $I;
			$area += abs($I);
			$err += $p[1] + $q[1];
			$part[] = $I;
			$sums[] = $sum;
		}
		$late = [];
		foreach ($block as $x) { if ($x[0] >= log($z)) { $late[] = $x[1]; } }
		$fall = abs($part[$N - 1] / $part[$N / 2 - 1]);
		$left = $late ? fdiv($late[count($late) - 1], $heights[0]) : 1.0;
		if ($fall > 0.98 && $left > 0.01) { return $far && $end->vEnd > 100 && $left >= 0.8 ? 'diverged' : 'imprecise'; }
		if ($late && max($late) > 1.5 * $heights[0]) { return 'imprecise'; }
		$mean = static function (int $to) use ($sums): float {
			$r = array_slice($sums, 8, $to - 8);
			for ($n = count($r) - 1; $n > 0; $n--) { for ($i = 0; $i < $n; $i++) { $r[$i] = ($r[$i + 1] + $r[$i]) / 2; } }
			return $r[0];
		};
		$k = $mean($N);
		return ['v' => log($z0), 'k' => $k, 'e' => max(abs($k - $mean($N - 3)), abs($k - $mean($N - 8))) + $err, 's' => $area];
	}

	/** Where |f| is largest in a panel that no amount of halving resolves, if f is unbounded there; null otherwise. */
	private static function singularPoint(callable $f, \stdClass $p): ?float {
		$X = static fn (float $u): float => $p->map[0] ? $p->map[1] + $p->map[2] * exp($p->map[0] * $u) : $u;
		$a = min($X($p->a), $X($p->b));
		$b = max($X($p->a), $X($p->b));
		$w0 = $b - $a;
		$a -= $w0;
		$b += $w0;
		$size = static function (float $x) use ($f): float {
			$v = abs($f($x));
			return is_nan($v) ? -1.0 : $v;
		};
		$s = ($a + $b) / 2;
		for ($i = 0; $i < 40; $i++) {
			$h = ($b - $a) / 32;
			$m = -2.0;
			for ($j = 0; $j <= 32; $j++) {
				FormulaCompiler::tick();
				$x = $a + $j * $h;
				$v = $size($x);
				if ($v > $m) {
					$m = $v;
					$s = $x;
				}
			}
			if ($m === INF || $h <= 1e-17 * abs($s) || $h == 0) { break; }
			$a = $s - $h;
			$b = $s + $h;
		}
		$wide = $w0 * 2.0 ** $p->depth;
		$base = min(abs($s) ?: $wide, $wide); // the scale of the panel this one came from
		foreach ([1, -1] as $d) {
			$was = null;
			$up = true;
			foreach ([1e-5, 1e-6, 1e-7, 1e-8, 1e-9] as $q) {
				$v = $size($s + $d * $q * $base);
				$up = $up && ($was === null ? $v >= 0 : $v > 1.01 * $was);
				$was = $v;
			}
			if ($up) { return $s; }
		}
		return null;
	}

	/**
	 * The integral over consecutive cuts: ['k' => value, 'area' => ∫|f|], or ['cut' => a point to cut at first],
	 * or 'diverged' / 'imprecise' / 'undefined' / 'retry'.
	 */
	private static function integrateCuts(callable $f, array $cuts, bool $eco, bool $waves): array|string {
		$list = $ends = [];
		$area = 0.0;
		$add = static function (\stdClass $p) use (&$list, &$area): void {
			$list[] = $p;
			$area += $p->s;
		};
		$end = static function (array $map, float $v0, float $vMax, ?float $edge): \stdClass {
			$o = new \stdClass();
			$o->map = $map;
			$o->v0 = $v0;
			$o->vMax = $vMax;
			$o->edge = $edge;
			$o->stop = null;
			return $o;
		};
		$plain = [0, 0.0, 1];
		for ($i = 0; $i + 1 < count($cuts); $i++) {
			$p = $cuts[$i];
			$q = $cuts[$i + 1];
			if ($p === -INF || $q === INF) {
				$s = $p === -INF ? $q : $p;
				$dir = $p === -INF ? -1 : 1;
				$D = max(1.0, abs($s));
				$ends[] = $end([1, $s, $dir], log($D), 700.0, null);
				if ($dir > 0) { $q = $s + $D; } else { $p = $s - $D; }
			}
			$L = $q - $p;
			$h = $L / 64;
			if ($eco) {
				$four = [];
				$s = $e = 0.0;
				$bad = false;
				for ($j = 0; $j < 4; $j++) {
					$x = self::panel($f, $plain, $p + $j * $L / 4, $j === 3 ? $q : $p + ($j + 1) * $L / 4);
					$four[] = $x;
					$s += $x->s;
					$e += $x->e;
					$bad = $bad || $x->bad;
				}
				if (!$bad && $e <= 1e-13 * $s && $s > 0) {
					foreach ($four as $x) { $add($x); }
					continue;
				}
			}
			// the panels must meet exactly, also where floating point is coarse
			$n = $eco ? 8 : 62;
			$from = $p + $h;
			$to = $q - $h;
			$x0 = $from;
			for ($j = 1; $j <= $n; $j++) {
				$x1 = $j === $n ? $to : $from + 62 * $h * $j / $n;
				$add(self::panel($f, $plain, $x0, $x1));
				$x0 = $x1;
			}
			foreach ([[$p, 1, $from], [$q, -1, $to]] as [$s, $dir, $m]) {
				$near = abs($s) * 1.4e-14;
				$d = abs($m - $s); // closer than near, the distance from s is mostly rounding
				if ($h <= 64 * $near) {
					$add(self::panel($f, $plain, min($s, $m), max($s, $m)));
				} else {
					$ends[] = $end([-1, $s, $dir], -log($d), $s == 0 ? 700.0 : -log($near), $m);
				}
			}
		}
		foreach ($list as $p) { if ($p->bad === 15) { return 'undefined'; } }
		$k0 = $e0 = 0.0;
		foreach ($ends as $o) { $area += self::march($f, $o, $area, $eco); }
		foreach ($ends as $o) {
			if ($o->edge !== null) {
				// nothing special at this end: one panel in x does better than the logarithmic ones, and they agree
				$p = self::panel($f, $plain, min($o->map[1], $o->edge), max($o->map[1], $o->edge));
				$k = $e = 0.0;
				foreach ($o->list as $x) {
					$k += $x->k;
					$e += $x->e;
				}
				// (on a short range far from 0 the logarithmic ones stop early and their distances are rounded: allow for both)
				$rest = $o->state === 'limit' && $o->list ? 2 * $o->list[count($o->list) - 1]->top : 0;
				$coarse = 4e-16 * abs($o->map[1]) / abs($o->edge - $o->map[1]);
				if (!$p->bad && !$o->stop && $p->e <= 2e-11 * $area && abs($p->k - $k) <= $e + $rest + (1e-12 + $coarse) * $area) {
					$list[] = $p;
					continue;
				}
			}
			$wavy = $o->waves || ($waves && $o->span >= 5);
			if ($o->state === 'done' && !$wavy) {
				foreach ($o->list as $p) { $list[] = $p; }
				continue;
			}
			$t = $wavy ? self::waveTail($f, $o) : self::powerTail($f, $o, $area);
			if ($t === 'imprecise') {
				// no sign changes, yet the mean height grows: whatever the details, the area does too
				$n = count($o->list);
				$one = $n > 40 && $o->vEnd > 100 && $o->list[$n - 1]->sign;
				for ($i = 0; $one && $i < $n; $i++) {
					$one = $o->list[$i]->sign === $o->list[$n - 1]->sign && ($i <= intdiv($n, 2) || $o->list[$i]->s > $o->list[$i - 1]->s);
				}
				if ($one) { return 'diverged'; }
			}
			if (is_string($t)) { return $t; }
			$k0 += $t['k'];
			$e0 += $t['e'];
			$area += $t['s'] ?: abs($t['k']);
			$at = $o->v0;
			foreach ($o->list as $p) {
				if ($p->b <= $t['v'] + 1e-9) {
					$list[] = $p;
					$at = $p->b;
				}
			}
			if ($t['v'] > $at + 1e-9) { $list[] = self::panel($f, $o->map, $at, $t['v']); }
		}
		$inside = static fn (?float $s): bool => $s !== null && $s > $cuts[0] && $s < $cuts[count($cuts) - 1] && !in_array($s, $cuts, true);
		$count = count($list);
		$was = INF;
		$stall = 0;
		while (true) {
			$k = $k0;
			$e = $e0;
			$bad = false;
			$area = abs($k0);
			foreach ($list as $p) {
				$k += $p->k;
				$e += $p->e;
				$area += $p->s;
				if ($p->bad) { $bad = true; }
			}
			$goal = max(self::INT_GOAL * abs($k), self::INT_ROUND * $area);
			$right = !$bad && $e <= max(self::INT_ACCEPT * abs($k), self::INT_ROUND_ACCEPT * $area);
			// a spike of both signs within one panel cancels in the sum without being resolved
			$spike = static fn (\stdClass $p): bool => $p->wave && $p->depth < 60 && $p->s > $goal && $p->top * ($p->b - $p->a) > 5 * $p->s;
			// good enough and no longer improving: what is left is the rounding in the integrand itself
			$stall = $e > 0.7 * $was ? $stall + 1 : 0;
			$was = $e;
			if ($right && ($e - $e0 <= $goal || $stall >= 3)) {
				$any = false;
				foreach ($list as $p) {
					if ($spike($p)) {
						$any = true;
						break;
					}
				}
				if (!$any) { return ['k' => $k, 'area' => $area]; }
			}
			// where halving gains nothing: is the integrand unbounded there?
			$worst = null;
			foreach ($list as $p) { if (!$p->seen && (!$worst || $p->q > $worst->q) && (self::slow($p, 8) || ($p->depth % 4 === 0 && self::slow($p, 8, 0.4)))) { $worst = $p; } }
			if ($worst) {
				$s = self::singularPoint($f, $worst);
				if ($inside($s)) { return ['cut' => $s]; }
				$worst->seen = true;
			}
			// halve the panels with the largest errors, as many as it takes for the rest to add up to little
			$errors = array_map(static fn ($p) => $p->e, $list);
			sort($errors);
			$share = $rest = 0.0;
			foreach ($errors as $x) {
				$rest += $x;
				if ($rest > $goal / 2) { break; }
				$share = $x;
			}
			$next = [];
			$split = 0;
			foreach ($list as $p) {
				if ($p->done || !($p->bad || $p->e > $share || $spike($p)) || (!$p->bad && $p->e <= 4e-15 * $p->s && !$spike($p))) {
					$next[] = $p;
					continue;
				}
				if ($p->bad === 15) { return $p->map[0] ? 'imprecise' : 'undefined'; }
				$m = ($p->a + $p->b) / 2;
				$last = !($m > $p->a && $m < $p->b);
				if ($p->depth === 30 || $last) {
					$s = self::singularPoint($f, $p);
					if ($inside($s)) { return ['cut' => $s]; }
					if ($p->bad) { return 'imprecise'; }
				}
				if ($p->depth >= 60 || $last) {
					$p->done = true;
					$next[] = $p;
					continue;
				}
				$l = self::panel($f, $p->map, $p->a, $m, $p);
				$r = self::panel($f, $p->map, $m, $p->b, $p);
				$split++;
				// Next to a point where the integrand is not smooth the two rules can agree by chance, and a half that is
				// wrong looks exact. So a half is believed only when halving no longer changed the sum by much; until
				// then what it did change, or a part of the error before, is the measure.
				if (!$p->bad && !$l->bad && !$r->bad) {
					$off = max(0.3 * abs($p->k - $l->k - $r->k), $p->rough ? 0.2 * $p->e : 0.0);
					if ($l->e + $r->e < 0.2 * $off) {
						$l->e = max($l->e, $off);
						$r->e = max($r->e, $off);
					}
				}
				$next[] = $l;
				$next[] = $r;
			}
			$count += 2 * $split;
			if ($split && $count <= self::INT_PANELS) {
				$list = $next;
				continue;
			}
			if ($right) { return ['k' => $k, 'area' => $area]; }
			if ($split && !$waves) { foreach ($ends as $o) { if ($o->span >= 5) { return 'retry'; } } }
			return 'imprecise';
		}
	}

	/**
	 * $eco: a cheaper look for an integrand that is itself slow (an integral inside an integral).
	 * $zero: the integrand may well be 0 everywhere. Without it, finding nothing but zeros is not an answer: exp(−(x−1e9)²)
	 * is 0 in floating point at every point tried.
	 */
	public static function integrate(callable $f, float $a, float $b, bool $eco = false, bool $zero = false): float {
		if (is_nan($a) || is_nan($b)) { return NAN; }
		if ($a == $b) { return 0.0; }
		if ($a > $b) { return -self::integrate($f, $b, $a, $eco, $zero); }
		$cuts = $a < 0 && $b > 0 ? [$a, 0.0, $b] : [$a, $b];
		$waves = false;
		for ($i = 0; $i < 12; $i++) {
			$r = self::integrateCuts($f, $cuts, $eco, $waves);
			if ($r === 'retry') {
				$waves = true;
				continue;
			}
			if ($r === 'diverged') {
				self::$diverged = true;
				return NAN;
			}
			if ($r === 'undefined') { return NAN; }
			if ($r === 'imprecise') { break; }
			if (isset($r['cut'])) {
				$cuts[] = $r['cut'];
				sort($cuts);
				continue;
			}
			if ($r['area'] == 0 && !$zero) { break; }
			return abs($r['k']) <= 4e-16 * $r['area'] ? 0.0 : $r['k']; // the parts cancel to the last digit
		}
		self::$imprecise = true;
		return NAN;
	}

	public static function derivative(callable $f, float $x, float $order = 1.0): float {
		$order = (int)$order;
		if (!in_array($order, [1, 2, 3, 4], true)) { return NAN; }
		$D = function ($h) use ($f, $x, $order) {
			if ($order === 1) { return ($f($x + $h) - $f($x - $h)) / (2 * $h); }
			if ($order === 2) { return ($f($x + $h) - 2 * $f($x) + $f($x - $h)) / ($h * $h); }
			if ($order === 3) { return ($f($x + 2 * $h) - 2 * $f($x + $h) + 2 * $f($x - $h) - $f($x - 2 * $h)) / (2 * $h * $h * $h); }
			return ($f($x + 2 * $h) - 4 * $f($x + $h) + 6 * $f($x) - 4 * $f($x - $h) + $f($x - 2 * $h)) / ($h * $h * $h * $h);
		};
		$h = ($order === 1 ? 1e-2 : ($order === 2 ? 5e-2 : 1e-1)) * max(1, abs($x));
		$T = [];
		for ($i = 0; $i < 6; $i++) {
			$T[$i] = [$D($h)];
			for ($j = 1; $j <= $i; $j++) { $T[$i][$j] = $T[$i][$j - 1] + ($T[$i][$j - 1] - $T[$i - 1][$j - 1]) / (4 ** $j - 1); }
			$h /= 2;
		}
		return $T[5][5];
	}

	/** Whether $x, where a search stopped, is a root: not a pole or a jump the search closed in on. */
	private static function isRoot(callable $f, float $x): bool {
		$r = abs($f($x));
		if ($r == 0) {
			return true;
		}
		foreach ([1e-3, 1e-6] as $k) {
			$d = $k * (abs($x) ?: 1.0);
			$low = $f($x - $d);
			$high = $f($x + $d);
			// Math.min() in the JS gives NaN, and so false, when either side cannot be evaluated
			if (!is_nan($low) && !is_nan($high) && $r <= 1e-6 * min(abs($low), abs($high))) {
				return true;
			}
		}
		return false;
	}

	public static function findRoot(callable $f, float $a, ?float $b = null): float {
		if ($b === null) {
			$x0 = $a;
			foreach ([$x0, $x0 * 1.1 + 0.1, $x0 - 1, $x0 + 1, 0.1, 1.0, -1.0, 10.0] as $s0) {
				$x1 = $s0;
				$x2 = $s0 + (abs($s0) > 1e-6 ? $s0 * 1e-3 : 1e-3);
				$f1 = $f($x1);
				if (!is_finite($f1)) { continue; }
				for ($i = 0; $i < 100; $i++) {
					$f2 = $f($x2);
					if (!is_finite($f2)) { $x2 = ($x1 + $x2) / 2; continue; }
					if ($f2 == 0 || abs($x2 - $x1) < 1e-15 * max(1, abs($x2))) {
						if (self::isRoot($f, $x2)) { return $x2; }
						break;
					}
					$d = $f2 - $f1;
					if ($d == 0) { break; }
					$x3 = $x2 - fdiv($f2 * ($x2 - $x1), $d);
					$x1 = $x2;
					$f1 = $f2;
					$x2 = $x3;
					if (!is_finite($x2)) { break; }
				}
			}
			return NAN;
		}
		$fa = $f($a);
		$fb = $f($b);
		if (!is_finite($fa) || !is_finite($fb)) { return NAN; }
		if ($fa == 0) { return $a; }
		if ($fb == 0) { return $b; }
		if (($fa > 0) === ($fb > 0)) { return NAN; }
		// a sign change at a pole or a jump is not a root: there the value never gets small
		$small = 1e-9 * max(abs($fa), abs($fb));
		$root = static fn (float $x): float => abs($f($x)) <= $small ? $x : NAN;
		for ($i = 0; $i < 300; $i++) {
			$m = $b - fdiv($fb * ($b - $a), $fb - $fa);
			if (!($m > min($a, $b) && $m < max($a, $b)) || $i % 4 === 3) { $m = ($a + $b) / 2; }
			$fm = $f($m);
			if ($fm == 0 || abs($b - $a) < 1e-15 * max(1, abs($m))) { return $root($m); }
			if (($fm > 0) === ($fa > 0)) { $a = $m; $fa = $fm; } else { $b = $m; $fb = $fm; }
		}
		return $root(($a + $b) / 2);
	}
}
