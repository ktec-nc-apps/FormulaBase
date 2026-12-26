/* FormulaBase — Nextcloud native SPA (buildless Vue 3).
 * Collections of reusable formulas; type numbers in and read the result live,
 * with a step-by-step calculation trace and a per-formula history log.
 * The math engine is a small recursive-descent parser + AST evaluator —
 * no eval / no new Function (App Store: no unsafe-eval). */
(function () {
  'use strict';
  // vue-private.js moved the runtime off window.Vue (see the note there).
  // Shadow the global for this whole IIFE — the precompiled render function
  // destructures `Vue` too, and window.Vue is intentionally not set.
  const Vue = window.__FormulaBaseVue || window.Vue;
  const { createApp } = Vue;

  const BASE = ((window.OC && OC.generateUrl) ? OC.generateUrl('/apps/formulabase') : '/apps/formulabase') + '/';
  // AI-Hub's own pages for a remembered conversation: read back, saved, summed up (the owner, 2026-10-06).
  const HUB = ((window.OC && OC.generateUrl) ? OC.generateUrl('/apps/ai_hub') : '/apps/ai_hub') + '/conversation';
  /** Where this tab keeps the token of a collection's conversation with the AI (sessionStorage). */
  const AI_CONV_KEY = 'formulabase.ai.conversation';
  // the assistant's tools that change something: after one of them the page reloads what it shows
  const AI_WRITE_TOOLS = ['add_templates', 'create_formulas', 'update_formulas', 'delete_formulas', 'create_collection', 'update_collection', 'delete_collection', 'restore_deleted'];
  let TOKEN = (window.OC && OC.requestToken) ? OC.requestToken : '';
  let rootProxy = null;
  // In-app language override map (fetched from /api/i18n/<lang>); null → follow Nextcloud's own locale.
  let i18nOverride = null;

  // Fold to lower case and hiragana → katakana, so emoji search matches however the
  // user types it (CLDR Japanese names use katakana: "ねこ" must find "ネコの顔").
  function kana(s) {
    return String(s).toLowerCase().replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  }
  function i18nSubst(s, vars) {
    return vars ? String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? vars[k] : m)) : s;
  }
  function T(text, vars) {
    if (i18nOverride) { return i18nSubst(i18nOverride[text] != null ? i18nOverride[text] : text, vars); }
    try { if (typeof window.t === 'function') { return i18nSubst(window.t('formulabase', text), vars); } } catch (e) { /* raw */ }
    return i18nSubst(text, vars);
  }

  // Re-read the freshest CSRF request token available (OC.requestToken is rotated by
  // Nextcloud; the <head data-requesttoken> attribute is the source of truth on load).
  function freshToken() {
    try { if (window.OC && OC.requestToken) return OC.requestToken; } catch (e) { /* */ }
    try { const h = document.getElementsByTagName('head')[0]; const t = h && h.getAttribute('data-requesttoken'); if (t) return t; } catch (e) { /* */ }
    try { if (window.oc_requesttoken) return window.oc_requesttoken; } catch (e) { /* */ }
    return TOKEN;
  }

  /** A request to AI-Hub's conversation pages: GET without a body, POST with one. */
  async function hub(path, body) {
    const res = await fetch(HUB + path, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', requesttoken: (window.OC && OC.requestToken) || TOKEN },
      body: body ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : null;
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
  }

  async function api(path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const doFetch = (tok) => fetch(BASE + 'api/' + path, {
      headers: { 'Content-Type': 'application/json', 'requesttoken': tok },
      credentials: 'same-origin',
      ...opts,
    });
    let res = await doFetch(TOKEN);
    // A stale CSRF token makes Nextcloud reject state-changing requests (412, sometimes 403).
    // Refresh the request token and retry once so records/saves don't fail silently.
    if (method !== 'GET' && (res.status === 412 || res.status === 403)) {
      const fresh = freshToken();
      if (fresh) TOKEN = fresh;
      res = await doFetch(TOKEN);
    }
    if (res.status === 401) { if (rootProxy) rootProxy.authenticated = false; throw new Error('unauthorized'); }
    const ct = res.headers.get('content-type') || '';
    const body = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw Object.assign(new Error((body && body.error) || res.statusText), { status: res.status });
    return body;
  }

  /* ---------- Safe expression engine (parser → AST → evaluator, no eval) ---------- */
  /* MATHLIB-BEGIN — number theory, combinatorics and special functions for the engine.
   * Integer functions work on exact integers (BigInt) and return an ordinary number: exact up to
   * 2^53, the nearest double beyond that (the same way a calculator shows a big factorial). A
   * non-integer where an integer is required gives NaN, which the app shows as "no result".
   * Kept in sync with lib/Service/FormulaCompiler.php (the PHP port used for exports).
   * Source of truth: /root/regibase-build/fb-mathlib.js — copied between the markers by the build. */
  const ML = (function () {
    const BIG_LIMIT = 1e15; // arguments beyond this are refused where the work would explode
    const isInt = (x) => typeof x === 'number' && Number.isFinite(x) && Number.isInteger(x);
    const B = (x) => BigInt(x);
    const N = (b) => Number(b);
    // The engine's clock. evalAST sets onTick to a function that throws when the
    // calculation's time is up; the long loops below call tick() once a turn, so one
    // primepi(1e11) or partitions(100000) stops the way a sum inside a sum does instead
    // of freezing the tab (REVIEW 2026-10-04 高1). The clock is read once per 1024 units
    // of work; a turn with a long inner loop passes that loop's length as `work`.
    let onTick = null; let ticks = 0; let nextCheck = 1024;
    const tick = (work) => { ticks += work || 1; if (ticks >= nextCheck) { nextCheck = ticks + 1024; if (onTick) onTick(); } };
    const babs = (b) => (b < 0n ? -b : b);
    function bgcd(a, b) { a = babs(a); b = babs(b); while (b) { const t = a % b; a = b; b = t; } return a; }
    function bpowmod(base, exp, m) {
      if (m === 1n) return 0n;
      let r = 1n; base %= m; if (base < 0n) base += m;
      while (exp > 0n) { if (exp & 1n) r = (r * base) % m; exp >>= 1n; base = (base * base) % m; }
      return r;
    }
    // Deterministic Miller–Rabin for n < 3.3e24 (the first 12 prime bases).
    const MR_BASES = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];
    function bIsPrime(n) {
      if (n < 2n) return false;
      for (const p of MR_BASES) { if (n === p) return true; if (n % p === 0n) return false; }
      let d = n - 1n; let s = 0;
      while ((d & 1n) === 0n) { d >>= 1n; s++; }
      outer: for (const a of MR_BASES) {
        let x = bpowmod(a, d, n);
        if (x === 1n || x === n - 1n) continue;
        for (let i = 1; i < s; i++) { x = (x * x) % n; if (x === n - 1n) continue outer; }
        return false;
      }
      return true;
    }
    function rho(n) {
      if ((n & 1n) === 0n) return 2n;
      for (let c = 1n; c < 200n; c++) {
        let x = 2n, y = 2n, d = 1n;
        const f = (v) => (v * v + c) % n;
        while (d === 1n) { tick(); x = f(x); y = f(f(y)); d = bgcd(x > y ? x - y : y - x, n); }
        if (d !== n) return d;
      }
      return n;
    }
    // Prime factorisation as a Map(prime BigInt -> exponent). n must be >= 1.
    function factor(n) {
      const out = new Map();
      const add = (p, k) => out.set(p, (out.get(p) || 0) + k);
      for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n]) {
        while (n % p === 0n) { add(p, 1); n /= p; }
      }
      const stack = n > 1n ? [n] : [];
      while (stack.length) {
        const m = stack.pop();
        if (m === 1n) continue;
        if (bIsPrime(m)) { add(m, 1); continue; }
        // small trial first (cheap), then Pollard's rho
        let found = 0n;
        for (let p = 53n; p * p <= m && p < 20000n; p += 2n) { if (m % p === 0n) { found = p; break; } }
        const d = found || rho(m);
        stack.push(d, m / d);
      }
      return out;
    }
    const posInt = (x) => isInt(x) && x >= 1 && Math.abs(x) <= 9.2e18;
    const nonNegInt = (x) => isInt(x) && x >= 0;

    function gcd() { const a = Array.from(arguments); if (!a.length || !a.every(isInt)) return NaN; return N(a.map(B).reduce(bgcd)); }
    function lcm() {
      const a = Array.from(arguments); if (!a.length || !a.every(isInt)) return NaN;
      return N(a.map(B).reduce((x, y) => (x === 0n || y === 0n ? 0n : babs(x * y) / bgcd(x, y))));
    }
    function bfact(n) { let r = 1n; for (let i = 2n; i <= n; i++) r *= i; return r; }
    function fact(n) { if (!nonNegInt(n)) return NaN; if (n > 170) return Infinity; return N(bfact(B(n))); }
    function bbinom(n, k) { if (k < 0n || k > n) return 0n; if (k > n - k) k = n - k; let r = 1n; for (let i = 1n; i <= k; i++) r = (r * (n - k + i)) / i; return r; }
    function binom(n, k) { if (!nonNegInt(n) || !isInt(k) || n > 100000) return NaN; return N(bbinom(B(n), B(k))); }
    function perm(n, k) { if (!nonNegInt(n) || !isInt(k) || n > 100000) return NaN; if (k < 0 || k > n) return 0; let r = 1n; for (let i = 0n; i < B(k); i++) r *= B(n) - i; return N(r); }
    function isprime(n) { if (!isInt(n)) return NaN; return n >= 2 && bIsPrime(B(n)) ? 1 : 0; }
    function nextprime(n) { if (!isInt(n) || n > BIG_LIMIT) return NaN; let m = n < 2 ? 2n : B(n) + 1n; while (!bIsPrime(m)) { tick(); m++; } return N(m); }
    function prevprime(n) { if (!isInt(n) || n <= 2 || n > BIG_LIMIT) return NaN; let m = B(n) - 1n; while (m >= 2n && !bIsPrime(m)) { tick(); m--; } return m >= 2n ? N(m) : NaN; }
    // π(x): Lucy_Hedgehog's O(x^(3/4)) sieve on two flat arrays, exact for x up to 1e11.
    function primepi(x) {
      if (typeof x !== 'number' || !Number.isFinite(x)) return NaN;
      x = Math.floor(x); if (x < 2) return 0; if (x > 1e11) return NaN;
      const r = Math.floor(Math.sqrt(x));
      const small = new Float64Array(r + 2); const large = new Float64Array(r + 2);
      for (let v = 1; v <= r; v++) { small[v] = v - 1; large[v] = Math.floor(x / v) - 1; }
      for (let p = 2; p <= r; p++) {
        if (small[p] === small[p - 1]) continue;
        const sp = small[p - 1]; const p2 = p * p;
        const lim = Math.min(r, Math.floor(x / p2)); tick(lim + 1);
        for (let i = 1; i <= lim; i++) {
          const d = i * p;
          large[i] -= (d <= r ? large[d] : small[Math.floor(x / d)]) - sp;
        }
        for (let v = r; v >= p2; v--) small[v] -= small[Math.floor(v / p)] - sp;
      }
      return large[1];
    }
    function nthprime(n) {
      if (!posInt(n) || n > 2e6) return NaN;
      if (n < 6) return [2, 3, 5, 7, 11][n - 1];
      const lim = Math.ceil(n * (Math.log(n) + Math.log(Math.log(n)))) + 10;
      const sieve = new Uint8Array(lim + 1); let c = 0;
      for (let i = 2; i <= lim; i++) {
        if (!sieve[i]) { c++; if (c === n) return i; tick(Math.floor(lim / i) + 1); for (let j = i * i; j <= lim; j += i) sieve[j] = 1; }
      }
      return NaN;
    }
    function withFactors(n, fn) { if (!posInt(n)) return NaN; return fn(factor(B(n)), B(n)); }
    const phi = (n) => withFactors(n, (f, m) => { let r = m; for (const p of f.keys()) r = (r / p) * (p - 1n); return N(r); });
    function sigma(n, k) {
      if (k === undefined) k = 1; if (!nonNegInt(k)) return NaN;
      // sigma(2, 1e10) asked for a number with ten billion digits (REVIEW P1).
      if (k > 1000) return NaN;
      return withFactors(n, (f) => {
        let r = 1n; const K = B(k);
        for (const [p, e] of f) { if (K === 0n) { r *= B(e + 1); continue; } const pk = p ** K; r *= (pk ** B(e + 1) - 1n) / (pk - 1n); }
        return N(r);
      });
    }
    const tau = (n) => sigma(n, 0);
    const mu = (n) => withFactors(n, (f) => { for (const e of f.values()) if (e > 1) return 0; return f.size % 2 ? -1 : 1; });
    const omega = (n) => withFactors(n, (f) => f.size);
    const bigomega = (n) => withFactors(n, (f) => { let s = 0; for (const e of f.values()) s += e; return s; });
    const rad = (n) => withFactors(n, (f) => { let r = 1n; for (const p of f.keys()) r *= p; return N(r); });
    const lpf = (n) => withFactors(n, (f) => (f.size ? N([...f.keys()].reduce((a, b) => (a < b ? a : b))) : NaN));
    const gpf = (n) => withFactors(n, (f) => (f.size ? N([...f.keys()].reduce((a, b) => (a > b ? a : b))) : NaN));
    // Carmichael's λ(n): the exponent of the multiplicative group mod n.
    const carmichael = (n) => withFactors(n, (f) => {
      let r = 1n;
      for (const [p, e] of f) {
        let l = (p - 1n) * p ** B(e - 1);
        if (p === 2n && e >= 3) l /= 2n;
        r = (r / bgcd(r, l)) * l;
      }
      return N(r);
    });
    function powmod(a, b, m) {
      if (!isInt(a) || !isInt(b) || !posInt(m)) return NaN;
      if (b < 0) { const inv = modinv(a, m); return isNaN(inv) ? NaN : powmod(inv, -b, m); }
      return N(bpowmod(B(a), B(b), B(m)));
    }
    function egcd(a, b) { let [or, r] = [a, b]; let [os, s] = [1n, 0n]; while (r) { const q = or / r; [or, r] = [r, or - q * r]; [os, s] = [s, os - q * s]; } return [or, os]; }
    function modinv(a, m) {
      if (!isInt(a) || !posInt(m)) return NaN;
      const M = B(m); let A = B(a) % M; if (A < 0n) A += M;
      const [g, x] = egcd(A, M); if (g !== 1n) return NaN;
      return N(((x % M) + M) % M);
    }
    // x ≡ a1 (mod m1), x ≡ a2 (mod m2), …: the least non-negative solution (moduli need not be coprime).
    function crt() {
      const v = Array.from(arguments);
      if (v.length < 2 || v.length % 2) return NaN;
      let A = null, L = null;
      for (let i = 0; i < v.length; i += 2) {
        if (!isInt(v[i]) || !posInt(v[i + 1])) return NaN;
        const a = B(v[i]), m = B(v[i + 1]);
        if (A === null) { A = ((a % m) + m) % m; L = m; continue; }
        const g = bgcd(L, m); if ((a - A) % g !== 0n) return NaN;
        const l = (L / g) * m;
        const [, p] = egcd(L / g, m / g);
        let x = A + (((a - A) / g) * p % (m / g)) * L;
        A = ((x % l) + l) % l; L = l;
      }
      return N(A);
    }
    // Fast doubling: (F(n), F(n+1)).
    function fibPair(n) { if (n === 0n) return [0n, 1n]; const [a, b] = fibPair(n >> 1n); const c = a * (2n * b - a); const d = a * a + b * b; return (n & 1n) ? [d, c + d] : [c, d]; }
    function fib(n) { if (!isInt(n) || Math.abs(n) > 1e5) return NaN; const k = B(Math.abs(n)); const f = fibPair(k)[0]; return N(n < 0 && (Math.abs(n) % 2 === 0) ? -f : f); }
    function lucas(n) { if (!nonNegInt(n) || n > 1e5) return NaN; const [a, b] = fibPair(B(n)); return N(2n * b - a); }
    function catalan(n) { if (!nonNegInt(n) || n > 50000) return NaN; return N(bbinom(2n * B(n), B(n)) / (B(n) + 1n)); }
    function bell(n) {
      if (!nonNegInt(n) || n > 1000) return NaN;
      let row = [1n];
      for (let i = 0; i < n; i++) { tick(i + 1); const next = [row[row.length - 1]]; for (const v of row) next.push(next[next.length - 1] + v); row = next; }
      return N(row[0]);
    }
    // p(n) by Euler's pentagonal-number recurrence.
    // From n = 79446 on, p(n) rounds to Infinity as a double (p(n) ≥ 2^1024 − 2^970): the
    // recurrence need not run for 15 s to say so (REVIEW 2026-10-04 高1).
    const PARTITIONS_INF = 79446;
    function partitions(n) {
      if (!nonNegInt(n) || n > 100000) return NaN;
      if (n >= PARTITIONS_INF) return Infinity;
      const p = [1n];
      for (let m = 1; m <= n; m++) {
        tick();
        let s = 0n;
        for (let k = 1; ; k++) {
          const g1 = (k * (3 * k - 1)) / 2; if (g1 > m) break;
          const sign = k % 2 ? 1n : -1n;
          s += sign * p[m - g1];
          const g2 = (k * (3 * k + 1)) / 2; if (g2 <= m) s += sign * p[m - g2];
        }
        p.push(s);
      }
      return N(p[n]);
    }
    function stirling2(n, k) {
      if (!nonNegInt(n) || !nonNegInt(k) || n > 2000) return NaN;
      if (k > n) return 0; if (n === 0) return k === 0 ? 1 : 0;
      let s = 0n;
      for (let j = 0; j <= k; j++) { const t = bbinom(B(k), B(j)) * B(j) ** B(n); s += ((k - j) % 2 ? -t : t); }
      return N(s / bfact(B(k)));
    }
    // Unsigned Stirling numbers of the first kind (permutations of n with k cycles).
    function stirling1(n, k) {
      if (!nonNegInt(n) || !nonNegInt(k) || n > 2000) return NaN;
      let row = [1n];
      for (let i = 0; i < n; i++) { tick(i + 1); const next = new Array(i + 2).fill(0n); for (let j = 0; j <= i; j++) { next[j + 1] += row[j]; next[j] += B(i) * row[j]; } row = next; }
      // Signed, as in mathematics: s(n, k) = (-1)^(n-k) × (number of permutations with k cycles).
      if (k > n) return 0;
      const c = N(row[k]);
      return (n - k) % 2 ? -c : c;
    }
    function derange(n) { if (!nonNegInt(n) || n > 5000) return NaN; let a = 1n, b = 0n; if (n === 0) return 1; for (let i = 2n; i <= B(n); i++) { tick(); const c = (i - 1n) * (a + b); a = b; b = c; } return N(b); }
    function digitsum(n, base) {
      if (base === undefined) base = 10; if (!isInt(n) || !isInt(base) || base < 2) return NaN;
      let m = babs(B(n)); const b = B(base); let s = 0n; while (m) { s += m % b; m /= b; } return N(s);
    }
    function digitalroot(n) { if (!nonNegInt(n)) return NaN; return n === 0 ? 0 : 1 + ((n - 1) % 9); }
    function numdigits(n, base) {
      if (base === undefined) base = 10; if (!isInt(n) || !isInt(base) || base < 2) return NaN;
      let m = babs(B(n)); if (m === 0n) return 1; let c = 0; const b = B(base); while (m) { m /= b; c++; } return c;
    }
    function reversenum(n) { if (!nonNegInt(n)) return NaN; return N(B(String(B(n)).split('').reverse().join(''))); }
    function collatz(n) { if (!posInt(n)) return NaN; let m = B(n), c = 0; while (m !== 1n && c < 1e6) { tick(); m = (m & 1n) ? 3n * m + 1n : m >> 1n; c++; } return c; }
    function jacobi(a, n) {
      if (!isInt(a) || !posInt(n) || n % 2 === 0) return NaN;
      let A = B(a), M = B(n); A %= M; if (A < 0n) A += M; let t = 1;
      while (A !== 0n) {
        while ((A & 1n) === 0n) { A >>= 1n; const r = M % 8n; if (r === 3n || r === 5n) t = -t; }
        [A, M] = [M, A]; if (A % 4n === 3n && M % 4n === 3n) t = -t; A %= M;
      }
      return M === 1n ? t : 0;
    }
    function legendre(a, p) { if (!isInt(p) || p < 3 || !bIsPrime(B(p))) return NaN; return jacobi(a, p); }
    // Multiplicative order of a mod n (NaN when gcd(a, n) > 1).
    function ord(a, n) {
      if (!isInt(a) || !posInt(n)) return NaN;
      if (n === 1) return 1; // everything is 1 modulo 1, so the first power is
      const A = ((B(a) % B(n)) + B(n)) % B(n); const M = B(n);
      if (bgcd(A, M) !== 1n) return NaN;
      let r = B(carmichael(n));
      for (const p of factor(r).keys()) { while (r % p === 0n && bpowmod(A, r / p, M) === 1n) r /= p; }
      return N(r);
    }
    // The least primitive root mod n (n = 2, 4, p^k or 2p^k); NaN when there is none.
    function primroot(n) {
      if (!posInt(n) || n > 1e12) return NaN;
      if (n <= 4) return n === 1 ? 0 : n - 1;
      const lam = carmichael(n); if (lam !== phi(n)) return NaN;
      const M = B(n), L = B(lam); const ps = [...factor(L).keys()];
      for (let g = 2n; g < M; g++) {
        tick();
        if (bgcd(g, M) !== 1n) continue;
        if (ps.every((p) => bpowmod(g, L / p, M) !== 1n)) return N(g);
      }
      return NaN;
    }
    function isqrt(n) { if (!nonNegInt(n)) return NaN; const m = B(n); if (m < 2n) return n; let x = B(Math.floor(Math.sqrt(n))); for (let i = 0; i < 4; i++) x = (x + m / x) / 2n; while (x * x > m) x--; while ((x + 1n) * (x + 1n) <= m) x++; return N(x); }
    function issquare(n) { if (!isInt(n)) return NaN; if (n < 0) return 0; const r = B(isqrt(n)); return r * r === B(n) ? 1 : 0; }
    function isperfect(n) { if (!posInt(n)) return NaN; return sigma(n, 1) === 2 * n ? 1 : 0; }

    // ---- continuous special functions ----
    const LG = 7; const LC = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
    function gamma(x) {
      if (typeof x !== 'number' || Number.isNaN(x)) return NaN;
      if (isInt(x) && x <= 0) return NaN;
      if (isInt(x) && x <= 171) return fact(x - 1);
      if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gamma(1 - x));
      x -= 1; let a = LC[0]; const t = x + LG + 0.5;
      for (let i = 1; i < LG + 2; i++) a += LC[i] / (x + i);
      // t^(x + ½) alone passes 1e308 from x ≈ 142 on, Γ(x) only at 171.6: take the power in two halves there
      if (x > 140) { const p = Math.pow(t, (x + 0.5) / 2); return Math.sqrt(2 * Math.PI) * p * Math.exp(-t) * a * p; }
      return Math.sqrt(2 * Math.PI) * Math.pow(t, x + 0.5) * Math.exp(-t) * a;
    }
    // ---- log-gamma and the pieces every distribution below is built from ----
    // The same algorithms as lib/Service/Special.php and MathLib.php; both engines must give the same numbers.
    const LN_SQRT_2PI = 0.9189385332046728; // ln √(2π)
    const LN_2PI = 1.8378770664093453;
    // ln Γ(2 + z) = z · Σ LG2[j] z^j  (|z| ≤ 0.5): LG2[0] = 1 − γ, LG2[j] = (−1)^(j+1) (ζ(j+1) − 1)/(j+1)
    const LG2 = [0.42278433509846713, 0.3224670334241132, -0.0673523010531981, 0.020580808427784546, -0.007385551028673986, 0.0028905103307415234,
      -0.001192753911703261, 0.0005096695247430425, -0.00022315475845357939, 9.945751278180853e-05, -4.492623673813314e-05, 2.050721277567069e-05,
      -9.439488275268397e-06, 4.374866789907488e-06, -2.039215753801366e-06, 9.55141213040742e-07, -4.492469198764566e-07, 2.1207184805554665e-07,
      -1.0043224823968099e-07, 4.7698101693639804e-08, -2.2711094608943164e-08, 1.0838659214896955e-08, -5.183475041970047e-09, 2.4836745438024785e-09,
      -1.1921401405860912e-09, 5.731367241678862e-10, -2.7595228851242334e-10, 1.330476437424449e-10, -6.4229645638381e-11, 3.1044247747322276e-11];
    function lg2p(z) { let s = 0; for (let j = LG2.length - 1; j >= 0; j--) s = s * z + LG2[j]; return s * z; }
    // ln Γ(1 + a) for −0.5 ≤ a ≤ 1, without forming 1 + a
    function lgamma1p(a) { return a <= 0.5 ? lg2p(a) - Math.log1p(a) : lg2p(a - 1); }
    // ln Γ(x) − ((x − ½) ln x − x + ln √(2π)) for x ≥ 10: the Stirling series (the error is below 1e-19)
    function lgcorBig(x) {
      const t = 1 / (x * x);
      return (0.08333333333333333 + t * (-0.002777777777777778 + t * (0.0007936507936507937 + t * (-0.0005952380952380953 + t * (0.0008417508417508417
        + t * (-0.0019175269175269176 + t * (0.00641025641025641 + t * (-0.029550653594771242 + t * 0.17964437236883057)))))))) / x;
    }
    // |sin(πx)| with the argument reduced exactly first
    function sinpiAbs(x) { let r = Math.abs(x) % 2; if (r > 1) r -= 1; if (r > 0.5) r = 1 - r; return Math.sin(Math.PI * r); }
    function lgamma(x) {
      // log|Γ(x)|: defined for every x but the poles 0, −1, −2, …
      if (typeof x !== 'number' || Number.isNaN(x) || (x <= 0 && Math.floor(x) === x)) return NaN;
      if (x === Infinity) return Infinity;
      if (x < 0.5) {
        if (x > 0) return lgamma1p(x) - Math.log(x);
        return Math.log(Math.PI / sinpiAbs(x)) - lgamma(1 - x);
      }
      if (x < 1.5) return lgamma1p(x - 1);
      if (x < 2.5) return lg2p(x - 2);
      if (x < 10) { let p = 1; while (x >= 2.5) { x -= 1; p *= x; } return Math.log(p) + lg2p(x - 2); }
      return (x - 0.5) * Math.log(x) - x + LN_SQRT_2PI + lgcorBig(x);
    }
    // the remainder of Stirling's formula, ln Γ(x) − (x − ½) ln x + x − ln √(2π) (Loader's stirlerr), x > 0
    function lgcor(x) { return x >= 10 ? lgcorBig(x) : lgamma(x) - (x - 0.5) * Math.log(x) + x - LN_SQRT_2PI; }
    // ln B(a, b), a, b > 0, without the cancellation of three log-gammas when one is large
    function lbeta(a, b) {
      const p = Math.min(a, b), q = Math.max(a, b), r = 1 / (1 + q / p);   // p/(p + q) without overflow
      if (p >= 10) return -0.5 * Math.log(q) + LN_SQRT_2PI + lgcorBig(p) + lgcorBig(q) - lgcorBig(p + q) + (p - 0.5) * Math.log(r) + q * Math.log1p(-r);
      if (q >= 10) return lgamma(p) + lgcorBig(q) - lgcorBig(p + q) + p - p * (Math.log(q) + Math.log1p(p / q)) + (q - 0.5) * Math.log1p(-r);
      return lgamma(p) + lgamma(q) - lgamma(p + q);
    }
    function betafn(a, b) { return a > 0 && b > 0 ? Math.exp(lbeta(a, b)) : Math.exp(lgamma(a) + lgamma(b) - lgamma(a + b)); }
    // x ln(x/M) + M − x, without cancellation when x ≈ M (Loader 2000)
    function bd0(x, M) {
      if (x === 0) return M;
      const hs = 0.5 * x + 0.5 * M;   // (x + M)/2 without overflow
      if (Math.abs(x - M) < 0.2 * hs) {
        let v = (0.5 * x - 0.5 * M) / hs, s = (x - M) * v, ej = x * v * 2;
        v *= v;
        for (let j = 1; j < 1000; j++) { ej *= v; const s1 = s + ej / (2 * j + 1); if (s1 === s) return s1; s = s1; }
        return s;
      }
      const r = x / M;
      return x * (r > 0 && r < Infinity ? Math.log(r) : Math.log(x) - Math.log(M)) + M - x;
    }
    // a·b − p exactly, p being the rounded product a·b (Dekker); 0 where the parts would overflow
    function prodErr(a, b, p) {
      if (!(Math.abs(p) < 1e290 && Math.abs(p) > 1e-290 && Math.abs(a) < 1e290 && Math.abs(b) < 1e290)) return 0;
      let t = 134217729 * a; const ah = t - (t - a), al = a - ah;
      t = 134217729 * b; const bh = t - (t - b), bl = b - bh;
      return ((ah * bh - p) + ah * bl + al * bh) + al * bl;
    }
    // the change of bd0(x, M) when M moves by e (first order)
    function roundFix(e, x, M) { return e === 0 ? 0 : e * (1 - x / M); }
    // ln( Γ(n+1)/(Γ(x+1)Γ(y+1)) p^x q^y ), n = x + y, x, y ≥ 0 (real): Loader's saddle-point form.
    // q is 1 − p; the smaller of the two is taken as exact and the rounding of the other is allowed for.
    function lbinomRaw(x, y, p, q) {
      if (p === 0) return x === 0 ? 0 : -Infinity;
      if (q === 0) return y === 0 ? 0 : -Infinity;
      const n = x + y;
      if (x === 0) return n === 0 ? 0 : n * (p < 0.5 ? Math.log1p(-p) : Math.log(q));
      if (y === 0) return n * (q < 0.5 ? Math.log1p(-q) : Math.log(p));
      const np = n * p, nq = n * q;
      // the rounding of n·p and n·q, taken back to first order (Dekker's exact product)
      const lc = lgcor(n) - lgcor(x) - lgcor(y) - bd0(x, np) - bd0(y, nq) - roundFix(prodErr(n, p, np), x, np) - roundFix(prodErr(n, q, nq), y, nq);
      const corr = p <= q ? (p - (1 - q)) * (x - y * p / q) : (q - (1 - p)) * (y - x * q / p);
      return lc + corr - 0.5 * (LN_2PI + Math.log(x) + Math.log(y / n));
    }
    // ln( λ^x e^−λ / Γ(x+1) ), x ≥ 0 (real)
    function lpoisRaw(x, lam) {
      if (lam === 0) return x === 0 ? 0 : -Infinity;
      if (!Number.isFinite(lam)) return -Infinity;
      if (x === 0) return -lam;
      return -lgcor(x) - bd0(x, lam) - 0.5 * (LN_2PI + Math.log(x));
    }
    // erf/erfc to double precision: Taylor series near 0, the continued fraction from 1 on.
    function erfc(x) {
      if (typeof x !== 'number' || Number.isNaN(x)) return NaN;
      if (x < 0) return 2 - erfc(-x);
      if (x < 1) return 1 - erf(x);
      // continued fraction erfc(x) = exp(-x²)/√π · 1/(x + 1/2/(x + 1/(x + 3/2/(x + …))))
      let f = 0; for (let n = x < 2.5 ? 200 : 60; n >= 1; n--) f = (n / 2) / (x + f);
      return Math.exp(-x * x) / Math.sqrt(Math.PI) / (x + f);
    }
    function erf(x) {
      if (typeof x !== 'number' || Number.isNaN(x)) return NaN;
      if (Math.abs(x) >= 2.5) return x > 0 ? 1 - erfc(x) : erfc(-x) - 1;
      let sum = x, term = x; const x2 = x * x;
      for (let n = 1; n < 200; n++) { term *= -x2 / n; const add = term / (2 * n + 1); sum += add; if (Math.abs(add) < 1e-17 * Math.abs(sum)) break; }
      return (2 / Math.sqrt(Math.PI)) * sum;
    }
    function normcdf(x, m, s) { if (m === undefined) m = 0; if (s === undefined) s = 1; if (!(s > 0)) return NaN; return 0.5 * erfc(-(x - m) / (s * Math.SQRT2)); }
    function normpdf(x, m, s) { if (m === undefined) m = 0; if (s === undefined) s = 1; if (!(s > 0)) return NaN; const z = (x - m) / s; return Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI)); }
    // Acklam's rational approximation, then Halley steps. Between ¼ and ¾ the residual is
    // ½·erf(x/√2) − (p − ½) (both exact to the last digit near ½); in the tails it is the tail itself,
    // ½·erfc(|x|/√2) − min(p, 1 − p), so 1 − 1e-12 keeps its digits.
    function norminv(p, m, s) {
      if (m === undefined) m = 0; if (s === undefined) s = 1;
      if (!(p > 0 && p < 1) || !(s > 0)) return NaN;
      let x, q, r;
      if (p >= 0.25 && p <= 0.75) {
        q = p - 0.5; r = q * q;
        x = (((((-3.969683028665376e1 * r + 2.209460984245205e2) * r - 2.759285104469687e2) * r + 1.383577518672690e2) * r - 3.066479806614716e1) * r + 2.506628277459239) * q / (((((-5.447609879822406e1 * r + 1.615858368580409e2) * r - 1.556989798598866e2) * r + 6.680131188771972e1) * r - 1.328068155288572e1) * r + 1);
        for (let i = 0; i < 2 && x !== 0; i++) {
          const e = 0.5 * erf(x / Math.SQRT2) - q;
          if (e === 0) break;
          const u = e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
          x -= u / (1 + x * u / 2);
        }
        return m + s * x;
      }
      const pp = p < 0.5 ? p : 1 - p;
      if (pp < 0.02425) {
        q = Math.sqrt(-2 * Math.log(pp));
        x = (((((-7.784894002430293e-3 * q - 3.223964580411365e-1) * q - 2.400758277161838) * q - 2.549732539343734) * q + 4.374664141464968) * q + 2.938163982698783) / ((((7.784695709041462e-3 * q + 3.224671290700398e-1) * q + 2.445134137142996) * q + 3.754408661907416) * q + 1);
      } else {
        q = pp - 0.5; r = q * q;
        x = (((((-3.969683028665376e1 * r + 2.209460984245205e2) * r - 2.759285104469687e2) * r + 1.383577518672690e2) * r - 3.066479806614716e1) * r + 2.506628277459239) * q / (((((-5.447609879822406e1 * r + 1.615858368580409e2) * r - 1.556989798598866e2) * r + 6.680131188771972e1) * r - 1.328068155288572e1) * r + 1);
      }
      for (let i = 0; i < 2; i++) {
        const e = 0.5 * erfc(-x / Math.SQRT2) - pp;
        if (e === 0) break;
        const u = (e / pp) * Math.exp(Math.log(pp) + LN_SQRT_2PI + x * x / 2);
        x -= u / (1 + x * u / 2);
      }
      return p < 0.5 ? m + s * x : m - s * x;
    }
    // Riemann ζ(s) for real s > 0, s ≠ 1 (Borwein's algorithm on the alternating η series);
    // for s < 0 by the functional equation.
    function zeta(s) {
      if (typeof s !== 'number' || Number.isNaN(s) || s === 1) return NaN;
      if (s < 0) { if (isInt(s) && s % 2 === 0) return 0; return Math.pow(2, s) * Math.pow(Math.PI, s - 1) * Math.sin(Math.PI * s / 2) * gamma(1 - s) * zeta(1 - s); }
      if (s === 0) return -0.5;
      const n = 60; const dk = []; let sum = 0;
      for (let i = 0; i <= n; i++) { sum += (n * gammaFactRatio(n, i) * Math.pow(4, i)); dk.push(sum); }
      let t = 0; for (let k = 0; k < n; k++) t += (k % 2 ? -1 : 1) * (dk[k] - dk[n]) / Math.pow(k + 1, s);
      const eta = -t / dk[n];
      return eta / (1 - Math.pow(2, 1 - s));
    }
    // (n+i-1)! / ((n-i)! (2i)!) for Borwein's d_k
    function gammaFactRatio(n, i) { return Math.exp(lgamma(n + i) - lgamma(n - i + 1) - lgamma(2 * i + 1)); }
    // Logarithmic integral li(x), Ramanujan's fast-converging series (x > 0, x ≠ 1).
    function li(x) {
      if (!(x > 0) || x === 1) return NaN;
      const lnx = Math.log(x); let sum = 0, fac = 1, inner = 0;
      for (let n = 1; n < 200; n++) {
        fac *= n; if (((n - 1) % 2) === 0) inner += 1 / ((n - 1) / 2 * 2 + 1);
        const term = Math.pow(-1, n - 1) * Math.pow(lnx, n) / (fac * Math.pow(2, n - 1)) * inner;
        sum += term; if (Math.abs(term) < 1e-17 * Math.abs(sum) && n > 10) break;
      }
      return 0.5772156649015329 + Math.log(Math.abs(lnx)) + Math.sqrt(x) * sum;
    }
    // Lambert W, principal branch (x ≥ −1/e), Halley's iteration.
    function lambertw(x) {
      if (typeof x !== 'number' || !(x >= -1 / Math.E)) return NaN;
      if (x === 0) return 0;
      if (x <= -1 / Math.E) return -1;   // the branch point: W(−1/e) = −1
      let w = x < 1 ? (x > -0.3 ? x : -1 + Math.sqrt(2 * (1 + Math.E * x))) : Math.log(x) - Math.log(Math.log(x) + 1);
      for (let i = 0; i < 60; i++) {
        const e = Math.exp(w); const f = w * e - x; const d = e * (w + 1);
        const nw = w - f / (d - (w + 2) * f / (2 * w + 2));
        if (Math.abs(nw - w) < 1e-15 * (1 + Math.abs(nw))) { w = nw; break; }
        w = nw;
      }
      return w;
    }
    // n! mod m, exact (Wilson's theorem and friends).
    function factmod(n, m) { if (!nonNegInt(n) || !posInt(m) || n > 1e6) return NaN; const M = B(m); let r = 1n % M; for (let i = 2n; i <= B(n); i++) { tick(); r = (r * i) % M; } return N(r); }

    // ---- more special functions ----
    const EG = 0.5772156649015329;
    function digamma(x) {
      if (typeof x !== 'number' || Number.isNaN(x) || (isInt(x) && x <= 0)) return NaN;
      if (x < 0) return digamma(1 - x) - Math.PI / Math.tan(Math.PI * x);
      let r = 0; while (x < 6) { r -= 1 / x; x += 1; }
      const f = 1 / (x * x);
      return r + Math.log(x) - 0.5 / x - f * (1 / 12 - f * (1 / 120 - f * (1 / 252 - f * (1 / 240 - f / 132))));
    }
    // Regularised incomplete gamma: [P(a, x), Q(a, x)], each computed directly where it is the small one.
    // Small a: P = x^a/Γ(a+1)·(1 + a Σ (−x)^n/((a+n) n!)), Q from it with expm1. Otherwise the series for P
    // (x < a + 1) or the continued fraction for Q (modified Lentz), with the factor x^a e^−x/Γ(a+1)
    // from Loader's saddle-point form (no cancellation between ln Γ(a) and a ln x for large a).
    const IT_MAX = 100000;   // far more than any convergent case needs (Temme takes the large-a centre)
    // Taylor coefficients in η of Temme's c_0 … c_3 (DLMF 8.12.8–11; DiDonato & Morris's d_kn)
    const TEMME = [
      [-0.3333333333333333, 0.08333333333333333, -0.014814814814814815, 0.0011574074074074073, 0.0003527336860670194, -0.0001787551440329218, 3.919263178522438e-05, -2.185448510679992e-06, -1.85406221071516e-06, 8.296711340953087e-07, -1.7665952736826078e-07, 6.707853543401498e-09, 1.0261809784240309e-08, -4.382036018453353e-09, 9.14769958223679e-10, -2.5514193994946248e-11],
      [-0.001851851851851852, -0.003472222222222222, 0.0026455026455026454, -0.0009902263374485596, 0.00020576131687242798, -4.018775720164609e-07, -1.8098550334489977e-05, 7.64916091608111e-06, -1.6120900894563446e-06, 4.647127802807434e-09, 1.378633446915721e-07, -5.752545603517705e-08, 1.1951628599778148e-08, -1.7543241719747647e-11],
      [0.004133597883597883, -0.0026813271604938273, 0.0007716049382716049, 2.0093878600823047e-06, -0.0001073665322636516, 5.2923448829120125e-05, -1.2760635188618728e-05, 3.423578734096138e-08, 1.3721957309062934e-06, -6.298992138380055e-07, 1.4280614206064242e-07, -2.0477098421990866e-10],
      [0.0006494341563786008, 0.00022947209362139917, -0.0004691894943952557, 0.00026772063206283885, -7.561801671883977e-05, -2.396505113867297e-07, 1.1082654115347302e-05, -5.6749528269915965e-06, 1.4230900732435883e-06, -2.7861080291528143e-11]];
    // [P, Q] for large a and x within 10 % of a: Temme's uniform asymptotic expansion
    // Q = ½ erfc(η√(a/2)) + e^(−aη²/2)/√(2πa) Σ c_k(η) a^−k, η²/2 = μ − ln(1 + μ), μ = x/a − 1
    function gammaTemme(a, x) {
      const mu = (x - a) / a;
      let h = 0, pw = mu * mu;
      for (let n = 2; n < 60; n++) { const t = pw / n; h += n % 2 ? -t : t; pw *= mu; if (Math.abs(pw) < 1e-18 * h) break; }
      const eta = mu < 0 ? -Math.sqrt(2 * h) : Math.sqrt(2 * h);
      let R = 0, ak = 1;
      for (let k = 0; k < TEMME.length; k++) {
        const c = TEMME[k]; let v = 0;
        for (let j = c.length - 1; j >= 0; j--) v = v * eta + c[j];
        R += v * ak; ak /= a;
      }
      R *= Math.exp(-a * h) / Math.sqrt(2 * Math.PI * a);
      const z = eta * Math.sqrt(a / 2);
      return [0.5 * erfc(-z) - R, 0.5 * erfc(z) + R];
    }
    function gammaPQ(a, x) {
      if (Number.isNaN(x) || Number.isNaN(a)) return [NaN, NaN];
      if (x === 0) return [0, 1];
      if (x === Infinity) return [1, 0];
      if (a > 1e5 && Math.abs(x - a) < 0.1 * a) return gammaTemme(a, x);
      if (a < 1 && x < 1.5) {
        let T = 0, term = 1;
        for (let n = 1; n < 200; n++) { term *= -x / n; const add = term / (a + n); T += add; if (Math.abs(add) <= 1e-17 * Math.abs(T)) break; }
        const lxa = a * Math.log(x) - lgamma1p(a), e = Math.exp(lxa);
        return [e * (1 + a * T), -Math.expm1(lxa) - e * a * T];
      }
      const lpre = lpoisRaw(a, x);
      if (x < a + 1) {
        let sum = 1, del = 1, ap = a;
        for (let n = 1; n < IT_MAX; n++) { ap += 1; del *= x / ap; sum += del; if (del < 1e-17 * sum) break; if ((n & 1023) === 0) tick(1024); }
        const P = Math.exp(lpre) * sum;
        return [P, 1 - P];
      }
      let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
      for (let i = 1; i < IT_MAX; i++) {
        const an = -i * (i - a); b += 2;
        d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
        c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
        d = 1 / d; const del = d * c; h *= del;
        if (Math.abs(del - 1) < 3e-16) break;
        if ((i & 1023) === 0) tick(1024);
      }
      const Q = Math.exp(lpre + Math.log(a)) * h;
      return [1 - Q, Q];
    }
    function gammainc(a, x) { if (!(a > 0) || !(x >= 0)) return NaN; return gammaPQ(a, x)[0]; }
    function gammaincc(a, x) { if (!(a > 0) || !(x >= 0)) return NaN; return gammaPQ(a, x)[1]; }
    // I_x(a, b) / (x^a y^b / B(a, b)) by the continued fraction of DiDonato & Morris (TOMS 708, BFRAC),
    // written with λ = a − (a + b)x and y = 1 − x so that no step cancels; for x below the mean (λ ≥ 0).
    function bfrac(a, b, x, y, lam) {
      const c = 1 + lam, c0 = b / a, c1 = 1 + 1 / a, yp1 = y + 1;
      let n = 0, p = 1, s = a + 1, an = 0, bn = 1, anp1 = 1, bnp1 = c / c1, r = c1 / c;
      for (let it = 1; it < IT_MAX; it++) {
        n += 1;
        let t = n / a; const w = n * (b - n) * x; let e = a / s;
        const alpha = p * (p + c0) * e * e * (w * x);
        e = (1 + t) / (c1 + t + t);
        const beta = n + w / s + e * (c + n * yp1);
        p = 1 + t; s += 2;
        t = alpha * an + beta * anp1; an = anp1; anp1 = t;
        t = alpha * bn + beta * bnp1; bn = bnp1; bnp1 = t;
        const r0 = r; r = anp1 / bnp1;
        if (!(Math.abs(r - r0) > 4e-16 * r)) break;
        an /= bnp1; bn /= bnp1; anp1 = r; bnp1 = 1;
        if ((it & 1023) === 0) tick(1024);
      }
      return r;
    }
    // [I_x(a, b), 1 − I_x(a, b)] with y = 1 − x passed in (the smaller of x, y exact); the factor
    // x^a y^b / B(a, b) comes from the saddle-point form, so large a and b lose nothing.
    function betaPair(x, y, a, b) {
      if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(a) || Number.isNaN(b)) return [NaN, NaN];
      if (x <= 0) return [0, 1];
      if (y <= 0) return [1, 0];
      // a shape below 1e-300: all the mass sits at that end, to double precision
      if (a < 1e-300 || b < 1e-300) return [b / (a + b), a / (a + b)];
      let lam = a > b ? (a + b) * y - b : a - (a + b) * x;
      const swap = lam < 0;
      if (swap) { let t = a; a = b; b = t; t = x; x = y; y = t; lam = -lam; }
      const w = Math.exp(lbinomRaw(a, b, x, y) + Math.log(a * (b / (a + b)))) * bfrac(a, b, x, y, lam);
      return swap ? [1 - w, w] : [w, 1 - w];
    }
    function betainc(x, a, b) {
      if (!(a > 0) || !(b > 0) || !(x >= 0 && x <= 1)) return NaN; if (x === 0 || x === 1) return x;
      return betaPair(x, 1 - x, a, b)[0];
    }
    // The root of g on (lo, hi), g increasing; f(x) gives [g(x), g′(x)]. Newton steps, a Newton step in
    // ln x when the plain one leaves the bracket, and bisection (geometric across orders of magnitude) last.
    function newtonRoot(f, x, lo, hi) {
      let near = 0;   // steps already down at the noise of g: a few of those and x is as good as it gets
      for (let i = 0; i < 400; i++) {
        tick();
        const r = f(x), g = r[0];
        if (g === 0) return x;
        if (g < 0 || Number.isNaN(g)) lo = x; else hi = x;
        if (!(hi > lo)) return x;
        let xn = x - g / r[1];
        if (Math.abs(xn - x) <= 1e-14 * Math.abs(x) || (Math.abs(xn - x) <= 1e-11 * Math.abs(x) && ++near >= 4)) return xn > lo && xn < hi ? xn : x;
        if (!(xn > lo && xn < hi)) {
          xn = x * Math.exp(-g / (x * r[1]));
          if (!(xn > lo && xn < hi)) {
            if (lo > 0 && hi === Infinity) xn = 8 * lo;
            else if (lo <= 0 && hi < Infinity) xn = lo < 0 ? 0.5 * (lo + hi) : hi / 8;
            else xn = lo > 0 && hi > 4 * lo ? Math.sqrt(lo) * Math.sqrt(hi) : 0.5 * (lo + hi);
          }
        }
        if (hi - lo <= 4.5e-16 * Math.abs(xn)) return xn;
        x = xn;
      }
      return x;
    }
    // ln of the gamma density x^(k−1) e^−x / Γ(k) (scale 1), x > 0
    function lgammaPdf(x, k) { return k < 1 ? lpoisRaw(k, x) + Math.log(k / x) : lpoisRaw(k - 1, x); }
    // ln of the beta density, 0 < x < 1 (y = 1 − x)
    function lbetaPdf(x, y, a, b) {
      if (a <= 2 || b <= 2) return (a - 1) * Math.log(x) + (b - 1) * (y < 0.5 ? Math.log(y) : Math.log1p(-x)) - lbeta(a, b);
      return Math.log(a + b - 1) + lbinomRaw(a - 1, b - 1, x, y);
    }
    const gammacdf = (x, k, th) => { if (th === undefined) th = 1; if (!(k > 0) || !(th > 0)) return NaN; return x <= 0 ? 0 : gammaPQ(k, x / th)[0]; };
    const gammapdf = (x, k, th) => {
      if (th === undefined) th = 1; if (!(k > 0) || !(th > 0)) return NaN; if (x < 0) return 0; if (x === 0) return k === 1 ? 1 / th : (k < 1 ? Infinity : 0);
      const lam = x / th;
      return k < 1 ? Math.exp(lpoisRaw(k, lam)) * k / x : Math.exp(lpoisRaw(k - 1, lam)) / th;
    };
    // the quantile of the gamma distribution (scale 1): Newton on ln P (or ln Q in the upper half)
    function gammaQuantile(p, k) {
      const lower = p <= 0.5, pp = lower ? p : 1 - p;
      const z = -norminv(pp);                       // > 0 for the tail probability pp
      const sk = Math.sqrt(k), c = 1 - 1 / (9 * k) + (lower ? -z : z) / (3 * sk);
      let x = k * c * c * c;                        // Wilson–Hilferty
      if (lower) {
        const pl = Math.exp((Math.log(pp) + lgamma1pAny(k)) / k);   // P(x) ≤ x^k/Γ(k+1): a lower bound
        if (pl < 1e-300) return pl;                                     // P(x) = x^k/Γ(k+1)·(1 + O(x)) there
        if (pl < Infinity && !(x > pl)) x = pl;
      } else if (!(x > 0)) {
        x = Math.max(-Math.log(pp) + (k - 1) * Math.log(Math.max(1, -Math.log(pp))) - lgamma(k), 1e-3);
      }
      const lpp = Math.log(pp);
      return newtonRoot((t) => {
        const pq = gammaPQ(k, t), v = lower ? pq[0] : pq[1], lf = lgammaPdf(t, k);
        const g = lower ? Math.log(v) - lpp : lpp - Math.log(v);
        return [g, Math.exp(lf - Math.log(v))];
      }, x, 0, Infinity);
    }
    function lgamma1pAny(k) { return k <= 1 ? lgamma1p(k) : lgamma(k + 1); }
    const gammainv = (p, k, th) => {
      if (th === undefined) th = 1; if (!(k > 0) || !(th > 0) || !(p >= 0 && p <= 1)) return NaN;
      if (p === 0) return 0; if (p === 1) return Infinity;
      return th * gammaQuantile(p, k);
    };
    const betapdf = (x, a, b) => {
      if (!(a > 0) || !(b > 0)) return NaN; if (x < 0 || x > 1) return 0;
      if (x === 0) return a < 1 ? Infinity : (a === 1 ? b : 0); if (x === 1) return b < 1 ? Infinity : (b === 1 ? a : 0);
      return Math.exp(lbetaPdf(x, 1 - x, a, b));
    };
    const betacdf = (x, a, b) => { if (!(a > 0) || !(b > 0)) return NaN; return x <= 0 ? 0 : x >= 1 ? 1 : betaPair(x, 1 - x, a, b)[0]; };
    // the quantile of the beta distribution as [x, 1 − x], the smaller of the two solved for directly
    function betaQuantile(p, q, a, b) {
      if (p <= 0) return [0, 1];
      if (q <= 0) return [1, 0];
      // which side of ½ the root lies on: solve for the smaller of x and 1 − x
      const mid = betaPair(0.5, 0.5, a, b);
      if (Number.isNaN(mid[0])) return [NaN, NaN];
      const swap = p > mid[0];
      const A = swap ? b : a, Bp = swap ? a : b, P = swap ? q : p, Q = swap ? p : q;
      // AS 109's starting value for I_x(A, B) = P
      const lowT = P <= 0.5, tp = lowT ? P : Q, aa = lowT ? A : Bp, bb = lowT ? Bp : A;
      const y = -norminv(tp), lb = lbeta(aa, bb);
      let x0;
      if (aa > 1 && bb > 1) {
        const r = (y * y - 3) / 6, s = 1 / (2 * aa - 1), t = 1 / (2 * bb - 1), h = 2 / (s + t);
        const w = y * Math.sqrt(h + r) / h - (t - s) * (r + 5 / 6 - 2 / (3 * h));
        x0 = aa / (aa + bb * Math.exp(2 * w));
      } else {
        const r = 2 * bb, t0 = 1 / (9 * bb), t = r * Math.pow(1 - t0 + y * Math.sqrt(t0), 3);
        if (t <= 0) x0 = 1 - Math.exp((Math.log1p(-tp) + Math.log(bb) + lb) / bb);
        else { const t2 = (4 * aa + r - 2) / t; x0 = t2 <= 1 ? Math.exp((Math.log(tp * aa) + lb) / aa) : 1 - 2 / (t2 + 1); }
      }
      if (!lowT) x0 = 1 - x0;
      const lowR = P <= Q, lr = Math.log(lowR ? P : Q);
      // I_x(A, B) = x^A/(A B(A, B))·(1 + O(x)): far below the smallest normal double that is the answer
      const xpl = Math.exp((Math.log(P) + Math.log(A) + lbeta(A, Bp)) / A);
      if (lowR && xpl < 1e-300) return swap ? [1 - xpl, xpl] : [xpl, 1 - xpl];
      if (!(x0 > 0 && x0 < 0.5)) x0 = Math.min(0.25, Math.max(xpl, 1e-300));
      const x = newtonRoot((t) => {
        const pr = betaPair(t, 1 - t, A, Bp), v = lowR ? pr[0] : pr[1], lf = lbetaPdf(t, 1 - t, A, Bp);
        return [lowR ? Math.log(v) - lr : lr - Math.log(v), Math.exp(lf - Math.log(v))];
      }, x0, 0, 0.5 + 1e-9);
      return swap ? [1 - x, x] : [x, 1 - x];
    }
    const betainv = (p, a, b) => { if (!(a > 0) || !(b > 0) || !(p >= 0 && p <= 1)) return NaN; return betaQuantile(p, 1 - p, a, b)[0]; };
    const chi2pdf = (x, k) => gammapdf(x, k / 2, 2);
    const chi2cdf = (x, k) => gammacdf(x, k / 2, 2);
    const chi2inv = (p, k) => gammainv(p, k / 2, 2);
    // ln of Student's t density (Loader's form, as R's dt)
    function ltpdf(x, v) {
      const t = -bd0(v / 2, (v + 1) / 2) + lgcor((v + 1) / 2) - lgcor(v / 2), x2n = x * x / v;
      let lx2n, u;
      if (!(x2n <= 1 / 2.220446049250313e-16)) { lx2n = Math.log(Math.abs(x)) - Math.log(v) / 2; u = v * lx2n; }
      else if (x2n > 0.2) { lx2n = Math.log(1 + x2n) / 2; u = v * lx2n; }
      else { lx2n = Math.log1p(x2n) / 2; u = -bd0(v / 2, (v + x * x) / 2) + x * x / 2; }
      return t - u - LN_SQRT_2PI - lx2n;
    }
    const tpdf = (x, v) => { if (!(v > 0) || Number.isNaN(x)) return NaN; if (!Number.isFinite(x)) return 0; return Math.exp(ltpdf(x, v)); };
    // [P(T ≤ −|x|), P(|T| ≤ |x|)]: the one-sided tail and the central part, each direct
    function tParts(x, v) {
      const t2 = x * x;
      let xc, yt;
      if (t2 < v) { xc = t2 / (v + t2); yt = 1 - xc; } else { yt = t2 === Infinity ? v / x / x : v / (v + t2); xc = 1 - yt; }
      const pr = betaPair(xc, yt, 0.5, v / 2);
      return [0.5 * pr[1], pr[0]];
    }
    // ln P(T ≤ −|x|); far out, where ν/x² is below 1e-280, I_y(ν/2, ½) = y^(ν/2)/((ν/2) B(ν/2, ½)) to double precision
    function tLogTail(x, v) {
      const ly = Math.log(v) - 2 * Math.log(Math.abs(x));
      if (ly < -644) return v / 2 * ly - Math.log(v / 2) - lbeta(v / 2, 0.5) - Math.LN2;
      return Math.log(tParts(x, v)[0]);
    }
    const tcdf = (x, v) => {
      if (!(v > 0) || Number.isNaN(x)) return NaN; if (x === Infinity) return 1; if (x === -Infinity) return 0;
      if (v > 1e20) return normcdf(x, 0, 1);   // the normal distribution to double precision
      const pt = tParts(x, v);
      return x > 0 ? (pt[0] < 0.25 ? 1 - pt[0] : 0.5 + 0.5 * pt[1]) : pt[0];
    };
    const tinv = (p, v) => {
      if (!(v > 0) || !(p > 0 && p < 1)) return NaN;
      if (p === 0.5) return 0;
      if (v > 1e20) return norminv(p, 0, 1);
      const tail = p < 0.5 ? p : 1 - p, sign = p < 0.5 ? -1 : 1;
      const useTail = tail <= 0.25, target = useTail ? tail : 0.5 - tail, lt = Math.log(target);   // 0.5 − tail is exact here
      // start: Cornish–Fisher from the normal quantile, capped by the power-law tail (an upper bound)
      const z = -norminv(tail), z3 = z * z * z;
      let t0 = z + (z3 + z) / (4 * v) + (5 * z3 * z * z + 16 * z3 + 3 * z) / (96 * v * v);
      const tpl = Math.exp(((v - 1) / 2 * Math.log(v) - Math.log(tail) - lbeta(v / 2, 0.5)) / v);
      if (!(t0 > 0) || tpl < t0) t0 = tpl;
      if (useTail && !(tLogTail(Number.MAX_VALUE, v) < lt)) return sign * Infinity;
      if (!(t0 < Number.MAX_VALUE)) t0 = Number.MAX_VALUE;
      const t = newtonRoot((u) => {
        const lf = ltpdf(u, v);
        if (useTail) { const l = tLogTail(u, v); return [lt - l, Math.exp(lf - l)]; }
        const c = 0.5 * tParts(u, v)[1];
        return [Math.log(c) - lt, Math.exp(lf) / c];
      }, t0, 0, Infinity);
      return sign * t;
    };
    // F density (as R's df, through the binomial saddle-point form)
    const fpdf = (x, m, n) => {
      if (!(m > 0) || !(n > 0)) return NaN; if (x < 0) return 0; if (x === 0) return m === 2 ? 1 : (m < 2 ? Infinity : 0);
      const xm = x * m; if (!Number.isFinite(xm)) return 0;
      let p, q; if (xm < n) { p = xm / (n + xm); q = 1 - p; } else { q = n / (n + xm); p = 1 - q; }
      if (m >= 2) return m * q / 2 * Math.exp(lbinomRaw((m - 2) / 2, n / 2, p, q));
      return m * m * q / (2 * p * (m + n)) * Math.exp(lbinomRaw(m / 2, n / 2, p, q));
    };
    const fcdf = (x, d1, d2) => {
      if (!(d1 > 0) || !(d2 > 0)) return NaN; if (Number.isNaN(x)) return NaN; if (x <= 0) return 0;
      // a degree of freedom beyond 1e20 is infinite to double precision (as R's pf)
      if (d1 > 1e20 || d2 > 1e20) {
        if (d1 > 1e20 && d2 > 1e20) return x < 1 ? 0 : 1;
        return d2 > 1e20 ? gammaPQ(d1 / 2, d1 * x / 2)[0] : gammaPQ(d2 / 2, d2 / x / 2)[1];
      }
      const u = d1 * x; if (!Number.isFinite(u)) return 1;
      let px, qx; if (u < d2) { px = u / (d2 + u); qx = 1 - px; } else { qx = d2 / (d2 + u); px = 1 - qx; }
      return betaPair(px, qx, d1 / 2, d2 / 2)[0];
    };
    const finv = (p, d1, d2) => {
      if (!(d1 > 0) || !(d2 > 0) || !(p >= 0 && p <= 1)) return NaN; if (p === 0) return 0; if (p === 1) return Infinity;
      const xy = betaQuantile(p, 1 - p, d1 / 2, d2 / 2);
      return (d2 / d1) * (xy[0] / xy[1]);
    };
    const binompdf = (k, n, p) => { if (!nonNegInt(n) || !isInt(k) || !(p >= 0 && p <= 1)) return NaN; if (k < 0 || k > n) return 0; if (p === 0) return k === 0 ? 1 : 0; if (p === 1) return k === n ? 1 : 0; return Math.exp(lbinomRaw(k, n - k, p, 1 - p)); };
    const binomcdf = (k, n, p) => { if (!nonNegInt(n) || !(p >= 0 && p <= 1) || typeof k !== 'number' || Number.isNaN(k)) return NaN; k = Math.floor(k); if (k < 0) return 0; if (k >= n) return 1; if (p === 0) return 1; if (p === 1) return 0; return betaPair(1 - p, p, n - k, k + 1)[0]; };
    const poisspdf = (k, l) => { if (!isInt(k) || !(l >= 0)) return NaN; if (k < 0) return 0; if (l === 0) return k === 0 ? 1 : 0; return Math.exp(lpoisRaw(k, l)); };
    const poisscdf = (k, l) => { if (typeof k !== 'number' || Number.isNaN(k) || !(l >= 0)) return NaN; k = Math.floor(k); if (k < 0) return 0; if (l === 0) return 1; return gammaPQ(k + 1, l)[1]; };
    const exppdf = (x, l) => (l > 0 ? (x < 0 ? 0 : l * Math.exp(-l * x)) : NaN);
    const expcdf = (x, l) => (l > 0 ? (x < 0 ? 0 : -Math.expm1(-l * x)) : NaN);
    const expinv = (p, l) => (l > 0 && p >= 0 && p < 1 ? -Math.log1p(-p) / l : NaN);
    const lognpdf = (x, m, s) => { if (m === undefined) m = 0; if (s === undefined) s = 1; if (!(s > 0)) return NaN; if (x <= 0) return 0; const z = (Math.log(x) - m) / s; return Math.exp(-0.5 * z * z) / (x * s * Math.sqrt(2 * Math.PI)); };
    const logncdf = (x, m, s) => { if (m === undefined) m = 0; if (s === undefined) s = 1; if (!(s > 0)) return NaN; return x <= 0 ? 0 : normcdf(Math.log(x), m, s); };
    const logninv = (p, m, s) => { if (m === undefined) m = 0; if (s === undefined) s = 1; if (p === 0 && s > 0) return 0; const z = norminv(p, m, s); return Number.isNaN(z) ? NaN : Math.exp(z); };
    const weibpdf = (x, k, l) => (k > 0 && l > 0 ? (x < 0 ? 0 : (k / l) * Math.pow(x / l, k - 1) * Math.exp(-Math.pow(x / l, k))) : NaN);
    const weibcdf = (x, k, l) => (k > 0 && l > 0 ? (x < 0 ? 0 : -Math.expm1(-Math.pow(x / l, k))) : NaN);
    const weibinv = (p, k, l) => (k > 0 && l > 0 && p >= 0 && p < 1 ? l * Math.pow(-Math.log1p(-p), 1 / k) : NaN);
    const geompdf = (k, p) => (isInt(k) && p > 0 && p <= 1 ? (k < 1 ? 0 : p === 1 ? (k === 1 ? 1 : 0) : Math.exp((k - 1) * Math.log1p(-p)) * p) : NaN);
    const geomcdf = (k, p) => (typeof k === 'number' && p > 0 && p <= 1 ? (k < 1 ? 0 : p === 1 ? 1 : -Math.expm1(Math.floor(k) * Math.log1p(-p))) : NaN);
    // hypergeometric through three binomial terms with the same p (as R's dhyper)
    const hygepdf = (k, NN, K, n) => {
      if (![k, NN, K, n].every(nonNegInt) || K > NN || n > NN) return NaN; if (k > K || k > n || n - k > NN - K) return 0;
      const p = n / NN, q = (NN - n) / NN;
      return Math.exp(lbinomRaw(k, K - k, p, q) + lbinomRaw(n - k, NN - K - n + k, p, q) - lbinomRaw(n, NN - n, p, q));
    };
    const nbinpdf = (k, r, p) => (nonNegInt(k) && r > 0 && p === 1 ? (k === 0 ? 1 : 0) : nonNegInt(k) && r > 0 && p > 0 && p <= 1 ? r / (r + k) * Math.exp(lbinomRaw(r, k, p, 1 - p)) : NaN);
    // erf⁻¹: from the normal quantile, then Newton steps on erf (or on erfc beyond ½, where 1 − y is exact)
    const erfinv = (y) => {
      if (!(y > -1 && y < 1)) return y === 1 ? Infinity : y === -1 ? -Infinity : NaN;
      if (y === 0) return y;
      const ay = Math.abs(y);
      let z = ay < 1e-8 ? ay * 0.886226925452758 : -norminv((1 - ay) / 2) / Math.SQRT2;
      for (let i = 0; i < 2; i++) {
        const e = ay <= 0.5 ? erf(z) - ay : (1 - ay) - erfc(z);
        z -= e / (1.1283791670955126 * Math.exp(-z * z));
      }
      return y < 0 ? -z : z;
    };
    // Exponential integrals E1(x) and Ei(x).
    function expint(x) {
      if (!(x > 0)) return NaN;
      if (x <= 1) { let sum = 0, term = 1; for (let k = 1; k < 200; k++) { term *= -x / k; const add = -term / k; sum += add; if (Math.abs(add) < 1e-17 * Math.abs(sum)) break; } return -EG - Math.log(x) + sum; }
      let b = x + 1, c = 1 / 1e-300, d = 1 / b, h = d;
      for (let i = 1; i < 1000; i++) { const an = -i * i; b += 2; d = 1 / (an * d + b); c = b + an / c; const del = c * d; h *= del; if (Math.abs(del - 1) < 1e-16) break; }
      return h * Math.exp(-x);
    }
    function ei(x) {
      if (x === 0 || Number.isNaN(x)) return NaN;
      if (x < 0) return -expint(-x);
      if (x < 40) { let sum = 0, term = 1; for (let k = 1; k < 500; k++) { term *= x / k; const add = term / k; sum += add; if (add < 1e-17 * sum) break; } return EG + Math.log(x) + sum; }
      let sum = 1, term = 1; for (let k = 1; k < 40; k++) { const nt = term * k / x; if (nt > term) break; term = nt; sum += term; } return Math.exp(x) / x * sum;
    }
    // Sine and cosine integrals Si, Ci (series, then the asymptotic auxiliary functions).
    function si(x) {
      if (x < 0) return -si(-x); if (x === 0) return 0;
      if (x <= 4) { let sum = 0, term = x; for (let k = 0; k < 100; k++) { const add = term / (2 * k + 1); sum += add; if (Math.abs(add) < 1e-17 * Math.abs(sum)) break; term *= -x * x / ((2 * k + 2) * (2 * k + 3)); } return sum; }
      return Math.PI / 2 + e1i(x)[1];
    }
    function ci(x) {
      if (!(x > 0)) return NaN;
      if (x <= 4) { let sum = 0, term = -x * x / 2; for (let k = 1; k < 100; k++) { const add = term / (2 * k); sum += add; if (Math.abs(add) < 1e-17 * Math.abs(sum)) break; term *= -x * x / ((2 * k + 1) * (2 * k + 2)); } return EG + Math.log(x) + sum; }
      return -e1i(x)[0];
    }
    // E1(ix) for x > 0 by the continued fraction (complex Lentz): E1(ix) = −Ci(x) + i(Si(x) − π/2).
    function e1i(x) {
      let bR = 1, bI = x, cR = 1e300, cI = 0; let dR, dI; { const den = bR * bR + bI * bI; dR = bR / den; dI = -bI / den; }
      let hR = dR, hI = dI;
      for (let i = 1; i < 500; i++) {
        const an = -i * i; bR += 2;
        let tR = an * dR + bR, tI = an * dI + bI; let den = tR * tR + tI * tI; dR = tR / den; dI = -tI / den;
        den = cR * cR + cI * cI; tR = bR + an * cR / den; tI = bI - an * cI / den; cR = tR; cI = tI;
        const delR = cR * dR - cI * dI, delI = cR * dI + cI * dR; tR = hR * delR - hI * delI; hI = hR * delI + hI * delR; hR = tR;
        if (Math.abs(delR - 1) + Math.abs(delI) < 1e-16) break;
      }
      const eR = Math.cos(x), eI = -Math.sin(x);
      return [hR * eR - hI * eI, hR * eI + hI * eR];
    }
    // Bessel functions, from their integral representations (trapezoid rule on a periodic integrand is
    // spectrally accurate for whole orders; the tails of Y and K decay double-exponentially). Other real
    // orders use the integral forms with the extra tail term (x > 0; a negative x is complex there).
    const BESSEL_MAX_ORDER = 1000;
    // Σ (±1)^k (x/2)^(2k+ν) / (k! Γ(k+ν+1)): J for sign −1, I for +1 (exact to rounding for small x, where the
    // integral forms lose everything to cancellation).
    function besselSeries(n, x, sign) {
      const h = x / 2; let t = Math.pow(h, n) / gamma(n + 1);
      // both parts leave the range of floating point for a high order, their quotient need not: use logarithms
      if (Math.abs(n) > 140) t = (n + 1 < 0 && Math.floor(n + 1) % 2 ? -1 : 1) * Math.exp(n * Math.log(h) - lgamma(n + 1));
      let sum = t;
      for (let k = 0; k < 400 + 2 * x; k++) { tick(); t *= sign * h * h / ((k + 1) * (k + 1 + n)); sum += t; if (Math.abs(t) <= 1e-17 * Math.abs(sum) && k > x) break; }
      return sum;
    }
    // J_n(x) for a whole n > x ≥ 0: the recurrence run downwards from a much higher order, measured against
    // J_0 + 2 J_2 + 2 J_4 + … = 1
    function besseljDown(n, x) {
      if (x === 0) return 0;
      if (n > 1e6) return NaN;
      if (x * x < n + 1) return besselSeries(n, x, -1); // no digits cancel in it here
      let up = 0, v = 1, sum = 0, at = 0;
      for (let k = 2 * Math.ceil((n + 20 + Math.sqrt(200 * n)) / 2); k > 0; k--) {
        tick();
        const w = 2 * k / x * v - up; up = v; v = w;
        if (Math.abs(v) > 1e250) { v *= 1e-250; up *= 1e-250; sum *= 1e-250; at *= 1e-250; }
        if (k - 1 === n) at = v;
        if (k % 2 && k > 1) sum += 2 * v;
      }
      return at / (sum + v);
    }
    function besselj(n, x) {
      if (typeof n !== 'number' || typeof x !== 'number' || Number.isNaN(x) || Number.isNaN(n)) return NaN;
      if (!isInt(n)) {
        if ((!(x > 0) && !(x === 0 && n > 0)) || Math.abs(n) > BESSEL_MAX_ORDER) return NaN;
        if (x === 0) return 0;
        if (x <= 8) return besselSeries(n, x, -1);
        const a = quadSmooth((t) => Math.cos(n * t - x * Math.sin(t)), 0, Math.PI) / Math.PI;
        const tail = Math.sin(n * Math.PI) / Math.PI * quadSmooth((t) => Math.exp(-x * Math.sinh(t) - n * t), 0, Math.asinh(Math.max(1, (800 + Math.abs(n) * 20) / x)));
        return a - tail;
      }
      if (n < 0) return (n % 2 ? -1 : 1) * besselj(-n, x);
      // where n > |x| the value falls away far below 1, and the mean below is right to about 1e-16 of 1 only
      if (n > Math.abs(x)) return (x < 0 && n % 2 ? -1 : 1) * besseljDown(n, Math.abs(x));
      const M = Math.max(64, Math.ceil(2 * Math.abs(x) + 2 * n + 64)); let s = 0;
      // A limit on the work: besselj(0, 1e12) was 2×10¹² turns of this loop (REVIEW P1/C2).
      if (M > 2e6) return NaN;
      for (let k = 0; k < M; k++) { tick(); const t = (k + 0.5) * Math.PI / M; s += Math.cos(n * t - x * Math.sin(t)); }
      return s / M;
    }
    function besseli(n, x) {
      if (typeof n !== 'number' || typeof x !== 'number' || Number.isNaN(x) || Number.isNaN(n)) return NaN;
      if (!isInt(n)) {
        if ((!(x > 0) && !(x === 0 && n > 0)) || Math.abs(n) > BESSEL_MAX_ORDER) return NaN;
        if (x === 0) return 0;
        if (x <= 30 || (n > 0 && n * n > x)) return besselSeries(n, x, 1);
        if (n < 0 && n * n > x) return besselSeries(-n, x, 1) + 2 / Math.PI * Math.sin(-n * Math.PI) * besselk(n, x);
        const a = quadSmooth((t) => Math.exp(x * Math.cos(t)) * Math.cos(n * t), 0, Math.PI) / Math.PI;
        const tail = Math.sin(n * Math.PI) / Math.PI * quadSmooth((t) => Math.exp(-x * Math.cosh(t) - n * t), 0, Math.acosh(Math.max(1, (800 + Math.abs(n) * 20) / x)));
        return a - tail;
      }
      n = Math.abs(n); const M = Math.max(64, Math.ceil(2 * Math.abs(x) + 2 * n + 64)); let s = 0;
      if (M > 2e6) return NaN;
      // the sum below is right to about 1e-16 of e^x, and I_n(x) is e^(−n²/2x) times that: far less for a high order
      if (n * n > Math.abs(x)) return (x < 0 && n % 2 ? -1 : 1) * besselSeries(n, Math.abs(x), 1);
      for (let k = 0; k < M; k++) { tick(); const t = (k + 0.5) * Math.PI / M; s += Math.exp(x * Math.cos(t)) * Math.cos(n * t); }
      return s / M;
    }
    function besselk(n, x) {
      // K_ν(x) = ∫ exp(−x cosh t) cosh(νt) dt for every real order; K_−ν = K_ν
      if (typeof n !== 'number' || Number.isNaN(n) || !(x > 0) || Math.abs(n) > BESSEL_MAX_ORDER) return NaN; n = Math.abs(n);
      const h = 0.02; let s = 0.5 * Math.exp(-x);
      for (let k = 1; k < 100000; k++) { tick(); const t = k * h; const v = Math.exp(-x * Math.cosh(t)) * Math.cosh(n * t); s += v; if (v <= 1e-18 * s && x * Math.cosh(t) > 40) break; }
      return s * h;
    }
    function bessely(n, x) {
      if (typeof n !== 'number' || Number.isNaN(n) || !(x > 0) || Math.abs(n) > BESSEL_MAX_ORDER) return NaN;
      const whole = isInt(n);
      if (whole && n < 0) return (n % 2 ? -1 : 1) * bessely(-n, x);
      const a = quadSmooth((t) => Math.sin(x * Math.sin(t) - n * t), 0, Math.PI) / Math.PI;
      // cos(νπ) is ±1 for a whole order, anything in between for the others
      const sgn = whole ? (n % 2 ? -1 : 1) : Math.cos(n * Math.PI);
      const tail = quadSmooth((t) => (Math.exp(n * t) + sgn * Math.exp(-n * t)) * Math.exp(-x * Math.sinh(t)), 0, Math.asinh(Math.max(1, (800 + Math.abs(n) * 20) / x))) / Math.PI;
      return a - tail;
    }
    // Complete elliptic integrals K(k), E(k) (modulus k, |k| < 1) by the AGM; incomplete via Carlson.
    function ellipk(k) { if (!(Math.abs(k) < 1)) return Math.abs(k) === 1 ? Infinity : NaN; let a = 1, b = Math.sqrt(1 - k * k); for (let i = 0; i < 60 && Math.abs(a - b) > 1e-16 * a; i++) { const t = (a + b) / 2; b = Math.sqrt(a * b); a = t; } return Math.PI / (2 * a); }
    function ellipe(k) {
      if (!(Math.abs(k) <= 1)) return NaN; if (Math.abs(k) === 1) return 1;
      let a = 1, b = Math.sqrt(1 - k * k), sum = k * k / 2, p = 0.5;
      for (let i = 0; i < 60; i++) { const c = (a - b) / 2; const t = (a + b) / 2; b = Math.sqrt(a * b); a = t; p *= 2; sum += p * c * c; if (Math.abs(c) < 1e-17) break; }
      return Math.PI / (2 * a) * (1 - sum);
    }
    function carlsonRF(x, y, z) {
      for (let i = 0; i < 100; i++) { const l = Math.sqrt(x * y) + Math.sqrt(y * z) + Math.sqrt(z * x); x = (x + l) / 4; y = (y + l) / 4; z = (z + l) / 4; const m = (x + y + z) / 3; if (Math.max(Math.abs(x - m), Math.abs(y - m), Math.abs(z - m)) < 1e-10 * m) break; }
      const m = (x + y + z) / 3; const X = 1 - x / m, Y = 1 - y / m, Z = -X - Y; const E2 = X * Y - Z * Z, E3 = X * Y * Z;
      return (1 - E2 / 10 + E3 / 14 + E2 * E2 / 24 - 3 * E2 * E3 / 44) / Math.sqrt(m);
    }
    function carlsonRD(x, y, z) {
      let sum = 0, fac = 1;
      for (let i = 0; i < 100; i++) { const l = Math.sqrt(x * y) + Math.sqrt(y * z) + Math.sqrt(z * x); sum += fac / (Math.sqrt(z) * (z + l)); fac /= 4; x = (x + l) / 4; y = (y + l) / 4; z = (z + l) / 4; const m = (x + y + 3 * z) / 5; if (Math.max(Math.abs(x - m), Math.abs(y - m), Math.abs(z - m)) < 1e-10 * m) break; }
      const m = (x + y + 3 * z) / 5; const X = 1 - x / m, Y = 1 - y / m, Z = -(X + Y) / 3;
      const ea = X * Y, eb = Z * Z, ec = ea - eb, ed = ea - 6 * eb, ee = ed + ec + ec;
      return 3 * sum + fac * (1 + ed * (-3 / 14 + 9 / 88 * ed - 9 / 52 * Z * ee) + Z * (1 / 6 * ee + Z * (-9 / 22 * ec + Z * 3 / 26 * ea))) / (m * Math.sqrt(m));
    }
    function ellipf(phi, k) { if (typeof phi !== 'number' || !(Math.abs(k) <= 1)) return NaN; const s = Math.sin(phi), c = Math.cos(phi); const n = Math.round(phi / Math.PI); const r = phi - n * Math.PI; const sr = Math.sin(r), cr = Math.cos(r); const base = sr * carlsonRF(cr * cr, 1 - k * k * sr * sr, 1); void s; void c; return (n === 0 ? 0 : 2 * n * ellipk(k)) + base; }
    function ellipeinc(phi, k) { if (typeof phi !== 'number' || !(Math.abs(k) <= 1)) return NaN; const n = Math.round(phi / Math.PI); const r = phi - n * Math.PI; const s = Math.sin(r), c = Math.cos(r), q = 1 - k * k * s * s; return (n === 0 ? 0 : 2 * n * ellipe(k)) + s * carlsonRF(c * c, q, 1) - k * k * s * s * s / 3 * carlsonRD(c * c, q, 1); }
    // Polylogarithm Li_s(z) for real z in [−1, 1] (series; z = ±1 through ζ and η).
    function polylog(s, z) {
      if (typeof s !== 'number' || typeof z !== 'number' || !(z >= -1 && z <= 1)) return NaN;
      if (z === 0) return 0; if (z === 1) return s > 1 ? zeta(s) : NaN; if (z === -1) return s === 1 ? -Math.LN2 : -(1 - Math.pow(2, 1 - s)) * zeta(s);
      if (s === 1) return -Math.log(1 - z);
      if (Math.abs(z) > 0.5 && s === 2) { const w = 1 - z; if (z > 0) return Math.PI * Math.PI / 6 - Math.log(z) * Math.log(w) - polylog(2, w); }
      let sum = 0, zk = 1; for (let k = 1; k < 100000; k++) { tick(); zk *= z; const add = zk / Math.pow(k, s); sum += add; if (Math.abs(add) < 1e-17 * Math.abs(sum)) break; }
      return sum;
    }
    // Adaptive Gauss–Kronrod (7/15).
    const XGK = [0.991455371120812639206854697526329, 0.949107912342758524526189684047851, 0.864864423359769072789712788640926, 0.741531185599394439863864773280788, 0.586087235467691130294144845693013, 0.405845151377397166906606412076961, 0.207784955007898467600689403773245, 0];
    const WGK = [0.022935322010529224963732008058970, 0.063092092629978553290700663189204, 0.104790010322250183839876322541518, 0.140653259715525918745189590510238, 0.169004726639267902826583426598550, 0.190350578064785409913256402421014, 0.204432940075298892414161999234649, 0.209482141084727828012999174891714];
    const WG = [0.129484966168869693270611432679082, 0.279705391489276667901467771423780, 0.381830050505118944950369775488975, 0.417959183673469387755102040816327];
    function gk(f, a, b) {
      const c = (a + b) / 2, h = (b - a) / 2; let k = WGK[7] * f(c), g = WG[3] * f(c);
      for (let j = 0; j < 7; j++) { const dx = h * XGK[j]; const f1 = f(c - dx), f2 = f(c + dx); k += WGK[j] * (f1 + f2); if (j % 2 === 1) g += WG[(j - 1) / 2] * (f1 + f2); }
      return [k * h, Math.abs((k - g) * h)];
    }
    // For the Bessel functions above: a smooth, bounded integrand on a finite range. integral() uses integrate().
    function quadSmooth(f, a, b) {
      const tol = 1e-12; if (a === b) return 0;
      const stack = [[a, b]]; let total = 0, n = 0;
      const whole = gk(f, a, b); if (whole[1] <= tol * Math.max(1, Math.abs(whole[0]))) return whole[0];
      while (stack.length && n < 20000) {
        tick();
        const [x0, x1] = stack.pop(); const [v, e] = gk(f, x0, x1); n++;
        if (e <= Math.max(tol * Math.abs(v), 1e-15 * Math.abs(x1 - x0)) || Math.abs(x1 - x0) < 1e-12 * Math.max(1, Math.abs(x0))) total += v;
        else { const m = (x0 + x1) / 2; stack.push([m, x1], [x0, m]); }
      }
      return stack.length ? NaN : total;
    }

    // ---- integral(x, a, b, …) ----
    // The range is cut into pieces. Away from its ends a piece is integrated in x; towards an end s, or towards
    // infinity, in v with |x − s| = exp(∓v), where a power of the distance becomes an exponential: that covers
    // every order of magnitude, so neither an unbounded end nor an unknown scale is missed. What lies past the last
    // distance floating point can tell apart is added from the power law the integrand follows there (powerTail),
    // or, when it oscillates for ever, from the sum of its half-waves (waveTail).
    // The answer is a number only when the error estimate says it is right; otherwise NaN and one of two flags:
    // diverged (it has no value) or imprecise (it could not be worked out well enough — it may or may not have one).
    // The same algorithm as Special::integrate in PHP; both engines must give the same answers.
    let diverged = false, imprecise = false;
    function takeDiverged() { const d = diverged; diverged = false; return d; }
    function takeImprecise() { const d = imprecise; imprecise = false; return d; }
    const INT_GOAL = 1e-10, INT_ACCEPT = 2e-9;      // relative error aimed at, and the largest one shown as an answer
    const INT_ROUND = 2e-14, INT_ROUND_ACCEPT = 1e-13; // the same, relative to ∫|f| (rounding, when parts cancel)
    const INT_PANELS = 16000;
    const LN16 = 2.772588722239781, LN4 = 1.3862943611198906, LN2 = 0.6931471805599453;
    // weights that carry the four outermost nodes on to the edge of a panel (cubic through them)
    const EDGE = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].reduce((p, j) => (j === i ? p : p * (1 - XGK[j]) / (XGK[i] - XGK[j])), 1));
    // One panel: Gauss–Kronrod on [a, b] in the variable of the map [kind, s, dir]: kind 0 is x itself, kind ∓1 is
    // v with x = s + dir·exp(kind·v). k value, e error, q the part of it that is |K − G|, s ∫|f|, top the largest
    // |integrand|, high the largest |integrand|·exp(−v), bad how many of the 15 points gave no finite value and hole how
    // many of those no value at all (NaN), wave whether the sign changes, from the panel this one is half of.
    function panel(f, map, a, b, from) {
      const c = (a + b) / 2, h = (b - a) / 2, kind = map[0];
      let bad = 0, hole = 0, top = 0, high = 0, pos = false, neg = false;
      const all = [];
      const at = (u, edge) => {
        tick();
        let x = u, w = 1; if (kind) { w = Math.exp(kind * u); x = map[1] + map[2] * w; if (map[1] !== 0) w = Math.abs(x - map[1]); } // the distance actually taken
        let v = f(x);
        // one undefined point (0/0) in an otherwise good place: take the value right beside it
        if (Number.isNaN(v)) v = kind ? f(map[1] + map[2] * w * (1 + 1e-9)) : f(x + 1e-9 * h);
        v *= w;
        if (edge) return v;
        if (!Number.isFinite(v)) { bad++; if (Number.isNaN(v)) hole++; v = 0; }
        all.push(v); const m = Math.abs(v), t = kind > 0 ? m / w : m * w; if (m > top) top = m; if (t > high) high = t; if (v > 0) pos = true; else if (v < 0) neg = true;
        return v;
      };
      const mid = at(c); let k = WGK[7] * mid, g = WG[3] * mid, s = WGK[7] * Math.abs(mid);
      for (let j = 0; j < 7; j++) {
        const dx = h * XGK[j], f1 = at(c - dx), f2 = at(c + dx);
        k += WGK[j] * (f1 + f2); s += WGK[j] * (Math.abs(f1) + Math.abs(f2)); if (j % 2 === 1) g += WG[(j - 1) / 2] * (f1 + f2);
      }
      // the error as QUADPACK estimates it: |K − G| belongs to the 7-point rule, the 15-point one is far better once both are close
      const avg = k / 2; let vary = WGK[7] * Math.abs(mid - avg); for (let j = 0; j < 7; j++) vary += WGK[j] * (Math.abs(all[2 * j + 1] - avg) + Math.abs(all[2 * j + 2] - avg));
      // (true of a smooth integrand, where halving makes |K − G| collapse; where it does not, |K − G| is all there is to go by)
      const d = Math.abs(k - g), rough = from && d * h > 0.01 * from.d; let e = vary > 0 && !rough ? Math.min(d, vary * Math.pow(200 * d / vary, 1.5)) : d; const q = e * h;
      // no node lies in the outer 0.4 % at either side: a jump there shows only in the value at the edge
      for (let i = 1; i < 3; i++) { const miss = Math.abs(at(i === 1 ? a : b, true) - EDGE.reduce((t, w, j) => t + w * all[2 * j + i], 0)); if (miss > 1e-4 * vary && miss < Infinity) e += 0.0086 * miss; }
      return { map, a, b, k: k * h, e: e * h, q, d: d * h, rough, s: s * h, top, high, bad, hole, wave: pos && neg, sign: pos && !neg ? 1 : neg && !pos ? -1 : 0, depth: from ? from.depth + 1 : 0, from };
    }
    // Whether halving n times has reduced the error by no more than a factor `by` each: far less than at a jump (0.7),
    // or than where the integrand is smooth (0.4: a jump, or a point where it slowly grows without bound).
    function slow(p, n, by = 0.7) { let q = p; for (let i = 0; i < n; i++) { q = q.from; if (!q) return false; } return p.q > Math.pow(by, n) * q.q; }
    // Panels from v0 outwards towards an end, until what comes is negligible (done) or cannot be evaluated (limit).
    function march(f, end, area, eco) {
      const { map, v0, vMax } = end, far = map[0] > 0; const list = [];
      const core = far ? (eco ? 23 : 46) : v0;
      let v = v0, quiet = 0, state = 'limit', sum = area;
      while (v < vMax - 1e-9) {
        let w = far ? (v < 11.5 ? (eco ? 0.5 : 0.1) : v < core ? (eco ? 1 : 0.35) : LN16) : v < 46 ? (eco ? 2 : 1) : LN16;
        if (v + 1.5 * w > vMax) w = vMax - v;
        const p = panel(f, map, v, v + w);
        if (p.bad) { end.stop = p.hole ? 'hole' : 'overflow'; break; }
        list.push(p); sum += p.s; v += w;
        quiet = p.s <= 1e-17 * sum ? quiet + 1 : 0;
        // (a feature on a scale not reached yet looks like nothing at all, so a stretch of zeros is followed further)
        if (v >= core && quiet >= 3 && sum > 0 && (sum > area || v >= 46)) { state = 'done'; break; }
      }
      const last = list[list.length - 1];
      if (last && last.s <= 1e-15 * sum) {
        state = 'done';
        // from something to nothing at all, 1e40 away or more: that is x² and the like passing 1e308, not the integrand ending
        let n = list.length; while (n && list[n - 1].s === 0) n--;
        if (n < list.length && n && list[n - 1].b > 92 && list[n - 1].s > 1e-15 * sum) { list.length = n - 1; v = n > 1 ? list[n - 2].b : v0; state = 'limit'; }
      }
      // how far the integrand keeps changing sign while it still matters
      let span = 0, sign = 0;
      for (const p of list) { if (p.wave || (p.sign && sign && p.sign !== sign)) { p.turns = true; if (p.s > 1e-11 * sum) span += p.b - p.a; } if (p.sign) sign = p.sign; }
      const tail = list.slice(-4).filter((p) => p.turns).length;
      end.list = list; end.vEnd = v; end.state = state; end.span = span; end.waves = span >= 12 || (state === 'limit' && tail >= 2);
      return sum - area;
    }
    // Growing ever faster, or steadily, right up to where floating point ends: no value.
    function growing(list) {
      const l = list.slice(-6); if (l.length < 6 || l[0].sign === 0 || l.some((p) => p.sign !== l[0].sign)) return false;
      const at = (p) => p.b - (1 - XGK[0]) / 2 * (p.b - p.a); let was = 0.3; // the outermost node, where the largest value is
      for (let i = 1; i < 6; i++) { const r = Math.log(l[i].top / l[i - 1].top) / (at(l[i]) - at(l[i - 1])); if (!(r >= 0.98 * was)) return false; was = r; }
      return true;
    }
    // The part of an end past v: the integrand is g = q^r (c0 + c1 q + c2 q²), q = exp(−v), fitted there; its integral
    // to v = ∞ is exact. Tried at several v, keeping the one that agrees best with the next one plus the panel between.
    // Returns { v, k, e }, or { diverged } / { imprecise } / { undefined }.
    function powerTail(f, end, area) {
      const { map, v0, vEnd } = end; if (growing(end.list)) return { diverged: true };
      // cut short where the integrand could not be evaluated: it has no value there, or is too large a number
      if (end.stop) return end.stop === 'hole' && map[0] < 0 ? { undefined: true } : { imprecise: true };
      const g = (w) => f(map[1] + map[2] * w) * w;
      const fit = (v) => {
        // at the distances d, 2d, 4d, 8d (inwards), d being one floating point holds exactly
        let d = Math.exp(map[0] * v); if (map[0] < 0) d = Math.abs(map[1] + map[2] * d - map[1]);
        v = map[0] * Math.log(d);
        const y = [0, 1, 2, 3].map((i) => g(d * Math.pow(2, -map[0] * i)));
        const same = y.every((z) => Number.isFinite(z) && z !== 0 && (z > 0) === (y[0] > 0)); if (!same) return null;
        const l = [0, 1, 2].map((i) => Math.log(y[i + 1] / y[i]) / LN2);
        const r1 = 2 * l[0] - l[1], r2 = 2 * l[1] - l[2], r = (4 * r1 - r2) / 3;
        const z = [0, 1, 2].map((i) => y[i] * Math.pow(2, -i * r));
        const c2 = (z[2] - 3 * z[1] + 2 * z[0]) / 6, c1 = z[1] - z[0] - 3 * c2, c0 = z[0] - c1 - c2;
        return { v, r, k: r > 0 ? c0 / r + c1 / (r + 1) + c2 / (r + 2) : NaN };
      };
      const open = map[0] > 0 || map[1] === 0; // floating point reaches as far as it can count, not only to the spacing around s
      const n = Math.min(open ? 24 : 100, Math.floor((vEnd - v0) / LN4));
      const fits = []; for (let i = n; i >= 0; i--) { const v = vEnd - i * LN4; if (v - 3 * LN2 >= v0 - 1e-9) fits.push(fit(v)); }
      const good = fits.filter((x) => x);
      if (good.length < 3) return { imprecise: true };
      // the exponent: where two neighbouring fits agree best
      let best = null;
      for (let i = 0; i + 1 < fits.length; i++) if (fits[i] && fits[i + 1]) { const d = Math.abs(fits[i].r - fits[i + 1].r); if (!best || d < best.d) best = { d, r: fits[i].r }; }
      if (!best) return { imprecise: true };
      if (open) {
        const last = good[good.length - 1], half = fit((Math.max(v0, 0) + last.v) / 2);
        if (half && last.v > 100 && Math.abs(last.r) > 1e-8 && Math.abs(last.r - half.r) > 0.1 * Math.abs(last.r)) {
          // the exponent itself fades like m/v: the integrand is 1/(d·ln(d)^m), which has a value only for m > 1
          const m = last.r * last.v;
          return last.r < 0.05 && m <= 1.005 ? { diverged: true } : { imprecise: true };
        }
      }
      if (best.r < -1e-4 && best.d < 0.1 * Math.abs(best.r)) return { diverged: true };
      if (best.r <= 1e-8) return best.d < 1e-6 ? { diverged: true } : { imprecise: true };
      const gap = [];
      for (let i = 0; i + 1 < fits.length; i++) {
        if (!fits[i] || !fits[i + 1]) { gap.push(NaN); continue; }
        const p = panel(f, map, fits[i].v, fits[i + 1].v);
        gap.push(p.bad ? NaN : Math.abs(fits[i].k - fits[i + 1].k - p.k) + 1e-16 * Math.abs(fits[i].k));
      }
      // not before a place the integrand does not pass smoothly, such as a jump right beside the end (rounding of the distance apart)
      let from = -Infinity;
      for (const p of end.list) if (p.e > Math.max(1e-11 * area, 2e-15 * Math.abs(map[1]) / Math.exp(map[0] * (map[0] > 0 ? p.a : p.b)) * p.s)) from = p.b;
      let out = null;
      for (let i = 0; i < gap.length && !(out && out.e <= 1e-12 * area); i++) { // the first good enough: further out there is only more rounding
        if (!Number.isFinite(gap[i]) || fits[i].v < from - 1e-9) continue;
        // the steps still to come add up like a geometric series
        const next = Number.isFinite(gap[i + 1]) ? gap[i + 1] : gap[i], before = i && Number.isFinite(gap[i - 1]) ? gap[i - 1] : gap[i];
        const rate = gap[i] <= 1e-12 * Math.abs(fits[i].k) ? 0.9 : Math.min(0.9999, gap[i] / before);
        const e = Math.max(gap[i], next) / (1 - rate);
        if (!out || e < out.e) out = { v: fits[i].v, k: fits[i].k, e };
      }
      return out || { imprecise: true };
    }
    // The part of an end where the integrand changes sign for ever: the half-waves between its zeros, summed as an
    // alternating series (repeated means). { v, k, e } with v where the first zero is, or { diverged } / { imprecise }.
    function waveTail(f, end) {
      const { map, v0, list } = end, far = map[0] > 0;
      // t grows towards the end
      const F = (t) => { tick(); return far ? f(map[1] + map[2] * t) : f(map[1] + map[2] / t) / (t * t); };
      const fail = { imprecise: true };
      // the height of the waves (in t) along the way: no value unless it dies away, none trusted if it comes back
      const block = []; for (let i = 0; i < list.length; i += 5) { let m = 0; for (const p of list.slice(i, i + 5)) m = Math.max(m, p.high); block.push([list[i].a, m]); }
      const first = list.findIndex((p) => p.turns); if (first < 0) return fail;
      const heights = block.filter((x) => x[0] >= list[first].a).map((x) => x[1]); if (heights.length < 2) return fail;
      const zero = (t, dt) => {
        let a = t, fa = F(a), n = 0;
        while (n++ < 4000) {
          let b = a + dt; const fb = F(b); if (!Number.isFinite(fb)) return NaN;
          if (fa !== 0 && fb !== 0 && (fa > 0) !== (fb > 0)) {
            for (let i = 0; i < 80; i++) { const m = (a + b) / 2; if (m <= a || m >= b) break; const fm = F(m); if ((fm > 0) === (fa > 0) && fm !== 0) a = m; else b = m; }
            return (a + b) / 2;
          }
          a = b; fa = fb;
        }
        return NaN;
      };
      const t0 = Math.exp(Math.max(v0, list[first].a));
      let dt = t0 * 0.02, z0 = NaN, gap = NaN, found = false;
      for (let i = 0; i < 14 && !found; i++) {
        z0 = zero(t0, dt); if (Number.isNaN(z0)) return fail;
        const z1 = zero(z0 + 0.05 * dt, dt), z2 = zero(z0 + 0.007 * dt, dt / 7); gap = z1 - z0;
        if (gap >= 4 * dt && Math.abs(z1 - z2) <= 1e-6 * gap) found = true; else dt = Math.min(dt / 5, gap > 0 ? gap / 6 : dt / 5);
      }
      if (!found) return fail;
      const N = 48, part = [], sums = []; let z = z0, sum = 0, area = 0, err = 0;
      for (let i = 0; i < N; i++) {
        const nz = zero(z + 0.05 * gap, gap / 6); if (Number.isNaN(nz)) return fail;
        const m = (z + nz) / 2, p = gk(F, z, m), q = gk(F, m, nz), I = p[0] + q[0];
        if (!Number.isFinite(I) || I === 0 || (i && (I > 0) === (part[i - 1] > 0))) return fail;
        gap = nz - z; z = nz; sum += I; area += Math.abs(I); err += p[1] + q[1]; part.push(I); sums.push(sum);
      }
      const late = block.filter((x) => x[0] >= Math.log(z)).map((x) => x[1]);
      const fall = Math.abs(part[N - 1] / part[N / 2 - 1]);
      const left = late.length ? late[late.length - 1] / heights[0] : 1;
      if (fall > 0.98 && left > 0.01) return far && end.vEnd > 100 && left >= 0.8 ? { diverged: true } : fail;
      if (late.length && Math.max(...late) > 1.5 * heights[0]) return fail;
      const mean = (to) => { let r = sums.slice(8, to); while (r.length > 1) r = r.slice(1).map((x, i) => (x + r[i]) / 2); return r[0]; };
      const k = mean(N), e = Math.max(Math.abs(k - mean(N - 3)), Math.abs(k - mean(N - 8))) + err;
      return { v: Math.log(z0), k, e, s: area };
    }
    // Where |f| is largest in a panel that no amount of halving resolves, if f is unbounded there; undefined otherwise.
    function singularPoint(f, p) {
      const X = (u) => (p.map[0] ? p.map[1] + p.map[2] * Math.exp(p.map[0] * u) : u);
      let a = Math.min(X(p.a), X(p.b)), b = Math.max(X(p.a), X(p.b)); const w0 = b - a; a -= w0; b += w0;
      const size = (x) => { const v = Math.abs(f(x)); return Number.isNaN(v) ? -1 : v; };
      let s = (a + b) / 2;
      for (let i = 0; i < 40; i++) {
        const h = (b - a) / 32; let m = -2;
        for (let j = 0; j <= 32; j++) { tick(); const x = a + j * h, v = size(x); if (v > m) { m = v; s = x; } }
        if (m === Infinity || h <= 1e-17 * Math.abs(s) || h === 0) break;
        a = s - h; b = s + h;
      }
      const wide = w0 * Math.pow(2, p.depth), base = Math.min(Math.abs(s) || wide, wide); // the scale of the panel this one came from
      return [1, -1].some((d) => { const z = [1e-5, 1e-6, 1e-7, 1e-8, 1e-9].map((q) => size(s + d * q * base)); return z[0] >= 0 && z.every((v, i) => i === 0 || v > 1.01 * z[i - 1]); }) ? s : undefined;
    }
    // The integral over consecutive cuts. { k } or { diverged } / { imprecise } / { undefined } / { cut } (a point to cut at first).
    function integrateCuts(f, cuts, eco, waves) {
      let list = [], ends = [], area = 0; const add = (p) => { list.push(p); area += p.s; };
      const plain = [0, 0, 1];
      for (let i = 0; i + 1 < cuts.length; i++) {
        let p = cuts[i], q = cuts[i + 1];
        if (p === -Infinity || q === Infinity) {
          const s = p === -Infinity ? q : p, dir = p === -Infinity ? -1 : 1, D = Math.max(1, Math.abs(s));
          ends.push({ map: [1, s, dir], v0: Math.log(D), vMax: 700 });
          if (dir > 0) q = s + D; else p = s - D;
        }
        const L = q - p, h = L / 64;
        if (eco) {
          const four = [0, 1, 2, 3].map((j) => panel(f, plain, p + j * L / 4, j === 3 ? q : p + (j + 1) * L / 4));
          const s = four.reduce((t, x) => t + x.s, 0);
          if (four.every((x) => !x.bad) && four.reduce((t, x) => t + x.e, 0) <= 1e-13 * s && s > 0) { four.forEach(add); continue; }
        }
        // the panels must meet exactly, also where floating point is coarse
        const n = eco ? 8 : 62, from = p + h, to = q - h; let x0 = from;
        for (let j = 1; j <= n; j++) { const x1 = j === n ? to : from + 62 * h * j / n; add(panel(f, plain, x0, x1)); x0 = x1; }
        for (const [s, dir, m] of [[p, 1, from], [q, -1, to]]) {
          const near = Math.abs(s) * 1.4e-14, d = Math.abs(m - s); // closer than near, the distance from s is mostly rounding
          if (h <= 64 * near) add(panel(f, plain, Math.min(s, m), Math.max(s, m)));
          else ends.push({ map: [-1, s, dir], v0: -Math.log(d), vMax: s === 0 ? 700 : -Math.log(near), edge: m });
        }
      }
      if (list.some((p) => p.bad === 15)) return { undefined: true };
      let k0 = 0, e0 = 0;
      for (const end of ends) area += march(f, end, area, eco);
      for (const end of ends) {
        if (end.edge !== undefined) {
          // nothing special at this end: one panel in x does better than the logarithmic ones, and they agree
          const p = panel(f, plain, Math.min(end.map[1], end.edge), Math.max(end.map[1], end.edge));
          let k = 0, e = 0; for (const x of end.list) { k += x.k; e += x.e; }
          // (on a short range far from 0 the logarithmic ones stop early and their distances are rounded: allow for both)
          const rest = end.state === 'limit' && end.list.length ? 2 * end.list[end.list.length - 1].top : 0;
          const coarse = 4e-16 * Math.abs(end.map[1]) / Math.abs(end.edge - end.map[1]);
          if (!p.bad && !end.stop && p.e <= 2e-11 * area && Math.abs(p.k - k) <= e + rest + (1e-12 + coarse) * area) { list.push(p); continue; }
        }
        if (end.state === 'done' && !end.waves && !(waves && end.span >= 5)) { list.push(...end.list); continue; }
        const t = end.waves || (waves && end.span >= 5) ? waveTail(f, end) : powerTail(f, end, area);
        if (t.diverged || t.undefined) return t;
        if (t.imprecise) {
          // no sign changes, yet the mean height grows: whatever the details, the area does too
          const n = end.list.length, m = Math.floor(n / 2), one = n && end.list[n - 1].sign && end.list.every((p) => p.sign === end.list[n - 1].sign);
          if (one && n > 40 && end.vEnd > 100 && end.list.slice(m).every((p, i) => i === 0 || p.s > end.list[m + i - 1].s)) return { diverged: true };
          return t;
        }
        k0 += t.k; e0 += t.e; area += t.s || Math.abs(t.k);
        let at = end.v0;
        for (const p of end.list) if (p.b <= t.v + 1e-9) { list.push(p); at = p.b; }
        if (t.v > at + 1e-9) list.push(panel(f, end.map, at, t.v));
      }
      const inside = (s) => s !== undefined && s > cuts[0] && s < cuts[cuts.length - 1] && !cuts.includes(s);
      let count = list.length, was = Infinity, stall = 0;
      for (;;) {
        let k = k0, e = e0, bad = false; area = Math.abs(k0);
        for (const p of list) { k += p.k; e += p.e; area += p.s; if (p.bad) bad = true; }
        const goal = Math.max(INT_GOAL * Math.abs(k), INT_ROUND * area), right = !bad && e <= Math.max(INT_ACCEPT * Math.abs(k), INT_ROUND_ACCEPT * area);
        // a spike of both signs within one panel cancels in the sum without being resolved
        const spike = (p) => p.wave && p.depth < 60 && p.s > goal && p.top * (p.b - p.a) > 5 * p.s;
        // good enough and no longer improving: what is left is the rounding in the integrand itself
        stall = e > 0.7 * was ? stall + 1 : 0; was = e;
        if (right && (e - e0 <= goal || stall >= 3) && !list.some(spike)) return { k, area };
        // where halving gains nothing: is the integrand unbounded there?
        let worst = null; for (const p of list) if (!p.seen && (!worst || p.q > worst.q) && (slow(p, 8) || (p.depth % 4 === 0 && slow(p, 8, 0.4)))) worst = p;
        if (worst) { const s = singularPoint(f, worst); if (inside(s)) return { cut: s }; worst.seen = true; }
        // halve the panels with the largest errors, as many as it takes for the rest to add up to little
        const errors = list.map((p) => p.e).sort((x, y) => x - y); let share = 0, rest = 0;
        for (const x of errors) { rest += x; if (rest > goal / 2) break; share = x; }
        const next = []; let split = 0;
        for (const p of list) {
          if (p.done || !(p.bad || p.e > share || spike(p)) || (!p.bad && p.e <= 4e-15 * p.s && !spike(p))) { next.push(p); continue; }
          if (p.bad === 15) return p.map[0] ? { imprecise: true } : { undefined: true };
          const m = (p.a + p.b) / 2, last = !(m > p.a && m < p.b);
          if (p.depth === 30 || last) { const s = singularPoint(f, p); if (inside(s)) return { cut: s }; if (p.bad) return { imprecise: true }; }
          if (p.depth >= 60 || last) { p.done = true; next.push(p); continue; }
          const l = panel(f, p.map, p.a, m, p), r = panel(f, p.map, m, p.b, p); split++;
          // Next to a point where the integrand is not smooth the two rules can agree by chance, and a half that is
          // wrong looks exact. So a half is believed only when halving no longer changed the sum by much; until
          // then what it did change, or a part of the error before, is the measure.
          if (!p.bad && !l.bad && !r.bad) { const off = Math.max(0.3 * Math.abs(p.k - l.k - r.k), p.rough ? 0.2 * p.e : 0); if (l.e + r.e < 0.2 * off) { l.e = Math.max(l.e, off); r.e = Math.max(r.e, off); } }
          next.push(l, r);
        }
        count += 2 * split;
        if (split && count <= INT_PANELS) { list = next; continue; }
        if (right) return { k, area };
        return split && !waves && ends.some((x) => x.span >= 5) ? { retry: true } : { imprecise: true };
      }
    }
    // how: { eco } a cheaper look for an integrand that is itself slow (an integral inside an integral);
    // { zero } the integrand may well be 0 everywhere. Without it, finding nothing but zeros is not an answer: exp(−(x−1e9)²)
    // is 0 in floating point at every point tried.
    function integrate(f, a, b, how) {
      how = how || {};
      if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
      if (a === b) return 0;
      if (a > b) return -integrate(f, b, a, how);
      let cuts = a < 0 && b > 0 ? [a, 0, b] : [a, b], waves = false;
      for (let i = 0; i < 12; i++) {
        const r = integrateCuts(f, cuts, how.eco, waves);
        if (r.cut !== undefined) { cuts = cuts.concat(r.cut).sort((x, y) => x - y); continue; }
        if (r.retry) { waves = true; continue; }
        if (r.diverged) { diverged = true; return NaN; }
        if (r.undefined) return NaN;
        if (r.imprecise || (r.area === 0 && !how.zero)) break;
        return Math.abs(r.k) <= 4e-16 * r.area ? 0 : r.k; // the parts cancel to the last digit
      }
      imprecise = true; return NaN;
    }
    // Numerical derivative of order 1–4 by Richardson-extrapolated central differences.
    function derivative(f, x, order) {
      order = order || 1; if (![1, 2, 3, 4].includes(order)) return NaN;
      const D = (h) => {
        if (order === 1) return (f(x + h) - f(x - h)) / (2 * h);
        if (order === 2) return (f(x + h) - 2 * f(x) + f(x - h)) / (h * h);
        if (order === 3) return (f(x + 2 * h) - 2 * f(x + h) + 2 * f(x - h) - f(x - 2 * h)) / (2 * h * h * h);
        return (f(x + 2 * h) - 4 * f(x + h) + 6 * f(x) - 4 * f(x - h) + f(x - 2 * h)) / (h * h * h * h);
      };
      const h0 = (order === 1 ? 1e-2 : order === 2 ? 5e-2 : 1e-1) * Math.max(1, Math.abs(x));
      const T = []; let h = h0;
      for (let i = 0; i < 6; i++) { T[i] = [D(h)]; for (let j = 1; j <= i; j++) T[i][j] = T[i][j - 1] + (T[i][j - 1] - T[i - 1][j - 1]) / (Math.pow(4, j) - 1); h /= 2; }
      return T[5][5];
    }
    // Root of f near x0 (secant, then bracket + bisection), or in [a, b] (Brent-style).
    // Whether x, where a search stopped, is a root: not a pole or a jump the search closed in on.
    function isRoot(f, x) {
      const r = Math.abs(f(x));
      if (r === 0) return true;
      return [1e-3, 1e-6].some((k) => { const d = k * (Math.abs(x) || 1); return r <= 1e-6 * Math.min(Math.abs(f(x - d)), Math.abs(f(x + d))); });
    }
    function findRoot(f, a, b) {
      if (b === undefined) {
        const x0 = a; const tries = [x0, x0 * 1.1 + 0.1, x0 - 1, x0 + 1, 0.1, 1, -1, 10];
        for (const s0 of tries) {
          let x1 = s0, x2 = s0 + (Math.abs(s0) > 1e-6 ? s0 * 1e-3 : 1e-3), f1 = f(x1);
          if (!Number.isFinite(f1)) continue;
          for (let i = 0; i < 100; i++) {
            const f2 = f(x2); if (!Number.isFinite(f2)) { x2 = (x1 + x2) / 2; continue; }
            if (f2 === 0 || Math.abs(x2 - x1) < 1e-15 * Math.max(1, Math.abs(x2))) { if (isRoot(f, x2)) return x2; break; }
            const d = f2 - f1; if (d === 0) break;
            const x3 = x2 - f2 * (x2 - x1) / d; x1 = x2; f1 = f2; x2 = x3; if (!Number.isFinite(x2)) break;
          }
        }
        return NaN;
      }
      let fa = f(a), fb = f(b); if (!Number.isFinite(fa) || !Number.isFinite(fb)) return NaN;
      if (fa === 0) return a; if (fb === 0) return b; if ((fa > 0) === (fb > 0)) return NaN;
      // a sign change at a pole or a jump is not a root: there the value never gets small
      const small = 1e-9 * Math.max(Math.abs(fa), Math.abs(fb));
      const root = (x) => (Math.abs(f(x)) <= small ? x : NaN);
      for (let i = 0; i < 300; i++) {
        let m = b - fb * (b - a) / (fb - fa); if (!(m > Math.min(a, b) && m < Math.max(a, b)) || i % 4 === 3) m = (a + b) / 2;
        const fm = f(m); if (fm === 0 || Math.abs(b - a) < 1e-15 * Math.max(1, Math.abs(m))) return root(m);
        if ((fm > 0) === (fa > 0)) { a = m; fa = fm; } else { b = m; fb = fm; }
      }
      return root((a + b) / 2);
    }

    return {
      factmod, digamma, gammainc, gammaincc, betainc, gammapdf, gammacdf, gammainv, betapdf, betacdf, betainv,
      chi2pdf, chi2cdf, chi2inv, tpdf, tcdf, tinv, fpdf, fcdf, finv, binompdf, binomcdf, poisspdf, poisscdf,
      exppdf, expcdf, expinv, lognpdf, logncdf, logninv, weibpdf, weibcdf, weibinv, geompdf, geomcdf, hygepdf, nbinpdf,
      erfinv, expint, ei, si, ci, besselj, bessely, besseli, besselk, ellipk, ellipe, ellipf, ellipeinc, polylog,
      _integrate: integrate, _takeDiverged: takeDiverged, _takeImprecise: takeImprecise, _derivative: derivative, _findRoot: findRoot,
      _tick: tick, _onTick: (fn) => { onTick = fn; },
      gcd, lcm, fact, binom, perm, isprime, nextprime, prevprime, primepi, nthprime, phi, sigma, tau, mu,
      omega, bigomega, radical: rad, lpf, gpf, carmichael, powmod, modinv, crt, fib, lucas, catalan, bell, partitions,
      stirling1, stirling2, derange, digitsum, digitalroot, numdigits, reversenum, collatz, legendre, jacobi,
      ord, primroot, isqrt, issquare, isperfect,
      gamma, lgamma, beta: betafn, erf, erfc, normcdf, normpdf, norminv, zeta, li, lambertw,
      sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
      atan2: Math.atan2,
    };
  })();

  /* ---- values beyond plain numbers: complex numbers, lists (vectors) and matrices ----
   * A list is a JS array of values, a matrix an array of equal-length arrays. Complex numbers
   * are Cx objects; a complex result whose imaginary part is exactly 0 becomes a plain number. */
  const VAL = (function () {
    class Cx { constructor(re, im) { this.re = re; this.im = im; } }
    const isC = (v) => v instanceof Cx;
    const isA = Array.isArray;
    const isM = (v) => isA(v) && v.length > 0 && v.every(isA);
    const C = (v) => (isC(v) ? v : new Cx(Number(v), 0));
    const simp = (c) => (c.im === 0 ? c.re : c);
    const cadd = (a, b) => simp(new Cx(a.re + b.re, a.im + b.im));
    const csub = (a, b) => simp(new Cx(a.re - b.re, a.im - b.im));
    const cmul = (a, b) => simp(new Cx(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re));
    const cdiv = (a, b) => { const d = b.re * b.re + b.im * b.im; return simp(new Cx((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d)); };
    const cabs = (a) => Math.hypot(a.re, a.im);
    const carg = (a) => Math.atan2(a.im, a.re);
    const cexp = (a) => { const r = Math.exp(a.re); return simp(new Cx(r * Math.cos(a.im), r * Math.sin(a.im))); };
    const cln = (a) => simp(new Cx(Math.log(cabs(a)), carg(a)));
    const cpow = (a, b) => {
      if (a.re === 0 && a.im === 0) return (b.re > 0 || (b.re === 0 && b.im === 0 && false)) ? 0 : (b.re === 0 && b.im === 0 ? 1 : NaN);
      if (b.im === 0 && Number.isInteger(b.re) && Math.abs(b.re) <= 64) { let r = new Cx(1, 0); let base = a; let n = Math.abs(b.re); while (n) { if (n & 1) r = C(cmul(r, base)); base = C(cmul(base, base)); n >>= 1; } return b.re < 0 ? cdiv(new Cx(1, 0), r) : simp(r); }
      return cexp(C(cmul(b, C(cln(a)))));
    };
    const csqrt = (a) => { const r = cabs(a); const re = Math.sqrt((r + a.re) / 2); const im = Math.sign(a.im || 1) * Math.sqrt((r - a.re) / 2); return simp(new Cx(re, a.im === 0 && a.re >= 0 ? 0 : im)); };
    const csin = (a) => simp(new Cx(Math.sin(a.re) * Math.cosh(a.im), Math.cos(a.re) * Math.sinh(a.im)));
    const ccos = (a) => simp(new Cx(Math.cos(a.re) * Math.cosh(a.im), -Math.sin(a.re) * Math.sinh(a.im)));
    const ctan = (a) => cdiv(C(csin(a)), C(ccos(a)));
    const csinh = (a) => simp(new Cx(Math.sinh(a.re) * Math.cos(a.im), Math.cosh(a.re) * Math.sin(a.im)));
    const ccosh = (a) => simp(new Cx(Math.cosh(a.re) * Math.cos(a.im), Math.sinh(a.re) * Math.sin(a.im)));
    const ctanh = (a) => cdiv(C(csinh(a)), C(ccosh(a)));
    // Equal for comparisons: the same number, or within 1e-12 of each other relative to their size
    // (0.1 + 0.2 == 0.3). Mirrors Values::close in PHP.
    function close(a, b) {
      if (a === b) return true;
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      return Math.abs(a - b) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b));
    }
    // The remainder as in mathematics: the sign of the divisor (-7 mod 3 = 2, 7 mod -3 = -2); none for a
    // divisor of 0. A quotient within 1e-12 of a whole number counts as whole. Mirrors Values::modFloor.
    function modFloor(a, b) {
      if (Number.isNaN(a) || Number.isNaN(b) || b === 0 || !Number.isFinite(a) || !Number.isFinite(b)) return NaN;
      const r = a % b;
      if (r === 0) return 0;
      const q = a / b, n = Math.round(q);
      if (n !== 0 && Math.abs(q) < 1e9 && Math.abs(q - n) <= 1e-12 * Math.abs(n)) return 0;
      return ((r < 0) !== (b < 0)) ? r + b : r;
    }
    // n-th root on the real numbers: none for n = 0, nor for a negative x unless n is an odd whole number.
    function root(x, n) {
      if (Number.isNaN(x) || Number.isNaN(n) || n === 0) return NaN;
      if (x >= 0) return x === 0 && n < 0 ? Infinity : Math.pow(x, 1 / n);
      if (Number.isFinite(n) && Math.floor(n) === n && n % 2 !== 0) return -Math.pow(-x, 1 / n);
      return NaN;
    }
    // Round half away from zero to d decimal places (d < 0: tens, hundreds…), as ROUND does in spreadsheets:
    // −2.5 → −3, 1.005 → 1.01. The digits rounded are those of the shortest decimal that reads back as x,
    // not of its binary value. d is cut to a whole number toward zero. Mirrors Values::roundDec.
    function roundDec(x, d) {
      if (d === undefined) d = 0;
      if (Number.isNaN(x) || Number.isNaN(d) || !Number.isFinite(d)) return NaN;
      if (!Number.isFinite(x) || x === 0) return x;
      d = Math.max(-400, Math.min(400, Math.trunc(d)));
      const a = Math.abs(x);
      let s = '';
      for (let p = 1; p <= 17; p++) { s = a.toExponential(p - 1); if (Number(s) === a) break; }
      const [m, e] = s.split('e');
      const digits = m.replace('.', '');
      const point = Number(e) + 1;
      const keep = point + d;
      if (keep >= digits.length) return x;
      if (keep < 0) return x < 0 ? -0 : 0;
      let kept = keep === 0 ? '0' : digits.slice(0, keep);
      if (digits[keep] >= '5') {
        const k = kept.split(''); let i = k.length - 1;
        while (i >= 0 && k[i] === '9') { k[i] = '0'; i--; }
        if (i < 0) k.unshift('1'); else k[i] = String(Number(k[i]) + 1);
        kept = k.join('');
      }
      const r = Number(kept + 'e' + (point - keep));
      return x < 0 ? -r : r;
    }
    // Math.pow with a real result where mathematics has one: a negative base to a whole power, and to 1/n for
    // an odd whole n ((-8)^(1/3) = -2); NaN for the rest. 1 to any power is 1. Mirrors Values::rpow.
    function rpow(a, b) {
      if (a === 1) return 1;
      if (a < 0 && Math.floor(b) !== b) {
        if (Number.isNaN(b) || !Number.isFinite(b)) return NaN;
        const n = 1 / b, r = Math.round(n);
        if (r !== 0 && r % 2 !== 0 && Math.abs(n - r) <= 1e-9 * Math.abs(r)) return -Math.pow(-a, b);
        return NaN;
      }
      if (a === 0 && b < 0) return Infinity;
      return Math.pow(a, b);
    }
    // Scalar binary operation on numbers or complex values.
    function scalarBin(op, a, b) {
      if (!isC(a) && !isC(b)) {
        return op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : op === '%' ? modFloor(a, b) : op === '^' ? rpow(a, b)
          : op === '<' ? +(a < b && !close(a, b)) : op === '<=' ? +(a < b || close(a, b)) : op === '>' ? +(a > b && !close(a, b)) : op === '>=' ? +(a > b || close(a, b))
          : op === '==' ? +close(a, b) : op === '!=' ? +(Number.isNaN(a) || Number.isNaN(b) || !close(a, b)) : NaN;
      }
      const A = C(a), B = C(b);
      if (op === '+') return cadd(A, B); if (op === '-') return csub(A, B); if (op === '*') return cmul(A, B); if (op === '/') return cdiv(A, B);
      if (op === '^') {
        // a real negative base with a real exponent stays real in plain arithmetic; complex only when asked
        return cpow(A, B);
      }
      if (op === '==') return +(close(A.re, B.re) && close(A.im, B.im)); if (op === '!=') return +(!close(A.re, B.re) || !close(A.im, B.im));
      return NaN;
    }
    // Element-wise with broadcasting: scalar ⊕ list, list ⊕ list (same length), matrix likewise.
    function bin(op, a, b) {
      if (isA(a) || isA(b)) {
        if (isA(a) && isA(b)) { if (a.length !== b.length) return NaN; return a.map((x, i) => bin(op, x, b[i])); }
        return isA(a) ? a.map((x) => bin(op, x, b)) : b.map((y) => bin(op, a, y));
      }
      return scalarBin(op, a, b);
    }
    function neg(a) { if (isA(a)) return a.map(neg); if (isC(a)) return simp(new Cx(-a.re, -a.im)); return -a; }
    // Lift a numeric function over lists/matrices; complex arguments use cfn when given.
    function lift(fn, cfn) {
      const f = function (x) {
        if (typeof x === 'number' && arguments.length === 1) return fn(x); // the usual case, without the detour
        const args = Array.from(arguments);
        const ai = args.findIndex(isA);
        if (ai >= 0) return args[ai].map((x) => { const a2 = args.slice(); a2[ai] = x; return f.apply(null, a2); });
        if (args.some(isC)) return cfn ? cfn.apply(null, args.map(C)) : NaN;
        return fn.apply(null, args);
      };
      return f;
    }
    const flat = (args) => { const out = []; const walk = (v) => { if (isA(v)) v.forEach(walk); else out.push(v); }; args.forEach(walk); return out; };
    const nums = (args) => { const f = flat(args); return f.every((x) => typeof x === 'number') ? f : null; };
    // The list functions take plain numbers: a complex number or a nested list where a
    // number is needed gives NaN (the PHP port does the same) instead of a text like
    // "0[object Object]" (REVIEW 2026-10-04 5).
    const reals = (v) => (isA(v) && v.every((x) => typeof x === 'number') ? v : null);
    // How many numbers one value may hold: mmul(trans(seq(0, 10000)), list(seq(0, 10000)))
    // asked for a hundred million cells; beyond this a list or matrix is NaN (REVIEW 2026-10-04 中2).
    const MAX_ELEMENTS = 1000000;
    const tooBig = (v) => flat([v]).length > MAX_ELEMENTS;
    const tick = ML._tick;
    function sumv() { const f = flat(Array.from(arguments)); let acc = 0; for (const x of f) acc = scalarBin('+', acc, x); return acc; }
    function prodv() { const f = flat(Array.from(arguments)); let acc = 1; for (const x of f) acc = scalarBin('*', acc, x); return acc; }
    const count = function () { return flat(Array.from(arguments)).length; };
    function mean() { const f = nums(Array.from(arguments)); if (!f || !f.length) return NaN; return f.reduce((a, b) => a + b, 0) / f.length; }
    function sorted(args) { const f = nums(args); return f ? f.slice().sort((a, b) => a - b) : null; }
    function median() { const f = sorted(Array.from(arguments)); if (!f || !f.length) return NaN; const m = f.length >> 1; return f.length % 2 ? f[m] : (f[m - 1] + f[m]) / 2; }
    function mode() { const f = sorted(Array.from(arguments)); if (!f || !f.length) return NaN; let best = f[0], bc = 0, cur = f[0], c = 0; for (const x of f) { if (x === cur) c++; else { cur = x; c = 1; } if (c > bc) { bc = c; best = cur; } } return best; }
    function ss(f) { const m = f.reduce((a, b) => a + b, 0) / f.length; return f.reduce((a, x) => a + (x - m) * (x - m), 0); }
    function variance() { const f = nums(Array.from(arguments)); return f && f.length > 1 ? ss(f) / (f.length - 1) : NaN; }
    function varp() { const f = nums(Array.from(arguments)); return f && f.length ? ss(f) / f.length : NaN; }
    const stdev = function () { return Math.sqrt(variance.apply(null, arguments)); };
    const stdevp = function () { return Math.sqrt(varp.apply(null, arguments)); };
    function gmean() { const f = nums(Array.from(arguments)); if (!f || !f.length || f.some((x) => x <= 0)) return NaN; return Math.exp(f.reduce((a, x) => a + Math.log(x), 0) / f.length); }
    function hmean() { const f = nums(Array.from(arguments)); if (!f || !f.length || f.some((x) => x <= 0)) return NaN; return f.length / f.reduce((a, x) => a + 1 / x, 0); }
    function wmean(x, w) { x = reals(x); w = reals(w); if (!x || !w || x.length !== w.length || !x.length) return NaN; let sw = 0, s = 0; for (let i = 0; i < x.length; i++) { s += x[i] * w[i]; sw += w[i]; } return s / sw; }
    // Percentile with linear interpolation between order statistics (p from 0 to 1, like PERCENTILE.INC).
    function percentile(x, p) { const f = sorted([x]); if (!f || !f.length || !(p >= 0 && p <= 1)) return NaN; const h = (f.length - 1) * p; const lo = Math.floor(h); return lo + 1 < f.length ? f[lo] + (h - lo) * (f[lo + 1] - f[lo]) : f[lo]; }
    function skew(x) { const f = nums([x]); if (!f || f.length < 3) return NaN; const n = f.length, m = f.reduce((a, b) => a + b, 0) / n; const s = Math.sqrt(ss(f) / (n - 1)); return n / ((n - 1) * (n - 2)) * f.reduce((a, v) => a + Math.pow((v - m) / s, 3), 0); }
    function kurt(x) { const f = nums([x]); if (!f || f.length < 4) return NaN; const n = f.length, m = f.reduce((a, b) => a + b, 0) / n; const s2 = ss(f) / (n - 1); const k4 = f.reduce((a, v) => a + Math.pow(v - m, 4), 0) / (s2 * s2); return n * (n + 1) / ((n - 1) * (n - 2) * (n - 3)) * k4 - 3 * (n - 1) * (n - 1) / ((n - 2) * (n - 3)); }
    function pairs(x, y) { x = reals(x); y = reals(y); if (!x || !y || x.length !== y.length || x.length < 2) return null; return [x, y]; }
    function cov(x, y) { const p = pairs(x, y); if (!p) return NaN; const n = x.length, mx = mean(x), my = mean(y); let s = 0; for (let i = 0; i < n; i++) s += (x[i] - mx) * (y[i] - my); return s / (n - 1); }
    function corr(x, y) { const c = cov(x, y); return c / (stdev(x) * stdev(y)); }
    function slope(x, y) { return cov(x, y) / variance(x); }
    function intercept(x, y) { return mean(y) - slope(x, y) * mean(x); }
    function rsq(x, y) { const r = corr(x, y); return r * r; }
    // Cash flows: npv(r, cf) as NPV() in a spreadsheet, the first value one period away; irr(cf) with cf[0] at time 0; mirr(cf, finance rate, reinvestment rate).
    function npv(r, cf) { cf = reals(cf); if (!cf) return NaN; let s = 0; for (let t = 0; t < cf.length; t++) s += cf[t] / Math.pow(1 + r, t + 1); return s; }
    function irr(cf, guess) {
      cf = reals(cf); if (!cf || cf.length < 2) return NaN; const f = (r) => { let s = 0; for (let t = 0; t < cf.length; t++) s += cf[t] / Math.pow(1 + r, t); return s; };
      const r0 = ML._findRoot(f, guess === undefined ? 0.1 : guess); if (Number.isFinite(r0) && r0 > -1) return r0;
      return ML._findRoot(f, -0.9999, 10);
    }
    function mirr(cf, fr, rr) { cf = reals(cf); if (!cf || cf.length < 2) return NaN; const n = cf.length - 1; let pvNeg = 0, fvPos = 0; for (let t = 0; t <= n; t++) { if (cf[t] < 0) pvNeg += cf[t] / Math.pow(1 + fr, t); else fvPos += cf[t] * Math.pow(1 + rr, n - t); } return Math.pow(-fvPos / pvNeg, 1 / n) - 1; }
    // Lists
    const list = function () { const out = Array.from(arguments); return tooBig(out) ? NaN : out; };
    function seq(a, b, st) { if (st === undefined) st = 1; if (!(st !== 0) || !Number.isFinite(a) || !Number.isFinite(b) || Math.abs((b - a) / st) > 1e6) return NaN; const out = []; for (let x = a; st > 0 ? x <= b + 1e-12 : x >= b - 1e-12; x += st) out.push(x); return out; }
    function at(v, i, j) { if (!isA(v) || !Number.isInteger(i) || i < 1 || i > v.length) return NaN; const r = v[i - 1]; return j === undefined ? r : at(r, j); }
    function sortv(v) { const f = sorted([v]); return f || NaN; }
    function cumsum(v) { v = reals(v); if (!v) return NaN; let s = 0; return v.map((x) => (s += x)); }
    // running maximum / minimum: cummax(prices) is the peak so far, for drawdowns
    function cummax(v) { v = reals(v); if (!v) return NaN; let m = -Infinity; return v.map((x) => (m = Math.max(m, x))); }
    function cummin(v) { v = reals(v); if (!v) return NaN; let m = Infinity; return v.map((x) => (m = Math.min(m, x))); }
    function diffv(v) { v = reals(v); if (!v || v.length < 2) return NaN; return v.slice(1).map((x, i) => x - v[i]); }
    // Vectors and matrices
    function dot(u, v) { if (!isA(u) || !isA(v) || u.length !== v.length) return NaN; let s = 0; for (let i = 0; i < u.length; i++) s = scalarBin('+', s, scalarBin('*', u[i], isC(v[i]) ? new Cx(v[i].re, -v[i].im) : v[i])); return s; }
    function cross(u, v) { u = reals(u); v = reals(v); if (!u || !v || u.length !== 3 || v.length !== 3) return NaN; return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; }
    function norm(v) { if (!isA(v)) return isC(v) ? cabs(v) : Math.abs(v); const f = flat([v]); return Math.sqrt(f.reduce((a, x) => a + (isC(x) ? x.re * x.re + x.im * x.im : x * x), 0)); }
    const shape = (M) => (isM(M) && M.every((r) => r.length === M[0].length) ? [M.length, M[0].length] : null);
    function trans(M) { const sh = shape(M); if (!sh) return isA(M) ? M.map((x) => [x]) : NaN; return M[0].map((_, j) => M.map((r) => r[j])); }
    function mmul(A, Bm) {
      const a = shape(A); const b = isM(Bm) ? shape(Bm) : (isA(Bm) ? [Bm.length, 1] : null); if (!a || !b || a[1] !== b[0]) return NaN;
      // the product's size is known before any of it is computed: refuse what would not fit
      if (a[0] * b[1] > MAX_ELEMENTS || !nums([A, Bm])) return NaN;
      const Bmat = isM(Bm) ? Bm : Bm.map((x) => [x]);
      const out = A.map((r) => Bmat[0].map((_, j) => { tick(); return r.reduce((s, x, k) => s + x * Bmat[k][j], 0); }));
      return isM(Bm) ? out : out.map((r) => r[0]);
    }
    function lu(M) {
      const sh = shape(M); if (!sh || sh[0] !== sh[1] || !nums([M])) return null; const n = sh[0]; const A = M.map((r) => r.slice()); const perm = A.map((_, i) => i); let sign = 1;
      for (let k = 0; k < n; k++) {
        let p = k; for (let i = k + 1; i < n; i++) if (Math.abs(A[i][k]) > Math.abs(A[p][k])) p = i;
        if (A[p][k] === 0) return { A, perm, sign: 0, n };
        if (p !== k) { [A[p], A[k]] = [A[k], A[p]]; [perm[p], perm[k]] = [perm[k], perm[p]]; sign = -sign; }
        for (let i = k + 1; i < n; i++) { tick(); A[i][k] /= A[k][k]; for (let j = k + 1; j < n; j++) A[i][j] -= A[i][k] * A[k][j]; }
      }
      return { A, perm, sign, n };
    }
    function det(M) { const L = lu(M); if (!L) return NaN; if (L.sign === 0) return 0; let d = L.sign; for (let i = 0; i < L.n; i++) d *= L.A[i][i]; return d; }
    function luSolve(L, b) { const n = L.n; const y = new Array(n); for (let i = 0; i < n; i++) { tick(); let s = b[L.perm[i]]; for (let j = 0; j < i; j++) s -= L.A[i][j] * y[j]; y[i] = s; } const x = new Array(n); for (let i = n - 1; i >= 0; i--) { tick(); let s = y[i]; for (let j = i + 1; j < n; j++) s -= L.A[i][j] * x[j]; x[i] = s / L.A[i][i]; } return x; }
    function linsolve(M, b) { const L = lu(M); b = reals(b); if (!L || L.sign === 0 || !b || b.length !== L.n) return NaN; return luSolve(L, b); }
    function inv(M) { const L = lu(M); if (!L || L.sign === 0) return NaN; const cols = []; for (let j = 0; j < L.n; j++) { const e = new Array(L.n).fill(0); e[j] = 1; cols.push(luSolve(L, e)); } return trans(cols); }
    function trace(M) { const sh = shape(M); if (!sh || sh[0] !== sh[1] || !nums([M])) return NaN; let s = 0; for (let i = 0; i < sh[0]; i++) s += M[i][i]; return s; }
    function eye(n) { if (!Number.isInteger(n) || n < 1 || n > 100) return NaN; return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))); }
    // Complex helpers exposed as functions
    const re = (a) => (isC(a) ? a.re : a); const im = (a) => (isC(a) ? a.im : 0);
    const conj = (a) => (isC(a) ? simp(new Cx(a.re, -a.im)) : a);
    const arg = (a) => (isC(a) ? carg(a) : Math.atan2(0, a));
    const polar = (r, t) => simp(new Cx(r * Math.cos(t), r * Math.sin(t)));
    return {
      Cx, isC, isA, isM, C, simp, bin, neg, lift, flat, modFloor, root, rpow, roundDec,
      complexFns: { sqrt: csqrt, exp: cexp, ln: cln, abs: cabs, sin: csin, cos: ccos, tan: ctan, sinh: csinh, cosh: ccosh, tanh: ctanh, pow: (a, b) => cpow(a, b), log: (a) => cdiv(C(cln(a)), new Cx(Math.LN10, 0)) },
      aggregates: { sum: sumv, prod: prodv, count, len: count, mean, median, mode, var: variance, stdev, varp, stdevp, gmean, hmean, wmean, percentile, quantile: percentile, skew, kurt, cov, corr, slope, intercept, rsq, npv, irr, mirr, list, seq, at, sort: sortv, cumsum, cummax, cummin, diff: diffv, dot, cross, norm, trans, mmul, det, inv, trace, eye, linsolve, re, im, conj, arg, polar },
    };
  })();
  /* MATHLIB-END */
  // Scalar maths lifted over lists; the complex-aware ones also take complex numbers.
  const CF = VAL.complexFns;
  const MATHBASE = {
    sqrt: [Math.sqrt, CF.sqrt], cbrt: [Math.cbrt], abs: [Math.abs, CF.abs], round: [(x, d) => VAL.roundDec(x, d)],
    floor: [Math.floor], ceil: [Math.ceil], trunc: [Math.trunc], sign: [Math.sign],
    exp: [Math.exp, CF.exp], ln: [Math.log, CF.ln], log: [(x) => Math.log10(x), CF.log], log2: [Math.log2],
    sin: [Math.sin, CF.sin], cos: [Math.cos, CF.cos], tan: [Math.tan, CF.tan], asin: [Math.asin], acos: [Math.acos], atan: [Math.atan],
    pow: [VAL.rpow, CF.pow], mod: [VAL.modFloor], hypot: [Math.hypot],
    root: [VAL.root],
    logb: [(x, b) => (b === 1 ? NaN : Math.log(x) / Math.log(b))], roundto: [(x, d) => VAL.roundDec(x, d)],
    frac: [(x) => x - Math.trunc(x)], clamp: [(x, lo, hi) => Math.min(Math.max(x, lo), hi)],
    deg: [(r) => r * 180 / Math.PI], rad: [(d) => d * Math.PI / 180],
    sec: [(x) => 1 / Math.cos(x)], csc: [(x) => 1 / Math.sin(x)], cot: [(x) => 1 / Math.tan(x)],
    sinh: [Math.sinh, CF.sinh], cosh: [Math.cosh, CF.cosh], tanh: [Math.tanh, CF.tanh],
    and: [(a, b) => +(!!a && !!b)], or: [(a, b) => +(!!a || !!b)], xor: [(a, b) => +(!!a !== !!b)], not: [(a) => +!a],
  };
  // How many values each scalar function takes [least, most]: an extra one used to be dropped
  // without a word -- round(2.675, 2) gave 3. Mirrors FormulaCompiler::BASE_ARITY.
  const BASE_ARITY = {
    round: [1, 2], roundto: [2, 2], pow: [2, 2], mod: [2, 2], root: [2, 2], logb: [2, 2],
    and: [2, 2], or: [2, 2], xor: [2, 2], clamp: [3, 3], hypot: [1, Infinity],
  };
  const FUN = {};
  Object.keys(ML).forEach((k) => { if (k[0] !== '_') FUN[k] = VAL.lift(ML[k], CF[k]); });
  Object.keys(MATHBASE).forEach((k) => { FUN[k] = VAL.lift(MATHBASE[k][0], MATHBASE[k][1]); });
  Object.assign(FUN, VAL.aggregates);
  // min/max take numbers or lists
  FUN.min = function () { return Math.min.apply(null, VAL.flat(Array.from(arguments))); };
  FUN.max = function () { return Math.max.apply(null, VAL.flat(Array.from(arguments))); };
  // gcd/lcm of numbers or of a whole list: lcm(seq(1, 20, 1))
  FUN.gcd = function () { return ML.gcd.apply(null, VAL.flat(Array.from(arguments))); };
  FUN.lcm = function () { return ML.lcm.apply(null, VAL.flat(Array.from(arguments))); };
  // Forms that bind a variable or pick a branch; evalAST handles them. The table entries only
  // let the parser accept the names (and give the non-binding meaning where there is one).
  FUN.integral = FUN.deriv = FUN.solve = FUN.if = FUN.piecewise = () => NaN;
  // complex results on purpose: csqrt(-4) = 2i, cln(-1) = iπ, cpow(-8, 1/3) = 1 + 1.732i
  FUN.csqrt = (x) => CF.sqrt(VAL.C(x)); FUN.cln = (x) => CF.ln(VAL.C(x)); FUN.cpow = (a, b) => CF.pow(VAL.C(a), VAL.C(b));
  // sum(k, a, b, expr) Σ · prod(k, a, b, expr) Π · integral(x, a, b, expr) ∫ · deriv(x, at, expr[, order])
  // · solve(x, guess, expr) or solve(x, lo, hi, expr): the x that makes expr = 0.
  const BINDER_ARITY = { sum: [4], prod: [4], integral: [4], deriv: [3, 4], solve: [3, 4] };
  const LOOP_MAX = 1000000;
  // Whether a node mentions the name anywhere inside it.
  function mentionsVar(n, name) {
    if (!n || typeof n !== 'object') return false;
    if (n.type === 'var' && n.name === name) return true;
    return Object.keys(n).some((k) => { const v = n[k]; return Array.isArray(v) ? v.some((x) => mentionsVar(x, name)) : (v && typeof v === 'object' ? mentionsVar(v, name) : false); });
  }
  function isBinder(n, scope) {
    if (n.type !== 'call') return false;
    const kind = n.name.toLowerCase();
    const ar = BINDER_ARITY[kind];
    if (!(!!ar && ar.includes(n.args.length) && n.args[0].type === 'var')) return false;
    // sum(a, b, c, d) with four values is the total of the four, not Σ: a counter
    // always appears in the expression it counts through. Taken as Σ, 1..4 summed
    // to 8 instead of 10, on the screen and in the export alike (REVIEW P7/C1).
    // A counter that is not used in what it counts -- sum(k, 1, n, 1), "1 added n
    // times" -- is still a counter when there is no value of that name to add up.
    if ((kind === 'sum' || kind === 'prod') && !mentionsVar(n.args[3], n.args[0].name)) {
      return !!scope && !Object.prototype.hasOwnProperty.call(scope, n.args[0].name);
    }
    return true;
  }
  // Which argument is the body (the part the counter lives in).
  function binderBody(n) { const k = n.name.toLowerCase(); return k === 'deriv' ? n.args[2] : n.args[n.args.length - 1]; }
  // Whether a formula is slow to evaluate: another sum, product, integral, derivative or equation inside it, or a function that is one.
  function isSlow(n) { return !!n && ((n.type === 'call' && (isBinder(n) || /^(bessel|polylog)/i.test(n.name) || n.args.some(isSlow))) || isSlow(n.arg) || isSlow(n.l) || isSlow(n.r)); }
  // Whether an integrand found to be 0 wherever it was looked at can be taken to be 0: a factor of it is, or nothing
  // in it fades to 0 the way exp(−x²) does (which is 0 in floating point nearly everywhere, and still has an area).
  const NO_FADING = ['if', 'piecewise', 'min', 'max', 'abs', 'sign', 'floor', 'ceil', 'trunc', 'round', 'roundto', 'frac', 'mod', 'clamp', 'sqrt', 'and', 'or', 'xor', 'not'];
  function mayBeZero(n, k, scope) {
    const factor = (m) => (!mentionsVar(m, k) ? evalAST(m, scope) === 0 : m.type === 'unary' ? factor(m.arg)
      : m.type === 'bin' && (m.op === '*' ? factor(m.l) || factor(m.r) : m.op === '/' ? factor(m.l) : (m.op === '+' || m.op === '-') && factor(m.l) && factor(m.r)));
    const steady = (m) => m.type === 'num' || m.type === 'const' || m.type === 'var' || (m.type === 'unary' ? steady(m.arg)
      : m.type === 'bin' ? steady(m.l) && steady(m.r) && (m.op !== '^' || m.r.type === 'num') : NO_FADING.includes(m.name.toLowerCase()) && m.args.every(steady));
    return factor(n) || steady(n);
  }
  let binderDepth = 0; // how many of these are being worked out, one inside another
  function evalBinder(n, scope) { binderDepth++; try { return evalBinderIn(n, scope); } finally { binderDepth--; } }
  function evalBinderIn(n, scope) {
    const k = n.args[0].name; const kind = n.name.toLowerCase();
    const body = binderBody(n);
    const inner = Object.assign({}, scope);
    const f = (x) => { inner[k] = x; const v = evalAST(body, inner); return typeof v === 'number' ? v : NaN; };
    if (kind === 'sum' || kind === 'prod') {
      const a = evalAST(n.args[1], scope); const b = evalAST(n.args[2], scope);
      if (!Number.isFinite(a) || !Number.isFinite(b) || b - a > LOOP_MAX) return NaN;
      let acc = kind === 'sum' ? 0 : 1;
      for (let i = Math.ceil(a); i <= b; i++) { inner[k] = i; const v = evalAST(body, inner); acc = VAL.bin(kind === 'sum' ? '+' : '*', acc, v); }
      return acc;
    }
    if (kind === 'integral') { const a = evalAST(n.args[1], scope), b = evalAST(n.args[2], scope); if (typeof a !== 'number' || typeof b !== 'number') return NaN; return ML._integrate(f, a, b, { eco: binderDepth > 1 || isSlow(body), zero: mayBeZero(body, k, scope) }); }
    if (kind === 'deriv') { const x0 = evalAST(n.args[1], scope); const ord = n.args.length === 4 ? evalAST(n.args[3], scope) : 1; return ML._derivative(f, x0, ord); }
    if (kind === 'solve') {
      if (n.args.length === 3) return ML._findRoot(f, evalAST(n.args[1], scope));
      return ML._findRoot(f, evalAST(n.args[1], scope), evalAST(n.args[2], scope));
    }
    return NaN;
  }
  const truthy = (v) => (VAL.isC(v) ? v.re !== 0 || v.im !== 0 : !!v && !Number.isNaN(v));
  const CONST = { pi: Math.PI, e: Math.E, tau: Math.PI * 2, infinity: Infinity };
  // Named constants (CODATA 2018 / IAU / SI exact values). Lower-case lookup, like pi and e.
  const PCONST = {
    c_light: 299792458, h_planck: 6.62607015e-34, h_bar: 1.054571817e-34, g_newton: 6.67430e-11,
    k_boltz: 1.380649e-23, n_avo: 6.02214076e23, r_gas: 8.314462618, q_e: 1.602176634e-19,
    m_e: 9.1093837015e-31, m_p: 1.67262192369e-27, m_n: 1.67492749804e-27, u_amu: 1.66053906660e-27,
    eps_0: 8.8541878128e-12, mu_0: 1.25663706212e-6, k_coulomb: 8.9875517923e9, sigma_sb: 5.670374419e-8,
    alpha_fs: 7.2973525693e-3, a_bohr: 5.29177210903e-11, r_inf: 10973731.568160, f_faraday: 96485.33212,
    g_std: 9.80665, atm_pa: 101325, au_m: 149597870700, ly_m: 9460730472580800, pc_m: 3.0856775814913673e16,
    m_sun: 1.98847e30, m_earth: 5.9722e24, r_earth: 6371000, ev_j: 1.602176634e-19, cal_j: 4.184,
    euler_gamma: 0.5772156649015329, golden_ratio: 1.618033988749895, catalan_c: 0.915965594177219, apery_c: 1.2020569031595942,
  };
  Object.assign(CONST, PCONST);
  const PREC = { '<': 0, '<=': 0, '>': 0, '>=': 0, '==': 0, '!=': 0, '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '^': 3 };
  const CMP = ['<', '<=', '>', '>=', '==', '!='];

  function tokenize(s) {
    const toks = []; let i = 0; const n = s.length;
    while (i < n) {
      const c = s[i];
      if (/\s/.test(c)) { i++; continue; }
      if ((c >= '0' && c <= '9') || c === '.') {
        let j = i + 1;
        while (j < n && /[0-9.]/.test(s[j])) j++;
        if (j < n && (s[j] === 'e' || s[j] === 'E') && /[0-9+-]/.test(s[j + 1] || '')) { j++; if (j < n && (s[j] === '+' || s[j] === '-')) j++; while (j < n && /[0-9]/.test(s[j])) j++; }
        const numStr = s.slice(i, j);
        // the whole text must be one number: parseFloat("1.5.2") reads 1.5 and drops the rest (PHP refuses it)
        if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(numStr)) throw new Error('bad number');
        const v = parseFloat(numStr);
        if (isNaN(v)) throw new Error('bad number');
        // an imaginary literal: a number followed directly by i (3i, 2.5i) — not by a longer name
        if (s[j] === 'i' && !/[\p{L}\p{N}_]/u.test(s[j + 1] || '')) { toks.push({ t: 'num', v, imag: true }); i = j + 1; continue; }
        toks.push({ t: 'num', v }); i = j; continue;
      }
      if (/[\p{L}_]/u.test(c)) {
        let j = i + 1;
        while (j < n && /[\p{L}\p{N}_]/u.test(s[j])) j++;
        toks.push({ t: 'id', v: s.slice(i, j) }); i = j; continue;
      }
      const two = s.slice(i, i + 2);
      if (two === '<=' || two === '>=' || two === '==' || two === '!=') { toks.push({ t: 'op', v: two }); i += 2; continue; }
      if ('+-*/%^(),<>'.indexOf(c) >= 0) { toks.push({ t: 'op', v: c }); i++; continue; }
      throw new Error('unexpected "' + c + '"');
    }
    return toks;
  }

  // How much one calculation may ask for. A formula of a single line -- a sum
  // inside a sum, or besselj(0, 1e12) -- could keep the page busy for days, and a
  // collection shared with others froze their tab too (REVIEW C2).
  const MAX_EXPR = 10000, MAX_DEPTH = 300, BUDGET_MS = 1500;
  const BUDGET = { steps: 0, until: 0 };
  function tooLarge() { const e = new Error('The calculation is too large to finish.'); e.budget = true; return e; }
  // The long loops of the maths library look at the same clock (REVIEW 2026-10-04 高1).
  ML._onTick(() => { if (BUDGET.until && Date.now() > BUDGET.until) throw tooLarge(); });
  // One calculation from the page: evalAST with a clock on it.
  function evalTop(ast, scope) {
    BUDGET.steps = 0; BUDGET.until = Date.now() + BUDGET_MS;
    try { return evalAST(ast, scope); } finally { BUDGET.until = 0; }
  }
  function parseAST(src) {
    if (String(src || '').length > MAX_EXPR) throw new Error('The formula is too long.');
    const toks = tokenize(src);
    let depth = 0;
    let p = 0;
    const peek = () => toks[p];
    const next = () => toks[p++];
    const expect = (v) => { const t = next(); if (!t || t.v !== v) throw new Error('expected "' + v + '"'); };
    function pExpr() { return pCmp(); }
    // comparisons bind loosest and give 1 or 0: x > 5, a == b
    // A chain reads as in mathematics: 3 > 2 > 1 is 3 > 2 and 2 > 1 (as the server does).
    function pCmp() {
      let l = pAdd(); let out = null;
      while (peek() && peek().t === 'op' && CMP.includes(peek().v)) { const op = next().v; const r = pAdd(); const c = { type: 'bin', op, l, r }; out = out ? { type: 'call', name: 'and', args: [out, c] } : c; l = r; }
      return out || l;
    }
    function pAdd() { let l = pMul(); while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) { const op = next().v; l = { type: 'bin', op, l, r: pMul() }; } return l; }
    function pMul() { let l = pUnary(); while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) { const op = next().v; l = { type: 'bin', op, l, r: pUnary() }; } return l; }
    // Standard math precedence: '^' binds tighter than unary minus, so -x^2 = -(x^2), and
    // '^' is right-associative with a unary right operand so 2^-3 and 2^3^2 parse correctly.
    function pUnary() {
      if (++depth > MAX_DEPTH) throw new Error('The formula is nested too deeply.');
      try { const t = peek(); if (t && t.t === 'op' && (t.v === '+' || t.v === '-')) { next(); return { type: 'unary', op: t.v, arg: pUnary() }; } return pPow(); } finally { depth--; }
    }
    function pPow() { const l = pPrimary(); if (peek() && peek().t === 'op' && peek().v === '^') { next(); return { type: 'bin', op: '^', l, r: pUnary() }; } return l; }
    function pPrimary() {
      const t = next();
      if (!t) throw new Error('unexpected end');
      if (t.t === 'num') return t.imag ? { type: 'num', v: t.v, imag: true } : { type: 'num', v: t.v };
      if (t.t === 'op' && t.v === '(') { const e = pExpr(); expect(')'); return e; }
      if (t.t === 'id') {
        if (peek() && peek().t === 'op' && peek().v === '(') {
          next(); const args = [];
          if (!(peek() && peek().v === ')')) { args.push(pExpr()); while (peek() && peek().v === ',') { next(); args.push(pExpr()); } }
          expect(')');
          const fn = t.v.toLowerCase();
          if (!FUN[fn]) throw new Error('unknown function "' + t.v + '"');
          if (fn in MATHBASE) {
            const [lo, hi] = BASE_ARITY[fn] || [1, 1];
            if (args.length < lo || args.length > hi) throw new Error('wrong number of values for "' + t.v + '"');
          }
          return { type: 'call', name: t.v, args };
        }
        if (t.v.toLowerCase() in CONST) return { type: 'const', name: t.v };
        return { type: 'var', name: t.v };
      }
      throw new Error('unexpected "' + t.v + '"');
    }
    const ast = pExpr();
    if (p < toks.length) throw new Error('unexpected "' + toks[p].v + '"');
    return ast;
  }

  function applyBin(op, a, b) {
    if (typeof a === 'number' && typeof b === 'number') {
      // the fast path is the four operations only: % ^ and the comparisons live in VAL.scalarBin (one definition)
      if (op === '+') return a + b; if (op === '-') return a - b; if (op === '*') return a * b; if (op === '/') return a / b;
    }
    return VAL.bin(op, a, b);
  }
  // A value typed into an input box: a number, a list (1, 2, 3), a matrix (1, 2; 3, 4) or a complex number (3+4i).
  // In a typed value a bare i is the imaginary unit ("1+i"); in formulas i stays an ordinary variable.
  function parseValue(raw) {
    if (typeof raw === 'number' || Array.isArray(raw) || VAL.isC(raw)) return raw;
    const s = String(raw == null ? '' : raw).trim(); if (s === '') return NaN;
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s);
    const one = (x) => { const t = x.trim(); if (t === '') return NaN; try { return evalAST(parseAST(t), { i: new VAL.Cx(0, 1) }); } catch (e) { return NaN; } };
    if (s.indexOf(';') >= 0) return s.split(';').map((row) => row.split(/[,\s]+/).filter((x) => x !== '').map(one));
    if (/[,]/.test(s) || /\d\s+[-+]?\d/.test(s)) return s.split(/[,\s]+/).filter((x) => x !== '').map(one);
    return one(s);
  }
  function isNumericValue(v) { return typeof v === 'number'; }
  // What a variable holds: 'number' (the usual), 'list', 'matrix' or 'complex' — from its type, or
  // guessed from its default value ("1, 2, 3" is a list, "1, 2; 3, 4" a matrix, "3+4i" complex).
  function vkind(v) {
    if (v && (v.type === 'list' || v.type === 'matrix' || v.type === 'complex')) return v.type;
    const d = v && v.default != null ? String(v.default) : '';
    if (d.indexOf(';') >= 0) return 'matrix';
    if (d.indexOf(',') >= 0) return 'list';
    if (/(^|[\d+-])i$/.test(d.replace(/\s+/g, ''))) return 'complex';
    return 'number';
  }
  // The value of one input: a number for number variables, a parsed list/matrix/complex otherwise.
  // null when it cannot be read (so the result shows "—").
  function inputValue(v, raw) {
    if (raw === '' || raw == null) raw = v.default;
    if (raw === '' || raw == null) return null;
    if (vkind(v) === 'number') { const num = Number(raw); return isNaN(num) ? null : num; }
    const val = parseValue(raw);
    const bad = (x) => (Array.isArray(x) ? x.length === 0 || x.some(bad) : (typeof x === 'number' ? Number.isNaN(x) : !VAL.isC(x)));
    return bad(val) ? null : val;
  }
  // A result of any kind, as text: 12.5 · 3 + 4i · [1, 2, 3] · [1, 2; 3, 4]
  function fmtAny(v, dec, fmt) {
    if (Array.isArray(v)) return '[' + v.map((x) => (Array.isArray(x) ? x.map((y) => fmtAny(y, dec, fmt)).join(', ') : fmtAny(x, dec, fmt))).join(VAL.isM(v) ? '; ' : ', ') + ']';
    if (VAL.isC(v)) { const im = v.im; return fmt(v.re, dec) + (im < 0 ? ' − ' : ' + ') + fmt(Math.abs(im), dec) + 'i'; }
    return fmt(v, dec);
  }
  function valueOk(v) {
    if (Array.isArray(v)) return v.length > 0 && v.every(valueOk);
    if (VAL.isC(v)) return Number.isFinite(v.re) && Number.isFinite(v.im);
    return typeof v === 'number' && Number.isFinite(v);
  }
  function hasImag(n) { return !!n && (n.imag || (n.l && hasImag(n.l)) || (n.r && hasImag(n.r)) || (n.arg && hasImag(n.arg)) || (n.args && n.args.some(hasImag))); }

  function evalAST(n, scope) {
    if (BUDGET.until && (++BUDGET.steps & 4095) === 0 && Date.now() > BUDGET.until) throw tooLarge();
    switch (n.type) {
      case 'num': return n.imag ? VAL.simp(new VAL.Cx(0, n.v)) : n.v;
      case 'const': return CONST[n.name.toLowerCase()];
      case 'var':
        if (scope && Object.prototype.hasOwnProperty.call(scope, n.name)) { const v = scope[n.name]; return typeof v === 'number' ? v : (Array.isArray(v) || VAL.isC(v) ? v : Number(v)); }
        throw new Error('unknown variable "' + n.name + '"');
      case 'unary': { const a = evalAST(n.arg, scope); return n.op === '-' ? (typeof a === 'number' ? -a : VAL.neg(a)) : a; }
      case 'bin': return applyBin(n.op, evalAST(n.l, scope), evalAST(n.r, scope));
      case 'call': {
        const k = n.name.toLowerCase();
        if (isBinder(n, scope || {})) return evalBinder(n, scope);
        // if(condition, then, else) and piecewise(c1, v1, c2, v2, …, otherwise) only evaluate the branch taken
        if (k === 'if') { if (n.args.length !== 3) return NaN; const c = evalAST(n.args[0], scope); if (Array.isArray(c)) return VAL.bin('+', VAL.bin('*', c, evalAST(n.args[1], scope)), VAL.bin('*', VAL.bin('-', 1, c), evalAST(n.args[2], scope))); return truthy(c) ? evalAST(n.args[1], scope) : evalAST(n.args[2], scope); }
        if (k === 'piecewise') { for (let i = 0; i + 1 < n.args.length; i += 2) { if (truthy(evalAST(n.args[i], scope))) return evalAST(n.args[i + 1], scope); } return n.args.length % 2 ? evalAST(n.args[n.args.length - 1], scope) : NaN; }
        return FUN[k].apply(null, n.args.map((a) => evalAST(a, scope)));
      }
    }
    throw new Error('bad node');
  }

  function collectVars(n, out, seen) {
    if (n.type === 'var') { if (!seen[n.name]) { seen[n.name] = 1; out.push(n.name); } }
    else if (n.type === 'unary') collectVars(n.arg, out, seen);
    else if (n.type === 'bin') { collectVars(n.l, out, seen); collectVars(n.r, out, seen); }
    else if (n.type === 'call') {
      if (isBinder(n)) {
        // the bound variable is not an input: collect the other arguments, then the body with it hidden
        const body = binderBody(n); const k = n.args[0].name;
        n.args.slice(1).forEach((a) => { if (a !== body) collectVars(a, out, seen); });
        const was = seen[k]; seen[k] = 1;
        collectVars(body, out, seen);
        if (!was) delete seen[k];
      } else n.args.forEach((a) => collectVars(a, out, seen));
    }
    return out;
  }
  function extractVars(expr) { try { return collectVars(parseAST(expr), [], {}); } catch (e) { return []; } }

  // Numerically solve `expr` for `key` such that evaluating it (with the rest of
  // `scope` held fixed) equals `target`. `now` is the value the input holds: the
  // answer wanted is the one nearest to it, so the search starts there and works
  // outwards (secant method, then a scan for a sign change on either side), and an
  // answer of the other sign is given only when there is none of the same sign.
  // Only then come fixed seed points and a log-spaced scan of all magnitudes. Every
  // test is relative, because answers run from 1e-34 (Planck's constant) to 1e40: an
  // absolute tolerance accepted 0 for any of the small ones. Returns a finite
  // number, or null when no value can be shown to be a solution;
  // solveVar.late then tells whether that is only because the time was up.
  //
  // A slow formula takes seconds, and the page must not stand still for them: given a `job`
  // (solveJob()), the search throws PAUSE when its slice of time is used up. Called again with the
  // same job it runs through the values already known at once and goes on from there (solveInSlices).
  const SOLVE_MS = 3000, SLICE_MS = 50, PAUSE = {};
  function solveJob() { const t = Date.now(); return { known: new Map(), near: t + SOLVE_MS / 3, first: t + SOLVE_MS * 2 / 3, until: t + SOLVE_MS, slice: Infinity }; }
  async function solveInSlices(expr, scope, key, target, now, wanted) {
    const job = solveJob();
    for (;;) {
      job.slice = Date.now() + SLICE_MS;
      try { return solveVar(expr, scope, key, target, now, job); } catch (e) { if (e !== PAUSE) throw e; }
      await new Promise((go) => setTimeout(go));
      if (!wanted()) return null; // something else was typed meanwhile
    }
  }
  function solveVar(expr, scope, key, target, now, job) {
    const ast = parseAST(expr);
    job = job || solveJob();
    const until = job.until;
    const near = typeof now === 'number' && isFinite(now);
    solveVar.late = false;
    let limit = near ? job.first : until, short = false; // (the search from `now` must leave time for the others)
    const known = job.known; // a slow formula is worked out once for each value tried
    const f = (x) => {
      let v = known.get(x);
      if (v !== undefined) return v;
      if (Date.now() > limit) { if (limit === until) solveVar.late = true; else short = true; return NaN; }
      if (Date.now() > job.slice) throw PAUSE;
      BUDGET.steps = 0; BUDGET.until = Math.min(until, Date.now() + BUDGET_MS);
      try { v = evalAST(ast, Object.assign({}, scope, { [key]: x })); } catch (e) { return NaN; } finally { BUDGET.until = 0; }
      v = (typeof v === 'number' && isFinite(v)) ? v - target : NaN;
      known.set(x, v);
      return v;
    };
    const genuine = (x) => {
      if (!isFinite(x)) return false;
      const r = f(x);
      if (!isFinite(r)) return false;
      if (r === 0) {
        // exactly equal. Not an answer if it stays equal however far x is moved: the result
        // does not depend on this variable here, or it has saturated in rounding
        const far = x === 0 ? [1e3, -1e3, 1e6, -1e6] : [x * 1e3, x * 1e6];
        return !far.every((y) => f(y) === 0);
      }
      const at = Math.abs(r);
      // whatever else is true, what is shown must give the target
      if (target !== 0 && at > 1e-6 * Math.abs(target)) return false;
      return [1e-3, 1e-6].some((k) => {
        const d = x === 0 ? k : Math.abs(x) * k;
        const a = f(x - d), c = f(x + d);
        const low = Math.min(Math.abs(a), Math.abs(c));
        // x is within rounding of the root: moving it a little changes the result far more than it is off
        if (at <= 1e-6 * low) return true;
        // or the result already matches the target closely, and x sits on a crossing or a turning point
        return target !== 0 && at <= 1e-9 * Math.abs(target) && ((a < 0 && c > 0) || (a > 0 && c < 0) || (at < Math.abs(a) && at < Math.abs(c)));
      });
    };
    // The same equation turned over, 1/result = 1/target: a pole becomes an ordinary zero, so an
    // answer close to one (1/(1 - p) = 100) is no longer hidden behind it.
    const g = (x) => { const v = f(x); return v === 0 ? 0 : 1 / (v + target) - 1 / target; };
    const answer = (x) => (Math.abs(x) < 1e-7 && x !== 0 && f(0) === 0 && genuine(0) ? 0 : x);
    const secant = (x0, h = f) => {
      const goal = h === f ? target : 1 / target;
      let x1 = x0, x2 = x0 + (x0 !== 0 ? x0 * 1e-3 : 1e-3);
      let f1 = h(x1);
      if (!isFinite(f1)) return null;
      for (let i = 0; i < 80; i++) {
        const f2 = h(x2);
        if (!isFinite(f2)) { x2 = (x2 + x1) / 2; continue; }
        if (Math.abs(f2) <= 1e-13 * Math.abs(goal) && genuine(x2)) return answer(x2);
        if (f2 === 0 || Math.abs(x2 - x1) <= 1e-15 * Math.abs(x2)) break;
        const denom = f2 - f1;
        if (denom === 0) break;
        // as close as the rounding in the result lets it come
        if (Math.abs(x2 - x1) <= 1e-9 * Math.abs(x2) && Math.abs(f2) >= Math.abs(f1) && genuine(x1)) return answer(x1);
        const xNext = x2 - f2 * (x2 - x1) / denom;
        if (!isFinite(xNext) || Math.abs(xNext) > 1e40) break;
        x1 = x2; f1 = f2; x2 = xNext;
      }
      return genuine(x2) ? answer(x2) : null;
    };
    const crosses = (p, q) => (p < 0 && q > 0) || (p > 0 && q < 0);
    const halve = (lo, hi, h = f) => {
      let a = lo, b = hi, fa = h(a);
      for (let i = 0; i < 200 && a !== b; i++) {
        const m = (a + b) / 2;
        if (m === a || m === b) break;
        const fm = h(m);
        if (!isFinite(fm)) break;
        if (fm === 0) { a = b = m; break; }
        if ((fm > 0) === (fa > 0)) { a = m; fa = fm; } else b = m;
      }
      return [a, b];
    };
    // the solution between two points where the result lies on either side of the target. The sign
    // also changes at a pole, and a solution may hide between a pole and the points beside it:
    // then close in on the pole from both sides.
    const between = (lo, hi) => {
      const [a, b] = halve(lo, hi);
      for (const x of a === b ? [a] : [a, b]) if (genuine(x)) return x;
      for (const end of [lo, hi]) {
        let x1 = end, f1 = f(end);
        for (let d = (end - a) / 2; Math.abs(d) > 1e-13 * Math.abs(a) && Math.abs(d) > 1e-300; d /= 2) {
          const x2 = a + d, f2 = f(x2);
          if (!isFinite(f2)) break;
          if (f2 === 0 && genuine(x2)) return x2;
          if (crosses(f1, f2)) { const [p, q] = halve(x1, x2); for (const x of p === q ? [p] : [p, q]) if (genuine(x)) return x; }
          x1 = x2; f1 = f2;
        }
      }
      return null;
    };
    // both ends on the same side of the target, but the result has changed sign: it went through 0
    // or through a pole, and on the way to a pole it may have met the target
    const flips = (p, q) => target !== 0 && (p + target > 0) !== (q + target > 0) && (p > 0) === (q > 0);
    const beyond = (lo, hi) => { for (const x of halve(lo, hi, g)) if (genuine(x)) return x; return null; };
    let other = null; // a solution whose sign is not that of `now`
    const fits = (x) => { if (x === null) return false; if (!near || now === 0 || x === 0 || (x > 0) === (now > 0)) return true; if (other === null) other = x; return false; };
    if (near) {
      if (Math.abs(f(now)) <= 1e-13 * Math.abs(target) && genuine(now)) return now;
      const quick = secant(now);
      if (quick !== null && now !== 0 && quick / now > 0.5 && quick / now < 2) return quick;
      // outwards on both sides, by steps that grow from 0.1 % to a factor of 2
      const at = now === 0 ? (s, side) => side * 1e-6 * (Math.exp(s) - 1) : (s, side) => now * Math.exp(side * s);
      const ends = [1, -1].map((side) => ({ side, x: now, v: f(now), done: false }));
      // (a slow formula leaves time for the searches below)
      for (let s = 1e-3; s < 30 && Date.now() < job.near; s += Math.min(0.35 * s, 0.7)) {
        for (const e of ends) {
          if (e.done) continue;
          const x = at(s, e.side), v = f(x);
          if (v === 0 && genuine(x)) return x;
          const y = crosses(e.v, v) ? between(e.x, x) : flips(e.v, v) ? beyond(e.x, x) : null;
          if (y !== null) return answer(y);
          e.x = x; e.v = v;
        }
      }
      if (fits(quick)) return quick;
      if (target !== 0) { const x = secant(now, g); if (fits(x)) return x; }
      limit = until;
    }
    for (const x0 of [1, 2, 0.5, 10, 100, -1, -10, -100, 0.1, -0.5, 1000, -1000]) {
      const x = secant(x0);
      if (fits(x)) return x;
    }
    // nothing found by iteration: look for sign changes across the orders of magnitude
    const grid = [0];
    for (let k = -40; k <= 40; k++) for (const m of [1, 2, 5]) { grid.push(Number(m + 'e' + k), Number('-' + m + 'e' + k)); }
    grid.sort((p, q) => p - q);
    const values = grid.map(f);
    const spans = [];
    for (let i = 0; i < grid.length; i++) {
      if (values[i] === 0) spans.push([grid[i], grid[i]]);
      else if (i && crosses(values[i - 1], values[i])) spans.push([grid[i - 1], grid[i]]);
    }
    // positive answers first, then those nearest 1 in size
    const rank = (s) => (s[1] <= 0 ? 1000 : 0) + Math.abs(Math.log10(Math.abs(s[1] || s[0]) || 1e-99));
    spans.sort((p, q) => rank(p) - rank(q));
    for (const [lo, hi] of spans) {
      const x = lo === hi ? (genuine(lo) ? lo : null) : between(lo, hi);
      if (fits(x)) return x;
    }
    solveVar.late = other === null && (solveVar.late || short);
    return other;
  }

  function fmtV(v) { if (!isFinite(v)) return String(v); const nn = Number(v.toPrecision(12)); return String(nn); }

  function nodePrec(n) { return n.type === 'bin' ? PREC[n.op] : n.type === 'unary' ? 4 : 5; }
  function side(n, p, eq) { const np = nodePrec(n); const need = eq ? np <= p : np < p; return need ? '(' + pr(n) + ')' : pr(n); }
  function pr(n) {
    switch (n.type) {
      case 'num': return fmtV(n.v) + (n.imag ? 'i' : '');
      case 'var': return n.name;
      case 'const': return n.name;
      case 'unary': return n.op + side(n.arg, 4, false);
      case 'bin': {
        const p = PREC[n.op];
        const l = side(n.l, p, n.op === '^');
        const r = side(n.r, p, (n.op === '-' || n.op === '/' || n.op === '%'));
        return l + ' ' + n.op + ' ' + r;
      }
      case 'call': return n.name + '(' + n.args.map(pr).join(', ') + ')';
    }
    return '?';
  }

  /* ---------- Real-math rendering: AST → MathML (native, no external lib) ----------
   * Turns the machine-style expression (*, /, ^, sqrt, pi…) into proper notation:
   * fraction bars, raised exponents, radical signs, ×, π/τ. Emitted as a MathML
   * string and injected via v-html; browsers render it as genuine mathematics. */
  function mlEscape(s) { return String(s).replace(/[&<>]/g, function (c) { return c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'; }); }
  // Single letters are italicised (real variable style); word-length names stay upright and readable.
  function mlIdent(name) { return name.length > 1 ? '<mi mathvariant="normal">' + mlEscape(name) + '</mi>' : '<mi>' + mlEscape(name) + '</mi>'; }
  function mlParen(inner) { return '<mrow><mo>(</mo>' + inner + '<mo>)</mo></mrow>'; }
  const ML_GREEK = { pi: 'π', tau: 'τ' };
  // A child rendered as a fraction (or raised power) is already visually grouped, so it never needs parentheses.
  function mlSide(n, p, eq) {
    if (n.type === 'bin' && (n.op === '/' || n.op === '^')) return ml(n);
    const np = nodePrec(n);
    const need = eq ? np <= p : np < p;
    const s = ml(n);
    return need ? mlParen(s) : s;
  }
  function ml(n) {
    switch (n.type) {
      case 'num': return '<mn>' + mlEscape(fmtV(n.v)) + '</mn>' + (n.imag ? '<mi>i</mi>' : '');
      case 'var': return mlIdent(n.name);
      case 'const': { const k = n.name.toLowerCase(); return '<mi>' + mlEscape(ML_GREEK[k] || n.name) + '</mi>'; }
      case 'unary': return '<mo>' + (n.op === '-' ? '−' : '+') + '</mo>' + mlSide(n.arg, 4, false);
      case 'bin': {
        if (n.op === '/') return '<mfrac><mrow>' + ml(n.l) + '</mrow><mrow>' + ml(n.r) + '</mrow></mfrac>';
        if (n.op === '^') { const base = (n.l.type === 'bin' || n.l.type === 'unary') ? mlParen(ml(n.l)) : ml(n.l); return '<msup><mrow>' + base + '</mrow><mrow>' + ml(n.r) + '</mrow></msup>'; }
        const p = PREC[n.op];
        const l = mlSide(n.l, p, false);
        const r = mlSide(n.r, p, (n.op === '-' || n.op === '%'));
        const op = n.op === '%' ? '<mo lspace="0.28em" rspace="0.28em">mod</mo>' : '<mo>' + (OP_GLYPH[n.op] || '×') + '</mo>';
        return l + op + r;
      }
      case 'call': {
        const k = n.name.toLowerCase();
        if (k === 'sqrt' && n.args.length === 1) return '<msqrt>' + ml(n.args[0]) + '</msqrt>';
        if (k === 'cbrt' && n.args.length === 1) return '<mroot><mrow>' + ml(n.args[0]) + '</mrow><mn>3</mn></mroot>';
        if (k === 'root' && n.args.length === 2) return '<mroot><mrow>' + ml(n.args[0]) + '</mrow><mrow>' + ml(n.args[1]) + '</mrow></mroot>';
        if (k === 'abs' && n.args.length === 1) return '<mrow><mo>|</mo>' + ml(n.args[0]) + '<mo>|</mo></mrow>';
        if (k === 'fact' && n.args.length === 1) return '<mrow>' + mlSide(n.args[0], 5, true) + '<mo>!</mo></mrow>';
        if (k === 'binom' && n.args.length === 2) return '<mrow><mo>(</mo><mfrac linethickness="0"><mrow>' + ml(n.args[0]) + '</mrow><mrow>' + ml(n.args[1]) + '</mrow></mfrac><mo>)</mo></mrow>';
        if (k === 'floor' && n.args.length === 1) return '<mrow><mo>⌊</mo>' + ml(n.args[0]) + '<mo>⌋</mo></mrow>';
        if (k === 'ceil' && n.args.length === 1) return '<mrow><mo>⌈</mo>' + ml(n.args[0]) + '<mo>⌉</mo></mrow>';
        if (isBinder(n) && k === 'integral') {
          return '<mrow><msubsup><mo>∫</mo><mrow>' + ml(n.args[1]) + '</mrow><mrow>' + ml(n.args[2]) + '</mrow></msubsup>' + ml(n.args[3]) + '<mspace width="0.2em"/><mi mathvariant="normal">d</mi>' + mlIdent(n.args[0].name) + '</mrow>';
        }
        if (isBinder(n) && k === 'deriv') {
          const ord = n.args.length === 4 ? ml(n.args[3]) : null;
          const d = ord ? '<msup><mi mathvariant="normal">d</mi>' + ord + '</msup>' : '<mi mathvariant="normal">d</mi>';
          const dx = ord ? '<msup>' + mlIdent(n.args[0].name) + ord + '</msup>' : mlIdent(n.args[0].name);
          return '<mrow><mfrac><mrow>' + d + '</mrow><mrow><mi mathvariant="normal">d</mi>' + dx + '</mrow></mfrac>' + mlParen(ml(n.args[2])) + '<msub><mo>|</mo><mrow>' + mlIdent(n.args[0].name) + '<mo>=</mo>' + ml(n.args[1]) + '</mrow></msub></mrow>';
        }
        if (isBinder(n) && (k === 'sum' || k === 'prod')) {
          return '<mrow><munderover><mo>' + (k === 'sum' ? '∑' : '∏') + '</mo><mrow>' + mlIdent(n.args[0].name) + '<mo>=</mo>' + ml(n.args[1]) + '</mrow><mrow>' + ml(n.args[2]) + '</mrow></munderover>' + mlParen(ml(n.args[3])) + '</mrow>';
        }
        const args = n.args.map(function (a) { return ml(a); }).join('<mo>,</mo>');
        return '<mi mathvariant="normal">' + mlEscape(n.name) + '</mi><mo>(</mo>' + args + '<mo>)</mo>';
      }
    }
    return '';
  }
  const OP_GLYPH = { '+': '+', '-': '−', '*': '×', '<': '<', '<=': '≤', '>': '>', '>=': '≥', '==': '=', '!=': '≠' };
  function mathmlOf(ast) { return '<math xmlns="http://www.w3.org/1998/Math/MathML">' + ml(ast) + '</math>'; }

  /* ---------- AST -> Canvas 2D typesetting (mirrors ml()/mlSide() above) ----------
   * Rasterising the MathML itself (svg foreignObject -> Image -> canvas) taints the canvas —
   * Chromium refuses to export pixels derived from foreignObject content, even same-origin. This
   * draws the same fraction bars / radicals / raised exponents directly with Canvas 2D primitives
   * (fillText + strokes only, nothing loaded from an image), so the exported picture matches what
   * the app displays on screen without ever touching an <img>/<svg>.
   * Returns a layout box: {w, above, below, draw(x, yBaseline)}. */
  function cLayout(ctx, n, size) {
    const REG = ''; const ITAL = 'italic ';
    function font(style, sz) { return style + Math.max(1, sz) + 'px Georgia, "Times New Roman", serif'; }
    function textBox(text, style, sz) {
      ctx.font = font(style, sz);
      const w = ctx.measureText(text).width;
      return { w, above: sz * 0.72, below: sz * 0.22, draw(x, y) { ctx.font = font(style, sz); ctx.fillText(text, x, y); } };
    }
    function hbox(parts) {
      const w = parts.reduce((s, p) => s + p.w, 0);
      const above = parts.length ? Math.max.apply(null, parts.map((p) => p.above)) : size * 0.72;
      const below = parts.length ? Math.max.apply(null, parts.map((p) => p.below)) : size * 0.22;
      return { w, above, below, draw(x, y) { let cx = x; parts.forEach((p) => { p.draw(cx, y); cx += p.w; }); } };
    }
    function parenWrap(inner, sz) { return hbox([textBox('(', REG, sz), inner, textBox(')', REG, sz)]); }
    function nprec(nd) { return nd.type === 'bin' ? PREC[nd.op] : nd.type === 'unary' ? 4 : 5; }
    function side(nd, p, eq, sz) {
      if (nd.type === 'bin' && (nd.op === '/' || nd.op === '^')) return build(nd, sz);
      const need = eq ? nprec(nd) <= p : nprec(nd) < p;
      const b = build(nd, sz);
      return need ? parenWrap(b, sz) : b;
    }
    function radical(inner, sz, indexStr) {
      const hookW = sz * 0.5; const barH = Math.max(1, sz * 0.06); const pad = sz * 0.15;
      const above = inner.above + sz * 0.25; const below = inner.below;
      const w = hookW + inner.w + pad * 2 + (indexStr ? sz * 0.35 : 0);
      const ix = indexStr ? sz * 0.35 : 0;
      return {
        w, above, below,
        draw(x, y) {
          ctx.save();
          ctx.strokeStyle = '#111111'; ctx.lineWidth = barH; ctx.lineJoin = 'round';
          ctx.beginPath();
          ctx.moveTo(x + ix, y - inner.below - (inner.above + inner.below) * 0.12);
          ctx.lineTo(x + ix + hookW * 0.35, y + inner.below * 0.6);
          ctx.lineTo(x + ix + hookW * 0.6, y - above);
          ctx.lineTo(x + ix + hookW + inner.w + pad * 2, y - above);
          ctx.stroke();
          ctx.restore();
          if (indexStr) { ctx.font = font(REG, sz * 0.5); ctx.fillText(indexStr, x, y - above * 0.7); }
          inner.draw(x + ix + hookW * 0.6 + pad, y);
        },
      };
    }
    function build(nd, sz) {
      switch (nd.type) {
        case 'num': return textBox(fmtV(nd.v) + (nd.imag ? 'i' : ''), REG, sz);
        case 'var': return textBox(nd.name, nd.name.length === 1 ? ITAL : REG, sz);
        case 'const': { const k = nd.name.toLowerCase(); return textBox(ML_GREEK[k] || nd.name, REG, sz); }
        case 'unary': return hbox([textBox(nd.op === '-' ? '−' : '+', REG, sz), side(nd.arg, 4, false, sz)]);
        case 'bin': {
          if (nd.op === '/') {
            const num = build(nd.l, sz * 0.92); const den = build(nd.r, sz * 0.92);
            const w = Math.max(num.w, den.w) + sz * 0.3; const gap = sz * 0.12; const barW = Math.max(1, sz * 0.06);
            return {
              w, above: num.above + num.below + gap + barW, below: den.above + den.below + gap + barW,
              draw(x, y) {
                num.draw(x + (w - num.w) / 2, y - gap - barW - num.below);
                den.draw(x + (w - den.w) / 2, y + gap + barW + den.above);
                ctx.save(); ctx.beginPath(); ctx.lineWidth = barW; ctx.strokeStyle = '#111111';
                ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.stroke(); ctx.restore();
              },
            };
          }
          if (nd.op === '^') {
            const baseNeedsParen = nd.l.type === 'bin' || nd.l.type === 'unary';
            const base = baseNeedsParen ? parenWrap(build(nd.l, sz), sz) : build(nd.l, sz);
            const exp = build(nd.r, sz * 0.62);
            return { w: base.w + exp.w, above: base.above + exp.above * 0.55, below: base.below,
              draw(x, y) { base.draw(x, y); exp.draw(x + base.w, y - base.above * 0.55); } };
          }
          const p = PREC[nd.op];
          const l = side(nd.l, p, false, sz);
          const r = side(nd.r, p, (nd.op === '-' || nd.op === '%'), sz);
          const opStr = nd.op === '%' ? ' mod ' : (' ' + (OP_GLYPH[nd.op] || '×') + ' ');
          return hbox([l, textBox(opStr, REG, sz), r]);
        }
        case 'call': {
          const k = nd.name.toLowerCase();
          if (k === 'sqrt' && nd.args.length === 1) return radical(build(nd.args[0], sz), sz, null);
          if (k === 'cbrt' && nd.args.length === 1) return radical(build(nd.args[0], sz), sz, '3');
          if (k === 'root' && nd.args.length === 2) return radical(build(nd.args[0], sz), sz, pr(nd.args[1]));
          if (k === 'abs' && nd.args.length === 1) return hbox([textBox('|', REG, sz), build(nd.args[0], sz), textBox('|', REG, sz)]);
          const parts = [textBox(nd.name + '(', REG, sz)];
          nd.args.forEach((a, i) => { if (i > 0) parts.push(textBox(', ', REG, sz)); parts.push(build(a, sz)); });
          parts.push(textBox(')', REG, sz));
          return hbox(parts);
        }
      }
      return textBox('?', REG, sz);
    }
    return build(n, size);
  }

  function subst(n, scope) {
    switch (n.type) {
      case 'num': return n;
      case 'const': return { type: 'num', v: CONST[n.name.toLowerCase()] };
      case 'var': return { type: 'num', v: Number(scope[n.name]) };
      case 'unary': return { type: 'unary', op: n.op, arg: subst(n.arg, scope) };
      case 'bin': return { type: 'bin', op: n.op, l: subst(n.l, scope), r: subst(n.r, scope) };
      case 'call':
        if (isBinder(n)) {
          const inner = Object.assign({}, scope); delete inner[n.args[0].name]; const body = binderBody(n);
          return { type: 'call', name: n.name, args: n.args.map((a, i) => (i === 0 ? a : a === body ? substKeep(a, inner, n.args[0].name) : subst(a, scope))) };
        }
        return { type: 'call', name: n.name, args: n.args.map((a) => subst(a, scope)) };
    }
    return n;
  }
  // subst() for the body of a Σ/Π: the counter stays a variable.
  function substKeep(n, scope, keep) {
    if (n.type === 'var' && n.name === keep) return n;
    if (n.type === 'var') return { type: 'num', v: Number(scope[n.name]) };
    if (n.type === 'unary') return { type: 'unary', op: n.op, arg: substKeep(n.arg, scope, keep) };
    if (n.type === 'bin') return { type: 'bin', op: n.op, l: substKeep(n.l, scope, keep), r: substKeep(n.r, scope, keep) };
    if (n.type === 'call') return { type: 'call', name: n.name, args: n.args.map((a) => substKeep(a, scope, keep)) };
    if (n.type === 'const') return { type: 'num', v: CONST[n.name.toLowerCase()] };
    return n;
  }

  // Reduce ONE innermost operation whose operands are already numbers.
  function reduceStep(n) {
    if (n.type === 'num' || n.type === 'var' || n.type === 'const') return [n, false];
    if (n.type === 'unary') {
      if (n.arg.type === 'num') return [{ type: 'num', v: n.op === '-' ? -n.arg.v : n.arg.v }, true];
      const [a, ch] = reduceStep(n.arg); return [{ type: 'unary', op: n.op, arg: a }, ch];
    }
    if (n.type === 'bin') {
      if (n.l.type !== 'num') { const [l, ch] = reduceStep(n.l); if (ch) return [{ type: 'bin', op: n.op, l, r: n.r }, true]; }
      if (n.r.type !== 'num') { const [r, ch] = reduceStep(n.r); if (ch) return [{ type: 'bin', op: n.op, l: n.l, r }, true]; }
      if (n.l.type === 'num' && n.r.type === 'num') return [{ type: 'num', v: applyBin(n.op, n.l.v, n.r.v) }, true];
      return [n, false];
    }
    if (n.type === 'call' && (isBinder(n) || ['if', 'piecewise'].includes(n.name.toLowerCase()))) {
      // a whole Σ/Π/∫/if is one step: reduce its other arguments, then evaluate it at once
      const body = isBinder(n) ? binderBody(n) : null;
      for (let k = isBinder(n) ? 1 : 0; k < n.args.length; k++) { if (n.args[k] === body || n.args[k].type === 'num') continue; if (!isBinder(n)) break; const [a, ch] = reduceStep(n.args[k]); if (ch) { const args = n.args.slice(); args[k] = a; return [{ type: 'call', name: n.name, args }, true]; } }
      return [{ type: 'num', v: evalTop(n, {}) }, true];
    }
    if (n.type === 'call') {
      for (let k = 0; k < n.args.length; k++) {
        if (n.args[k].type !== 'num') { const [a, ch] = reduceStep(n.args[k]); if (ch) { const args = n.args.slice(); args[k] = a; return [{ type: 'call', name: n.name, args }, true]; } }
      }
      if (n.args.every((a) => a.type === 'num')) return [{ type: 'num', v: FUN[n.name.toLowerCase()].apply(null, n.args.map((a) => a.v)) }, true];
      return [n, false];
    }
    return [n, false];
  }

  // Emoji palette for the collection icon picker. Grouped by theme; the label is an
  // English translation key (t()-wrapped in the template) so ja/en both render.
  // Curated calculation/maths emoji shown as the first tab of the icon picker. The rest of
  // the palette is the full Unicode 14.0 set, fetched from /api/emoji when first opened.
  const ICONS = [
    { key: 'Calculation', tab: '🧮', e: '🧮 📐 📏 🔢 ➕ ➖ ✖️ ➗ 🟰 📊 📈 📉 💹 💲 💱 🔟'.split(' ') },
  ];

  /* FUNCHELP-BEGIN — generated from regibase-build/fb-data/funchelp.py */
  const FUNC_HELP = [{"g": "Basic", "s": "sqrt(x)", "t": "sqrt()", "d": "Square root"}, {"g": "Basic", "s": "cbrt(x)", "t": "cbrt()", "d": "Cube root"}, {"g": "Basic", "s": "root(x, n)", "t": "root()", "d": "n-th root"}, {"g": "Basic", "s": "abs(x)", "t": "abs()", "d": "Absolute value (magnitude of a complex number)"}, {"g": "Basic", "s": "exp(x)", "t": "exp()", "d": "e to the power x"}, {"g": "Basic", "s": "ln(x)", "t": "ln()", "d": "Natural logarithm"}, {"g": "Basic", "s": "log(x)", "t": "log()", "d": "Common logarithm (base 10)"}, {"g": "Basic", "s": "log2(x)", "t": "log2()", "d": "Binary logarithm (base 2)"}, {"g": "Basic", "s": "logb(x, b)", "t": "logb()", "d": "Logarithm of x to base b"}, {"g": "Basic", "s": "pow(a, b)", "t": "pow()", "d": "a to the power b (same as a^b)"}, {"g": "Basic", "s": "mod(a, b)", "t": "mod()", "d": "Remainder of a divided by b"}, {"g": "Basic", "s": "hypot(a, b, …)", "t": "hypot()", "d": "Square root of the sum of squares"}, {"g": "Basic", "s": "round(x)", "t": "round()", "d": "Round to the nearest integer"}, {"g": "Basic", "s": "roundto(x, d)", "t": "roundto()", "d": "Round to d decimal places"}, {"g": "Basic", "s": "floor(x)", "t": "floor()", "d": "Round down"}, {"g": "Basic", "s": "ceil(x)", "t": "ceil()", "d": "Round up"}, {"g": "Basic", "s": "trunc(x)", "t": "trunc()", "d": "Drop the fractional part"}, {"g": "Basic", "s": "frac(x)", "t": "frac()", "d": "Fractional part"}, {"g": "Basic", "s": "sign(x)", "t": "sign()", "d": "Sign: −1, 0 or 1"}, {"g": "Basic", "s": "min(a, b, …)", "t": "min()", "d": "Smallest value (numbers or lists)"}, {"g": "Basic", "s": "max(a, b, …)", "t": "max()", "d": "Largest value (numbers or lists)"}, {"g": "Basic", "s": "clamp(x, lo, hi)", "t": "clamp()", "d": "Limit x to the range lo…hi"}, {"g": "Trigonometry", "s": "sin(x)  cos(x)  tan(x)", "t": "sin()", "d": "Sine, cosine, tangent (x in radians)"}, {"g": "Trigonometry", "s": "sec(x)  csc(x)  cot(x)", "t": "sec()", "d": "Secant, cosecant, cotangent"}, {"g": "Trigonometry", "s": "asin(x)  acos(x)  atan(x)", "t": "asin()", "d": "Inverse sine, cosine, tangent (result in radians)"}, {"g": "Trigonometry", "s": "atan2(y, x)", "t": "atan2()", "d": "Angle of the point (x, y), from −π to π"}, {"g": "Trigonometry", "s": "sinh(x)  cosh(x)  tanh(x)", "t": "sinh()", "d": "Hyperbolic sine, cosine, tangent"}, {"g": "Trigonometry", "s": "asinh(x)  acosh(x)  atanh(x)", "t": "asinh()", "d": "Inverse hyperbolic functions"}, {"g": "Trigonometry", "s": "deg(r)", "t": "deg()", "d": "Radians to degrees"}, {"g": "Trigonometry", "s": "rad(d)", "t": "rad()", "d": "Degrees to radians"}, {"g": "Conditions", "s": "if(c, a, b)", "t": "if()", "d": "a when the condition c holds, otherwise b"}, {"g": "Conditions", "s": "piecewise(c1, v1, c2, v2, …, other)", "t": "piecewise()", "d": "The value of the first condition that holds (a piecewise function)"}, {"g": "Conditions", "s": "a < b   a <= b   a > b   a >= b   a == b   a != b", "t": " < ", "d": "Comparisons: 1 when true, 0 when false"}, {"g": "Conditions", "s": "and(a, b)  or(a, b)  xor(a, b)  not(a)", "t": "and()", "d": "Logical operations on conditions"}, {"g": "Calculus", "s": "sum(k, a, b, expr)", "t": "sum(k, 1, n, )", "d": "Σ: the sum of expr for k = a, a+1, …, b"}, {"g": "Calculus", "s": "prod(k, a, b, expr)", "t": "prod(k, 1, n, )", "d": "Π: the product of expr for k = a…b"}, {"g": "Calculus", "s": "integral(x, a, b, expr)", "t": "integral(x, 0, 1, )", "d": "∫: the definite integral of expr from a to b (limits may be ±infinity)"}, {"g": "Calculus", "s": "deriv(x, at, expr, n)", "t": "deriv(x, 0, )", "d": "The n-th derivative of expr at x = at (n = 1 to 4, default 1)"}, {"g": "Calculus", "s": "solve(x, guess, expr)", "t": "solve(x, 1, )", "d": "The x near guess that makes expr equal to 0"}, {"g": "Calculus", "s": "solve(x, lo, hi, expr)", "t": "solve(x, 0, 1, )", "d": "The x between lo and hi that makes expr equal to 0"}, {"g": "Lists", "s": "1, 2, 3", "t": "", "d": "Type a list into a list variable, separated by commas"}, {"g": "Lists", "s": "list(a, b, …)", "t": "list()", "d": "Make a list"}, {"g": "Lists", "s": "seq(a, b, step)", "t": "seq()", "d": "The list a, a+step, …, b"}, {"g": "Lists", "s": "count(v)", "t": "count()", "d": "Number of items"}, {"g": "Lists", "s": "at(v, i)", "t": "at()", "d": "The i-th item (from 1)"}, {"g": "Lists", "s": "sort(v)", "t": "sort()", "d": "Sorted list"}, {"g": "Lists", "s": "cumsum(v)", "t": "cumsum()", "d": "Running totals"}, {"g": "Lists", "s": "cummax(v)  cummin(v)", "t": "cummax()", "d": "Running maximum and minimum (peak so far)"}, {"g": "Lists", "s": "diff(v)", "t": "diff()", "d": "Differences between neighbours"}, {"g": "Statistics", "s": "sum(v)  prod(v)", "t": "sum()", "d": "Total and product of a list"}, {"g": "Statistics", "s": "mean(v)", "t": "mean()", "d": "Arithmetic mean"}, {"g": "Statistics", "s": "median(v)", "t": "median()", "d": "Median"}, {"g": "Statistics", "s": "mode(v)", "t": "mode()", "d": "Most frequent value"}, {"g": "Statistics", "s": "var(v)  stdev(v)", "t": "stdev()", "d": "Sample variance and standard deviation (n − 1)"}, {"g": "Statistics", "s": "varp(v)  stdevp(v)", "t": "stdevp()", "d": "Population variance and standard deviation (n)"}, {"g": "Statistics", "s": "gmean(v)  hmean(v)", "t": "gmean()", "d": "Geometric and harmonic mean"}, {"g": "Statistics", "s": "wmean(x, w)", "t": "wmean()", "d": "Weighted mean of x with weights w"}, {"g": "Statistics", "s": "percentile(v, p)", "t": "percentile()", "d": "Percentile, p from 0 to 1 (interpolated)"}, {"g": "Statistics", "s": "skew(v)  kurt(v)", "t": "skew()", "d": "Sample skewness and excess kurtosis"}, {"g": "Statistics", "s": "cov(x, y)  corr(x, y)", "t": "corr()", "d": "Sample covariance and correlation"}, {"g": "Statistics", "s": "slope(x, y)  intercept(x, y)  rsq(x, y)", "t": "slope()", "d": "Least-squares line and its R²"}, {"g": "Cash flows", "s": "npv(r, cf)", "t": "npv()", "d": "Net present value, as NPV() in a spreadsheet: the first value is one period away"}, {"g": "Cash flows", "s": "irr(cf)", "t": "irr()", "d": "Internal rate of return"}, {"g": "Cash flows", "s": "mirr(cf, fr, rr)", "t": "mirr()", "d": "Modified IRR (finance rate fr, reinvestment rate rr)"}, {"g": "Vectors and matrices", "s": "1, 2; 3, 4", "t": "", "d": "Type a matrix into a matrix variable: rows separated by semicolons"}, {"g": "Vectors and matrices", "s": "dot(u, v)  cross(u, v)", "t": "dot()", "d": "Dot and cross product"}, {"g": "Vectors and matrices", "s": "norm(v)", "t": "norm()", "d": "Length of a vector (Euclidean norm)"}, {"g": "Vectors and matrices", "s": "det(M)  trace(M)", "t": "det()", "d": "Determinant and trace"}, {"g": "Vectors and matrices", "s": "inv(M)  trans(M)", "t": "inv()", "d": "Inverse and transpose"}, {"g": "Vectors and matrices", "s": "mmul(A, B)", "t": "mmul()", "d": "Matrix product"}, {"g": "Vectors and matrices", "s": "linsolve(A, b)", "t": "linsolve()", "d": "Solve the linear system A·x = b"}, {"g": "Vectors and matrices", "s": "eye(n)", "t": "eye()", "d": "n × n identity matrix"}, {"g": "Complex numbers", "s": "3 + 4i", "t": "", "d": "A complex number: a number followed by i"}, {"g": "Complex numbers", "s": "re(z)  im(z)", "t": "re()", "d": "Real and imaginary part"}, {"g": "Complex numbers", "s": "abs(z)  arg(z)", "t": "arg()", "d": "Modulus and argument (angle)"}, {"g": "Complex numbers", "s": "conj(z)", "t": "conj()", "d": "Complex conjugate"}, {"g": "Complex numbers", "s": "polar(r, θ)", "t": "polar()", "d": "The complex number with modulus r and angle θ"}, {"g": "Complex numbers", "s": "csqrt(x)  cln(x)  cpow(a, b)", "t": "csqrt()", "d": "Square root, logarithm and power with complex results (csqrt(−4) = 2i)"}, {"g": "Number theory", "s": "gcd(a, b, …)  lcm(a, b, …)", "t": "gcd()", "d": "Greatest common divisor and least common multiple (of numbers or a list)"}, {"g": "Number theory", "s": "fact(n)", "t": "fact()", "d": "Factorial n!"}, {"g": "Number theory", "s": "binom(n, k)  perm(n, k)", "t": "binom()", "d": "Combinations and permutations"}, {"g": "Number theory", "s": "isprime(n)", "t": "isprime()", "d": "1 if n is prime, otherwise 0"}, {"g": "Number theory", "s": "nextprime(n)  prevprime(n)", "t": "nextprime()", "d": "Next and previous prime"}, {"g": "Number theory", "s": "primepi(x)", "t": "primepi()", "d": "Number of primes up to x (exact up to 10¹¹)"}, {"g": "Number theory", "s": "nthprime(n)", "t": "nthprime()", "d": "The n-th prime"}, {"g": "Number theory", "s": "phi(n)", "t": "phi()", "d": "Euler's totient"}, {"g": "Number theory", "s": "sigma(n, k)", "t": "sigma()", "d": "Sum of the k-th powers of the divisors (k = 1 by default)"}, {"g": "Number theory", "s": "tau(n)", "t": "tau()", "d": "Number of divisors"}, {"g": "Number theory", "s": "mu(n)", "t": "mu()", "d": "Möbius function"}, {"g": "Number theory", "s": "omega(n)  bigomega(n)", "t": "omega()", "d": "Number of distinct prime factors, and with multiplicity"}, {"g": "Number theory", "s": "radical(n)  lpf(n)  gpf(n)", "t": "radical()", "d": "Product of the distinct primes; smallest and largest prime factor"}, {"g": "Number theory", "s": "carmichael(n)", "t": "carmichael()", "d": "Carmichael function λ(n)"}, {"g": "Number theory", "s": "powmod(a, b, m)", "t": "powmod()", "d": "a^b mod m, exact"}, {"g": "Number theory", "s": "modinv(a, m)", "t": "modinv()", "d": "Inverse of a modulo m"}, {"g": "Number theory", "s": "crt(a1, m1, a2, m2, …)", "t": "crt()", "d": "Chinese remainder theorem: x ≡ a1 (mod m1), x ≡ a2 (mod m2)"}, {"g": "Number theory", "s": "factmod(n, m)", "t": "factmod()", "d": "n! mod m, exact"}, {"g": "Number theory", "s": "fib(n)  lucas(n)", "t": "fib()", "d": "Fibonacci and Lucas numbers"}, {"g": "Number theory", "s": "catalan(n)  bell(n)  partitions(n)", "t": "catalan()", "d": "Catalan numbers, Bell numbers, partition numbers p(n)"}, {"g": "Number theory", "s": "stirling1(n, k)  stirling2(n, k)", "t": "stirling2()", "d": "Stirling numbers of the first (signed) and second kind"}, {"g": "Number theory", "s": "derange(n)", "t": "derange()", "d": "Derangements (subfactorial !n)"}, {"g": "Number theory", "s": "digitsum(n, b)  digitalroot(n)", "t": "digitsum()", "d": "Sum of digits (in base b) and digital root"}, {"g": "Number theory", "s": "numdigits(n, b)  reversenum(n)", "t": "numdigits()", "d": "Number of digits; digits reversed"}, {"g": "Number theory", "s": "collatz(n)", "t": "collatz()", "d": "Steps for the Collatz sequence to reach 1"}, {"g": "Number theory", "s": "legendre(a, p)  jacobi(a, n)", "t": "legendre()", "d": "Legendre and Jacobi symbols"}, {"g": "Number theory", "s": "ord(a, n)  primroot(n)", "t": "ord()", "d": "Multiplicative order; smallest primitive root"}, {"g": "Number theory", "s": "isqrt(n)  issquare(n)  isperfect(n)", "t": "isqrt()", "d": "Integer square root; perfect-square and perfect-number tests"}, {"g": "Special functions", "s": "gamma(x)  lgamma(x)", "t": "gamma()", "d": "Gamma function and its logarithm"}, {"g": "Special functions", "s": "beta(a, b)  digamma(x)", "t": "beta()", "d": "Beta function; digamma ψ(x)"}, {"g": "Special functions", "s": "erf(x)  erfc(x)  erfinv(y)", "t": "erf()", "d": "Error function, complementary, inverse"}, {"g": "Special functions", "s": "gammainc(a, x)  gammaincc(a, x)", "t": "gammainc()", "d": "Regularised incomplete gamma P and Q"}, {"g": "Special functions", "s": "betainc(x, a, b)", "t": "betainc()", "d": "Regularised incomplete beta"}, {"g": "Special functions", "s": "zeta(s)", "t": "zeta()", "d": "Riemann zeta function"}, {"g": "Special functions", "s": "li(x)  ei(x)  expint(x)", "t": "li()", "d": "Logarithmic integral, exponential integrals Ei and E₁"}, {"g": "Special functions", "s": "si(x)  ci(x)", "t": "si()", "d": "Sine and cosine integrals"}, {"g": "Special functions", "s": "lambertw(x)", "t": "lambertw()", "d": "Lambert W (principal branch)"}, {"g": "Special functions", "s": "besselj(n, x)  bessely(n, x)", "t": "besselj()", "d": "Bessel functions J and Y of integer order"}, {"g": "Special functions", "s": "besseli(n, x)  besselk(n, x)", "t": "besseli()", "d": "Modified Bessel functions I and K"}, {"g": "Special functions", "s": "ellipk(k)  ellipe(k)", "t": "ellipk()", "d": "Complete elliptic integrals K and E (modulus k)"}, {"g": "Special functions", "s": "ellipf(φ, k)  ellipeinc(φ, k)", "t": "ellipf()", "d": "Incomplete elliptic integrals F and E"}, {"g": "Special functions", "s": "polylog(s, z)", "t": "polylog()", "d": "Polylogarithm Li_s(z), −1 ≤ z ≤ 1"}, {"g": "Distributions", "s": "normpdf(x, μ, σ)  normcdf(x, μ, σ)  norminv(p, μ, σ)", "t": "normcdf()", "d": "Normal distribution (μ = 0, σ = 1 by default)"}, {"g": "Distributions", "s": "tpdf(x, ν)  tcdf(x, ν)  tinv(p, ν)", "t": "tcdf()", "d": "Student's t distribution"}, {"g": "Distributions", "s": "chi2pdf(x, k)  chi2cdf(x, k)  chi2inv(p, k)", "t": "chi2cdf()", "d": "Chi-squared distribution"}, {"g": "Distributions", "s": "fpdf(x, d1, d2)  fcdf  finv", "t": "fcdf()", "d": "F distribution"}, {"g": "Distributions", "s": "binompdf(k, n, p)  binomcdf(k, n, p)", "t": "binompdf()", "d": "Binomial distribution"}, {"g": "Distributions", "s": "poisspdf(k, λ)  poisscdf(k, λ)", "t": "poisspdf()", "d": "Poisson distribution"}, {"g": "Distributions", "s": "exppdf(x, λ)  expcdf  expinv", "t": "expcdf()", "d": "Exponential distribution (rate λ)"}, {"g": "Distributions", "s": "gammapdf(x, k, θ)  gammacdf  gammainv", "t": "gammacdf()", "d": "Gamma distribution (shape k, scale θ)"}, {"g": "Distributions", "s": "betapdf(x, a, b)  betacdf  betainv", "t": "betacdf()", "d": "Beta distribution"}, {"g": "Distributions", "s": "lognpdf(x, μ, σ)  logncdf  logninv", "t": "logncdf()", "d": "Log-normal distribution"}, {"g": "Distributions", "s": "weibpdf(x, k, λ)  weibcdf  weibinv", "t": "weibcdf()", "d": "Weibull distribution"}, {"g": "Distributions", "s": "geompdf(k, p)  geomcdf(k, p)", "t": "geompdf()", "d": "Geometric distribution (trials until the first success)"}, {"g": "Distributions", "s": "hygepdf(k, N, K, n)", "t": "hygepdf()", "d": "Hypergeometric distribution"}, {"g": "Distributions", "s": "nbinpdf(k, r, p)", "t": "nbinpdf()", "d": "Negative binomial distribution (failures before the r-th success)"}, {"g": "Constants", "s": "pi  e  tau  infinity", "t": "pi", "d": "π, e, 2π and infinity"}, {"g": "Constants", "s": "c_light", "t": "c_light", "d": "Speed of light in vacuum, m/s"}, {"g": "Constants", "s": "h_planck  h_bar", "t": "h_planck", "d": "Planck constant and reduced Planck constant, J·s"}, {"g": "Constants", "s": "g_newton", "t": "g_newton", "d": "Gravitational constant, m³/(kg·s²)"}, {"g": "Constants", "s": "k_boltz", "t": "k_boltz", "d": "Boltzmann constant, J/K"}, {"g": "Constants", "s": "n_avo", "t": "n_avo", "d": "Avogadro constant, 1/mol"}, {"g": "Constants", "s": "r_gas", "t": "r_gas", "d": "Molar gas constant, J/(mol·K)"}, {"g": "Constants", "s": "q_e", "t": "q_e", "d": "Elementary charge, C"}, {"g": "Constants", "s": "m_e  m_p  m_n  u_amu", "t": "m_e", "d": "Masses of the electron, proton, neutron; atomic mass unit, kg"}, {"g": "Constants", "s": "eps_0  mu_0  k_coulomb", "t": "eps_0", "d": "Vacuum permittivity, permeability; Coulomb constant"}, {"g": "Constants", "s": "sigma_sb", "t": "sigma_sb", "d": "Stefan–Boltzmann constant, W/(m²·K⁴)"}, {"g": "Constants", "s": "alpha_fs  a_bohr  r_inf", "t": "alpha_fs", "d": "Fine-structure constant, Bohr radius (m), Rydberg constant (1/m)"}, {"g": "Constants", "s": "f_faraday", "t": "f_faraday", "d": "Faraday constant, C/mol"}, {"g": "Constants", "s": "g_std  atm_pa", "t": "g_std", "d": "Standard gravity (m/s²) and standard atmosphere (Pa)"}, {"g": "Constants", "s": "au_m  ly_m  pc_m", "t": "au_m", "d": "Astronomical unit, light-year, parsec, in metres"}, {"g": "Constants", "s": "m_sun  m_earth  r_earth", "t": "m_sun", "d": "Masses of the Sun and the Earth (kg); mean radius of the Earth (m)"}, {"g": "Constants", "s": "ev_j  cal_j", "t": "ev_j", "d": "One electronvolt and one calorie in joules"}, {"g": "Constants", "s": "euler_gamma  golden_ratio  catalan_c  apery_c", "t": "golden_ratio", "d": "Euler–Mascheroni γ, golden ratio φ, Catalan G, Apéry ζ(3)"}];
  /* FUNCHELP-END */
  /* Input-assist palette for the formula editor. Each button inserts its `t` at the caret;
   * a trailing "()" places the caret between the parentheses so the user just types the argument.
   * Labels are the real-math glyphs; the inserted text is engine syntax (× → *, ÷ → /). */
  const PAD = [
    { g: 'ops', items: [{ l: '+', t: '+' }, { l: '−', t: '-' }, { l: '×', t: '*' }, { l: '÷', t: '/' }, { l: 'xⁿ', t: '^' }, { l: '( )', t: '()' }, { l: '%', t: '%' }] },
    { g: 'const', items: [{ l: 'π', t: 'pi' }, { l: 'e', t: 'e' }, { l: '√', t: 'sqrt()' }] },
    { g: 'fn', items: [{ l: 'sin', t: 'sin()' }, { l: 'cos', t: 'cos()' }, { l: 'tan', t: 'tan()' }, { l: 'ln', t: 'ln()' }, { l: 'log', t: 'log()' }, { l: 'abs', t: 'abs()' }, { l: 'min', t: 'min()' }, { l: 'max', t: 'max()' }, { l: 'round', t: 'round()' }, { l: 'n!', t: 'fact()' }, { l: 'nCk', t: 'binom()' }, { l: 'gcd', t: 'gcd()' }, { l: 'Σ', t: 'sum()' }] },
  ];

  // ---- tiny, dependency-free, XSS-safe Markdown renderer (for formula descriptions) ----
  function mdEscape(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function mdInline(s) {
    s = s.replace(/`([^`]+)`/g, (m, c) => '<code>' + c + '</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_])_([^_\s][^_]*)_/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
      // escaped text already has &lt; etc.; only allow safe URL schemes
      if (/^(https?:|mailto:)/i.test(u)) return '<a href="' + u.replace(/"/g, '%22') + '" target="_blank" rel="noopener noreferrer">' + t + '</a>';
      return t;
    });
    return s;
  }
  function mdRender(src) {
    if (!src) return '';
    const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    let html = ''; let i = 0; let inUl = false; let inOl = false;
    const closeLists = () => { if (inUl) { html += '</ul>'; inUl = false; } if (inOl) { html += '</ol>'; inOl = false; } };
    const isBlockStart = (raw) => { const e = mdEscape(raw); return /^```/.test(raw) || /^\s*$/.test(raw) || /^(#{1,6})\s/.test(e) || /^\s*[-*+]\s/.test(e) || /^\s*\d+\.\s/.test(e) || /^\s*&gt;/.test(e); };
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line)) { closeLists(); i++; let code = ''; while (i < lines.length && !/^```/.test(lines[i])) { code += mdEscape(lines[i]) + '\n'; i++; } i++; html += '<pre><code>' + code + '</code></pre>'; continue; }
      if (/^\s*$/.test(line)) { closeLists(); i++; continue; }
      const esc = mdEscape(line); let m;
      if ((m = esc.match(/^(#{1,6})\s+(.*)$/))) { closeLists(); const lv = m[1].length; html += '<h' + lv + '>' + mdInline(m[2]) + '</h' + lv + '>'; i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeLists(); html += '<hr>'; i++; continue; }
      if ((m = esc.match(/^\s*&gt;\s?(.*)$/))) { closeLists(); html += '<blockquote>' + mdInline(m[1]) + '</blockquote>'; i++; continue; }
      if ((m = esc.match(/^\s*[-*+]\s+(.*)$/))) { if (inOl) { html += '</ol>'; inOl = false; } if (!inUl) { html += '<ul>'; inUl = true; } html += '<li>' + mdInline(m[1]) + '</li>'; i++; continue; }
      if ((m = esc.match(/^\s*\d+\.\s+(.*)$/))) { if (inUl) { html += '</ul>'; inUl = false; } if (!inOl) { html += '<ol>'; inOl = true; } html += '<li>' + mdInline(m[1]) + '</li>'; i++; continue; }
      closeLists();
      let para = esc; i++;
      while (i < lines.length && !isBlockStart(lines[i])) { para += '<br>' + mdEscape(lines[i]); i++; }
      html += '<p>' + mdInline(para) + '</p>';
    }
    closeLists();
    return html;
  }

  // Icon per genre for the template picker headers. Unknown genres fall back to 🧮.
  // Functions/operators whose output is flat, periodic-step, or many-to-one — numeric
  // root-finding on them has no reliable unique inverse, so such formulas are excluded
  // from "reverse calculation" (solve for a variable from the result).
  const NON_REVERSIBLE_RE = /\b(round|floor|ceil|trunc|sign|mod|min|max|abs|if|piecewise|isprime|nextprime|prevprime|primepi|nthprime|gcd|lcm|fact|binom|perm|phi|sigma|tau|mu|omega|bigomega|rad|lpf|gpf|carmichael|powmod|modinv|crt|factmod|fib|lucas|catalan|bell|partitions|stirling1|stirling2|derange|digitsum|digitalroot|numdigits|reversenum|collatz|legendre|jacobi|ord|primroot|isqrt|issquare|isperfect|mode|median|percentile|quantile|count|len|sort|at|and|or|xor|not)\s*\(|[<>]|==|!=/;
  function isReversible(tp) {
    if (!tp || !tp.variables || !tp.variables.length) return false;
    const e = tp.expression || '';
    if (NON_REVERSIBLE_RE.test(e)) return false;
    if (e.indexOf('%') >= 0) return false;
    if (tp.variables.some((v) => vkind(v) !== 'number')) return false;
    return true;
  }
  /* TAXONOMY-BEGIN — generated from regibase-build/fb-data/taxonomy/sync_taxonomy.py */
  const TAXONOMY = [{"g": "Mathematics", "i": "➗", "subs": [{"s": "Arithmetic and algebra", "i": "🔢"}, {"s": "Geometry and trigonometry", "i": "📐"}, {"s": "Calculus and series", "i": "∫"}, {"s": "Primes and divisors", "i": "🔑"}, {"s": "Modular arithmetic and cryptography", "i": "🔐"}, {"s": "Counting and combinatorics", "i": "🎲"}, {"s": "Integer sequences and figurate numbers", "i": "🔁"}, {"s": "Integer equations and elliptic curves", "i": "🧩"}, {"s": "Analytic number theory and special functions", "i": "ζ"}, {"s": "Number puzzles, binary and check digits", "i": "🧮"}]}, {"g": "Statistics and probability", "i": "📊", "subs": [{"s": "Descriptive statistics", "i": "📋"}, {"s": "Probability and distributions", "i": "🎯"}, {"s": "Estimation and hypothesis tests", "i": "🔬"}]}, {"g": "AI and computing", "i": "🤖", "subs": [{"s": "Machine learning", "i": "🤖"}, {"s": "Deep learning and large language models", "i": "🧠"}, {"s": "Information theory and coding", "i": "📡"}, {"s": "Computers, storage and networks", "i": "💻"}, {"s": "Graphics, images and displays", "i": "🖼️"}]}, {"g": "Physics", "i": "⚛️", "subs": [{"s": "Mechanics and motion", "i": "🏀"}, {"s": "Waves, sound and light", "i": "🔊"}, {"s": "Heat and thermodynamics", "i": "🌡️"}, {"s": "Electricity and magnetism", "i": "⚡"}, {"s": "Fluids", "i": "🌊"}, {"s": "Quantum, nuclear and relativity", "i": "🌀"}]}, {"g": "Space and Earth", "i": "🌍", "subs": [{"s": "Astronomy and cosmology", "i": "🔭"}, {"s": "Orbits and spaceflight", "i": "🛰️"}, {"s": "Earth, earthquakes and geology", "i": "🌋"}, {"s": "Weather and climate", "i": "⛅"}, {"s": "Oceans, rivers and groundwater", "i": "🏞️"}, {"s": "Environment and ecology", "i": "🌿"}]}, {"g": "Chemistry and materials", "i": "🧪", "subs": [{"s": "General chemistry", "i": "🧪"}, {"s": "Physical chemistry and electrochemistry", "i": "🔋"}, {"s": "Materials", "i": "🧱"}]}, {"g": "Engineering", "i": "🔧", "subs": [{"s": "Civil and structural engineering", "i": "🏗️"}, {"s": "Mechanical engineering", "i": "⚙️"}, {"s": "Electronics and circuits", "i": "🔌"}, {"s": "Energy and power", "i": "☀️"}, {"s": "Robotics and control", "i": "🦾"}, {"s": "Cars, aircraft, ships and navigation", "i": "✈️"}]}, {"g": "Personal money", "i": "👛", "subs": [{"s": "Interest, saving and compound growth", "i": "💰"}, {"s": "Loans, mortgages and credit cards", "i": "🏦"}, {"s": "Retirement and pensions", "i": "🌅"}, {"s": "Shopping, prices and tax", "i": "🛒"}, {"s": "Property and rent", "i": "🏘️"}]}, {"g": "Investing and markets", "i": "📈", "subs": [{"s": "Stocks and valuation", "i": "📈"}, {"s": "Bonds and interest rates", "i": "📜"}, {"s": "Options, futures and currencies", "i": "⚖️"}, {"s": "Portfolio, returns and risk", "i": "🛡️"}, {"s": "Trading, betting odds and crypto", "i": "🎰"}, {"s": "Funds and venture capital", "i": "🚀"}]}, {"g": "Business and accounting", "i": "🏢", "subs": [{"s": "Financial statement ratios", "i": "📑"}, {"s": "Capital budgeting and cost of capital", "i": "🏗️"}, {"s": "Cost accounting, depreciation and break-even", "i": "🧾"}, {"s": "Operations, inventory and quality", "i": "🏭"}, {"s": "Sales, marketing and SaaS metrics", "i": "📣"}, {"s": "Banking and credit risk", "i": "🏛️"}, {"s": "Insurance and actuarial", "i": "☂️"}]}, {"g": "Economics", "i": "🏛️", "subs": [{"s": "Markets, prices and behaviour", "i": "🏪"}, {"s": "Macroeconomics and policy", "i": "🌐"}, {"s": "Inequality, poverty and population", "i": "⚖️"}]}, {"g": "Health and life sciences", "i": "🩺", "subs": [{"s": "Body measures and fitness", "i": "🏃"}, {"s": "Clinical calculations", "i": "🩺"}, {"s": "Drugs and dosing", "i": "💊"}, {"s": "Epidemiology and public health", "i": "🦠"}, {"s": "Biology and genetics", "i": "🧬"}]}, {"g": "Everyday life", "i": "🏠", "subs": [{"s": "Unit conversion", "i": "🔄"}, {"s": "Home, building and DIY", "i": "🔨"}, {"s": "Cooking and food", "i": "🍳"}, {"s": "Calendar and time", "i": "📅"}, {"s": "Travel and driving", "i": "🚗"}, {"s": "Photography, music and hobbies", "i": "📷"}, {"s": "Farming and gardening", "i": "🌱"}, {"s": "Psychology and learning", "i": "🧠"}]}];
  /* TAXONOMY-END */
  const CAT_ICONS = {
    'Geometry': '📐', 'Math': '➗', 'Physics': '⚛️', 'Electricity': '⚡', 'Money': '💰',
    'Health': '🩺', 'Conversion': '🔄', 'Everyday': '🏠', 'Statistics': '📊',
    'Thermodynamics': '🌡️', 'Chemistry': '🧪', 'Astronomy': '🔭', 'Computing': '💻',
    'Biology': '🧬', 'Earth science': '🌍', 'Engineering': '🔧',
    'Quantum physics': '🌀', 'Relativity': '🌌', 'Fluid mechanics': '🌊', 'Optics': '🔍',
    'Photonics': '💡', 'Acoustics': '🔊', 'Electronics': '🔌', 'Signal processing': '📶',
    'Civil engineering': '🏗️', 'Mechanical engineering': '⚙️', 'Aerospace': '🚀',
    'Orbital mechanics': '🛰️', 'Cosmology': '🌠', 'Nuclear physics': '☢️',
    'Electromagnetism': '🧲', 'Physical chemistry': '⚗️', 'Electrochemistry': '🔋',
    'Statistical mechanics': '🎲', 'Meteorology': '🌦️', 'Oceanography': '🐋',
    'Geophysics': '🌋', 'Seismology': '〰️', 'Hydrology': '💧', 'Environmental science': '♻️',
    'Renewable energy': '🔆', 'Materials science': '🧱', 'Photography': '📷',
    'Finance': '📈', 'Economics': '🏦', 'Accounting': '🧾', 'Probability': '🎲',
    'Information theory': '📡', 'Cryptography': '🔐', 'Machine learning': '🤖',
    'Computer graphics': '🎨', 'Networking': '🌐', 'Robotics': '🦾', 'Navigation': '🧭',
    'Sports science': '🏃', 'Music': '🎵', 'Automotive': '🚗',
    'Aviation': '✈️', 'Marine': '⚓', 'Pharmacology': '💊', 'Epidemiology': '🦠',
    'Genetics': '🧬', 'Ecology': '🌿', 'Agriculture': '🌾', 'Number theory': '🔢',
  };

  // Width of the steps/history side panel, as a percentage of the content area (not raw px, so
  // it scales with the window instead of stranding a fixed box on a narrow or huge screen). Set
  // either by dragging the .fb-resizer boundary directly or via the Settings slider — both paths
  // write the same server-side setting (loadSettings() reads it back as steps_width_pct), so
  // reloading always restores whichever one was used last, matching "初期値" for both.
  const SIDE_WIDTH_PCT_MIN = 20;
  const SIDE_WIDTH_PCT_MAX = 50;
  const SIDE_WIDTH_PCT_DEFAULT = 30;
  function clampSideWidthPct(p) {
    const n = Number(p);
    return isFinite(n) ? Math.min(SIDE_WIDTH_PCT_MAX, Math.max(SIDE_WIDTH_PCT_MIN, n)) : SIDE_WIDTH_PCT_DEFAULT;
  }

  // Width of the AI assistant's column (the owner, 2026-10-04): pixels 240–1200, or a percentage
  // 15–60 of the window, kept as the user setting ai_width ("500px", "30%") the way EditBase
  // keeps the widths of its bars.
  function parseAiWidth(w) {
    const m = /^(\d+(?:\.\d+)?)(px|%)$/.exec(String(w || '').trim());
    return m ? { w: Number(m[1]), u: m[2] } : { w: 500, u: 'px' };
  }
  function clampAiWidth(w, u) {
    u = u === '%' ? '%' : 'px';
    let n = Number(w);
    if (!(n > 0)) n = u === '%' ? 30 : 500;
    n = u === '%' ? Math.min(60, Math.max(15, n)) : Math.min(1200, Math.max(240, n));
    return (Math.round(n * 100) / 100) + u;
  }

  // The text field the right button's menu was opened on (a DOM node, so not in the reactive state).
  let ctxField = null;

  // Precompiled render function (eval-free). Source template lives in formulabase.js;
  // regenerate with regibase-build/formulabase-build.mjs after editing the template.
  const render = (function () {
const { createCommentVNode: _createCommentVNode, normalizeClass: _normalizeClass, createElementVNode: _createElementVNode, openBlock: _openBlock, createElementBlock: _createElementBlock, toDisplayString: _toDisplayString, renderList: _renderList, Fragment: _Fragment, normalizeStyle: _normalizeStyle, withModifiers: _withModifiers, createTextVNode: _createTextVNode, vModelText: _vModelText, withDirectives: _withDirectives, withKeys: _withKeys, vShow: _vShow, vModelSelect: _vModelSelect, vModelDynamic: _vModelDynamic, vModelRadio: _vModelRadio, vModelCheckbox: _vModelCheckbox, createStaticVNode: _createStaticVNode } = Vue

const _hoisted_1 = { class: "brand" }
const _hoisted_2 = /*#__PURE__*/_createStaticVNode("<span class=\"logo\"><svg viewBox=\"320 403 1348 1011\"><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1043.28,1357.05c-3.65-4.48-4.91-9.79-3.78-15.97l115.97-542.86c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.56-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.5-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1356.31,1233.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.31,19.75-27.17,19.75-44.54,0-11.77-4.2-21.29-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1287.4,905.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.61,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#2e3192\" d=\"M1043.28,1357.05c-3.65-4.48-4.91-9.79-3.78-15.97l115.97-542.86c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.56-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.5-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1356.31,1233.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.31,19.75-27.17,19.75-44.54,0-11.77-4.2-21.29-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1287.4,905.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.61,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#e56b00\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path><path fill=\"#39b54a\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path></svg></span><span>FormulaBase</span>", 2)
const _hoisted_4 = {
  key: 0,
  class: "tag"
}
const _hoisted_5 = { class: "coll-list" }
const _hoisted_6 = ["data-cid", "onClick"]
const _hoisted_7 = ["title"]
const _hoisted_8 = { class: "ic" }
const _hoisted_9 = { class: "nm" }
const _hoisted_10 = {
  key: 1,
  class: "ct"
}
const _hoisted_11 = {
  key: 0,
  class: "empty",
  style: {"padding":"24px 8px"}
}
const _hoisted_12 = { class: "sidebar-foot" }
const _hoisted_13 = ["title"]
const _hoisted_14 = { class: "main" }
const _hoisted_15 = { class: "topbar" }
const _hoisted_16 = ["aria-label", "aria-expanded"]
const _hoisted_17 = {
  key: 0,
  class: "title"
}
const _hoisted_18 = ["title"]
const _hoisted_19 = { class: "ic" }
const _hoisted_20 = { class: "nm" }
const _hoisted_21 = {
  key: 1,
  class: "desc"
}
const _hoisted_22 = {
  key: 1,
  class: "title"
}
const _hoisted_23 = /*#__PURE__*/_createElementVNode("span", { class: "nm" }, "FormulaBase", -1 /* HOISTED */)
const _hoisted_24 = [
  _hoisted_23
]
const _hoisted_25 = /*#__PURE__*/_createElementVNode("div", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_26 = {
  key: 2,
  class: "topbar-actions"
}
const _hoisted_27 = /*#__PURE__*/_createElementVNode("span", {
  class: "ta-ic ic",
  "aria-hidden": "true"
}, "⚙️", -1 /* HOISTED */)
const _hoisted_28 = { class: "ta-lb" }
const _hoisted_29 = /*#__PURE__*/_createElementVNode("span", {
  class: "ta-ic ic",
  "aria-hidden": "true"
}, "📐", -1 /* HOISTED */)
const _hoisted_30 = { class: "ta-lb" }
const _hoisted_31 = /*#__PURE__*/_createElementVNode("span", {
  class: "ta-ic",
  "aria-hidden": "true"
}, "＋", -1 /* HOISTED */)
const _hoisted_32 = { class: "ta-lb" }
const _hoisted_33 = { class: "content fb-content" }
const _hoisted_34 = { class: "fb-listcol" }
const _hoisted_35 = {
  key: 0,
  class: "empty-hint"
}
const _hoisted_36 = {
  key: 1,
  class: "fb-welcome"
}
const _hoisted_37 = { class: "fb-welcome-card" }
const _hoisted_38 = /*#__PURE__*/_createStaticVNode("<div class=\"logo big\"><svg viewBox=\"320 403 1348 1011\"><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1043.28,1357.05c-3.65-4.48-4.91-9.79-3.78-15.97l115.97-542.86c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.56-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.5-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1356.31,1233.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.31,19.75-27.17,19.75-44.54,0-11.77-4.2-21.29-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1287.4,905.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.61,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#2e3192\" d=\"M1043.28,1357.05c-3.65-4.48-4.91-9.79-3.78-15.97l115.97-542.86c1.12-6.16,4.33-11.48,9.66-15.97,5.32-4.48,11.06-6.72,17.23-6.72h262.19c37.53,0,69.33,7.14,95.38,21.43,26.05,14.29,45.51,33.06,58.4,56.3,12.88,23.25,19.33,47.77,19.33,73.53,0,12.33-1.13,22.98-3.36,31.93-5.61,28.02-15.27,50.56-28.99,67.65-13.73,17.1-27.31,30.12-40.76,39.08,25.21,20.73,37.82,47.62,37.82,80.67,0,12.89-1.68,27.46-5.04,43.7-7.85,35.29-19.05,65.42-33.61,90.34-14.57,24.93-37.12,45.1-67.65,60.5-30.54,15.42-71.01,23.11-121.43,23.11h-296.64c-6.17,0-11.07-2.23-14.71-6.72ZM1356.31,1233.52c19.04,0,35.15-6.16,48.32-18.49,13.16-12.31,19.75-27.17,19.75-44.54,0-11.77-4.2-21.29-12.6-28.57-8.4-7.27-19.62-10.92-33.61-10.92h-138.66l-21.85,102.52h138.66ZM1287.4,905.79l-20.17,95.8h130.25c16.81,0,30.53-4.2,41.18-12.61,10.64-8.4,17.36-20.17,20.17-35.29,1.12-6.72,1.68-11.2,1.68-13.45,0-11.2-3.65-19.75-10.92-25.63-7.29-5.88-17.94-8.82-31.93-8.82h-130.25Z\"></path><path fill=\"#e56b00\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path><path fill=\"none\" stroke=\"#fff\" stroke-width=\"100\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path><path fill=\"#39b54a\" d=\"M1298.45,464.1c6.23,6.91,8.39,15.12,6.48,24.62l-33.09,137.38c-1.92,9.5-7.67,17.72-17.27,24.62s-19.66,10.36-30.2,10.36h-430.14l-41.72,177.56h401.38c10.53,0,18.92,3.47,25.16,10.38s7.92,15.11,5.05,24.61l-31.66,137.37c-1.92,9.52-7.67,17.73-17.27,24.64s-19.66,10.36-30.2,10.36h-401.38l-66.17,279.94c-1.92,9.5-7.44,17.72-16.55,24.62s-18.94,10.36-29.48,10.36h-188.47c-10.55,0-18.94-3.45-25.17-10.36s-8.39-15.12-6.47-24.62l198.53-837.22c1.91-9.5,7.42-17.72,16.53-24.62s18.94-10.38,29.5-10.38h657.44c10.55,0,18.94,3.47,25.17,10.38Z\"></path></svg></div>", 1)
const _hoisted_39 = { class: "fb-welcome-btns" }
const _hoisted_40 = {
  key: 0,
  class: "empty-hint"
}
const _hoisted_41 = {
  key: 1,
  class: "fb-empty-btns"
}
const _hoisted_42 = ["data-fid", "onFocusin", "onClick"]
const _hoisted_43 = { class: "fb-head" }
const _hoisted_44 = { class: "fb-name" }
const _hoisted_45 = ["title"]
const _hoisted_46 = { class: "fb-actions" }
const _hoisted_47 = ["onClick", "title"]
const _hoisted_48 = ["onClick"]
const _hoisted_49 = ["onClick"]
const _hoisted_50 = ["onClick"]
const _hoisted_51 = ["innerHTML"]
const _hoisted_52 = ["innerHTML"]
const _hoisted_53 = {
  key: 1,
  class: "fb-vars"
}
const _hoisted_54 = { class: "fb-vlabel" }
const _hoisted_55 = ["onClick", "title"]
const _hoisted_56 = { class: "fb-vinput" }
const _hoisted_57 = ["value", "onInput", "disabled", "placeholder"]
const _hoisted_58 = ["value", "onInput", "placeholder", "title"]
const _hoisted_59 = {
  key: 2,
  class: "fb-vunit"
}
const _hoisted_60 = {
  key: 2,
  class: "fb-solve"
}
const _hoisted_61 = { class: "fb-req" }
const _hoisted_62 = ["value", "onInput", "placeholder"]
const _hoisted_63 = {
  key: 0,
  class: "fb-runit"
}
const _hoisted_64 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_65 = {
  key: 1,
  class: "fb-req",
  role: "status"
}
const _hoisted_66 = {
  key: 2,
  class: "err-msg"
}
const _hoisted_67 = ["onClick"]
const _hoisted_68 = /*#__PURE__*/_createElementVNode("span", { class: "fb-req" }, "=", -1 /* HOISTED */)
const _hoisted_69 = { class: "fb-rvalue" }
const _hoisted_70 = {
  key: 0,
  class: "fb-runit"
}
const _hoisted_71 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_72 = ["onClick", "title"]
const _hoisted_73 = ["onClick"]
const _hoisted_74 = {
  key: 3,
  class: "fb-notes"
}
const _hoisted_75 = ["title"]
const _hoisted_76 = { class: "fb-side-sec" }
const _hoisted_77 = { class: "fb-side-h" }
const _hoisted_78 = { class: "fb-side-sub" }
const _hoisted_79 = { class: "fb-steps" }
const _hoisted_80 = {
  key: 0,
  class: "fb-step-op"
}
const _hoisted_81 = ["innerHTML"]
const _hoisted_82 = {
  key: 0,
  class: "fb-step-final"
}
const _hoisted_83 = { key: 0 }
const _hoisted_84 = {
  key: 1,
  class: "err-msg"
}
const _hoisted_85 = {
  key: 2,
  class: "empty-hint sm"
}
const _hoisted_86 = { class: "fb-side-sec" }
const _hoisted_87 = { class: "fb-side-h" }
const _hoisted_88 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_89 = { class: "fb-hist" }
const _hoisted_90 = ["onClick", "title"]
const _hoisted_91 = { class: "fb-hist-in" }
const _hoisted_92 = { class: "fb-hist-out" }
const _hoisted_93 = { key: 0 }
const _hoisted_94 = { class: "fb-hist-time" }
const _hoisted_95 = ["onClick", "title"]
const _hoisted_96 = ["onClick", "title"]
const _hoisted_97 = ["onClick"]
const _hoisted_98 = {
  key: 0,
  class: "fb-aibar"
}
const _hoisted_99 = ["title"]
const _hoisted_100 = { class: "lb" }
const _hoisted_101 = ["aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-valuetext", "title", "aria-label"]
const _hoisted_102 = { class: "fb-ai-head" }
const _hoisted_103 = { class: "ttl" }
const _hoisted_104 = /*#__PURE__*/_createElementVNode("span", { class: "grow" }, null, -1 /* HOISTED */)
const _hoisted_105 = ["title"]
const _hoisted_106 = ["disabled", "title", "aria-label"]
const _hoisted_107 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "16",
  height: "16",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.5",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("path", { d: "M3 2.5h8l2 2v8.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5z" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M5.5 2.5v3h5v-3M5 13.5v-4h6v4" })
], -1 /* HOISTED */)
const _hoisted_108 = [
  _hoisted_107
]
const _hoisted_109 = ["disabled", "title", "aria-label"]
const _hoisted_110 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "16",
  height: "16",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.5",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("path", { d: "M3 3.5h10M3 6.5h10M3 9.5h6M3 12.5h4" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M11.5 10v4M9.5 12l2 2 2-2" })
], -1 /* HOISTED */)
const _hoisted_111 = [
  _hoisted_110
]
const _hoisted_112 = ["disabled", "title", "aria-label"]
const _hoisted_113 = { class: "lb" }
const _hoisted_114 = ["title"]
const _hoisted_115 = {
  class: "fb-ai-msgs",
  ref: "aiMsgs"
}
const _hoisted_116 = {
  key: 0,
  class: "fb-ai-hint"
}
const _hoisted_117 = {
  key: 1,
  class: "fb-ai-hint ai-by-key"
}
const _hoisted_118 = { class: "fb-ai-bubble" }
const _hoisted_119 = {
  key: 0,
  class: "fb-ai-imgs"
}
const _hoisted_120 = ["src", "alt", "title"]
const _hoisted_121 = {
  key: 1,
  class: "fb-ai-acts"
}
const _hoisted_122 = { class: "fb-ai-acts-h" }
const _hoisted_123 = { class: "mk" }
const _hoisted_124 = {
  key: 0,
  class: "ng-t"
}
const _hoisted_125 = ["title", "aria-label", "onClick"]
const _hoisted_126 = {
  key: 0,
  class: "fb-ai-copied",
  role: "status"
}
const _hoisted_127 = {
  key: 2,
  class: "fb-ai-msg is-bot"
}
const _hoisted_128 = { class: "fb-ai-bubble is-busy" }
const _hoisted_129 = {
  key: 3,
  class: "fb-ai-err"
}
const _hoisted_130 = {
  key: 4,
  class: "fb-ai-note",
  role: "status"
}
const _hoisted_131 = {
  key: 5,
  class: "fb-ai-note",
  role: "status"
}
const _hoisted_132 = {
  key: 6,
  class: "fb-ai-saved",
  role: "status"
}
const _hoisted_133 = ["href"]
const _hoisted_134 = { class: "fb-ai-foot" }
const _hoisted_135 = {
  key: 0,
  class: "fb-ai-att"
}
const _hoisted_136 = ["src", "alt", "title"]
const _hoisted_137 = ["title", "aria-label", "onClick"]
const _hoisted_138 = {
  key: 0,
  class: "fb-ai-attnote",
  role: "alert"
}
const _hoisted_139 = ["disabled", "title", "aria-label"]
const _hoisted_140 = /*#__PURE__*/_createElementVNode("svg", {
  viewBox: "0 0 16 16",
  width: "22",
  height: "22",
  "aria-hidden": "true",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.3",
  "stroke-linecap": "round",
  "stroke-linejoin": "round"
}, [
  /*#__PURE__*/_createElementVNode("rect", {
    x: "1.8",
    y: "2.8",
    width: "12.4",
    height: "10.4",
    rx: "1.6"
  }),
  /*#__PURE__*/_createElementVNode("circle", {
    cx: "5.4",
    cy: "6.2",
    r: "1.15"
  }),
  /*#__PURE__*/_createElementVNode("path", { d: "M2.2 11.8l3.4-3.1 2.4 2.1 2.9-3 3 3" })
], -1 /* HOISTED */)
const _hoisted_141 = [
  _hoisted_140
]
const _hoisted_142 = ["placeholder", "disabled"]
const _hoisted_143 = ["disabled"]
const _hoisted_144 = { class: "hd" }
const _hoisted_145 = /*#__PURE__*/_createElementVNode("div", { class: "sep" }, null, -1 /* HOISTED */)
const _hoisted_146 = /*#__PURE__*/_createElementVNode("div", { class: "sep" }, null, -1 /* HOISTED */)
const _hoisted_147 = { class: "hd" }
const _hoisted_148 = /*#__PURE__*/_createElementVNode("div", { class: "sep" }, null, -1 /* HOISTED */)
const _hoisted_149 = ["disabled"]
const _hoisted_150 = /*#__PURE__*/_createElementVNode("span", { class: "s" }, "Ctrl+X", -1 /* HOISTED */)
const _hoisted_151 = ["disabled"]
const _hoisted_152 = /*#__PURE__*/_createElementVNode("span", { class: "s" }, "Ctrl+C", -1 /* HOISTED */)
const _hoisted_153 = ["disabled"]
const _hoisted_154 = /*#__PURE__*/_createElementVNode("span", { class: "s" }, "Ctrl+V", -1 /* HOISTED */)
const _hoisted_155 = /*#__PURE__*/_createElementVNode("div", { class: "sep" }, null, -1 /* HOISTED */)
const _hoisted_156 = /*#__PURE__*/_createElementVNode("span", { class: "s" }, "Ctrl+A", -1 /* HOISTED */)
const _hoisted_157 = /*#__PURE__*/_createElementVNode("div", { class: "sep" }, null, -1 /* HOISTED */)
const _hoisted_158 = {
  key: 3,
  class: "modal-mask"
}
const _hoisted_159 = { class: "modal" }
const _hoisted_160 = { class: "modal-head" }
const _hoisted_161 = { class: "modal-body settings-body" }
const _hoisted_162 = { class: "field" }
const _hoisted_163 = { class: "field" }
const _hoisted_164 = ["placeholder"]
const _hoisted_165 = { class: "field-row" }
const _hoisted_166 = { class: "field" }
const _hoisted_167 = { class: "field" }
const _hoisted_168 = { class: "iconpick-head" }
const _hoisted_169 = ["title"]
const _hoisted_170 = ["placeholder"]
const _hoisted_171 = ["placeholder"]
const _hoisted_172 = { class: "emoji-tabs" }
const _hoisted_173 = ["title", "onClick"]
const _hoisted_174 = { class: "emoji-palette" }
const _hoisted_175 = { class: "emoji-cat" }
const _hoisted_176 = {
  key: 0,
  class: "emoji-none"
}
const _hoisted_177 = {
  key: 1,
  class: "emoji-none"
}
const _hoisted_178 = { class: "emoji-grid" }
const _hoisted_179 = ["onClick", "title"]
const _hoisted_180 = ["aria-expanded"]
const _hoisted_181 = { class: "share-toggle-label" }
const _hoisted_182 = { class: "share-hint" }
const _hoisted_183 = { class: "share-caret" }
const _hoisted_184 = {
  key: 0,
  class: "share-hint-text"
}
const _hoisted_185 = {
  key: 0,
  class: "share-count"
}
const _hoisted_186 = { class: "share-body" }
const _hoisted_187 = {
  key: 0,
  class: "share-list"
}
const _hoisted_188 = { class: "share-user" }
const _hoisted_189 = ["value", "onChange"]
const _hoisted_190 = { value: "view" }
const _hoisted_191 = { value: "edit" }
const _hoisted_192 = { value: "delete" }
const _hoisted_193 = ["onClick", "title"]
const _hoisted_194 = { class: "share-add" }
const _hoisted_195 = { class: "share-top" }
const _hoisted_196 = {
  key: 0,
  class: "share-search"
}
const _hoisted_197 = ["placeholder"]
const _hoisted_198 = {
  key: 0,
  class: "share-results"
}
const _hoisted_199 = ["onClick"]
const _hoisted_200 = { class: "muted" }
const _hoisted_201 = {
  key: 1,
  class: "share-picked"
}
const _hoisted_202 = { class: "share-user" }
const _hoisted_203 = { class: "muted" }
const _hoisted_204 = ["title"]
const _hoisted_205 = { class: "perm-label" }
const _hoisted_206 = /*#__PURE__*/_createElementVNode("span", {
  class: "perm-arrow",
  "aria-hidden": "true"
}, "⌄", -1 /* HOISTED */)
const _hoisted_207 = ["onClick"]
const _hoisted_208 = {
  key: 0,
  class: "share-err"
}
const _hoisted_209 = ["disabled"]
const _hoisted_210 = {
  key: 1,
  class: "field"
}
const _hoisted_211 = { class: "field-hint" }
const _hoisted_212 = { class: "modal-foot" }
const _hoisted_213 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_214 = {
  key: 4,
  class: "modal-mask"
}
const _hoisted_215 = { class: "modal wide" }
const _hoisted_216 = { class: "modal-head" }
const _hoisted_217 = { class: "modal-body" }
const _hoisted_218 = { class: "field" }
const _hoisted_219 = ["placeholder"]
const _hoisted_220 = { class: "field" }
const _hoisted_221 = { class: "fb-md-tabs" }
const _hoisted_222 = ["placeholder"]
const _hoisted_223 = ["innerHTML"]
const _hoisted_224 = { class: "field" }
const _hoisted_225 = { class: "fb-expr-hint" }
const _hoisted_226 = { class: "fb-pad" }
const _hoisted_227 = ["onClick"]
const _hoisted_228 = {
  key: 0,
  class: "fb-pad-row fb-pad-vars"
}
const _hoisted_229 = { class: "fb-pad-tag" }
const _hoisted_230 = ["onClick"]
const _hoisted_231 = ["innerHTML"]
const _hoisted_232 = { class: "fb-funcs" }
const _hoisted_233 = {
  key: 0,
  class: "fb-funcs-panel"
}
const _hoisted_234 = ["placeholder"]
const _hoisted_235 = { class: "fb-funcs-title" }
const _hoisted_236 = ["onClick", "title"]
const _hoisted_237 = {
  key: 0,
  class: "field"
}
const _hoisted_238 = { class: "err-msg" }
const _hoisted_239 = { class: "field" }
const _hoisted_240 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_241 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_242 = ["onUpdate:modelValue", "placeholder"]
const _hoisted_243 = ["onUpdate:modelValue", "title"]
const _hoisted_244 = { value: "" }
const _hoisted_245 = { value: "list" }
const _hoisted_246 = { value: "matrix" }
const _hoisted_247 = { value: "complex" }
const _hoisted_248 = ["type", "onUpdate:modelValue", "placeholder"]
const _hoisted_249 = ["onClick"]
const _hoisted_250 = { class: "field frow" }
const _hoisted_251 = { class: "field" }
const _hoisted_252 = {
  key: 0,
  role: "alert",
  style: {"padding":"10px 18px 0"}
}
const _hoisted_253 = { class: "err-msg" }
const _hoisted_254 = { class: "modal-foot" }
const _hoisted_255 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_256 = { class: "modal" }
const _hoisted_257 = { class: "modal-head" }
const _hoisted_258 = { class: "modal-body" }
const _hoisted_259 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_260 = {
  key: 1,
  style: {"list-style":"none","margin":"0","padding":"0"}
}
const _hoisted_261 = {
  class: "mono",
  style: {"color":"var(--muted)"}
}
const _hoisted_262 = { style: {"flex":"1","font-size":"13px"} }
const _hoisted_263 = { style: {"font-size":"12px","color":"var(--muted)"} }
const _hoisted_264 = ["onClick"]
const _hoisted_265 = {
  class: "field-hint",
  style: {"margin-top":"10px"}
}
const _hoisted_266 = { class: "modal-foot" }
const _hoisted_267 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_268 = { class: "modal wide" }
const _hoisted_269 = { class: "modal-head" }
const _hoisted_270 = { class: "modal-body" }
const _hoisted_271 = { class: "empty-hint sm" }
const _hoisted_272 = { class: "tpl-search" }
const _hoisted_273 = /*#__PURE__*/_createElementVNode("span", { class: "tpl-search-ic" }, "🔍", -1 /* HOISTED */)
const _hoisted_274 = ["placeholder"]
const _hoisted_275 = ["title"]
const _hoisted_276 = { class: "tpl-search-count" }
const _hoisted_277 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_278 = {
  key: 1,
  class: "empty-hint sm"
}
const _hoisted_279 = { class: "tpl-groups" }
const _hoisted_280 = { class: "tpl-top-h" }
const _hoisted_281 = { class: "tpl-top-ic" }
const _hoisted_282 = { class: "tpl-group-n" }
const _hoisted_283 = ["onClick", "aria-expanded"]
const _hoisted_284 = /*#__PURE__*/_createElementVNode("span", { class: "tpl-group-caret" }, "▶", -1 /* HOISTED */)
const _hoisted_285 = { class: "tpl-group-ic" }
const _hoisted_286 = { class: "tpl-group-title" }
const _hoisted_287 = { class: "tpl-group-n" }
const _hoisted_288 = {
  key: 0,
  class: "tpl-grid"
}
const _hoisted_289 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_290 = { class: "tpl-card-h" }
const _hoisted_291 = ["onClick", "title", "aria-label"]
const _hoisted_292 = { class: "tpl-name" }
const _hoisted_293 = ["title"]
const _hoisted_294 = ["innerHTML"]
const _hoisted_295 = ["innerHTML"]
const _hoisted_296 = { class: "modal-foot" }
const _hoisted_297 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_298 = {
  key: 7,
  class: "modal-mask"
}
const _hoisted_299 = { class: "modal wide fb-tplset" }
const _hoisted_300 = { class: "modal-head" }
const _hoisted_301 = ["title"]
const _hoisted_302 = { class: "modal-body" }
const _hoisted_303 = { class: "empty-hint sm" }
const _hoisted_304 = { class: "fb-tplset-bar" }
const _hoisted_305 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_306 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_307 = {
  key: 1,
  class: "fb-tplset-tree"
}
const _hoisted_308 = { class: "fb-tplset-row lvl0" }
const _hoisted_309 = ["onClick"]
const _hoisted_310 = ["checked", ".indeterminate", "onChange"]
const _hoisted_311 = { class: "fb-tplset-n" }
const _hoisted_312 = { class: "fb-tplset-row lvl1" }
const _hoisted_313 = ["onClick"]
const _hoisted_314 = ["checked", ".indeterminate", "onChange"]
const _hoisted_315 = { class: "fb-tplset-n" }
const _hoisted_316 = {
  key: 0,
  class: "fb-tplset-items"
}
const _hoisted_317 = ["checked", "onChange"]
const _hoisted_318 = { class: "modal-foot" }
const _hoisted_319 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_320 = {
  key: 8,
  class: "modal-mask"
}
const _hoisted_321 = { class: "modal" }
const _hoisted_322 = { class: "modal-head set-head" }
const _hoisted_323 = /*#__PURE__*/_createElementVNode("span", { class: "ic big" }, "⚙", -1 /* HOISTED */)
const _hoisted_324 = { class: "dim" }
const _hoisted_325 = ["title", "aria-label"]
const _hoisted_326 = /*#__PURE__*/_createElementVNode("svg", { viewBox: "0 0 24 24" }, [
  /*#__PURE__*/_createElementVNode("path", { d: "M18 6L6 18" }),
  /*#__PURE__*/_createElementVNode("path", { d: "M6 6l12 12" })
], -1 /* HOISTED */)
const _hoisted_327 = [
  _hoisted_326
]
const _hoisted_328 = { class: "modal-body settings-body" }
const _hoisted_329 = {
  class: "set-tabs",
  role: "tablist"
}
const _hoisted_330 = ["aria-selected", "title", "onClick"]
const _hoisted_331 = { class: "ic" }
const _hoisted_332 = { class: "set-group" }
const _hoisted_333 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "🎨", -1 /* HOISTED */)
const _hoisted_334 = { class: "theme-picks" }
const _hoisted_335 = ["onClick"]
const _hoisted_336 = /*#__PURE__*/_createElementVNode("i", { class: "bar" }, null, -1 /* HOISTED */)
const _hoisted_337 = /*#__PURE__*/_createElementVNode("i", { class: "line" }, null, -1 /* HOISTED */)
const _hoisted_338 = /*#__PURE__*/_createElementVNode("i", { class: "line short" }, null, -1 /* HOISTED */)
const _hoisted_339 = [
  _hoisted_336,
  _hoisted_337,
  _hoisted_338
]
const _hoisted_340 = { class: "dim" }
const _hoisted_341 = {
  key: 0,
  class: "tick"
}
const _hoisted_342 = { class: "dim tiny" }
const _hoisted_343 = { class: "fl" }
const _hoisted_344 = { value: "auto" }
const _hoisted_345 = ["value"]
const _hoisted_346 = { class: "dim tiny" }
const _hoisted_347 = { class: "dim tiny" }
const _hoisted_348 = { class: "fl" }
const _hoisted_349 = { class: "ai-widthbox" }
const _hoisted_350 = ["min", "max", "aria-label"]
const _hoisted_351 = ["aria-label"]
const _hoisted_352 = /*#__PURE__*/_createElementVNode("option", { value: "px" }, "px", -1 /* HOISTED */)
const _hoisted_353 = /*#__PURE__*/_createElementVNode("option", { value: "%" }, "%", -1 /* HOISTED */)
const _hoisted_354 = [
  _hoisted_352,
  _hoisted_353
]
const _hoisted_355 = { class: "dim tiny" }
const _hoisted_356 = { class: "set-group" }
const _hoisted_357 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "🧮", -1 /* HOISTED */)
const _hoisted_358 = { class: "fl-row range" }
const _hoisted_359 = ["aria-label"]
const _hoisted_360 = { class: "pct" }
const _hoisted_361 = { class: "dim tiny" }
const _hoisted_362 = { class: "dim tiny" }
const _hoisted_363 = { class: "fl-row inline" }
const _hoisted_364 = { class: "dim" }
const _hoisted_365 = ["aria-label"]
const _hoisted_366 = { class: "dim" }
const _hoisted_367 = { class: "fl-row inline" }
const _hoisted_368 = { class: "dim" }
const _hoisted_369 = ["aria-label"]
const _hoisted_370 = { value: "manual" }
const _hoisted_371 = { value: "auto" }
const _hoisted_372 = { class: "fl-row" }
const _hoisted_373 = { class: "fp-cur grow" }
const _hoisted_374 = { class: "dim tiny" }
const _hoisted_375 = { class: "dim tiny" }
const _hoisted_376 = { class: "fl-row" }
const _hoisted_377 = { class: "set-group" }
const _hoisted_378 = /*#__PURE__*/_createElementVNode("span", { class: "ic" }, "💾", -1 /* HOISTED */)
const _hoisted_379 = { class: "dim tiny" }
const _hoisted_380 = { class: "fl-row" }
const _hoisted_381 = { class: "modal-foot" }
const _hoisted_382 = /*#__PURE__*/_createElementVNode("span", { class: "spacer" }, null, -1 /* HOISTED */)
const _hoisted_383 = {
  key: 9,
  class: "modal-mask"
}
const _hoisted_384 = { class: "modal" }
const _hoisted_385 = { class: "modal-head" }
const _hoisted_386 = ["disabled"]
const _hoisted_387 = { style: {"margin-top":"0","font-size":"13px","color":"var(--muted)"} }
const _hoisted_388 = { class: "field" }
const _hoisted_389 = ["placeholder"]
const _hoisted_390 = {
  key: 0,
  style: {"color":"var(--danger)","font-size":"13px"}
}
const _hoisted_391 = {
  key: 1,
  style: {"font-size":"13px","color":"var(--muted)"}
}
const _hoisted_392 = { class: "modal-foot" }
const _hoisted_393 = ["disabled"]
const _hoisted_394 = ["disabled"]
const _hoisted_395 = {
  key: 10,
  class: "modal-mask"
}
const _hoisted_396 = { class: "modal" }
const _hoisted_397 = { class: "modal-head" }
const _hoisted_398 = ["disabled"]
const _hoisted_399 = { class: "modal-body" }
const _hoisted_400 = { class: "filepick" }
const _hoisted_401 = { class: "btn sm" }
const _hoisted_402 = { class: "filepick-name" }
const _hoisted_403 = {
  class: "field",
  style: {"margin-top":"12px"}
}
const _hoisted_404 = { class: "field" }
const _hoisted_405 = { class: "radios" }
const _hoisted_406 = { style: {"color":"var(--danger)","font-size":"13px","background":"color-mix(in srgb,var(--danger) 12%,transparent)","padding":"8px 10px","border-radius":"8px"} }
const _hoisted_407 = { class: "confirm-check" }
const _hoisted_408 = {
  key: 1,
  style: {"color":"var(--danger)","font-size":"13px","margin-top":"8px"}
}
const _hoisted_409 = {
  key: 2,
  style: {"font-size":"13px","color":"var(--muted)","margin-top":"8px"}
}
const _hoisted_410 = { class: "modal-foot" }
const _hoisted_411 = ["disabled"]
const _hoisted_412 = ["disabled"]
const _hoisted_413 = { class: "modal" }
const _hoisted_414 = { class: "modal-head" }
const _hoisted_415 = { class: "modal-body" }
const _hoisted_416 = { class: "confirm-check" }
const _hoisted_417 = {
  class: "field",
  style: {"margin-top":"14px"}
}
const _hoisted_418 = { class: "radios" }
const _hoisted_419 = { class: "modal-foot" }
const _hoisted_420 = { class: "modal" }
const _hoisted_421 = { class: "modal-head" }
const _hoisted_422 = { class: "modal-body" }
const _hoisted_423 = { class: "fp-path" }
const _hoisted_424 = ["disabled"]
const _hoisted_425 = { class: "fp-cur" }
const _hoisted_426 = {
  key: 0,
  class: "empty-hint sm"
}
const _hoisted_427 = {
  key: 1,
  class: "empty-hint sm"
}
const _hoisted_428 = {
  key: 2,
  class: "empty-hint sm"
}
const _hoisted_429 = {
  key: 3,
  class: "fp-list"
}
const _hoisted_430 = ["onClick"]
const _hoisted_431 = { class: "ni-title" }
const _hoisted_432 = { class: "ni-cat" }
const _hoisted_433 = {
  key: 4,
  class: "field-hint",
  style: {"margin-top":"8px"}
}
const _hoisted_434 = { class: "modal-foot" }
const _hoisted_435 = ["disabled"]

return function render(_ctx, _cache) {
  return (_openBlock(), _createElementBlock("div", {
    class: _normalizeClass(["layout", { 'has-ai': _ctx.ai.show }])
  }, [
    _createCommentVNode(" On a phone the list of collections is a drawer: ☰ opens it, a tap beside it shuts it. "),
    _createElementVNode("div", {
      class: _normalizeClass(["backdrop", {show: _ctx.sideOpen}]),
      onClick: _cache[0] || (_cache[0] = $event => (_ctx.sideOpen=false))
    }, null, 2 /* CLASS */),
    _createElementVNode("aside", {
      class: _normalizeClass(["sidebar", {open: _ctx.sideOpen}])
    }, [
      _createElementVNode("div", _hoisted_1, [
        _hoisted_2,
        (_ctx.version)
          ? (_openBlock(), _createElementBlock("span", _hoisted_4, "v" + _toDisplayString(_ctx.version), 1 /* TEXT */))
          : _createCommentVNode("v-if", true)
      ]),
      _createElementVNode("nav", _hoisted_5, [
        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.collections, (c) => {
          return (_openBlock(), _createElementBlock("button", {
            key: c.id,
            class: _normalizeClass(["coll-item", {active: c.id===_ctx.currentId}]),
            "data-cid": c.id,
            onClick: $event => (_ctx.selectCollection(c.id))
          }, [
            _createElementVNode("span", {
              class: "ci-bar",
              style: _normalizeStyle({background: c.color || 'var(--primary)'})
            }, null, 4 /* STYLE */),
            (_ctx.shareBadge(c))
              ? (_openBlock(), _createElementBlock("span", {
                  key: 0,
                  class: "share-badge",
                  title: _ctx.shareBadgeTitle(c)
                }, _toDisplayString(_ctx.shareBadge(c)), 9 /* TEXT, PROPS */, _hoisted_7))
              : _createCommentVNode("v-if", true),
            _createElementVNode("span", _hoisted_8, _toDisplayString(c.icon), 1 /* TEXT */),
            _createElementVNode("span", _hoisted_9, _toDisplayString(c.name), 1 /* TEXT */),
            (c.id===_ctx.currentId)
              ? (_openBlock(), _createElementBlock("span", _hoisted_10, _toDisplayString(_ctx.formulas.length), 1 /* TEXT */))
              : _createCommentVNode("v-if", true)
          ], 10 /* CLASS, PROPS */, _hoisted_6))
        }), 128 /* KEYED_FRAGMENT */)),
        (!_ctx.collections.length)
          ? (_openBlock(), _createElementBlock("div", _hoisted_11, [
              _createElementVNode("div", null, _toDisplayString(_ctx.t('No collections yet.')), 1 /* TEXT */)
            ]))
          : _createCommentVNode("v-if", true)
      ]),
      _createElementVNode("div", _hoisted_12, [
        _createElementVNode("button", {
          class: "btn primary block",
          onClick: _cache[1] || (_cache[1] = $event => (_ctx.openCollectionModal()))
        }, _toDisplayString(_ctx.t('+ New collection')), 1 /* TEXT */),
        _createElementVNode("button", {
          class: "btn sm block",
          onClick: _cache[2] || (_cache[2] = (...args) => (_ctx.openSettings && _ctx.openSettings(...args))),
          title: _ctx.t('Theme, language, etc.')
        }, _toDisplayString(_ctx.t('⚙️ Settings')), 9 /* TEXT, PROPS */, _hoisted_13)
      ])
    ], 2 /* CLASS */),
    _createElementVNode("main", _hoisted_14, [
      _createElementVNode("div", _hoisted_15, [
        _createElementVNode("button", {
          type: "button",
          class: "btn ghost hamburger",
          onClick: _cache[3] || (_cache[3] = $event => (_ctx.sideOpen=true)),
          "aria-label": _ctx.t('Menu'),
          "aria-expanded": _ctx.sideOpen ? 'true' : 'false'
        }, "☰", 8 /* PROPS */, _hoisted_16),
        (_ctx.current)
          ? (_openBlock(), _createElementBlock("div", _hoisted_17, [
              (_ctx.shareBadge(_ctx.current))
                ? (_openBlock(), _createElementBlock("span", {
                    key: 0,
                    class: "share-badge",
                    title: _ctx.shareBadgeTitle(_ctx.current)
                  }, _toDisplayString(_ctx.shareBadge(_ctx.current)), 9 /* TEXT, PROPS */, _hoisted_18))
                : _createCommentVNode("v-if", true),
              _createElementVNode("span", _hoisted_19, _toDisplayString(_ctx.current.icon), 1 /* TEXT */),
              _createElementVNode("span", _hoisted_20, _toDisplayString(_ctx.current.name), 1 /* TEXT */),
              (_ctx.current.description)
                ? (_openBlock(), _createElementBlock("span", _hoisted_21, _toDisplayString(_ctx.current.description), 1 /* TEXT */))
                : _createCommentVNode("v-if", true)
            ]))
          : (_openBlock(), _createElementBlock("div", _hoisted_22, _hoisted_24)),
        _hoisted_25,
        (_ctx.current)
          ? (_openBlock(), _createElementBlock("div", _hoisted_26, [
              (_ctx.canSettings)
                ? (_openBlock(), _createElementBlock("button", {
                    key: 0,
                    class: "btn sm",
                    onClick: _cache[4] || (_cache[4] = $event => (_ctx.openCollectionModal(_ctx.current)))
                  }, [
                    _hoisted_27,
                    _createElementVNode("span", _hoisted_28, _toDisplayString(_ctx.t('⚙️ Collection settings')), 1 /* TEXT */)
                  ]))
                : _createCommentVNode("v-if", true),
              (_ctx.canEdit)
                ? (_openBlock(), _createElementBlock("button", {
                    key: 1,
                    class: "btn sm",
                    onClick: _cache[5] || (_cache[5] = (...args) => (_ctx.openTemplates && _ctx.openTemplates(...args)))
                  }, [
                    _hoisted_29,
                    _createElementVNode("span", _hoisted_30, "＋ " + _toDisplayString(_ctx.t('Templates')), 1 /* TEXT */)
                  ]))
                : _createCommentVNode("v-if", true),
              (_ctx.canEdit)
                ? (_openBlock(), _createElementBlock("button", {
                    key: 2,
                    class: "btn accent sm",
                    onClick: _cache[6] || (_cache[6] = $event => (_ctx.openFormulaModal()))
                  }, [
                    _hoisted_31,
                    _createElementVNode("span", _hoisted_32, "＋ " + _toDisplayString(_ctx.t('New formula')), 1 /* TEXT */)
                  ]))
                : _createCommentVNode("v-if", true)
            ]))
          : _createCommentVNode("v-if", true)
      ]),
      _createElementVNode("div", _hoisted_33, [
        _createElementVNode("div", _hoisted_34, [
          (_ctx.loading)
            ? (_openBlock(), _createElementBlock("div", _hoisted_35, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */))
            : (!_ctx.current)
              ? (_openBlock(), _createElementBlock("div", _hoisted_36, [
                  _createElementVNode("div", _hoisted_37, [
                    _hoisted_38,
                    _createElementVNode("h2", null, _toDisplayString(_ctx.t('Welcome to FormulaBase')), 1 /* TEXT */),
                    _createElementVNode("p", null, _toDisplayString(_ctx.t('Create a collection, add formulas (or start from a template), then type in numbers to calculate instantly.')), 1 /* TEXT */),
                    _createElementVNode("div", _hoisted_39, [
                      _createElementVNode("button", {
                        class: "btn",
                        onClick: _cache[7] || (_cache[7] = (...args) => (_ctx.openTemplates && _ctx.openTemplates(...args)))
                      }, "📐 " + _toDisplayString(_ctx.t('Browse templates')), 1 /* TEXT */),
                      _createElementVNode("button", {
                        class: "btn primary",
                        onClick: _cache[8] || (_cache[8] = $event => (_ctx.openCollectionModal()))
                      }, _toDisplayString(_ctx.t('+ New collection')), 1 /* TEXT */)
                    ])
                  ])
                ]))
              : (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                  (!_ctx.formulas.length)
                    ? (_openBlock(), _createElementBlock("p", _hoisted_40, _toDisplayString(_ctx.t('No formulas yet. Add one or pick a template to start calculating.')), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true),
                  _createCommentVNode(" the bar above has only the icons of these on a phone; an empty page has room for the words "),
                  (!_ctx.formulas.length && _ctx.canEdit)
                    ? (_openBlock(), _createElementBlock("div", _hoisted_41, [
                        _createElementVNode("button", {
                          type: "button",
                          class: "btn",
                          onClick: _cache[9] || (_cache[9] = (...args) => (_ctx.openTemplates && _ctx.openTemplates(...args)))
                        }, "📐 " + _toDisplayString(_ctx.t('Browse templates')), 1 /* TEXT */),
                        _createElementVNode("button", {
                          type: "button",
                          class: "btn accent",
                          onClick: _cache[10] || (_cache[10] = $event => (_ctx.openFormulaModal()))
                        }, "＋ " + _toDisplayString(_ctx.t('New formula')), 1 /* TEXT */)
                      ]))
                    : _createCommentVNode("v-if", true),
                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.formulas, (f) => {
                    return (_openBlock(), _createElementBlock("div", {
                      key: f.id,
                      class: _normalizeClass(["card fb-card", {active: f.id===_ctx.activeId}]),
                      "data-fid": f.id,
                      onFocusin: $event => (_ctx.activeId=f.id),
                      onClick: $event => (_ctx.activeId=f.id)
                    }, [
                      _createElementVNode("div", _hoisted_43, [
                        _createElementVNode("div", _hoisted_44, _toDisplayString(f.name), 1 /* TEXT */),
                        (_ctx.isReversible(f))
                          ? (_openBlock(), _createElementBlock("span", {
                              key: 0,
                              class: "badge-outline",
                              title: _ctx.t('This formula can be reverse-calculated (solve for a variable from the result).')
                            }, "⇄ " + _toDisplayString(_ctx.t('Reversible')), 9 /* TEXT, PROPS */, _hoisted_45))
                          : _createCommentVNode("v-if", true),
                        _createElementVNode("div", _hoisted_46, [
                          _createElementVNode("button", {
                            class: "btn sm",
                            onClick: _withModifiers($event => (_ctx.copyExpr(f)), ["stop"]),
                            title: _ctx.t('Copy expression')
                          }, _toDisplayString(_ctx.copiedKey==='ex'+f.id ? '✓' : '⧉'), 9 /* TEXT, PROPS */, _hoisted_47),
                          (_ctx.canEdit)
                            ? (_openBlock(), _createElementBlock("button", {
                                key: 0,
                                class: "btn sm",
                                onClick: _withModifiers($event => (_ctx.openFormulaModal(f)), ["stop"])
                              }, _toDisplayString(_ctx.t('Edit')), 9 /* TEXT, PROPS */, _hoisted_48))
                            : _createCommentVNode("v-if", true),
                          _createElementVNode("button", {
                            class: "btn sm",
                            onClick: _withModifiers($event => (_ctx.openExportDialog(f)), ["stop"])
                          }, "📤 " + _toDisplayString(_ctx.t('Output')), 9 /* TEXT, PROPS */, _hoisted_49),
                          (_ctx.canDelete)
                            ? (_openBlock(), _createElementBlock("button", {
                                key: 1,
                                class: "btn sm danger",
                                onClick: _withModifiers($event => (_ctx.removeFormula(f)), ["stop"])
                              }, _toDisplayString(_ctx.t('Delete')), 9 /* TEXT, PROPS */, _hoisted_50))
                            : _createCommentVNode("v-if", true)
                        ])
                      ]),
                      (f.description)
                        ? (_openBlock(), _createElementBlock("div", {
                            key: 0,
                            class: "fb-desc fb-md",
                            innerHTML: _ctx.md(f.description)
                          }, null, 8 /* PROPS */, _hoisted_51))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("div", {
                        class: "fb-expr",
                        innerHTML: _ctx.mathml(f.expression)
                      }, null, 8 /* PROPS */, _hoisted_52),
                      (f.variables.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_53, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(f.variables, (v) => {
                              return (_openBlock(), _createElementBlock("label", {
                                class: _normalizeClass(["fb-var", { solving: _ctx.isSolving(f, v.key) }]),
                                key: v.key
                              }, [
                                _createElementVNode("span", _hoisted_54, [
                                  _createTextVNode(_toDisplayString(v.label || v.key) + " ", 1 /* TEXT */),
                                  (_ctx.isReversible(f))
                                    ? (_openBlock(), _createElementBlock("button", {
                                        key: 0,
                                        type: "button",
                                        class: _normalizeClass(["fb-solve-btn", { active: _ctx.isSolving(f, v.key) }]),
                                        onClick: _withModifiers($event => (_ctx.toggleSolve(f, v.key)), ["stop"]),
                                        title: _ctx.t('Solve this variable from the result')
                                      }, "🎯", 10 /* CLASS, PROPS */, _hoisted_55))
                                    : _createCommentVNode("v-if", true)
                                ]),
                                _createElementVNode("span", _hoisted_56, [
                                  (_ctx.vkind(v) === 'number')
                                    ? (_openBlock(), _createElementBlock("input", {
                                        key: 0,
                                        type: "number",
                                        step: "any",
                                        inputmode: "decimal",
                                        value: _ctx.inputs[f.id][v.key],
                                        onInput: $event => (_ctx.setVar(f, v.key, $event.target.value)),
                                        disabled: _ctx.isSolving(f, v.key),
                                        placeholder: _ctx.ph(v)
                                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_57))
                                    : (_openBlock(), _createElementBlock("input", {
                                        key: 1,
                                        type: "text",
                                        class: "fb-vtext",
                                        value: _ctx.inputs[f.id][v.key],
                                        onInput: $event => (_ctx.setVar(f, v.key, $event.target.value)),
                                        placeholder: _ctx.ph(v),
                                        title: _ctx.kindHint(v)
                                      }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_58)),
                                  (v.unit)
                                    ? (_openBlock(), _createElementBlock("span", _hoisted_59, _toDisplayString(v.unit), 1 /* TEXT */))
                                    : _createCommentVNode("v-if", true)
                                ])
                              ], 2 /* CLASS */))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                        : _createCommentVNode("v-if", true),
                      (_ctx.solveFor[f.id])
                        ? (_openBlock(), _createElementBlock("div", _hoisted_60, [
                            _createElementVNode("span", _hoisted_61, _toDisplayString(_ctx.t('Target result')) + " =", 1 /* TEXT */),
                            _createElementVNode("input", {
                              type: "number",
                              step: "any",
                              inputmode: "decimal",
                              class: "fb-solve-input",
                              value: _ctx.solveTarget[f.id],
                              onInput: $event => (_ctx.setTarget(f, $event.target.value)),
                              placeholder: _ctx.t('Enter the desired result')
                            }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_62),
                            (f.result_unit)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_63, _toDisplayString(f.result_unit), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            _hoisted_64,
                            (_ctx.solveWait[f.id] === 'busy')
                              ? (_openBlock(), _createElementBlock("span", _hoisted_65, _toDisplayString(_ctx.t('Calculating…')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            (_ctx.solveErr[f.id])
                              ? (_openBlock(), _createElementBlock("span", _hoisted_66, "⚠ " + _toDisplayString(_ctx.solveErr[f.id] === 'late' ? _ctx.t('The calculation is too large to finish.') : _ctx.t('No solution found for this value.')), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("button", {
                              class: "btn xs",
                              onClick: _withModifiers($event => (_ctx.toggleSolve(f, _ctx.solveFor[f.id])), ["stop"])
                            }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_67)
                          ]))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("div", {
                        class: _normalizeClass(["fb-result", {err: _ctx.result(f).err, ok: _ctx.result(f).ok}])
                      }, [
                        _hoisted_68,
                        _createElementVNode("span", _hoisted_69, _toDisplayString(_ctx.te(_ctx.result(f).text)), 1 /* TEXT */),
                        (f.result_unit && _ctx.result(f).ok)
                          ? (_openBlock(), _createElementBlock("span", _hoisted_70, _toDisplayString(f.result_unit), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true),
                        _hoisted_71,
                        (_ctx.result(f).ok)
                          ? (_openBlock(), _createElementBlock("button", {
                              key: 1,
                              class: "btn xs",
                              onClick: _withModifiers($event => (_ctx.copyResult(f)), ["stop"]),
                              title: _ctx.t('Copy result')
                            }, _toDisplayString(_ctx.copiedKey==='res'+f.id ? '✓ '+_ctx.t('Copied') : '📋 '+_ctx.t('Copy')), 9 /* TEXT, PROPS */, _hoisted_72))
                          : _createCommentVNode("v-if", true),
                        (_ctx.result(f).ok)
                          ? (_openBlock(), _createElementBlock("button", {
                              key: 2,
                              class: "btn xs",
                              onClick: _withModifiers($event => (_ctx.record(f)), ["stop"])
                            }, "✔ " + _toDisplayString(_ctx.t('Record')), 9 /* TEXT, PROPS */, _hoisted_73))
                          : _createCommentVNode("v-if", true)
                      ], 2 /* CLASS */),
                      (f.notes)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_74, _toDisplayString(f.notes), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ], 42 /* CLASS, PROPS, NEED_HYDRATION */, _hoisted_42))
                  }), 128 /* KEYED_FRAGMENT */))
                ], 64 /* STABLE_FRAGMENT */))
        ]),
        (_ctx.current && _ctx.activeFormula)
          ? (_openBlock(), _createElementBlock("div", {
              key: 0,
              class: "fb-resizer",
              onMousedown: _cache[11] || (_cache[11] = (...args) => (_ctx.startSideResize && _ctx.startSideResize(...args))),
              onTouchstart: _cache[12] || (_cache[12] = (...args) => (_ctx.startSideResize && _ctx.startSideResize(...args))),
              title: _ctx.t('Drag to resize')
            }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_75))
          : _createCommentVNode("v-if", true),
        (_ctx.current && _ctx.activeFormula)
          ? (_openBlock(), _createElementBlock("aside", {
              key: 1,
              class: "fb-side",
              style: _normalizeStyle({ '--fb-side-width': _ctx.sideWidthPct + '%' })
            }, [
              _createElementVNode("div", _hoisted_76, [
                _createElementVNode("div", _hoisted_77, "🧭 " + _toDisplayString(_ctx.t('Calculation steps')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_78, _toDisplayString(_ctx.t(_ctx.activeFormula.name)), 1 /* TEXT */),
                (_ctx.stepData)
                  ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                      _createElementVNode("ol", _hoisted_79, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.stepData.nodes, (nd, i) => {
                          return (_openBlock(), _createElementBlock("li", {
                            key: i,
                            class: _normalizeClass({first:i===0, last:i===_ctx.stepData.nodes.length-1})
                          }, [
                            (i>0)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_80, "↓"))
                              : _createCommentVNode("v-if", true),
                            _createElementVNode("span", {
                              class: "fb-math",
                              innerHTML: _ctx.mathmlNode(nd)
                            }, null, 8 /* PROPS */, _hoisted_81)
                          ], 2 /* CLASS */))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]),
                      (_ctx.stepData.value!=null)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_82, [
                            _createTextVNode("= " + _toDisplayString(_ctx.fmt(_ctx.stepData.value, _ctx.activeFormula.decimals)), 1 /* TEXT */),
                            (_ctx.activeFormula.result_unit)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_83, _toDisplayString(_ctx.activeFormula.result_unit), 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ]))
                        : _createCommentVNode("v-if", true)
                    ], 64 /* STABLE_FRAGMENT */))
                  : (_ctx.stepError)
                    ? (_openBlock(), _createElementBlock("p", _hoisted_84, "⚠ " + _toDisplayString(_ctx.te(_ctx.stepError)), 1 /* TEXT */))
                    : (_openBlock(), _createElementBlock("p", _hoisted_85, _toDisplayString(_ctx.t('Enter all values to see the steps.')), 1 /* TEXT */))
              ]),
              _createElementVNode("div", _hoisted_86, [
                _createElementVNode("div", _hoisted_87, [
                  _createTextVNode("🕘 " + _toDisplayString(_ctx.t('History')) + " ", 1 /* TEXT */),
                  ((_ctx.history[_ctx.activeFormula.id]||[]).length)
                    ? (_openBlock(), _createElementBlock("button", {
                        key: 0,
                        class: "btn xs",
                        onClick: _cache[13] || (_cache[13] = $event => (_ctx.clearHistory(_ctx.activeFormula)))
                      }, _toDisplayString(_ctx.t('Clear')), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true)
                ]),
                (!(_ctx.history[_ctx.activeFormula.id]||[]).length)
                  ? (_openBlock(), _createElementBlock("p", _hoisted_88, _toDisplayString(_ctx.t('Press “Record” to log a calculation.')), 1 /* TEXT */))
                  : _createCommentVNode("v-if", true),
                _createElementVNode("ul", _hoisted_89, [
                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList((_ctx.history[_ctx.activeFormula.id]||[]), (h, i) => {
                    return (_openBlock(), _createElementBlock("li", {
                      key: h.id
                    }, [
                      _createElementVNode("button", {
                        class: "fb-hist-restore",
                        onClick: $event => (_ctx.restore(_ctx.activeFormula, h)),
                        title: _ctx.t('Restore these values')
                      }, [
                        _createElementVNode("span", _hoisted_91, _toDisplayString(h.label), 1 /* TEXT */),
                        _createElementVNode("span", _hoisted_92, [
                          _createTextVNode("= " + _toDisplayString(h.result), 1 /* TEXT */),
                          (h.unit)
                            ? (_openBlock(), _createElementBlock("span", _hoisted_93, _toDisplayString(h.unit), 1 /* TEXT */))
                            : _createCommentVNode("v-if", true)
                        ]),
                        _createElementVNode("span", _hoisted_94, _toDisplayString(_ctx.fmtTime(h.created_at)), 1 /* TEXT */)
                      ], 8 /* PROPS */, _hoisted_90),
                      _createElementVNode("button", {
                        class: "fb-hist-copy",
                        onClick: _withModifiers($event => (_ctx.copyHistory(h,'value')), ["stop"]),
                        title: _ctx.t('Copy result')
                      }, _toDisplayString(_ctx.copiedKey==='h'+h.id+'-value' ? '✓' : '📋'), 9 /* TEXT, PROPS */, _hoisted_95),
                      _createElementVNode("button", {
                        class: "fb-hist-copy",
                        onClick: _withModifiers($event => (_ctx.copyHistory(h,'line')), ["stop"]),
                        title: _ctx.t('Copy line')
                      }, _toDisplayString(_ctx.copiedKey==='h'+h.id+'-line' ? '✓' : '📄'), 9 /* TEXT, PROPS */, _hoisted_96),
                      _createElementVNode("button", {
                        class: "fb-hist-del",
                        onClick: $event => (_ctx.deleteHistory(_ctx.activeFormula, i))
                      }, "✕", 8 /* PROPS */, _hoisted_97)
                    ]))
                  }), 128 /* KEYED_FRAGMENT */))
                ])
              ])
            ], 4 /* STYLE */))
          : _createCommentVNode("v-if", true)
      ])
    ]),
    _createCommentVNode(" The AI assistant (through AI-Hub), at the far right: shut, a narrow handle whose\n         triangle points the way it opens; open, a column as wide as Settings says. It\n         only reads what the browser sends and changes nothing (the owner, 2026-10-04). "),
    (_ctx.ai.show && !_ctx.ai.open)
      ? (_openBlock(), _createElementBlock("div", _hoisted_98, [
          _createElementVNode("button", {
            type: "button",
            class: "hnd",
            onClick: _cache[14] || (_cache[14] = (...args) => (_ctx.aiToggle && _ctx.aiToggle(...args))),
            title: _ctx.t('Show') + ' — ' + _ctx.t('AI assistant')
          }, "◀", 8 /* PROPS */, _hoisted_99),
          _createElementVNode("span", _hoisted_100, _toDisplayString(_ctx.t('AI assistant')), 1 /* TEXT */)
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.ai.show && _ctx.ai.open)
      ? (_openBlock(), _createElementBlock("section", {
          key: 1,
          class: _normalizeClass(["fb-ai", { 'is-drop': _ctx.ai.drop }]),
          style: _normalizeStyle({ '--fb-ai-width': _ctx.aiWidth() }),
          onDragover: _cache[34] || (_cache[34] = (...args) => (_ctx.aiDragOver && _ctx.aiDragOver(...args))),
          onDragleave: _cache[35] || (_cache[35] = (...args) => (_ctx.aiDragLeave && _ctx.aiDragLeave(...args))),
          onDrop: _cache[36] || (_cache[36] = (...args) => (_ctx.aiDrop && _ctx.aiDrop(...args)))
        }, [
          _createCommentVNode(" The edge between the work and the assistant (the owner, 2026-10-06): dragged, the\n           column takes the width there and then and the work gives up the same; let go, the\n           width is kept as Settings keeps it. A double click puts back the 500px it starts at;\n           with the keyboard, ← and → move it 10px. "),
          _createElementVNode("div", {
            class: "fb-ai-grip",
            role: "separator",
            "aria-orientation": "vertical",
            tabindex: "0",
            "aria-valuenow": parseFloat(_ctx.aiWidthNow()),
            "aria-valuemin": _ctx.aiWidthU === '%' ? 15 : 240,
            "aria-valuemax": _ctx.aiWidthU === '%' ? 60 : 1200,
            "aria-valuetext": _ctx.aiWidthNow(),
            title: _ctx.t('Drag to change the width; double-click to reset'),
            "aria-label": _ctx.t('Drag to change the width; double-click to reset'),
            onPointerdown: _cache[15] || (_cache[15] = (...args) => (_ctx.aiGripDown && _ctx.aiGripDown(...args))),
            onPointermove: _cache[16] || (_cache[16] = (...args) => (_ctx.aiGripMove && _ctx.aiGripMove(...args))),
            onPointerup: _cache[17] || (_cache[17] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
            onPointercancel: _cache[18] || (_cache[18] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
            onLostpointercapture: _cache[19] || (_cache[19] = (...args) => (_ctx.aiGripUp && _ctx.aiGripUp(...args))),
            onDblclick: _cache[20] || (_cache[20] = (...args) => (_ctx.aiGripReset && _ctx.aiGripReset(...args))),
            onKeydown: _cache[21] || (_cache[21] = (...args) => (_ctx.aiGripKey && _ctx.aiGripKey(...args)))
          }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_101),
          _createElementVNode("div", _hoisted_102, [
            _createElementVNode("span", _hoisted_103, _toDisplayString(_ctx.t('AI assistant')), 1 /* TEXT */),
            _hoisted_104,
            (_ctx.ai.model)
              ? (_openBlock(), _createElementBlock("span", {
                  key: 0,
                  class: "model",
                  title: _ctx.ai.model
                }, _toDisplayString(_ctx.ai.model), 9 /* TEXT, PROPS */, _hoisted_105))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" The conversation saved to Files as Markdown, as it stands or summed up by the AI\n             (the owner, 2026-10-06): AI-Hub/FormulaBase/ in the person's Files. "),
            _createElementVNode("button", {
              type: "button",
              class: "fb-ai-ic",
              onClick: _cache[22] || (_cache[22] = $event => (_ctx.aiSave(false))),
              disabled: !_ctx.ai.msgs.length || _ctx.ai.busy || !!_ctx.ai.saving,
              title: _ctx.t('Save the conversation'),
              "aria-label": _ctx.t('Save the conversation')
            }, _hoisted_108, 8 /* PROPS */, _hoisted_106),
            _createElementVNode("button", {
              type: "button",
              class: "fb-ai-ic",
              onClick: _cache[23] || (_cache[23] = $event => (_ctx.aiSave(true))),
              disabled: !_ctx.ai.msgs.length || _ctx.ai.busy || !!_ctx.ai.saving || !_ctx.ai.ready,
              title: _ctx.t('Sum up the conversation and save it'),
              "aria-label": _ctx.t('Sum up the conversation and save it')
            }, _hoisted_111, 8 /* PROPS */, _hoisted_109),
            _createElementVNode("button", {
              type: "button",
              class: "btn xs fb-ai-new",
              onClick: _cache[24] || (_cache[24] = (...args) => (_ctx.aiClear && _ctx.aiClear(...args))),
              disabled: _ctx.ai.busy,
              title: _ctx.t('New conversation'),
              "aria-label": _ctx.t('New conversation')
            }, [
              _createTextVNode("＋"),
              _createElementVNode("span", _hoisted_113, _toDisplayString(_ctx.t('New conversation')), 1 /* TEXT */)
            ], 8 /* PROPS */, _hoisted_112),
            _createElementVNode("button", {
              type: "button",
              class: "hnd",
              onClick: _cache[25] || (_cache[25] = (...args) => (_ctx.aiToggle && _ctx.aiToggle(...args))),
              title: _ctx.t('Hide') + ' — ' + _ctx.t('AI assistant')
            }, "▶", 8 /* PROPS */, _hoisted_114)
          ]),
          _createElementVNode("div", _hoisted_115, [
            (!_ctx.ai.msgs.length)
              ? (_openBlock(), _createElementBlock("p", _hoisted_116, _toDisplayString(_ctx.t('Ask what a formula calculates, how to write one, or how to do something in FormulaBase.')), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            (!_ctx.ai.msgs.length && _ctx.ai.imagesOk)
              ? (_openBlock(), _createElementBlock("p", _hoisted_117, _toDisplayString(_ctx.t('You can also paste (Ctrl+V) or drop images here.')), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" Each message can be copied as it stands (the owner, 2026-10-06): the button shows while\n             the pointer is on the message; images sent with a question are shown small above its words. "),
            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.ai.msgs, (m, i) => {
              return (_openBlock(), _createElementBlock("div", {
                class: _normalizeClass(["fb-ai-msg", m.role === 'user' ? 'is-user' : 'is-bot']),
                key: i
              }, [
                _createElementVNode("div", _hoisted_118, [
                  (m.images && m.images.length)
                    ? (_openBlock(), _createElementBlock("div", _hoisted_119, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(m.images, (im, k) => {
                          return (_openBlock(), _createElementBlock("img", {
                            key: k,
                            src: im.url,
                            alt: im.name,
                            title: im.name
                          }, null, 8 /* PROPS */, _hoisted_120))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]))
                    : _createCommentVNode("v-if", true),
                  _createTextVNode(_toDisplayString(m.text), 1 /* TEXT */),
                  (m.actions && m.actions.length)
                    ? (_openBlock(), _createElementBlock("div", _hoisted_121, [
                        _createElementVNode("div", _hoisted_122, _toDisplayString(_ctx.t('What was actually done')), 1 /* TEXT */),
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(m.actions, (a, k) => {
                          return (_openBlock(), _createElementBlock("div", {
                            class: _normalizeClass(["fb-ai-act", a.ok ? 'ok' : 'ng']),
                            key: k
                          }, [
                            _createElementVNode("span", _hoisted_123, _toDisplayString(a.ok ? '✓' : '✗'), 1 /* TEXT */),
                            _createTextVNode(),
                            _createElementVNode("span", null, _toDisplayString(a.ok ? (a.report || _ctx.aiToolLabel(a)) : _ctx.aiToolLabel(a)), 1 /* TEXT */),
                            (!a.ok)
                              ? (_openBlock(), _createElementBlock("span", _hoisted_124, " （" + _toDisplayString(_ctx.t('Failed')) + "）", 1 /* TEXT */))
                              : _createCommentVNode("v-if", true)
                          ], 2 /* CLASS */))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]))
                    : _createCommentVNode("v-if", true)
                ]),
                (m.text)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 0,
                      type: "button",
                      class: _normalizeClass(["fb-ai-copy", { done: m.copied }]),
                      title: _ctx.t('Copy'),
                      "aria-label": _ctx.t('Copy'),
                      onClick: $event => (_ctx.aiCopy(m))
                    }, [
                      _createTextVNode(_toDisplayString(m.copied ? '✓' : '📋'), 1 /* TEXT */),
                      (m.copied)
                        ? (_openBlock(), _createElementBlock("span", _hoisted_126, _toDisplayString(_ctx.t('Copied')), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ], 10 /* CLASS, PROPS */, _hoisted_125))
                  : _createCommentVNode("v-if", true)
              ], 2 /* CLASS */))
            }), 128 /* KEYED_FRAGMENT */)),
            (_ctx.ai.busy)
              ? (_openBlock(), _createElementBlock("div", _hoisted_127, [
                  _createElementVNode("div", _hoisted_128, _toDisplayString(_ctx.t('Thinking…')), 1 /* TEXT */)
                ]))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.error)
              ? (_openBlock(), _createElementBlock("p", _hoisted_129, _toDisplayString(_ctx.ai.error), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.note)
              ? (_openBlock(), _createElementBlock("p", _hoisted_130, _toDisplayString(_ctx.ai.note), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.saving)
              ? (_openBlock(), _createElementBlock("p", _hoisted_131, _toDisplayString(_ctx.ai.saving === 'summary' ? _ctx.t('Summing up the conversation…') : _ctx.t('Saving the conversation…')), 1 /* TEXT */))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.saved)
              ? (_openBlock(), _createElementBlock("p", _hoisted_132, [
                  _createTextVNode(_toDisplayString(_ctx.t('Saved to {path}.', { path: _ctx.ai.saved.path })) + " ", 1 /* TEXT */),
                  _createElementVNode("a", {
                    href: _ctx.ai.saved.url,
                    target: "_blank",
                    rel: "noopener"
                  }, _toDisplayString(_ctx.t('Open in Files')), 9 /* TEXT, PROPS */, _hoisted_133)
                ]))
              : _createCommentVNode("v-if", true)
          ], 512 /* NEED_PATCH */),
          _createElementVNode("div", _hoisted_134, [
            _createCommentVNode(" Images pasted (Ctrl+V) or dropped go with the next question: shown small here, × takes one off. "),
            (_ctx.ai.images.length || _ctx.ai.attNote)
              ? (_openBlock(), _createElementBlock("div", _hoisted_135, [
                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.ai.images, (im, k) => {
                    return (_openBlock(), _createElementBlock("span", {
                      class: "fb-ai-thumb",
                      key: im.id
                    }, [
                      _createElementVNode("img", {
                        src: im.url,
                        alt: im.name,
                        title: im.name
                      }, null, 8 /* PROPS */, _hoisted_136),
                      _createElementVNode("button", {
                        type: "button",
                        title: _ctx.t('Remove image'),
                        "aria-label": _ctx.t('Remove image'),
                        onClick: $event => (_ctx.aiUnattach(k))
                      }, "×", 8 /* PROPS */, _hoisted_137)
                    ]))
                  }), 128 /* KEYED_FRAGMENT */)),
                  (_ctx.ai.attNote)
                    ? (_openBlock(), _createElementBlock("p", _hoisted_138, _toDisplayString(_ctx.ai.attNote), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true)
                ]))
              : _createCommentVNode("v-if", true),
            _createCommentVNode(" A finger has neither Ctrl+V nor anything to drop: this button asks the phone for its photos. "),
            (_ctx.ai.imagesOk)
              ? (_openBlock(), _createElementBlock("button", {
                  key: 1,
                  type: "button",
                  class: _normalizeClass(["fb-ai-photo", { wait: _ctx.ai.adding }]),
                  onClick: _cache[26] || (_cache[26] = $event => (_ctx.$refs.aiFile.click())),
                  disabled: !_ctx.ai.ready || _ctx.ai.adding,
                  title: _ctx.t('Add images'),
                  "aria-label": _ctx.t('Add images')
                }, _hoisted_141, 10 /* CLASS, PROPS */, _hoisted_139))
              : _createCommentVNode("v-if", true),
            (_ctx.ai.imagesOk)
              ? (_openBlock(), _createElementBlock("input", {
                  key: 2,
                  type: "file",
                  ref: "aiFile",
                  multiple: "",
                  accept: "image/jpeg,image/png,image/gif,image/webp",
                  style: {"display":"none"},
                  onChange: _cache[27] || (_cache[27] = (...args) => (_ctx.aiPicked && _ctx.aiPicked(...args)))
                }, null, 544 /* NEED_HYDRATION, NEED_PATCH */))
              : _createCommentVNode("v-if", true),
            _withDirectives(_createElementVNode("textarea", {
              "onUpdate:modelValue": _cache[28] || (_cache[28] = $event => ((_ctx.ai.input) = $event)),
              rows: "2",
              placeholder: _ctx.ai.ready ? _ctx.t('Message to the assistant…') : _ctx.aiNotReady(),
              disabled: !_ctx.ai.ready,
              onKeydown: _cache[29] || (_cache[29] = $event => (_ctx.aiKey($event))),
              onPaste: _cache[30] || (_cache[30] = (...args) => (_ctx.aiPaste && _ctx.aiPaste(...args))),
              onCompositionstart: _cache[31] || (_cache[31] = $event => (_ctx.ai.composing = true)),
              onCompositionend: _cache[32] || (_cache[32] = $event => (_ctx.ai.composing = false))
            }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_142), [
              [_vModelText, _ctx.ai.input]
            ]),
            _createElementVNode("button", {
              type: "button",
              class: "btn primary",
              onClick: _cache[33] || (_cache[33] = (...args) => (_ctx.aiSend && _ctx.aiSend(...args))),
              disabled: _ctx.ai.busy || _ctx.ai.adding || !_ctx.ai.ready || (!_ctx.ai.input.trim() && !_ctx.ai.images.length)
            }, _toDisplayString(_ctx.t('Send')), 9 /* TEXT, PROPS */, _hoisted_143)
          ])
        ], 38 /* CLASS, STYLE, NEED_HYDRATION */))
      : _createCommentVNode("v-if", true),
    _createCommentVNode(" The right button (the owner, 2026-10-04). The browser's own menu is kept off the whole\n         app; this one, drawn as EditBase draws its own, offers only what the screen already\n         offers for the thing under the pointer. Mousedown is stopped on it so that a text\n         field keeps its focus and its selection while an item is chosen. "),
    (_ctx.ctx.open)
      ? (_openBlock(), _createElementBlock("div", {
          key: 2,
          class: "fb-ctxmenu",
          style: _normalizeStyle({ left: _ctx.ctx.x + 'px', top: _ctx.ctx.y + 'px' }),
          onMousedown: _cache[53] || (_cache[53] = _withModifiers(() => {}, ["prevent"])),
          onContextmenu: _cache[54] || (_cache[54] = _withModifiers(() => {}, ["prevent"]))
        }, [
          (_ctx.ctx.kind === 'formula' && _ctx.ctx.formula)
            ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                _createElementVNode("div", _hoisted_144, _toDisplayString(_ctx.ctx.formula.name), 1 /* TEXT */),
                (_ctx.canEdit)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 0,
                      type: "button",
                      class: "ci",
                      onClick: _cache[37] || (_cache[37] = $event => (_ctx.ctxDo('edit')))
                    }, _toDisplayString(_ctx.t('Edit')), 1 /* TEXT */))
                  : _createCommentVNode("v-if", true),
                _createElementVNode("button", {
                  type: "button",
                  class: "ci",
                  onClick: _cache[38] || (_cache[38] = $event => (_ctx.ctxDo('copy-expr')))
                }, "⧉ " + _toDisplayString(_ctx.t('Copy expression')), 1 /* TEXT */),
                _createElementVNode("button", {
                  type: "button",
                  class: "ci",
                  onClick: _cache[39] || (_cache[39] = $event => (_ctx.ctxDo('output')))
                }, "📤 " + _toDisplayString(_ctx.t('Output')), 1 /* TEXT */),
                _hoisted_145,
                (_ctx.canEdit)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 1,
                      type: "button",
                      class: "ci",
                      onClick: _cache[40] || (_cache[40] = $event => (_ctx.ctxDo('versions')))
                    }, "🕐 " + _toDisplayString(_ctx.t('Versions')) + "…", 1 /* TEXT */))
                  : _createCommentVNode("v-if", true),
                _hoisted_146,
                (_ctx.canDelete)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 2,
                      type: "button",
                      class: "ci danger",
                      onClick: _cache[41] || (_cache[41] = $event => (_ctx.ctxDo('delete')))
                    }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                  : _createCommentVNode("v-if", true)
              ], 64 /* STABLE_FRAGMENT */))
            : (_ctx.ctx.kind === 'coll' && _ctx.ctx.coll)
              ? (_openBlock(), _createElementBlock(_Fragment, { key: 1 }, [
                  _createElementVNode("div", _hoisted_147, _toDisplayString(_ctx.ctx.coll.icon) + " " + _toDisplayString(_ctx.ctx.coll.name), 1 /* TEXT */),
                  _createElementVNode("button", {
                    type: "button",
                    class: "ci",
                    onClick: _cache[42] || (_cache[42] = $event => (_ctx.ctxDo('coll-open')))
                  }, _toDisplayString(_ctx.t('Open')), 1 /* TEXT */),
                  (_ctx.ctxCollCanSettings(_ctx.ctx.coll))
                    ? (_openBlock(), _createElementBlock("button", {
                        key: 0,
                        type: "button",
                        class: "ci",
                        onClick: _cache[43] || (_cache[43] = $event => (_ctx.ctxDo('coll-settings')))
                      }, _toDisplayString(_ctx.t('⚙️ Collection settings')), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true),
                  (_ctx.ctxCollIsOwner(_ctx.ctx.coll))
                    ? (_openBlock(), _createElementBlock("button", {
                        key: 1,
                        type: "button",
                        class: "ci",
                        onClick: _cache[44] || (_cache[44] = $event => (_ctx.ctxDo('coll-share')))
                      }, "👥 " + _toDisplayString(_ctx.t('Share settings')), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true),
                  _hoisted_148,
                  (_ctx.ctxCollCanSettings(_ctx.ctx.coll))
                    ? (_openBlock(), _createElementBlock("button", {
                        key: 2,
                        type: "button",
                        class: "ci danger",
                        onClick: _cache[45] || (_cache[45] = $event => (_ctx.ctxDo('coll-delete')))
                      }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                    : _createCommentVNode("v-if", true)
                ], 64 /* STABLE_FRAGMENT */))
              : (_ctx.ctx.kind === 'field')
                ? (_openBlock(), _createElementBlock(_Fragment, { key: 2 }, [
                    _createElementVNode("button", {
                      type: "button",
                      class: "ci",
                      disabled: !_ctx.ctx.canCut,
                      onClick: _cache[46] || (_cache[46] = $event => (_ctx.ctxDo('cut')))
                    }, [
                      _createTextVNode(_toDisplayString(_ctx.t('Cut')), 1 /* TEXT */),
                      _hoisted_150
                    ], 8 /* PROPS */, _hoisted_149),
                    _createElementVNode("button", {
                      type: "button",
                      class: "ci",
                      disabled: !_ctx.ctx.hasSel,
                      onClick: _cache[47] || (_cache[47] = $event => (_ctx.ctxDo('copy')))
                    }, [
                      _createTextVNode(_toDisplayString(_ctx.t('Copy')), 1 /* TEXT */),
                      _hoisted_152
                    ], 8 /* PROPS */, _hoisted_151),
                    _createElementVNode("button", {
                      type: "button",
                      class: "ci",
                      disabled: !_ctx.ctx.canPaste,
                      onClick: _cache[48] || (_cache[48] = $event => (_ctx.ctxDo('paste')))
                    }, [
                      _createTextVNode(_toDisplayString(_ctx.t('Paste')), 1 /* TEXT */),
                      _hoisted_154
                    ], 8 /* PROPS */, _hoisted_153),
                    _hoisted_155,
                    _createElementVNode("button", {
                      type: "button",
                      class: "ci",
                      onClick: _cache[49] || (_cache[49] = $event => (_ctx.ctxDo('selectall')))
                    }, [
                      _createTextVNode(_toDisplayString(_ctx.t('Select all')), 1 /* TEXT */),
                      _hoisted_156
                    ])
                  ], 64 /* STABLE_FRAGMENT */))
                : (_openBlock(), _createElementBlock(_Fragment, { key: 3 }, [
                    (_ctx.current && _ctx.canEdit)
                      ? (_openBlock(), _createElementBlock("button", {
                          key: 0,
                          type: "button",
                          class: "ci",
                          onClick: _cache[50] || (_cache[50] = $event => (_ctx.ctxDo('new-formula')))
                        }, "＋ " + _toDisplayString(_ctx.t('New formula')), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    (_ctx.current && _ctx.canEdit)
                      ? (_openBlock(), _createElementBlock("button", {
                          key: 1,
                          type: "button",
                          class: "ci",
                          onClick: _cache[51] || (_cache[51] = $event => (_ctx.ctxDo('templates')))
                        }, "＋ " + _toDisplayString(_ctx.t('Templates')), 1 /* TEXT */))
                      : _createCommentVNode("v-if", true),
                    _hoisted_157,
                    _createElementVNode("button", {
                      type: "button",
                      class: "ci",
                      onClick: _cache[52] || (_cache[52] = $event => (_ctx.ctxDo('new-coll')))
                    }, _toDisplayString(_ctx.t('+ New collection')), 1 /* TEXT */)
                  ], 64 /* STABLE_FRAGMENT */))
        ], 36 /* STYLE, NEED_HYDRATION */))
      : _createCommentVNode("v-if", true),
    (_ctx.modal==='collection')
      ? (_openBlock(), _createElementBlock("div", _hoisted_158, [
          _createElementVNode("div", _hoisted_159, [
            _createElementVNode("div", _hoisted_160, [
              _createElementVNode("h3", null, _toDisplayString(_ctx.collForm.id ? _ctx.t('⚙️ Collection settings') : _ctx.t('+ New collection')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[55] || (_cache[55] = $event => (_ctx.modal=null))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_161, [
              _createElementVNode("div", _hoisted_162, [
                _createElementVNode("label", null, "🏷️ " + _toDisplayString(_ctx.t('Name')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("input", {
                  class: "control",
                  "onUpdate:modelValue": _cache[56] || (_cache[56] = $event => ((_ctx.collForm.name) = $event)),
                  onKeyup: _cache[57] || (_cache[57] = _withKeys((...args) => (_ctx.saveCollection && _ctx.saveCollection(...args)), ["enter"]))
                }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                  [_vModelText, _ctx.collForm.name]
                ])
              ]),
              _createElementVNode("div", _hoisted_163, [
                _createElementVNode("label", null, "📝 " + _toDisplayString(_ctx.t('Description')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("textarea", {
                  class: "control",
                  "onUpdate:modelValue": _cache[58] || (_cache[58] = $event => ((_ctx.collForm.description) = $event)),
                  placeholder: _ctx.t('Description of this collection')
                }, null, 8 /* PROPS */, _hoisted_164), [
                  [_vModelText, _ctx.collForm.description]
                ])
              ]),
              _createElementVNode("div", _hoisted_165, [
                _createElementVNode("div", _hoisted_166, [
                  _createElementVNode("label", null, "🎨 " + _toDisplayString(_ctx.t('Color')), 1 /* TEXT */),
                  _withDirectives(_createElementVNode("input", {
                    type: "color",
                    class: "control",
                    "onUpdate:modelValue": _cache[59] || (_cache[59] = $event => ((_ctx.collForm.color) = $event)),
                    style: {"height":"44px","padding":"4px"}
                  }, null, 512 /* NEED_PATCH */), [
                    [_vModelText, _ctx.collForm.color]
                  ])
                ]),
                _createElementVNode("div", _hoisted_167, [
                  _createElementVNode("label", null, "😀 " + _toDisplayString(_ctx.t('Icon')), 1 /* TEXT */),
                  _createElementVNode("div", _hoisted_168, [
                    _createElementVNode("button", {
                      type: "button",
                      class: _normalizeClass(["iconpick-cur", {open: _ctx.iconPickerOpen}]),
                      onClick: _cache[60] || (_cache[60] = _withModifiers((...args) => (_ctx.openIconPicker && _ctx.openIconPicker(...args)), ["stop"])),
                      title: _ctx.t('Click to choose an icon')
                    }, _toDisplayString(_ctx.collForm.icon || '🧮'), 11 /* TEXT, CLASS, PROPS */, _hoisted_169),
                    _withDirectives(_createElementVNode("input", {
                      "onUpdate:modelValue": _cache[61] || (_cache[61] = $event => ((_ctx.collForm.icon) = $event)),
                      maxlength: "16",
                      placeholder: _ctx.t('Emoji')
                    }, null, 8 /* PROPS */, _hoisted_170), [
                      [_vModelText, _ctx.collForm.icon]
                    ]),
                    (_ctx.iconPickerOpen)
                      ? (_openBlock(), _createElementBlock("div", {
                          key: 0,
                          class: "emoji-popup",
                          onClick: _cache[63] || (_cache[63] = _withModifiers(() => {}, ["stop"]))
                        }, [
                          _withDirectives(_createElementVNode("input", {
                            class: "emoji-search",
                            "onUpdate:modelValue": _cache[62] || (_cache[62] = $event => ((_ctx.emojiQuery) = $event)),
                            placeholder: _ctx.t('Search emoji')
                          }, null, 8 /* PROPS */, _hoisted_171), [
                            [_vModelText, _ctx.emojiQuery]
                          ]),
                          _createElementVNode("div", _hoisted_172, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.iconGroupsAll, (g) => {
                              return (_openBlock(), _createElementBlock("button", {
                                type: "button",
                                class: _normalizeClass(["emoji-tab", {sel: !_ctx.emojiQuery && _ctx.emojiTab===g.key}]),
                                key: g.key,
                                title: _ctx.t(g.key),
                                onClick: $event => {_ctx.emojiTab = g.key; _ctx.emojiQuery = ''}
                              }, _toDisplayString(g.tab), 11 /* TEXT, CLASS, PROPS */, _hoisted_173))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]),
                          _createElementVNode("div", _hoisted_174, [
                            _createElementVNode("div", _hoisted_175, _toDisplayString(_ctx.emojiQuery ? _ctx.t('{n} items', {n: _ctx.emojiShown.length}) : _ctx.t(_ctx.emojiTab)), 1 /* TEXT */),
                            (_ctx.emojiLoading)
                              ? (_openBlock(), _createElementBlock("div", _hoisted_176, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */))
                              : (!_ctx.emojiShown.length)
                                ? (_openBlock(), _createElementBlock("div", _hoisted_177, _toDisplayString(_ctx.t('No matching emoji')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                            _createElementVNode("div", _hoisted_178, [
                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.emojiShown, (em) => {
                                return (_openBlock(), _createElementBlock("button", {
                                  type: "button",
                                  class: _normalizeClass(["emoji-btn", {sel: _ctx.collForm.icon===em}]),
                                  key: em,
                                  onClick: $event => {_ctx.collForm.icon = em; _ctx.iconPickerOpen = false},
                                  title: _ctx.emojiName(em)
                                }, _toDisplayString(em), 11 /* TEXT, CLASS, PROPS */, _hoisted_179))
                              }), 128 /* KEYED_FRAGMENT */))
                            ])
                          ])
                        ]))
                      : _createCommentVNode("v-if", true)
                  ]),
                  (_ctx.iconPickerOpen)
                    ? (_openBlock(), _createElementBlock("div", {
                        key: 0,
                        class: "perm-backdrop",
                        onClick: _cache[64] || (_cache[64] = $event => (_ctx.iconPickerOpen = false))
                      }))
                    : _createCommentVNode("v-if", true)
                ])
              ]),
              (_ctx.collForm.id && _ctx.isOwner)
                ? (_openBlock(), _createElementBlock("div", {
                    key: 0,
                    class: _normalizeClass(["field share-section", {open: _ctx.shareExpanded}])
                  }, [
                    _createElementVNode("button", {
                      type: "button",
                      class: "share-toggle",
                      "aria-expanded": _ctx.shareExpanded ? 'true' : 'false',
                      onClick: _cache[65] || (_cache[65] = $event => (_ctx.shareExpanded = !_ctx.shareExpanded))
                    }, [
                      _createElementVNode("span", _hoisted_181, "👥 " + _toDisplayString(_ctx.t('Share settings')), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_182, [
                        _createElementVNode("span", _hoisted_183, _toDisplayString(_ctx.shareExpanded ? '▼' : '▶'), 1 /* TEXT */),
                        (!_ctx.shareExpanded)
                          ? (_openBlock(), _createElementBlock("span", _hoisted_184, _toDisplayString(_ctx.t('Click to expand')), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true)
                      ]),
                      (_ctx.sharePanel.shares.length)
                        ? (_openBlock(), _createElementBlock("span", _hoisted_185, _toDisplayString(_ctx.sharePanel.shares.length), 1 /* TEXT */))
                        : _createCommentVNode("v-if", true)
                    ], 8 /* PROPS */, _hoisted_180),
                    _withDirectives(_createElementVNode("div", _hoisted_186, [
                      (_ctx.sharePanel.shares.length)
                        ? (_openBlock(), _createElementBlock("div", _hoisted_187, [
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.sharePanel.shares, (s) => {
                              return (_openBlock(), _createElementBlock("div", {
                                key: s.recipient_uid,
                                class: "share-row"
                              }, [
                                _createElementVNode("span", _hoisted_188, _toDisplayString(s.recipient_name || s.recipient_uid), 1 /* TEXT */),
                                _createElementVNode("select", {
                                  class: "share-perm",
                                  value: s.perm,
                                  onChange: $event => (_ctx.changeSharePerm(s, $event.target.value))
                                }, [
                                  _createElementVNode("option", _hoisted_190, _toDisplayString(_ctx.t('View')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_191, _toDisplayString(_ctx.t('Edit')), 1 /* TEXT */),
                                  _createElementVNode("option", _hoisted_192, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */)
                                ], 40 /* PROPS, NEED_HYDRATION */, _hoisted_189),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "icon-btn",
                                  onClick: $event => (_ctx.removeShare(s)),
                                  title: _ctx.t('Remove share')
                                }, "🗑", 8 /* PROPS */, _hoisted_193)
                              ]))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                        : _createCommentVNode("v-if", true),
                      _createElementVNode("div", _hoisted_194, [
                        _createElementVNode("div", _hoisted_195, [
                          (!_ctx.sharePanel.recipient)
                            ? (_openBlock(), _createElementBlock("div", _hoisted_196, [
                                _withDirectives(_createElementVNode("input", {
                                  "onUpdate:modelValue": _cache[66] || (_cache[66] = $event => ((_ctx.sharePanel.q) = $event)),
                                  onInput: _cache[67] || (_cache[67] = (...args) => (_ctx.searchShareUsers && _ctx.searchShareUsers(...args))),
                                  placeholder: _ctx.t('Search users to share with…'),
                                  autocomplete: "off"
                                }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_197), [
                                  [_vModelText, _ctx.sharePanel.q]
                                ]),
                                (_ctx.sharePanel.results.length)
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_198, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.sharePanel.results, (u) => {
                                        return (_openBlock(), _createElementBlock("button", {
                                          type: "button",
                                          key: u.uid,
                                          class: "share-result",
                                          onClick: $event => (_ctx.pickShareUser(u))
                                        }, [
                                          _createTextVNode(_toDisplayString(u.name) + " ", 1 /* TEXT */),
                                          _createElementVNode("span", _hoisted_200, "(" + _toDisplayString(u.uid) + ")", 1 /* TEXT */)
                                        ], 8 /* PROPS */, _hoisted_199))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]))
                                  : _createCommentVNode("v-if", true)
                              ]))
                            : (_openBlock(), _createElementBlock("div", _hoisted_201, [
                                _createElementVNode("span", _hoisted_202, [
                                  _createTextVNode(_toDisplayString(_ctx.sharePanel.recipientName) + " ", 1 /* TEXT */),
                                  _createElementVNode("span", _hoisted_203, "(" + _toDisplayString(_ctx.sharePanel.recipient) + ")", 1 /* TEXT */)
                                ]),
                                _createElementVNode("button", {
                                  type: "button",
                                  class: "icon-btn",
                                  onClick: _cache[68] || (_cache[68] = (...args) => (_ctx.clearShareRecipient && _ctx.clearShareRecipient(...args)))
                                }, "✕")
                              ])),
                          _createElementVNode("div", {
                            class: _normalizeClass(["perm-wrap", {open: _ctx.permOpen}]),
                            title: _ctx.t('Permission'),
                            onClick: _cache[70] || (_cache[70] = _withModifiers($event => (_ctx.permOpen = !_ctx.permOpen), ["stop"]))
                          }, [
                            _createElementVNode("span", _hoisted_205, _toDisplayString(_ctx.permLabel), 1 /* TEXT */),
                            _hoisted_206,
                            (_ctx.permOpen)
                              ? (_openBlock(), _createElementBlock("div", {
                                  key: 0,
                                  class: "perm-menu",
                                  onClick: _cache[69] || (_cache[69] = _withModifiers(() => {}, ["stop"]))
                                }, [
                                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.permOptions, (o) => {
                                    return (_openBlock(), _createElementBlock("button", {
                                      type: "button",
                                      key: o.v,
                                      class: _normalizeClass(["perm-opt", {sel: _ctx.sharePanel.perm === o.v}]),
                                      onClick: $event => {_ctx.sharePanel.perm = o.v; _ctx.permOpen = false}
                                    }, _toDisplayString(o.label), 11 /* TEXT, CLASS, PROPS */, _hoisted_207))
                                  }), 128 /* KEYED_FRAGMENT */))
                                ]))
                              : _createCommentVNode("v-if", true)
                          ], 10 /* CLASS, PROPS */, _hoisted_204),
                          (_ctx.permOpen)
                            ? (_openBlock(), _createElementBlock("div", {
                                key: 2,
                                class: "perm-backdrop",
                                onClick: _cache[71] || (_cache[71] = $event => (_ctx.permOpen = false))
                              }))
                            : _createCommentVNode("v-if", true)
                        ]),
                        (_ctx.sharePanel.err)
                          ? (_openBlock(), _createElementBlock("div", _hoisted_208, _toDisplayString(_ctx.sharePanel.err), 1 /* TEXT */))
                          : _createCommentVNode("v-if", true),
                        _createElementVNode("button", {
                          type: "button",
                          class: "btn sm primary",
                          disabled: !_ctx.sharePanel.recipient || _ctx.sharePanel.busy,
                          onClick: _cache[72] || (_cache[72] = (...args) => (_ctx.addShare && _ctx.addShare(...args)))
                        }, _toDisplayString(_ctx.t('Share')), 9 /* TEXT, PROPS */, _hoisted_209)
                      ])
                    ], 512 /* NEED_PATCH */), [
                      [_vShow, _ctx.shareExpanded]
                    ])
                  ], 2 /* CLASS */))
                : _createCommentVNode("v-if", true),
              (_ctx.collForm.id)
                ? (_openBlock(), _createElementBlock("div", _hoisted_210, [
                    _createElementVNode("label", null, "📤 " + _toDisplayString(_ctx.t('Export')), 1 /* TEXT */),
                    _createElementVNode("div", null, [
                      _createElementVNode("button", {
                        type: "button",
                        class: "btn sm",
                        onClick: _cache[73] || (_cache[73] = (...args) => (_ctx.exportCollectionOds && _ctx.exportCollectionOds(...args)))
                      }, "📄 " + _toDisplayString(_ctx.t('Export to ODS (spreadsheet)')), 1 /* TEXT */)
                    ]),
                    _createElementVNode("div", _hoisted_211, _toDisplayString(_ctx.t('Download this collection as an OpenDocument spreadsheet (.ods).')), 1 /* TEXT */)
                  ]))
                : _createCommentVNode("v-if", true)
            ]),
            _createElementVNode("div", _hoisted_212, [
              (_ctx.collForm.id)
                ? (_openBlock(), _createElementBlock("button", {
                    key: 0,
                    class: "btn danger",
                    onClick: _cache[74] || (_cache[74] = (...args) => (_ctx.removeCollection && _ctx.removeCollection(...args)))
                  }, _toDisplayString(_ctx.t('Delete')), 1 /* TEXT */))
                : _createCommentVNode("v-if", true),
              _hoisted_213,
              _createElementVNode("button", {
                class: "btn",
                onClick: _cache[75] || (_cache[75] = $event => (_ctx.modal=null))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "btn primary",
                onClick: _cache[76] || (_cache[76] = (...args) => (_ctx.saveCollection && _ctx.saveCollection(...args)))
              }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal==='formula')
      ? (_openBlock(), _createElementBlock("div", _hoisted_214, [
          _createElementVNode("div", _hoisted_215, [
            _createElementVNode("div", _hoisted_216, [
              _createElementVNode("h3", null, _toDisplayString(_ctx.fForm.id ? _ctx.t('Edit formula') : _ctx.t('New formula')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[77] || (_cache[77] = $event => (_ctx.modal=null))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_217, [
              _createElementVNode("div", _hoisted_218, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Title')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("input", {
                  class: "control",
                  "onUpdate:modelValue": _cache[78] || (_cache[78] = $event => ((_ctx.fForm.name) = $event)),
                  placeholder: _ctx.t('e.g. Selling price')
                }, null, 8 /* PROPS */, _hoisted_219), [
                  [_vModelText, _ctx.fForm.name]
                ])
              ]),
              _createElementVNode("div", _hoisted_220, [
                _createElementVNode("label", null, [
                  _createTextVNode(_toDisplayString(_ctx.t('Description')) + " ", 1 /* TEXT */),
                  _createElementVNode("span", _hoisted_221, [
                    _createElementVNode("button", {
                      type: "button",
                      class: _normalizeClass(["btn xs", {primary: !_ctx.mdPreview}]),
                      onClick: _cache[79] || (_cache[79] = $event => (_ctx.mdPreview=false))
                    }, _toDisplayString(_ctx.t('Write')), 3 /* TEXT, CLASS */),
                    _createElementVNode("button", {
                      type: "button",
                      class: _normalizeClass(["btn xs", {primary: _ctx.mdPreview}]),
                      onClick: _cache[80] || (_cache[80] = $event => (_ctx.mdPreview=true))
                    }, _toDisplayString(_ctx.t('Preview')), 3 /* TEXT, CLASS */)
                  ])
                ]),
                (!_ctx.mdPreview)
                  ? _withDirectives((_openBlock(), _createElementBlock("textarea", {
                      key: 0,
                      class: "control",
                      "onUpdate:modelValue": _cache[81] || (_cache[81] = $event => ((_ctx.fForm.description) = $event)),
                      rows: "4",
                      placeholder: _ctx.t('Supports Markdown: **bold**, *italic*, lists, [links](https://…)')
                    }, null, 8 /* PROPS */, _hoisted_222)), [
                      [_vModelText, _ctx.fForm.description]
                    ])
                  : (_openBlock(), _createElementBlock("div", {
                      key: 1,
                      class: "fb-md-preview fb-md",
                      innerHTML: _ctx.md(_ctx.fForm.description) || '<span class="empty-hint sm">—</span>'
                    }, null, 8 /* PROPS */, _hoisted_223))
              ]),
              _createElementVNode("div", _hoisted_224, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Expression')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("input", {
                  class: "control mono",
                  ref: "exprInput",
                  "onUpdate:modelValue": _cache[82] || (_cache[82] = $event => ((_ctx.fForm.expression) = $event)),
                  onInput: _cache[83] || (_cache[83] = (...args) => (_ctx.onExpr && _ctx.onExpr(...args))),
                  placeholder: "price * (1 + tax / 100)"
                }, null, 544 /* NEED_HYDRATION, NEED_PATCH */), [
                  [_vModelText, _ctx.fForm.expression]
                ]),
                _createElementVNode("p", _hoisted_225, _toDisplayString(_ctx.t('Give each unknown a name, then combine them with the buttons below. Example: price * (1 + tax / 100)')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_226, [
                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.pad, (grp) => {
                    return (_openBlock(), _createElementBlock("div", {
                      class: "fb-pad-row",
                      key: grp.g
                    }, [
                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(grp.items, (it) => {
                        return (_openBlock(), _createElementBlock("button", {
                          type: "button",
                          class: "btn xs fb-pad-btn",
                          key: it.l,
                          onClick: $event => (_ctx.insertToken(it))
                        }, _toDisplayString(it.l), 9 /* TEXT, PROPS */, _hoisted_227))
                      }), 128 /* KEYED_FRAGMENT */))
                    ]))
                  }), 128 /* KEYED_FRAGMENT */)),
                  (_ctx.fForm.variables.some(v => v.key))
                    ? (_openBlock(), _createElementBlock("div", _hoisted_228, [
                        _createElementVNode("span", _hoisted_229, _toDisplayString(_ctx.t('Variables')), 1 /* TEXT */),
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.fForm.variables.filter(x => x.key), (v) => {
                          return (_openBlock(), _createElementBlock("button", {
                            type: "button",
                            class: "btn xs fb-pad-btn var",
                            key: 'pv'+v.key,
                            onClick: $event => (_ctx.insertToken({t:v.key}))
                          }, _toDisplayString(v.key), 9 /* TEXT, PROPS */, _hoisted_230))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]))
                    : _createCommentVNode("v-if", true)
                ]),
                (_ctx.fForm.expression.trim() && !_ctx.fForm.exprError)
                  ? (_openBlock(), _createElementBlock("div", {
                      key: 0,
                      class: "fb-expr-preview",
                      innerHTML: _ctx.mathml(_ctx.fForm.expression)
                    }, null, 8 /* PROPS */, _hoisted_231))
                  : _createCommentVNode("v-if", true),
                _createElementVNode("div", _hoisted_232, [
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn xs",
                    onClick: _cache[84] || (_cache[84] = $event => (_ctx.showFuncs = !_ctx.showFuncs))
                  }, "📖 " + _toDisplayString(_ctx.showFuncs ? _ctx.t('Hide the function list') : _ctx.t('Functions you can use')), 1 /* TEXT */),
                  (_ctx.showFuncs)
                    ? (_openBlock(), _createElementBlock("div", _hoisted_233, [
                        _withDirectives(_createElementVNode("input", {
                          class: "control",
                          "onUpdate:modelValue": _cache[85] || (_cache[85] = $event => ((_ctx.funcQuery) = $event)),
                          placeholder: _ctx.t('Search functions')
                        }, null, 8 /* PROPS */, _hoisted_234), [
                          [_vModelText, _ctx.funcQuery]
                        ]),
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.funcGroups, (grp) => {
                          return (_openBlock(), _createElementBlock("div", {
                            class: "fb-funcs-group",
                            key: grp.g
                          }, [
                            _createElementVNode("div", _hoisted_235, _toDisplayString(_ctx.t(grp.g)), 1 /* TEXT */),
                            (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(grp.items, (it) => {
                              return (_openBlock(), _createElementBlock("button", {
                                type: "button",
                                class: "fb-funcs-item",
                                key: it.s,
                                onClick: $event => (it.t && _ctx.insertToken({ t: it.t })),
                                title: it.t ? _ctx.t('Insert into the expression') : ''
                              }, [
                                _createElementVNode("code", null, _toDisplayString(it.s), 1 /* TEXT */),
                                _createElementVNode("span", null, _toDisplayString(_ctx.t(it.d)), 1 /* TEXT */)
                              ], 8 /* PROPS */, _hoisted_236))
                            }), 128 /* KEYED_FRAGMENT */))
                          ]))
                        }), 128 /* KEYED_FRAGMENT */))
                      ]))
                    : _createCommentVNode("v-if", true)
                ])
              ]),
              (_ctx.fForm.exprError)
                ? (_openBlock(), _createElementBlock("div", _hoisted_237, [
                    _createElementVNode("span", _hoisted_238, "⚠ " + _toDisplayString(_ctx.te(_ctx.fForm.exprError)), 1 /* TEXT */)
                  ]))
                : _createCommentVNode("v-if", true),
              _createElementVNode("div", _hoisted_239, [
                _createElementVNode("label", null, [
                  _createTextVNode(_toDisplayString(_ctx.t('Variables')) + " ", 1 /* TEXT */),
                  _createElementVNode("button", {
                    class: "btn xs",
                    onClick: _cache[86] || (_cache[86] = (...args) => (_ctx.detectVars && _ctx.detectVars(...args)))
                  }, _toDisplayString(_ctx.t('Detect from expression')), 1 /* TEXT */)
                ]),
                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.fForm.variables, (v, idx) => {
                  return (_openBlock(), _createElementBlock("div", {
                    class: "schema-row",
                    key: idx
                  }, [
                    _withDirectives(_createElementVNode("input", {
                      class: "control mono",
                      "onUpdate:modelValue": $event => ((v.key) = $event),
                      placeholder: _ctx.t('key'),
                      style: {"width":"110px"}
                    }, null, 8 /* PROPS */, _hoisted_240), [
                      [_vModelText, v.key]
                    ]),
                    _withDirectives(_createElementVNode("input", {
                      class: "control",
                      "onUpdate:modelValue": $event => ((v.label) = $event),
                      placeholder: _ctx.t('label')
                    }, null, 8 /* PROPS */, _hoisted_241), [
                      [_vModelText, v.label]
                    ]),
                    _withDirectives(_createElementVNode("input", {
                      class: "control",
                      "onUpdate:modelValue": $event => ((v.unit) = $event),
                      placeholder: _ctx.t('unit'),
                      style: {"width":"80px"}
                    }, null, 8 /* PROPS */, _hoisted_242), [
                      [_vModelText, v.unit]
                    ]),
                    _withDirectives(_createElementVNode("select", {
                      class: "control",
                      "onUpdate:modelValue": $event => ((v.type) = $event),
                      style: {"width":"96px"},
                      title: _ctx.t('What this variable holds')
                    }, [
                      _createElementVNode("option", _hoisted_244, _toDisplayString(_ctx.t('Number')), 1 /* TEXT */),
                      _createElementVNode("option", _hoisted_245, _toDisplayString(_ctx.t('List')), 1 /* TEXT */),
                      _createElementVNode("option", _hoisted_246, _toDisplayString(_ctx.t('Matrix')), 1 /* TEXT */),
                      _createElementVNode("option", _hoisted_247, _toDisplayString(_ctx.t('Complex')), 1 /* TEXT */)
                    ], 8 /* PROPS */, _hoisted_243), [
                      [_vModelSelect, v.type]
                    ]),
                    _withDirectives(_createElementVNode("input", {
                      class: "control",
                      type: v.type ? 'text' : 'number',
                      step: "any",
                      "onUpdate:modelValue": $event => ((v.default) = $event),
                      placeholder: _ctx.t('default'),
                      style: {"width":"110px"}
                    }, null, 8 /* PROPS */, _hoisted_248), [
                      [_vModelDynamic, v.default]
                    ]),
                    _createElementVNode("button", {
                      class: "btn xs danger",
                      onClick: $event => (_ctx.fForm.variables.splice(idx,1))
                    }, "✕", 8 /* PROPS */, _hoisted_249)
                  ]))
                }), 128 /* KEYED_FRAGMENT */)),
                _createElementVNode("button", {
                  class: "btn xs",
                  onClick: _cache[87] || (_cache[87] = $event => (_ctx.fForm.variables.push({key:'',label:'',unit:'',default:'',type:''})))
                }, "＋ " + _toDisplayString(_ctx.t('Add variable')), 1 /* TEXT */)
              ]),
              _createElementVNode("div", _hoisted_250, [
                _createElementVNode("span", null, [
                  _createElementVNode("label", null, _toDisplayString(_ctx.t('Result unit')), 1 /* TEXT */),
                  _withDirectives(_createElementVNode("input", {
                    class: "control",
                    "onUpdate:modelValue": _cache[88] || (_cache[88] = $event => ((_ctx.fForm.result_unit) = $event)),
                    style: {"width":"120px"}
                  }, null, 512 /* NEED_PATCH */), [
                    [_vModelText, _ctx.fForm.result_unit]
                  ])
                ]),
                _createElementVNode("span", null, [
                  _createElementVNode("label", null, _toDisplayString(_ctx.t('Decimals')), 1 /* TEXT */),
                  _withDirectives(_createElementVNode("input", {
                    class: "control",
                    type: "number",
                    min: "0",
                    max: "10",
                    "onUpdate:modelValue": _cache[89] || (_cache[89] = $event => ((_ctx.fForm.decimals) = $event)),
                    style: {"width":"90px"}
                  }, null, 512 /* NEED_PATCH */), [
                    [
                      _vModelText,
                      _ctx.fForm.decimals,
                      void 0,
                      { number: true }
                    ]
                  ])
                ])
              ]),
              _createElementVNode("div", _hoisted_251, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Notes')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("textarea", {
                  class: "control",
                  "onUpdate:modelValue": _cache[90] || (_cache[90] = $event => ((_ctx.fForm.notes) = $event)),
                  rows: "2"
                }, null, 512 /* NEED_PATCH */), [
                  [_vModelText, _ctx.fForm.notes]
                ])
              ])
            ]),
            (_ctx.fForm.saveError)
              ? (_openBlock(), _createElementBlock("div", _hoisted_252, [
                  _createElementVNode("span", _hoisted_253, "⚠ " + _toDisplayString(_ctx.fForm.saveError), 1 /* TEXT */)
                ]))
              : _createCommentVNode("v-if", true),
            _createElementVNode("div", _hoisted_254, [
              (_ctx.fForm.id)
                ? (_openBlock(), _createElementBlock("button", {
                    key: 0,
                    type: "button",
                    class: "btn",
                    onClick: _cache[91] || (_cache[91] = $event => (_ctx.openVersions(_ctx.fForm.id)))
                  }, "🕐 " + _toDisplayString(_ctx.t('Versions')), 1 /* TEXT */))
                : _createCommentVNode("v-if", true),
              _hoisted_255,
              _createElementVNode("button", {
                class: "btn",
                onClick: _cache[92] || (_cache[92] = $event => (_ctx.modal=null))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "btn primary",
                onClick: _cache[93] || (_cache[93] = (...args) => (_ctx.saveFormula && _ctx.saveFormula(...args)))
              }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    _createCommentVNode(" Versions kept beside a formula. Floats above the formula edit modal. "),
    (_ctx.vers.open)
      ? (_openBlock(), _createElementBlock("div", {
          key: 5,
          class: "modal-mask",
          onClick: _cache[96] || (_cache[96] = _withModifiers($event => (_ctx.vers.open=false), ["self"]))
        }, [
          _createElementVNode("div", _hoisted_256, [
            _createElementVNode("div", _hoisted_257, [
              _createElementVNode("h3", null, _toDisplayString(_ctx.t('Versions of “{name}”', {name: _ctx.vers.title})), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[94] || (_cache[94] = $event => (_ctx.vers.open=false))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_258, [
              (!_ctx.vers.list.length)
                ? (_openBlock(), _createElementBlock("p", _hoisted_259, _toDisplayString(_ctx.t('None yet. One is kept each time the formula is edited, if versions are switched on in the settings.')), 1 /* TEXT */))
                : (_openBlock(), _createElementBlock("ol", _hoisted_260, [
                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.vers.list, (v) => {
                      return (_openBlock(), _createElementBlock("li", {
                        key: v.number,
                        style: {"display":"flex","align-items":"center","gap":"10px","padding":"6px 0","border-bottom":"1px solid var(--border)"}
                      }, [
                        _createElementVNode("span", _hoisted_261, "#" + _toDisplayString(String(v.number).padStart(2,'0')), 1 /* TEXT */),
                        _createElementVNode("span", _hoisted_262, _toDisplayString(_ctx.fmtVerTime(v.created_at)), 1 /* TEXT */),
                        _createElementVNode("span", _hoisted_263, _toDisplayString(v.size) + " B", 1 /* TEXT */),
                        _createElementVNode("button", {
                          type: "button",
                          class: "btn xs",
                          onClick: $event => (_ctx.restoreVersion(v.number))
                        }, _toDisplayString(_ctx.t('Put this one back')), 9 /* TEXT, PROPS */, _hoisted_264)
                      ]))
                    }), 128 /* KEYED_FRAGMENT */))
                  ])),
              _createElementVNode("p", _hoisted_265, _toDisplayString(_ctx.t('Putting a version back keeps what is there now as a version of its own, so it can be undone the same way.')), 1 /* TEXT */)
            ]),
            _createElementVNode("div", _hoisted_266, [
              _hoisted_267,
              _createElementVNode("button", {
                type: "button",
                class: "btn primary",
                onClick: _cache[95] || (_cache[95] = $event => (_ctx.vers.open=false))
              }, _toDisplayString(_ctx.t('Done')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal==='templates')
      ? (_openBlock(), _createElementBlock("div", {
          key: 6,
          class: "modal-mask",
          onClick: _cache[101] || (_cache[101] = _withModifiers($event => (_ctx.modal=null), ["self"]))
        }, [
          _createElementVNode("div", _hoisted_268, [
            _createElementVNode("div", _hoisted_269, [
              _createElementVNode("h3", null, "📐 " + _toDisplayString(_ctx.t('Formula templates')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[97] || (_cache[97] = $event => (_ctx.modal=null))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_270, [
              _createElementVNode("p", _hoisted_271, _toDisplayString(_ctx.t('Add a ready-made formula to the current collection.')), 1 /* TEXT */),
              _createElementVNode("div", _hoisted_272, [
                _hoisted_273,
                _withDirectives(_createElementVNode("input", {
                  class: "control",
                  type: "search",
                  "onUpdate:modelValue": _cache[98] || (_cache[98] = $event => ((_ctx.tplSearch) = $event)),
                  placeholder: _ctx.t('Search templates (name, category, formula)…'),
                  autocomplete: "off"
                }, null, 8 /* PROPS */, _hoisted_274), [
                  [_vModelText, _ctx.tplSearch]
                ]),
                (_ctx.tplSearch)
                  ? (_openBlock(), _createElementBlock("button", {
                      key: 0,
                      type: "button",
                      class: "tpl-search-clear",
                      onClick: _cache[99] || (_cache[99] = $event => (_ctx.tplSearch='')),
                      title: _ctx.t('Clear')
                    }, "✕", 8 /* PROPS */, _hoisted_275))
                  : _createCommentVNode("v-if", true),
                _createElementVNode("span", _hoisted_276, _toDisplayString(_ctx.templateMatchCount), 1 /* TEXT */)
              ]),
              (!_ctx.tplIndexLoaded)
                ? (_openBlock(), _createElementBlock("p", _hoisted_277, _toDisplayString(_ctx.t('Loading templates…')), 1 /* TEXT */))
                : (!_ctx.templateTree.length)
                  ? (_openBlock(), _createElementBlock("p", _hoisted_278, _toDisplayString(_ctx.t('No templates match your search.')), 1 /* TEXT */))
                  : _createCommentVNode("v-if", true),
              _createElementVNode("div", _hoisted_279, [
                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.templateTree, (G) => {
                  return (_openBlock(), _createElementBlock(_Fragment, {
                    key: G.g
                  }, [
                    _createElementVNode("h4", _hoisted_280, [
                      _createElementVNode("span", _hoisted_281, _toDisplayString(G.i), 1 /* TEXT */),
                      _createTextVNode(_toDisplayString(_ctx.t(G.g)), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_282, _toDisplayString(G.n), 1 /* TEXT */)
                    ]),
                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(G.subs, (g) => {
                      return (_openBlock(), _createElementBlock("div", {
                        class: _normalizeClass(["tpl-group", { open: _ctx.isGroupOpen(g.cat) }]),
                        key: g.cat
                      }, [
                        _createElementVNode("button", {
                          type: "button",
                          class: "tpl-group-h",
                          onClick: $event => (_ctx.toggleGroup(g.cat)),
                          "aria-expanded": _ctx.isGroupOpen(g.cat) ? 'true' : 'false'
                        }, [
                          _hoisted_284,
                          _createElementVNode("span", _hoisted_285, _toDisplayString(_ctx.catIcon(g.cat)), 1 /* TEXT */),
                          _createElementVNode("span", _hoisted_286, _toDisplayString(_ctx.t(g.cat)), 1 /* TEXT */),
                          _createElementVNode("span", _hoisted_287, _toDisplayString(g.items.length), 1 /* TEXT */)
                        ], 8 /* PROPS */, _hoisted_283),
                        (_ctx.isGroupOpen(g.cat))
                          ? (_openBlock(), _createElementBlock("div", _hoisted_288, [
                              (!_ctx.tplCache[g.cat])
                                ? (_openBlock(), _createElementBlock("p", _hoisted_289, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */))
                                : _createCommentVNode("v-if", true),
                              (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.catItems(g), (tp) => {
                                return (_openBlock(), _createElementBlock("div", {
                                  class: "tpl-card",
                                  key: tp.name
                                }, [
                                  _createElementVNode("div", _hoisted_290, [
                                    _createElementVNode("button", {
                                      class: "tpl-add",
                                      onClick: $event => (_ctx.addTemplate(tp)),
                                      title: _ctx.t('Add'),
                                      "aria-label": _ctx.t('Add')
                                    }, "＋", 8 /* PROPS */, _hoisted_291),
                                    _createElementVNode("div", _hoisted_292, _toDisplayString(_ctx.t(tp.name)), 1 /* TEXT */),
                                    (_ctx.isReversible(tp))
                                      ? (_openBlock(), _createElementBlock("span", {
                                          key: 0,
                                          class: "badge-outline",
                                          title: _ctx.t('This formula can be reverse-calculated (solve for a variable from the result).')
                                        }, "⇄ " + _toDisplayString(_ctx.t('Reversible')), 9 /* TEXT, PROPS */, _hoisted_293))
                                      : _createCommentVNode("v-if", true)
                                  ]),
                                  _createElementVNode("div", {
                                    class: "tpl-expr",
                                    innerHTML: _ctx.mathml(tp.expression)
                                  }, null, 8 /* PROPS */, _hoisted_294),
                                  (tp.description)
                                    ? (_openBlock(), _createElementBlock("div", {
                                        key: 0,
                                        class: "tpl-desc fb-md",
                                        innerHTML: _ctx.md(_ctx.t(tp.description))
                                      }, null, 8 /* PROPS */, _hoisted_295))
                                    : _createCommentVNode("v-if", true)
                                ]))
                              }), 128 /* KEYED_FRAGMENT */))
                            ]))
                          : _createCommentVNode("v-if", true)
                      ], 2 /* CLASS */))
                    }), 128 /* KEYED_FRAGMENT */))
                  ], 64 /* STABLE_FRAGMENT */))
                }), 128 /* KEYED_FRAGMENT */))
              ])
            ]),
            _createElementVNode("div", _hoisted_296, [
              _hoisted_297,
              _createElementVNode("button", {
                class: "btn",
                onClick: _cache[100] || (_cache[100] = $event => (_ctx.modal=null))
              }, _toDisplayString(_ctx.t('Close')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal==='tplsettings')
      ? (_openBlock(), _createElementBlock("div", _hoisted_298, [
          _createElementVNode("div", _hoisted_299, [
            _createElementVNode("div", _hoisted_300, [
              _createElementVNode("h3", null, "📐 " + _toDisplayString(_ctx.t('Template settings')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[102] || (_cache[102] = (...args) => (_ctx.closeTplSettings && _ctx.closeTplSettings(...args))),
                title: _ctx.t('Cancel')
              }, "✕", 8 /* PROPS */, _hoisted_301)
            ]),
            _createElementVNode("div", _hoisted_302, [
              _createElementVNode("p", _hoisted_303, _toDisplayString(_ctx.t('Untick the templates you do not want to see. Hidden templates do not appear in the template list or its search.')), 1 /* TEXT */),
              _createElementVNode("div", _hoisted_304, [
                _createElementVNode("span", null, _toDisplayString(_ctx.t('Shown: {n} of {total}', { n: _ctx.tplSetShown, total: _ctx.tplIndex.length })), 1 /* TEXT */),
                _hoisted_305,
                _createElementVNode("button", {
                  type: "button",
                  class: "btn sm fb-tplset-all",
                  onClick: _cache[103] || (_cache[103] = (...args) => (_ctx.tplSetShowAll && _ctx.tplSetShowAll(...args)))
                }, _toDisplayString(_ctx.t('Show all')), 1 /* TEXT */)
              ]),
              (!_ctx.tplIndexLoaded)
                ? (_openBlock(), _createElementBlock("p", _hoisted_306, _toDisplayString(_ctx.t('Loading templates…')), 1 /* TEXT */))
                : (_openBlock(), _createElementBlock("div", _hoisted_307, [
                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.tplSetTree, (G) => {
                      return (_openBlock(), _createElementBlock("div", {
                        class: "fb-tplset-g",
                        key: G.g
                      }, [
                        _createElementVNode("div", _hoisted_308, [
                          _createElementVNode("button", {
                            type: "button",
                            class: "fb-tplset-fold",
                            onClick: $event => (_ctx.tplSetFold('g', G.g))
                          }, _toDisplayString(_ctx.tplSet.openG[G.g] ? '▼' : '▶'), 9 /* TEXT, PROPS */, _hoisted_309),
                          _createElementVNode("label", null, [
                            _createElementVNode("input", {
                              type: "checkbox",
                              checked: G.state === 'all',
                              ".indeterminate": G.state === 'some',
                              onChange: $event => (_ctx.tplSetToggle(G.names, $event.target.checked))
                            }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_310),
                            _createTextVNode(" " + _toDisplayString(G.i) + " " + _toDisplayString(_ctx.t(G.g)), 1 /* TEXT */)
                          ]),
                          _createElementVNode("span", _hoisted_311, _toDisplayString(G.shown) + " / " + _toDisplayString(G.names.length), 1 /* TEXT */)
                        ]),
                        (_ctx.tplSet.openG[G.g])
                          ? (_openBlock(true), _createElementBlock(_Fragment, { key: 0 }, _renderList(G.subs, (S) => {
                              return (_openBlock(), _createElementBlock("div", {
                                class: "fb-tplset-s",
                                key: S.cat
                              }, [
                                _createElementVNode("div", _hoisted_312, [
                                  _createElementVNode("button", {
                                    type: "button",
                                    class: "fb-tplset-fold",
                                    onClick: $event => (_ctx.tplSetFold('s', S.cat))
                                  }, _toDisplayString(_ctx.tplSet.openS[S.cat] ? '▼' : '▶'), 9 /* TEXT, PROPS */, _hoisted_313),
                                  _createElementVNode("label", null, [
                                    _createElementVNode("input", {
                                      type: "checkbox",
                                      checked: S.state === 'all',
                                      ".indeterminate": S.state === 'some',
                                      onChange: $event => (_ctx.tplSetToggle(S.names, $event.target.checked))
                                    }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_314),
                                    _createTextVNode(" " + _toDisplayString(_ctx.catIcon(S.cat)) + " " + _toDisplayString(_ctx.t(S.cat)), 1 /* TEXT */)
                                  ]),
                                  _createElementVNode("span", _hoisted_315, _toDisplayString(S.shown) + " / " + _toDisplayString(S.names.length), 1 /* TEXT */)
                                ]),
                                (_ctx.tplSet.openS[S.cat])
                                  ? (_openBlock(), _createElementBlock("div", _hoisted_316, [
                                      (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(S.names, (nm) => {
                                        return (_openBlock(), _createElementBlock("label", {
                                          class: "fb-tplset-row lvl2",
                                          key: nm
                                        }, [
                                          _createElementVNode("input", {
                                            type: "checkbox",
                                            checked: !_ctx.tplSet.hid[nm],
                                            onChange: $event => (_ctx.tplSetToggle([nm], $event.target.checked))
                                          }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_317),
                                          _createTextVNode(" " + _toDisplayString(_ctx.t(nm)), 1 /* TEXT */)
                                        ]))
                                      }), 128 /* KEYED_FRAGMENT */))
                                    ]))
                                  : _createCommentVNode("v-if", true)
                              ]))
                            }), 128 /* KEYED_FRAGMENT */))
                          : _createCommentVNode("v-if", true)
                      ]))
                    }), 128 /* KEYED_FRAGMENT */))
                  ]))
            ]),
            _createElementVNode("div", _hoisted_318, [
              _hoisted_319,
              _createElementVNode("button", {
                class: "btn",
                onClick: _cache[104] || (_cache[104] = (...args) => (_ctx.closeTplSettings && _ctx.closeTplSettings(...args)))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "btn primary fb-tplset-save",
                onClick: _cache[105] || (_cache[105] = (...args) => (_ctx.saveTplSettings && _ctx.saveTplSettings(...args)))
              }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal==='settings')
      ? (_openBlock(), _createElementBlock("div", _hoisted_320, [
          _createElementVNode("div", _hoisted_321, [
            _createCommentVNode(" The settings dialog looks the same in every Base-series app (the owner, 2026-10-04):\n             NetBase's is the reference -- a head that says whose settings these are, tabs with an\n             icon each, one heading per tab, the theme as three pictured cards, and a quiet line\n             of help under each control. "),
            _createElementVNode("div", _hoisted_322, [
              _hoisted_323,
              _createElementVNode("div", null, [
                _createElementVNode("strong", null, _toDisplayString(_ctx.t('Settings')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_324, _toDisplayString(_ctx.t('Applies to FormulaBase only, for your account.')), 1 /* TEXT */)
              ]),
              _createElementVNode("button", {
                type: "button",
                class: "set-close",
                title: _ctx.t('Close'),
                "aria-label": _ctx.t('Close'),
                onClick: _cache[106] || (_cache[106] = (...args) => (_ctx.cancelSettings && _ctx.cancelSettings(...args)))
              }, _hoisted_327, 8 /* PROPS */, _hoisted_325)
            ]),
            _createElementVNode("div", _hoisted_328, [
              _createElementVNode("div", _hoisted_329, [
                (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.settingsTabs, (s) => {
                  return (_openBlock(), _createElementBlock("button", {
                    key: s.id,
                    type: "button",
                    class: _normalizeClass(["set-tab", {active: _ctx.settingsTab === s.id}]),
                    role: "tab",
                    "aria-selected": _ctx.settingsTab === s.id ? 'true' : 'false',
                    title: _ctx.t(s.label),
                    onClick: $event => (_ctx.settingsTab = s.id)
                  }, [
                    _createElementVNode("span", _hoisted_331, _toDisplayString(s.icon), 1 /* TEXT */),
                    _createTextVNode(_toDisplayString(_ctx.t(s.label)), 1 /* TEXT */)
                  ], 10 /* CLASS, PROPS */, _hoisted_330))
                }), 128 /* KEYED_FRAGMENT */))
              ]),
              _withDirectives(_createElementVNode("section", _hoisted_332, [
                _createElementVNode("h3", null, [
                  _hoisted_333,
                  _createTextVNode(_toDisplayString(_ctx.t('Appearance and language')), 1 /* TEXT */)
                ]),
                _createElementVNode("div", _hoisted_334, [
                  (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.themeOptions, (opt) => {
                    return (_openBlock(), _createElementBlock("button", {
                      key: opt.id,
                      type: "button",
                      class: _normalizeClass(["theme-pick", {active: _ctx.settingsForm.theme === opt.id}]),
                      onClick: $event => {_ctx.settingsForm.theme = opt.id; _ctx.previewTheme()}
                    }, [
                      _createElementVNode("span", {
                        class: _normalizeClass(["swatch", opt.id])
                      }, _hoisted_339, 2 /* CLASS */),
                      _createElementVNode("strong", null, _toDisplayString(_ctx.t(opt.label)), 1 /* TEXT */),
                      _createElementVNode("span", _hoisted_340, _toDisplayString(_ctx.t(opt.hint)), 1 /* TEXT */),
                      (_ctx.settingsForm.theme === opt.id)
                        ? (_openBlock(), _createElementBlock("span", _hoisted_341, "✓"))
                        : _createCommentVNode("v-if", true)
                    ], 10 /* CLASS, PROPS */, _hoisted_335))
                  }), 128 /* KEYED_FRAGMENT */))
                ]),
                _createElementVNode("p", _hoisted_342, _toDisplayString(_ctx.t('Saved to your account, so it follows you to every browser you sign in from.')), 1 /* TEXT */),
                _createElementVNode("h4", null, _toDisplayString(_ctx.t('Language')), 1 /* TEXT */),
                _createElementVNode("label", _hoisted_343, [
                  _withDirectives(_createElementVNode("select", {
                    "onUpdate:modelValue": _cache[107] || (_cache[107] = $event => ((_ctx.settingsForm.language) = $event))
                  }, [
                    _createElementVNode("option", _hoisted_344, _toDisplayString(_ctx.t('Follow Nextcloud')), 1 /* TEXT */),
                    (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.languages, (lg) => {
                      return (_openBlock(), _createElementBlock("option", {
                        key: lg.code,
                        value: lg.code
                      }, _toDisplayString(lg.name), 9 /* TEXT, PROPS */, _hoisted_345))
                    }), 128 /* KEYED_FRAGMENT */))
                  ], 512 /* NEED_PATCH */), [
                    [_vModelSelect, _ctx.settingsForm.language]
                  ])
                ]),
                _createElementVNode("p", _hoisted_346, _toDisplayString(_ctx.t('FormulaBase can speak a different language from the rest of Nextcloud.')), 1 /* TEXT */),
                _createElementVNode("p", _hoisted_347, _toDisplayString(_ctx.t('The display language switches when you press “Save”.')), 1 /* TEXT */),
                (_ctx.ai.show)
                  ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                      _createElementVNode("h4", null, "🤖 " + _toDisplayString(_ctx.t('Width of the AI assistant')), 1 /* TEXT */),
                      _createElementVNode("div", _hoisted_348, [
                        _createElementVNode("span", _hoisted_349, [
                          _withDirectives(_createElementVNode("input", {
                            type: "number",
                            step: "1",
                            min: _ctx.settingsForm.aiWidthU === '%' ? 15 : 240,
                            max: _ctx.settingsForm.aiWidthU === '%' ? 60 : 1200,
                            "onUpdate:modelValue": _cache[108] || (_cache[108] = $event => ((_ctx.settingsForm.aiWidthW) = $event)),
                            "aria-label": _ctx.t('Width of the AI assistant')
                          }, null, 8 /* PROPS */, _hoisted_350), [
                            [
                              _vModelText,
                              _ctx.settingsForm.aiWidthW,
                              void 0,
                              { number: true }
                            ]
                          ]),
                          _withDirectives(_createElementVNode("select", {
                            "onUpdate:modelValue": _cache[109] || (_cache[109] = $event => ((_ctx.settingsForm.aiWidthU) = $event)),
                            "aria-label": _ctx.t('Width of the AI assistant')
                          }, _hoisted_354, 8 /* PROPS */, _hoisted_351), [
                            [_vModelSelect, _ctx.settingsForm.aiWidthU]
                          ])
                        ])
                      ]),
                      _createElementVNode("p", _hoisted_355, _toDisplayString(_ctx.t('In pixels (240 to 1200), or as a percentage of the width of the window (15 to 60).')), 1 /* TEXT */)
                    ], 64 /* STABLE_FRAGMENT */))
                  : _createCommentVNode("v-if", true)
              ], 512 /* NEED_PATCH */), [
                [_vShow, _ctx.settingsTab === 'look']
              ]),
              _withDirectives(_createElementVNode("section", _hoisted_356, [
                _createElementVNode("h3", null, [
                  _hoisted_357,
                  _createTextVNode(_toDisplayString(_ctx.t('Calculation and saving')), 1 /* TEXT */)
                ]),
                _createElementVNode("h4", null, _toDisplayString(_ctx.t('Calculation steps panel width')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_358, [
                  _withDirectives(_createElementVNode("input", {
                    type: "range",
                    min: "20",
                    max: "50",
                    step: "1",
                    "onUpdate:modelValue": _cache[110] || (_cache[110] = $event => ((_ctx.settingsForm.stepsWidthPct) = $event)),
                    onInput: _cache[111] || (_cache[111] = (...args) => (_ctx.previewStepsWidth && _ctx.previewStepsWidth(...args))),
                    "aria-label": _ctx.t('Calculation steps panel width')
                  }, null, 40 /* PROPS, NEED_HYDRATION */, _hoisted_359), [
                    [
                      _vModelText,
                      _ctx.settingsForm.stepsWidthPct,
                      void 0,
                      { number: true }
                    ]
                  ]),
                  _createElementVNode("span", _hoisted_360, _toDisplayString(_ctx.settingsForm.stepsWidthPct) + "%", 1 /* TEXT */)
                ]),
                _createElementVNode("p", _hoisted_361, _toDisplayString(_ctx.t('How wide the calculation-steps panel opens next to a formula.')), 1 /* TEXT */),
                _createElementVNode("h4", null, _toDisplayString(_ctx.t('Formula versions')), 1 /* TEXT */),
                _createElementVNode("p", _hoisted_362, _toDisplayString(_ctx.t('The version before each edit is kept beside the formula, numbered #01 (newest) upward; the oldest falls off past the limit below. Nought keeps none.')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_363, [
                  _createElementVNode("span", _hoisted_364, _toDisplayString(_ctx.t('Keep up to')), 1 /* TEXT */),
                  _withDirectives(_createElementVNode("input", {
                    class: "short",
                    type: "number",
                    min: "0",
                    max: "99",
                    step: "1",
                    "onUpdate:modelValue": _cache[112] || (_cache[112] = $event => ((_ctx.settingsForm.versionKeep) = $event)),
                    "aria-label": _ctx.t('Keep up to')
                  }, null, 8 /* PROPS */, _hoisted_365), [
                    [
                      _vModelText,
                      _ctx.settingsForm.versionKeep,
                      void 0,
                      { number: true }
                    ]
                  ]),
                  _createElementVNode("span", _hoisted_366, _toDisplayString(_ctx.t('versions per formula')), 1 /* TEXT */)
                ]),
                _createElementVNode("div", _hoisted_367, [
                  _createElementVNode("span", _hoisted_368, _toDisplayString(_ctx.t('A version is kept')), 1 /* TEXT */),
                  _withDirectives(_createElementVNode("select", {
                    "onUpdate:modelValue": _cache[113] || (_cache[113] = $event => ((_ctx.settingsForm.versionWhen) = $event)),
                    "aria-label": _ctx.t('A version is kept')
                  }, [
                    _createElementVNode("option", _hoisted_370, _toDisplayString(_ctx.t('only when you ask for one')), 1 /* TEXT */),
                    _createElementVNode("option", _hoisted_371, _toDisplayString(_ctx.t('every time a formula is edited')), 1 /* TEXT */)
                  ], 8 /* PROPS */, _hoisted_369), [
                    [_vModelSelect, _ctx.settingsForm.versionWhen]
                  ])
                ]),
                _createElementVNode("h4", null, _toDisplayString(_ctx.t('Formula save destination')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_372, [
                  _createElementVNode("span", _hoisted_373, "/" + _toDisplayString(_ctx.exportFolder), 1 /* TEXT */),
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn sm",
                    onClick: _cache[114] || (_cache[114] = (...args) => (_ctx.openDefaultFolderPicker && _ctx.openDefaultFolderPicker(...args)))
                  }, _toDisplayString(_ctx.t('Change')), 1 /* TEXT */)
                ]),
                _createElementVNode("p", _hoisted_374, _toDisplayString(_ctx.t('The folder "Save" opens to when exporting a formula.')), 1 /* TEXT */),
                _createElementVNode("h4", null, _toDisplayString(_ctx.t('Template settings')), 1 /* TEXT */),
                _createElementVNode("p", _hoisted_375, _toDisplayString(_ctx.t('Choose which formula templates appear in the template list and its search.')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_376, [
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn sm fb-tplset-open",
                    onClick: _cache[115] || (_cache[115] = (...args) => (_ctx.openTplSettings && _ctx.openTplSettings(...args)))
                  }, "📐 " + _toDisplayString(_ctx.t('Template settings')), 1 /* TEXT */)
                ])
              ], 512 /* NEED_PATCH */), [
                [_vShow, _ctx.settingsTab === 'calc']
              ]),
              _withDirectives(_createElementVNode("section", _hoisted_377, [
                _createElementVNode("h3", null, [
                  _hoisted_378,
                  _createTextVNode(_toDisplayString(_ctx.t('Backup / Restore')), 1 /* TEXT */)
                ]),
                _createElementVNode("p", _hoisted_379, _toDisplayString(_ctx.t('Save all your collections and formulas to a ZIP file, or restore them from one.')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_380, [
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn sm",
                    onClick: _cache[116] || (_cache[116] = (...args) => (_ctx.openBackup && _ctx.openBackup(...args)))
                  }, "💾 " + _toDisplayString(_ctx.t('Download all data')), 1 /* TEXT */),
                  _createElementVNode("button", {
                    type: "button",
                    class: "btn sm",
                    onClick: _cache[117] || (_cache[117] = (...args) => (_ctx.openRestore && _ctx.openRestore(...args)))
                  }, "♻ " + _toDisplayString(_ctx.t('Restore from backup')), 1 /* TEXT */)
                ])
              ], 512 /* NEED_PATCH */), [
                [_vShow, _ctx.settingsTab === 'backup']
              ])
            ]),
            _createElementVNode("div", _hoisted_381, [
              _hoisted_382,
              _createElementVNode("button", {
                class: "btn",
                onClick: _cache[118] || (_cache[118] = (...args) => (_ctx.cancelSettings && _ctx.cancelSettings(...args)))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "btn primary",
                onClick: _cache[119] || (_cache[119] = (...args) => (_ctx.saveSettings && _ctx.saveSettings(...args)))
              }, _toDisplayString(_ctx.t('Save')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal && _ctx.modal.type==='backup')
      ? (_openBlock(), _createElementBlock("div", _hoisted_383, [
          _createElementVNode("div", _hoisted_384, [
            _createElementVNode("div", _hoisted_385, [
              _createElementVNode("h3", null, _toDisplayString(_ctx.t('💾 Download all data')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                disabled: _ctx.backupForm.busy,
                onClick: _cache[120] || (_cache[120] = $event => (_ctx.modal=null))
              }, "✕", 8 /* PROPS */, _hoisted_386)
            ]),
            _createElementVNode("form", {
              class: "modal-body",
              onSubmit: _cache[122] || (_cache[122] = _withModifiers((...args) => (_ctx.doBackup && _ctx.doBackup(...args)), ["prevent"]))
            }, [
              _createElementVNode("p", _hoisted_387, _toDisplayString(_ctx.t('Optionally set a password to encrypt the ZIP. Leave it blank for a plain (unencrypted) archive.')), 1 /* TEXT */),
              _createElementVNode("div", _hoisted_388, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Password (optional)')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("input", {
                  type: "password",
                  "onUpdate:modelValue": _cache[121] || (_cache[121] = $event => ((_ctx.backupForm.password) = $event)),
                  autocomplete: "new-password",
                  placeholder: _ctx.t('Blank = no encryption')
                }, null, 8 /* PROPS */, _hoisted_389), [
                  [_vModelText, _ctx.backupForm.password]
                ])
              ]),
              (_ctx.backupForm.err)
                ? (_openBlock(), _createElementBlock("div", _hoisted_390, _toDisplayString(_ctx.backupForm.err), 1 /* TEXT */))
                : _createCommentVNode("v-if", true),
              (_ctx.backupForm.busy)
                ? (_openBlock(), _createElementBlock("div", _hoisted_391, _toDisplayString(_ctx.t('Creating…')), 1 /* TEXT */))
                : _createCommentVNode("v-if", true)
            ], 32 /* NEED_HYDRATION */),
            _createElementVNode("div", _hoisted_392, [
              _createElementVNode("button", {
                class: "btn",
                disabled: _ctx.backupForm.busy,
                onClick: _cache[123] || (_cache[123] = $event => (_ctx.modal=null))
              }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_393),
              _createElementVNode("button", {
                class: "btn primary",
                disabled: _ctx.backupForm.busy,
                onClick: _cache[124] || (_cache[124] = (...args) => (_ctx.doBackup && _ctx.doBackup(...args)))
              }, _toDisplayString(_ctx.t('Download')), 9 /* TEXT, PROPS */, _hoisted_394)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.modal && _ctx.modal.type==='restore')
      ? (_openBlock(), _createElementBlock("div", _hoisted_395, [
          _createElementVNode("div", _hoisted_396, [
            _createElementVNode("div", _hoisted_397, [
              _createElementVNode("h3", null, _toDisplayString(_ctx.t('♻ Restore from backup')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                disabled: _ctx.restoreForm.busy,
                onClick: _cache[125] || (_cache[125] = $event => (_ctx.modal=null))
              }, "✕", 8 /* PROPS */, _hoisted_398)
            ]),
            _createElementVNode("div", _hoisted_399, [
              _createElementVNode("label", _hoisted_400, [
                _createElementVNode("input", {
                  type: "file",
                  accept: ".zip",
                  onChange: _cache[126] || (_cache[126] = (...args) => (_ctx.onRestoreFile && _ctx.onRestoreFile(...args)))
                }, null, 32 /* NEED_HYDRATION */),
                _createElementVNode("span", _hoisted_401, _toDisplayString(_ctx.t('📄 Choose file')), 1 /* TEXT */),
                _createElementVNode("span", _hoisted_402, _toDisplayString(_ctx.restoreForm.fileName || _ctx.t('Backup file (.zip)')), 1 /* TEXT */)
              ]),
              _createElementVNode("div", _hoisted_403, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Password (only if the backup has one)')), 1 /* TEXT */),
                _withDirectives(_createElementVNode("input", {
                  type: "password",
                  "onUpdate:modelValue": _cache[127] || (_cache[127] = $event => ((_ctx.restoreForm.password) = $event)),
                  autocomplete: "new-password"
                }, null, 512 /* NEED_PATCH */), [
                  [_vModelText, _ctx.restoreForm.password]
                ])
              ]),
              _createElementVNode("div", _hoisted_404, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Restore method')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_405, [
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "overwrite",
                      "onUpdate:modelValue": _cache[128] || (_cache[128] = $event => ((_ctx.restoreForm.mode) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.restoreForm.mode]
                    ]),
                    _createTextVNode(" " + _toDisplayString(_ctx.t('Overwrite (delete and replace existing data)')), 1 /* TEXT */)
                  ]),
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "merge",
                      "onUpdate:modelValue": _cache[129] || (_cache[129] = $event => ((_ctx.restoreForm.mode) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.restoreForm.mode]
                    ]),
                    _createTextVNode(" " + _toDisplayString(_ctx.t('Merge (import only non-duplicate formulas)')), 1 /* TEXT */)
                  ]),
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "add",
                      "onUpdate:modelValue": _cache[130] || (_cache[130] = $event => ((_ctx.restoreForm.mode) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.restoreForm.mode]
                    ]),
                    _createTextVNode(" " + _toDisplayString(_ctx.t('Add (as new collections)')), 1 /* TEXT */)
                  ])
                ])
              ]),
              (_ctx.restoreForm.mode==='overwrite')
                ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                    _createElementVNode("p", _hoisted_406, _toDisplayString(_ctx.t('⚠️ Overwriting replaces ALL existing data (collections and formulas).')), 1 /* TEXT */),
                    _createElementVNode("label", _hoisted_407, [
                      _withDirectives(_createElementVNode("input", {
                        type: "checkbox",
                        "onUpdate:modelValue": _cache[131] || (_cache[131] = $event => ((_ctx.restoreForm.confirm) = $event))
                      }, null, 512 /* NEED_PATCH */), [
                        [_vModelCheckbox, _ctx.restoreForm.confirm]
                      ]),
                      _createTextVNode(" " + _toDisplayString(_ctx.t('I understand the above and confirm the restore')), 1 /* TEXT */)
                    ])
                  ], 64 /* STABLE_FRAGMENT */))
                : _createCommentVNode("v-if", true),
              (_ctx.restoreForm.err)
                ? (_openBlock(), _createElementBlock("div", _hoisted_408, _toDisplayString(_ctx.restoreForm.err), 1 /* TEXT */))
                : _createCommentVNode("v-if", true),
              (_ctx.restoreForm.busy)
                ? (_openBlock(), _createElementBlock("div", _hoisted_409, _toDisplayString(_ctx.t('Restoring…')), 1 /* TEXT */))
                : _createCommentVNode("v-if", true)
            ]),
            _createElementVNode("div", _hoisted_410, [
              _createElementVNode("button", {
                class: "btn",
                disabled: _ctx.restoreForm.busy,
                onClick: _cache[132] || (_cache[132] = $event => (_ctx.modal=null))
              }, _toDisplayString(_ctx.t('Cancel')), 9 /* TEXT, PROPS */, _hoisted_411),
              _createElementVNode("button", {
                class: _normalizeClass(["btn", _ctx.restoreForm.mode==='overwrite' ? 'danger' : 'primary']),
                disabled: _ctx.restoreForm.busy || !_ctx.restoreForm.dataUrl || (_ctx.restoreForm.mode==='overwrite' && !_ctx.restoreForm.confirm),
                onClick: _cache[133] || (_cache[133] = (...args) => (_ctx.doRestore && _ctx.doRestore(...args)))
              }, _toDisplayString(_ctx.t('Restore')), 11 /* TEXT, CLASS, PROPS */, _hoisted_412)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.exportDialog.open)
      ? (_openBlock(), _createElementBlock("div", {
          key: 11,
          class: "modal-mask",
          onClick: _cache[143] || (_cache[143] = _withModifiers($event => (_ctx.exportDialog.open=false), ["self"]))
        }, [
          _createElementVNode("div", _hoisted_413, [
            _createElementVNode("div", _hoisted_414, [
              _createElementVNode("h3", null, "📤 " + _toDisplayString(_ctx.exportDialog.formula ? _ctx.t(_ctx.exportDialog.formula.name) : ''), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[134] || (_cache[134] = $event => (_ctx.exportDialog.open=false))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_415, [
              _createElementVNode("label", _hoisted_416, [
                _withDirectives(_createElementVNode("input", {
                  type: "checkbox",
                  "onUpdate:modelValue": _cache[135] || (_cache[135] = $event => ((_ctx.exportDialog.includeSteps) = $event))
                }, null, 512 /* NEED_PATCH */), [
                  [_vModelCheckbox, _ctx.exportDialog.includeSteps]
                ]),
                _createTextVNode(" " + _toDisplayString(_ctx.t('Include the calculation steps')), 1 /* TEXT */)
              ]),
              _createElementVNode("div", _hoisted_417, [
                _createElementVNode("label", null, _toDisplayString(_ctx.t('Save format')), 1 /* TEXT */),
                _createElementVNode("div", _hoisted_418, [
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "md",
                      "onUpdate:modelValue": _cache[136] || (_cache[136] = $event => ((_ctx.exportDialog.format) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.exportDialog.format]
                    ]),
                    _createTextVNode(" Markdown (.md)")
                  ]),
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "ods",
                      "onUpdate:modelValue": _cache[137] || (_cache[137] = $event => ((_ctx.exportDialog.format) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.exportDialog.format]
                    ]),
                    _createTextVNode(" ODS — " + _toDisplayString(_ctx.t('calculable spreadsheet')) + " (.ods)", 1 /* TEXT */)
                  ]),
                  _createElementVNode("label", null, [
                    _withDirectives(_createElementVNode("input", {
                      type: "radio",
                      value: "odt",
                      "onUpdate:modelValue": _cache[138] || (_cache[138] = $event => ((_ctx.exportDialog.format) = $event))
                    }, null, 512 /* NEED_PATCH */), [
                      [_vModelRadio, _ctx.exportDialog.format]
                    ]),
                    _createTextVNode(" ODT — " + _toDisplayString(_ctx.t('report')) + " (.odt)", 1 /* TEXT */)
                  ])
                ])
              ])
            ]),
            _createElementVNode("div", _hoisted_419, [
              _createElementVNode("button", {
                type: "button",
                class: "btn",
                onClick: _cache[139] || (_cache[139] = $event => (_ctx.exportDialog.open=false))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              _createElementVNode("button", {
                type: "button",
                class: "btn",
                onClick: _cache[140] || (_cache[140] = $event => (_ctx.doCopyText()))
              }, "📄 " + _toDisplayString(_ctx.t('Copy as text')), 1 /* TEXT */),
              _createElementVNode("button", {
                type: "button",
                class: "btn",
                onClick: _cache[141] || (_cache[141] = $event => (_ctx.doCopyImage()))
              }, "🖼 " + _toDisplayString(_ctx.t('Copy as image')), 1 /* TEXT */),
              _createElementVNode("button", {
                type: "button",
                class: "btn primary",
                onClick: _cache[142] || (_cache[142] = $event => (_ctx.openSaveFolderPicker()))
              }, "💾 " + _toDisplayString(_ctx.t('Save to Nextcloud')), 1 /* TEXT */)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.filePicker.open)
      ? (_openBlock(), _createElementBlock("div", {
          key: 12,
          class: "modal-mask cropper-mask",
          onClick: _cache[150] || (_cache[150] = _withModifiers($event => (_ctx.fpCancel()), ["self"]))
        }, [
          _createElementVNode("div", _hoisted_420, [
            _createElementVNode("div", _hoisted_421, [
              _createElementVNode("h3", null, "📂 " + _toDisplayString(_ctx.t('Choose a folder')), 1 /* TEXT */),
              _createElementVNode("button", {
                class: "icon-btn",
                onClick: _cache[144] || (_cache[144] = $event => (_ctx.fpCancel()))
              }, "✕")
            ]),
            _createElementVNode("div", _hoisted_422, [
              _createElementVNode("div", _hoisted_423, [
                _createElementVNode("button", {
                  type: "button",
                  class: "btn sm",
                  disabled: _ctx.filePicker.parent===null || _ctx.filePicker.loading,
                  onClick: _cache[145] || (_cache[145] = $event => (_ctx.fpUp()))
                }, _toDisplayString(_ctx.t('⬆ Up')), 9 /* TEXT, PROPS */, _hoisted_424),
                _createElementVNode("span", _hoisted_425, "/" + _toDisplayString(_ctx.filePicker.path), 1 /* TEXT */)
              ]),
              (_ctx.filePicker.loading)
                ? (_openBlock(), _createElementBlock("p", _hoisted_426, _toDisplayString(_ctx.t('Loading…')), 1 /* TEXT */))
                : (_ctx.filePicker.error)
                  ? (_openBlock(), _createElementBlock("p", _hoisted_427, _toDisplayString(_ctx.filePicker.error), 1 /* TEXT */))
                  : (!_ctx.fpVisibleEntries().length)
                    ? (_openBlock(), _createElementBlock("p", _hoisted_428, _toDisplayString(_ctx.t('This folder is empty.')), 1 /* TEXT */))
                    : (_openBlock(), _createElementBlock("div", _hoisted_429, [
                        (_openBlock(true), _createElementBlock(_Fragment, null, _renderList(_ctx.fpVisibleEntries(), (x) => {
                          return (_openBlock(), _createElementBlock("button", {
                            type: "button",
                            key: x.path,
                            class: _normalizeClass(["note-item fp-item", {sel: _ctx.filePicker.selectedFile && _ctx.filePicker.selectedFile.path===x.path}]),
                            onClick: $event => (_ctx.fpClick(x))
                          }, [
                            _createElementVNode("span", _hoisted_431, _toDisplayString(x.is_dir ? '📁' : '📄') + " " + _toDisplayString(x.name), 1 /* TEXT */),
                            _createElementVNode("span", _hoisted_432, _toDisplayString(x.is_dir ? '›' : ''), 1 /* TEXT */)
                          ], 10 /* CLASS, PROPS */, _hoisted_430))
                        }), 128 /* KEYED_FRAGMENT */))
                      ])),
              (_ctx.filePicker.purpose==='export' && _ctx.filePicker.selectedFile)
                ? (_openBlock(), _createElementBlock("p", _hoisted_433, _toDisplayString(_ctx.t('Selected file: {name}', { name: _ctx.filePicker.selectedFile.name })), 1 /* TEXT */))
                : _createCommentVNode("v-if", true)
            ]),
            _createElementVNode("div", _hoisted_434, [
              _createElementVNode("button", {
                type: "button",
                class: "btn",
                onClick: _cache[146] || (_cache[146] = $event => (_ctx.fpCancel()))
              }, _toDisplayString(_ctx.t('Cancel')), 1 /* TEXT */),
              (_ctx.filePicker.purpose==='export' && _ctx.filePicker.selectedFile)
                ? (_openBlock(), _createElementBlock(_Fragment, { key: 0 }, [
                    _createElementVNode("button", {
                      type: "button",
                      class: "btn danger",
                      onClick: _cache[147] || (_cache[147] = $event => (_ctx.fpConfirm('overwrite')))
                    }, _toDisplayString(_ctx.t('Overwrite')), 1 /* TEXT */),
                    _createElementVNode("button", {
                      type: "button",
                      class: "btn",
                      onClick: _cache[148] || (_cache[148] = $event => (_ctx.fpConfirm('append')))
                    }, _toDisplayString(_ctx.t('Append to the end')), 1 /* TEXT */)
                  ], 64 /* STABLE_FRAGMENT */))
                : _createCommentVNode("v-if", true),
              _createElementVNode("button", {
                type: "button",
                class: "btn primary",
                disabled: _ctx.filePicker.loading,
                onClick: _cache[149] || (_cache[149] = $event => (_ctx.fpConfirm('auto')))
              }, _toDisplayString(_ctx.t('Select this folder')), 9 /* TEXT, PROPS */, _hoisted_435)
            ])
          ])
        ]))
      : _createCommentVNode("v-if", true),
    (_ctx.toast)
      ? (_openBlock(), _createElementBlock("div", {
          key: 13,
          class: _normalizeClass(["fb-toast", 'fb-toast-'+_ctx.toast.kind]),
          role: "status"
        }, _toDisplayString(_ctx.toast.msg), 3 /* TEXT, CLASS */))
      : _createCommentVNode("v-if", true)
  ], 2 /* CLASS */))
}
})();

  createApp({
    render,
    data() {
      return {
        authenticated: true,
        loading: true,
        version: '',
        collections: [],
        currentId: null,
        loadedId: null, loadSeq: 0,
        formulas: [],
        inputs: {},
        activeId: null,
        history: {},
        // reverse calculation: which variable (if any) is solved from a target result
        solveFor: {},
        solveTarget: {},
        solveErr: {},
        solveNow: {}, // what the input held when solving for it began: the search starts there
        solveWait: {}, // a target or another input was changed and the answer is not worked out yet
        // templates are loaded on demand (not shipped in the bundle): a lightweight search
        // index fetched once when the picker opens, and full per-category bodies fetched
        // only when that category's group is expanded.
        tplIndex: [],
        tplIndexLoaded: false,
        tplCache: {},
        tplLoading: {},
        tplSearch: '',
        tplOpen: {},
        // templates the user chose not to see: whole groups, whole subcategories, single names
        tplHidden: { groups: {}, subs: {}, names: {} },
        tplSet: { hid: {}, openG: {}, openS: {}, from: null },
        iconGroups: ICONS,
        iconPickerOpen: false,
        // Full Unicode 14.0 emoji set (1,849 emoji in the 9 Unicode groups) plus the CLDR
        // names/keywords for the active language, fetched on first use and kept for the session.
        emoji: { groups: [], names: {} },
        emojiTab: 'Calculation', emojiQuery: '', emojiLoading: false,
        toast: null,
        copiedKey: null,
        modal: null,
        sideOpen: false, // the list of collections, where it is a drawer (phones)
        // Export dialog (one button per card): choose to include the steps, then Copy or Save.
        exportDialog: { open: false, formula: null, includeSteps: true, format: 'md' },
        // Steps/history side panel width, as % of the content area — see clampSideWidthPct()
        // above. Overwritten from the server setting once loadSettings() resolves.
        sideWidthPct: SIDE_WIDTH_PCT_DEFAULT,
        // Folder/file picker, shared by "Save" (purpose:'export') and the Settings default-folder
        // field (purpose:'default'). In 'export' mode a file can be selected as an overwrite/append target.
        filePicker: { open: false, purpose: 'export', formula: null, path: '', parent: null, entries: [], selectedFile: null, loading: false, error: '' },
        collForm: { id: null, name: '', icon: '🧮', color: '#2563eb', description: '' },
        fForm: { id: null, name: '', expression: '', description: '', variables: [], result_unit: '', decimals: 2, notes: '', exprError: '' },
        mdPreview: false,
        // settings (theme mode + UI language), mirrors RegiBase
        locale: 0,
        theme: 'auto',
        language: 'auto',
        languages: [{ code: 'auto', name: 'Nextcloud' }],
        exportFolder: '', // default Files-relative destination for "save formula" exports ('' = root)
        versionKeep: 10, versionWhen: 'manual',
        // versions kept beside a formula (floats above the formula edit modal)
        vers: { open: false, id: null, title: '', list: [] },
        settingsForm: { theme: 'auto', language: 'auto', stepsWidthPct: SIDE_WIDTH_PCT_DEFAULT, versionKeep: 10, versionWhen: 'manual', aiWidthW: 500, aiWidthU: 'px' },
        // The AI assistant: shown only when AI-Hub is there and the administrator allows
        // this person; always shut when the app opens. Its column's width is a user setting.
        ai: { show: false, ready: false, reason: '', model: '', read: [], search: false, open: false,
          msgs: [], input: '', busy: false, busyText: '', error: '', composing: false, ask: 0,
          // images waiting to go with the next question; whether this AI connection takes images
          images: [], attNote: '', adding: false, drop: false, imagesOk: false,
          // the conversation's token on the server (kept per tab and collection), saving to Files
          // and what was saved, and a word when AI-Hub had let the conversation go
          conv: '', saving: '', saved: null, note: '' },
        aiWidthW: 500, aiWidthU: 'px',
        // Which group of the settings dialog is on screen; named, as NetBase names its own.
        settingsTab: 'look',
        settingsTabs: [
          { id: 'look', icon: '🎨', label: 'Appearance and language' },
          { id: 'calc', icon: '🧮', label: 'Calculation and saving' },
          { id: 'backup', icon: '💾', label: 'Backup / Restore' },
        ],
        themeOptions: [
          { id: 'auto', label: 'Default (match Nextcloud)', hint: 'Follows whatever theme Nextcloud is using' },
          { id: 'light', label: 'Light', hint: 'Always light, whatever Nextcloud does' },
          { id: 'dark', label: 'Dark', hint: 'Always dark, whatever Nextcloud does' },
        ],
        // The right button's menu: where it is and what it was opened on (a formula card, a
        // collection in the sidebar, a text field, or nothing in particular). The field itself
        // is kept outside the reactive state, in ctxField.
        ctx: { open: false, x: 0, y: 0, kind: '', formula: null, coll: null, hasSel: true, canCut: true, canPaste: false },
        pad: PAD,
        showFuncs: false,
        funcQuery: '',
        // internal sharing (owner-side panel inside collection settings)
        sharePanel: { shares: [], q: '', results: [], searching: false, recipient: null, recipientName: '', perm: 'view', err: '', busy: false },
        permOpen: false,
        shareExpanded: false,
        // full backup / restore
        backupForm: { password: '', busy: false, err: '' },
        restoreForm: { password: '', busy: false, err: '', fileName: '', dataUrl: '', confirm: false, mode: 'overwrite' },
      };
    },
    computed: {
      funcGroups() {
        const q = (this.funcQuery || '').trim().toLowerCase();
        const groups = [];
        for (const it of FUNC_HELP) {
          if (q && (it.s + ' ' + it.d + ' ' + this.t(it.d)).toLowerCase().indexOf(q) < 0) continue;
          let g = groups.find((x) => x.g === it.g); if (!g) { g = { g: it.g, items: [] }; groups.push(g); }
          g.items.push(it);
        }
        return groups;
      },
      current() { return this.collections.find((c) => c.id === this.currentId) || null; },
      // The curated calculation set stays the first tab, followed by the nine Unicode
      // groups in the official emoji-ordering sequence.
      iconGroupsAll() { return [...this.iconGroups, ...this.emoji.groups]; },
      // Emoji shown in the grid: the active tab, or — while searching — every emoji whose
      // CLDR name or keywords match, in group order (capped so typing stays responsive).
      emojiShown() {
        const q = this.emojiQuery.trim().toLowerCase();
        const groups = this.iconGroupsAll;
        if (!q) {
          const g = groups.find((x) => x.key === this.emojiTab) || groups[0];
          return g ? g.e : [];
        }
        const nq = kana(q);
        const out = [], seen = {}, names = this.emoji.names;
        for (const g of groups) {
          for (const em of g.e) {
            if (seen[em]) continue;
            if (em === q || kana(names[em] || '').includes(nq)) { seen[em] = true; out.push(em); }
            if (out.length >= 400) return out;
          }
        }
        return out;
      },
      // ---- sharing permissions for the current collection ----
      curPerm() { return this.current ? (this.current.perm || 'owner') : 'owner'; },
      isOwner() { return this.current ? this.current.is_owner !== false : true; },
      canEdit() { return ['owner', 'edit', 'delete'].includes(this.curPerm); },
      canDelete() { return ['owner', 'delete'].includes(this.curPerm); },
      // editing collection settings/title needs ownership or the 'delete' level
      canSettings() { return ['owner', 'delete'].includes(this.curPerm); },
      permOptions() {
        return [{ v: 'view', label: this.t('View') }, { v: 'edit', label: this.t('Edit') }, { v: 'delete', label: this.t('Delete') }];
      },
      permLabel() {
        const o = this.permOptions.find((x) => x.v === this.sharePanel.perm);
        return o ? o.label : this.t('View');
      },
      // The visible templates in field order (TAXONOMY), filtered by the search box. Hidden
      // templates are dropped first, so no search, count or list can show them.
      templateTree() {
        const q = (this.tplSearch || '').trim().toLowerCase();
        const match = (tp) => {
          if (!q) return true;
          const hay = [tp.name, T(tp.name), tp.cat, T(tp.cat), tp.group, T(tp.group), tp.expression]
            .concat((tp.variables || []).map((v) => v.label + ' ' + T(v.label || '') + ' ' + v.key));
          return hay.some((s) => (s || '').toString().toLowerCase().includes(q));
        };
        const bySub = {};
        for (const tp of this.tplIndex) {
          if (this.isTplHidden(tp) || !match(tp)) continue;
          (bySub[tp.cat] = bySub[tp.cat] || []).push(tp);
        }
        const out = [];
        for (const G of TAXONOMY) {
          const subs = G.subs.filter((S) => bySub[S.s]).map((S) => ({ cat: S.s, items: bySub[S.s] }));
          if (subs.length) out.push({ g: G.g, i: G.i, subs, n: subs.reduce((k, x) => k + x.items.length, 0) });
        }
        return out;
      },
      templatesByCat() { return this.templateTree.reduce((a, G) => a.concat(G.subs), []); },
      templateMatchCount() {
        const shown = this.tplIndex.filter((tp) => !this.isTplHidden(tp)).length;
        return this.templatesByCat.reduce((n, g) => n + g.items.length, 0) + ' / ' + shown;
      },
      // Tree for the template-settings dialog (all templates, hidden or not).
      tplSetTree() {
        const bySub = {};
        for (const tp of this.tplIndex) (bySub[tp.cat] = bySub[tp.cat] || []).push(tp.name);
        const st = (names) => { const shown = names.filter((n) => !this.tplSet.hid[n]).length; return { shown, state: shown === names.length ? 'all' : shown ? 'some' : 'none' }; };
        return TAXONOMY.map((G) => {
          const subs = G.subs.filter((S) => bySub[S.s]).map((S) => Object.assign({ cat: S.s, names: bySub[S.s] }, st(bySub[S.s])));
          const names = subs.reduce((a, S) => a.concat(S.names), []);
          return Object.assign({ g: G.g, i: G.i, subs, names }, st(names));
        }).filter((G) => G.names.length);
      },
      tplSetShown() { return this.tplIndex.filter((tp) => !this.tplSet.hid[tp.name]).length; },
      activeFormula() { return this.formulas.find((f) => f.id === this.activeId) || this.formulas[0] || null; },
      stepData() { return this.computeSteps(this.activeFormula); },
      stepError() {
        const f = this.activeFormula; if (!f) return '';
        try { parseAST(f.expression); } catch (e) { return e.message || 'invalid'; }
        const r = this.result(f); return r.err ? r.text.replace(/^⚠ /, '') : '';
      },
    },
    methods: {
      t(s, vars) { return this.locale, T(s, vars); },
      notify(msg, kind) {
        const id = (this._toastId = (this._toastId || 0) + 1);
        this.toast = { msg, kind: kind || 'info', id };
        setTimeout(() => { if (this.toast && this.toast.id === id) this.toast = null; }, 2600);
      },
      flashCopy(key) { this.copiedKey = key; setTimeout(() => { if (this.copiedKey === key) this.copiedKey = null; }, 1200); },
      async copyText(text) {
        let ok = false;
        try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) { ok = false; }
        if (!ok) {
          try {
            const ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.focus(); ta.select();
            ok = document.execCommand('copy'); document.body.removeChild(ta);
          } catch (e) { ok = false; }
        }
        return ok;
      },
      async copyValue(key, text) {
        const ok = await this.copyText(text);
        this.flashCopy(key);
        this.notify(ok ? T('Copied') : T('Copy failed'), ok ? 'success' : 'error');
      },
      copyResult(f) { const r = this.result(f); if (!r.ok) return; return this.copyValue('res' + f.id, r.text); },
      copyExpr(f) { return this.copyValue('ex' + f.id, f.expression); },
      copyHistory(h, mode) {
        const txt = mode === 'line' ? (h.label + ' = ' + h.result + (h.unit ? ' ' + h.unit : '')) : h.result;
        return this.copyValue('h' + h.id + '-' + (mode || 'value'), txt);
      },
      // The substitution/reduction trace for an arbitrary formula card (not just the active
      // one, since the export/copy buttons now live on every card, not only the side panel).
      computeSteps(f) {
        if (!f) return null;
        const scope = this.scopeFor(f); if (!scope) return null;
        let ast; try { ast = parseAST(f.expression); } catch (e) { return null; }
        // the step-by-step trace is for plain numbers; lists, matrices and complex values show the result only
        if (Object.values(scope).some((v) => typeof v !== 'number') || hasImag(ast)) return null;
        const nodes = [ast];
        let cur = subst(ast, scope);
        nodes.push(cur);
        let last = pr(cur); let guard = 0;
        while (cur.type !== 'num' && guard < 200) { const [nx, ch] = reduceStep(cur); if (!ch) break; cur = nx; const s = pr(cur); if (s !== last) { nodes.push(cur); last = s; } guard++; }
        return { nodes, value: cur.type === 'num' ? cur.v : null };
      },
      // Plain-text lines of the substitution/reduction trace ("expr", "= step1", ..., "= result unit"),
      // shared by the Markdown export, the ODS/ODT "Calculation steps" section, and the copy-as-image render.
      stepsPlainLines(f) {
        const sd = this.computeSteps(f); if (!sd) return [];
        const lines = sd.nodes.map((nd, i) => (i > 0 ? '= ' : '') + pr(nd));
        if (sd.value != null) lines.push('= ' + this.fmt(sd.value, f.decimals) + (f.result_unit ? ' ' + f.result_unit : ''));
        return lines;
      },
      // Markdown rendering of the formula (name/expression/values), optionally with the
      // substitution/reduction trace appended as a fenced code block. The formula is always
      // represented BOTH ways: as text (the `Expression:` line) and, when an image is given,
      // as the rendered-math picture (an inline data-URI image), matching the ODS/ODT output.
      stepsMarkdown(f, includeSteps, image) {
        const lines = ['### ' + f.name, ''];
        if (image) lines.push('![' + f.name.replace(/[[\]]/g, '') + '](' + image + ')', '');
        lines.push('**' + this.t('Expression') + ':** `' + f.expression + '`');
        const ins = this.inputs[f.id] || {};
        const varLines = (f.variables || [])
          .filter((v) => ins[v.key] !== undefined && ins[v.key] !== '' && !this.isSolving(f, v.key))
          .map((v) => '- ' + (v.label || v.key) + ' = ' + ins[v.key] + (v.unit ? ' ' + v.unit : ''));
        if (varLines.length) lines.push('', '**' + this.t('Values') + ':**', ...varLines);
        if (includeSteps) {
          const stepLines = this.stepsPlainLines(f);
          if (stepLines.length) lines.push('', '**' + this.t('Calculation steps') + ':**', '', '```', ...stepLines, '```');
        } else {
          const r = this.result(f);
          if (r.ok) lines.push('', '**' + this.t('Result') + ':** ' + r.text + (f.result_unit ? ' ' + f.result_unit : ''));
        }
        return lines.join('\n');
      },
      // Drag the boundary between the formula list and the side panel. Width (%) is derived
      // fresh from the pointer position each move (not accumulated deltas) so it can't drift,
      // and is only saved once the drag ends — not on every pixel of movement.
      startSideResize(e) {
        const content = e.currentTarget.closest('.fb-content');
        if (!content) return;
        e.preventDefault();
        const rect = content.getBoundingClientRect();
        const move = (ev) => {
          const x = ev.touches ? ev.touches[0].clientX : ev.clientX;
          if (ev.cancelable) ev.preventDefault();
          this.sideWidthPct = Math.round(clampSideWidthPct((rect.right - x) / rect.width * 100));
        };
        const up = () => {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
          document.removeEventListener('touchmove', move);
          document.removeEventListener('touchend', up);
          this.saveSideWidthPct();
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
        document.addEventListener('touchmove', move, { passive: false });
        document.addEventListener('touchend', up);
      },
      // Fire-and-forget persist, mirroring setDefaultExportFolder(): a direct-manipulation
      // preference (drag or the Settings slider) that should stick without an explicit Save.
      async saveSideWidthPct() {
        try { await api('settings', { method: 'PUT', body: JSON.stringify({ steps_width_pct: Math.round(this.sideWidthPct) }) }); } catch (e) { /* best-effort */ }
      },
      // ---- unified export dialog: one button per card opens this, offering Copy / Save ----
      openExportDialog(f) {
        this.exportDialog = { open: true, formula: f, includeSteps: true, format: 'md' };
      },
      currentValues(f) {
        const ins = this.inputs[f.id] || {};
        const values = {};
        (f.variables || []).forEach((v) => {
          if (ins[v.key] === undefined || ins[v.key] === '') return;
          // lists, matrices and complex numbers go as the typed text; the server reads them the same way
          if (vkind(v) !== 'number') values[v.key] = String(ins[v.key]);
          else if (isFinite(Number(ins[v.key]))) values[v.key] = Number(ins[v.key]);
        });
        return values;
      },
      // Copy as text: the same Markdown trace the Save-as-.md format writes, as plain text only —
      // for paste targets where an embedded picture would be unwanted noise (a chat message, a
      // code block, a spreadsheet cell).
      doCopyText() {
        const { formula: f, includeSteps } = this.exportDialog;
        this.exportDialog.open = false;
        this.copyText(this.stepsMarkdown(f, includeSteps))
          .then((ok) => this.notify(ok ? T('Copied') : T('Copy failed'), ok ? 'success' : 'error'));
      },
      // Copy as image: renders the on-screen formula typesetting (+ optional calculation-step
      // trace) to a canvas and writes *only* image/png to the clipboard, so a paste target that
      // reads a single MIME type (chat, an image field, Nextcloud Text) reliably gets the picture
      // instead of a target-chosen fallback to whichever type it preferred out of a mixed write.
      //
      // navigator.clipboard.write() is called synchronously, right here in the click handler (the
      // MIME type gets a *Promise* of its Blob rather than an already-resolved one) so the call
      // itself doesn't lose the click's "user activation" window while the canvas renders. If the
      // write is rejected anyway, this falls back to the plain-text copy so something is always
      // copied, and logs the real rejection reason to the console instead of only a generic toast.
      doCopyImage() {
        const { formula: f, includeSteps } = this.exportDialog;
        this.exportDialog.open = false;
        const fallbackToText = (reason) => {
          if (reason) console.error('[FormulaBase] image copy failed, falling back to plain text:', reason);
          this.copyText(this.stepsMarkdown(f, includeSteps))
            .then((ok) => this.notify(ok ? T('Copied') : T('Copy failed'), ok ? 'success' : 'error'));
        };
        if (!navigator.clipboard || !window.ClipboardItem) { fallbackToText('no Async Clipboard / ClipboardItem support'); return; }
        try {
          const pngPromise = this.buildFormulaCanvas(f, includeSteps).then((canvas) => new Promise((resolve, reject) =>
            canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png')));
          navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })])
            .then(() => this.notify(T('Copied'), 'success'))
            .catch(fallbackToText);
        } catch (e) { fallbackToText(e); }
      },
      // Save = opens the folder/file picker; confirming there calls doSaveExport().
      openSaveFolderPicker() {
        const { formula, format } = this.exportDialog;
        this.exportDialog.open = false;
        this.filePicker = {
          open: true, purpose: 'export', formula, format, path: this.exportFolder || '', parent: null,
          entries: [], selectedFile: null, loading: true, error: '',
        };
        this.fpLoad(this.exportFolder || '');
      },
      async fpLoad(path) {
        this.filePicker.loading = true; this.filePicker.error = ''; this.filePicker.selectedFile = null;
        try {
          const r = await api('files/browse?path=' + encodeURIComponent(path));
          this.filePicker.path = r.path || '';
          this.filePicker.parent = (r.parent === undefined ? null : r.parent);
          this.filePicker.entries = Array.isArray(r.entries) ? r.entries : [];
        } catch (e) {
          this.filePicker.error = T('Could not open the folder');
          this.filePicker.entries = [];
        } finally { this.filePicker.loading = false; }
      },
      // In 'export' mode, only folders and files matching the chosen save format can be picked
      // as an overwrite/append target — a Markdown trace can't sensibly land inside an .ods.
      fpVisibleEntries() {
        if (this.filePicker.purpose === 'default') return this.filePicker.entries.filter((x) => x.is_dir);
        const ext = '.' + (this.filePicker.format || 'md');
        return this.filePicker.entries.filter((x) => x.is_dir || x.name.toLowerCase().endsWith(ext));
      },
      fpClick(x) {
        if (x.is_dir) { this.fpLoad(x.path); return; }
        if (this.filePicker.purpose !== 'export') return;
        this.filePicker.selectedFile = (this.filePicker.selectedFile && this.filePicker.selectedFile.path === x.path) ? null : x;
      },
      fpUp() { if (this.filePicker.parent !== null && !this.filePicker.loading) this.fpLoad(this.filePicker.parent); },
      fpCancel() { this.filePicker.open = false; },
      fpConfirm(mode) {
        if (this.filePicker.purpose === 'default') {
          this.filePicker.open = false;
          this.setDefaultExportFolder(this.filePicker.path);
          return;
        }
        const { formula, path, selectedFile } = this.filePicker;
        this.filePicker.open = false;
        const target = (mode !== 'auto' && selectedFile) ? { path: selectedFile.path, mode } : null;
        this.doSaveExport(formula, path, target);
      },
      async doSaveExport(f, folder, target) {
        const { includeSteps, format } = this.exportDialog;
        const steps = includeSteps ? this.stepsPlainLines(f) : [];
        // Every format gets the formula both ways: as text, and (unless rendering fails) as the
        // rendered-math picture — embedded inline for Markdown, embedded as a real image for ODS/ODT.
        // The image's own pixel size varies a lot (a one-term formula vs. Heron's nested fractions),
        // so its width/height go along too — the ODF frame is sized to match, not a fixed box that
        // would squash or crop whatever doesn't happen to fit a 10cm x 3cm rectangle.
        let image = ''; let imageWidth = 0; let imageHeight = 0;
        try {
          const rendered = await this.renderFormulaPng(f, includeSteps);
          image = rendered.dataUrl; imageWidth = rendered.width; imageHeight = rendered.height;
        } catch (e) { image = ''; }
        const content = format === 'md' ? this.stepsMarkdown(f, includeSteps, image) : '';
        const values = this.currentValues(f);
        try {
          const r = await api('formulas/' + f.id + '/export', {
            method: 'POST',
            body: JSON.stringify({ format, folder, filename: f.name, content, values, image, imageWidth, imageHeight, steps, target }),
          });
          this.notify(T('Saved to {name}', { name: r.name }), 'success');
        } catch (e) { this.notify(T('Save failed'), 'error'); }
      },
      // Render the formula into a <canvas> — shared by "copy as image" and the ODS/ODT export
      // (embedded formula image). Uses cLayout() to typeset the same AST the app's own MathML
      // view renders (fraction bars, radicals, raised exponents) with plain Canvas 2D drawing
      // commands (fillText + strokes) only — no <img>, no SVG, no foreignObject. Those were
      // tainting the canvas (Chrome refuses to export pixels derived from foreignObject content,
      // even same-origin: "Tainted canvases may not be exported"), which made every copy/save
      // that needed the image silently fail. Nothing here is loaded from an external source, so
      // the canvas can never be tainted, and the picture matches what's on screen — not a
      // flattened one-line rewrite.
      async buildFormulaCanvas(f, includeSteps) {
        const pad = 16; const scale = 2;
        const titleSize = 18; const exprSize = 26; const stepSize = 17;
        const gap = 14; const arrowGap = 6;

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.textBaseline = 'alphabetic';

        let exprAst = null;
        try { exprAst = parseAST(f.expression); } catch (e) { exprAst = null; }
        const title = f.name;
        const exprBox = exprAst ? cLayout(ctx, exprAst, exprSize) : null;

        // Reuse the same reduction trace the "Calculation steps" panel shows (real AST nodes,
        // not flattened text), each laid out with the same typesetting engine.
        let stepBoxes = [];
        let resultLine = '';
        if (includeSteps) {
          const sd = this.computeSteps(f);
          if (sd) {
            stepBoxes = sd.nodes.map((nd) => cLayout(ctx, nd, stepSize));
            if (sd.value != null) resultLine = '= ' + this.fmt(sd.value, f.decimals) + (f.result_unit ? ' ' + f.result_unit : '');
          }
        }

        // Width follows the content — a fixed width clipped wide expressions/traces (e.g. Heron's
        // formula's nested fractions) off the right edge of the image.
        ctx.font = '700 ' + titleSize + 'px Arial, Helvetica, sans-serif';
        let contentW = ctx.measureText(title).width;
        if (exprBox) contentW = Math.max(contentW, exprBox.w);
        stepBoxes.forEach((b, i) => { contentW = Math.max(contentW, b.w + (i > 0 ? stepSize * 0.9 : 0)); });
        if (resultLine) { ctx.font = '700 ' + stepSize + 'px Arial, Helvetica, sans-serif'; contentW = Math.max(contentW, ctx.measureText(resultLine).width); }
        const width = Math.max(280, Math.ceil(contentW) + pad * 2);

        // ---- measure total height ----
        let height = pad * 2 + titleSize * 1.3;
        if (exprBox) height += gap + exprBox.above + exprBox.below;
        if (stepBoxes.length) {
          height += gap;
          stepBoxes.forEach((b, i) => { height += (i > 0 ? arrowGap : 0) + b.above + b.below; });
          if (resultLine) height += arrowGap + stepSize * 1.3;
        }

        canvas.width = Math.ceil(width * scale);
        canvas.height = Math.ceil(height * scale);
        ctx.scale(scale, scale);
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = '#111111';

        let y = pad;
        ctx.font = '700 ' + titleSize + 'px Arial, Helvetica, sans-serif';
        ctx.fillText(title, pad, y + titleSize * 0.9, width - pad * 2);
        y += titleSize * 1.3;

        if (exprBox) {
          y += gap + exprBox.above;
          exprBox.draw(pad, y);
          y += exprBox.below;
        }

        if (stepBoxes.length) {
          y += gap;
          stepBoxes.forEach((b, i) => {
            if (i > 0) { ctx.font = stepSize + 'px Arial, Helvetica, sans-serif'; ctx.fillText('↓', pad, y + arrowGap + b.above); y += arrowGap; }
            y += b.above;
            b.draw(pad + (i > 0 ? stepSize * 0.9 : 0), y);
            y += b.below;
          });
          if (resultLine) {
            y += arrowGap + stepSize * 1.1;
            ctx.font = '700 ' + stepSize + 'px Arial, Helvetica, sans-serif';
            ctx.fillStyle = '#1a7a3c';
            ctx.fillText(resultLine, pad, y);
          }
        }

        return canvas;
      },
      async renderFormulaPng(f, includeSteps) {
        const canvas = await this.buildFormulaCanvas(f, includeSteps);
        return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
      },
      // ---- default export folder (Settings) ----
      openDefaultFolderPicker() {
        this.filePicker = {
          open: true, purpose: 'default', formula: null, path: this.exportFolder || '', parent: null,
          entries: [], selectedFile: null, loading: true, error: '',
        };
        this.fpLoad(this.exportFolder || '');
      },
      async setDefaultExportFolder(path) {
        this.exportFolder = path || '';
        try { await api('settings', { method: 'PUT', body: JSON.stringify({ export_folder: this.exportFolder }) }); } catch (e) { /* best-effort */ }
      },
      te(m) {
        if (!m) return m;
        // Localise engine errors as whole, natural sentences (the old approach translated only
        // the leading token, giving awkward word order in Japanese). Keep any leading ⚠ marker,
        // pull the offending name out of the English message, and drop it into a translated template.
        let pre = '';
        const w = m.match(/^⚠\s*/); if (w) { pre = w[0]; m = m.slice(w[0].length); }
        const pats = [
          [/^unknown variable "(.*)"$/, 'The variable “%s” is not defined'],
          [/^unknown function "(.*)"$/, 'The function “%s” does not exist'],
          [/^expected "(.*)"$/, '“%s” is missing here'],
          [/^unexpected "(.*)"$/, 'Unexpected “%s”'],
        ];
        let out = m;
        for (const p of pats) { const mm = m.match(p[0]); if (mm) { out = T(p[1]).replace('%s', mm[1]); return pre + out; } }
        const plain = { 'unexpected end': 'The expression is incomplete', 'bad number': 'Invalid number format' };
        if (plain[m]) out = T(plain[m]);
        return pre + out;
      },
      fmt(v, d) { return fmtNum(v, d); },
      // Render an expression string as real MathML; fall back to escaped plain text if it can't parse.
      mathml(expr) { try { return mathmlOf(parseAST(String(expr))); } catch (e) { return mlEscape(expr == null ? '' : String(expr)); } },
      isReversible(tp) { return isReversible(tp); },
      // Render an already-parsed AST node (used for the substitution/reduction trace).
      mathmlNode(n) { try { return mathmlOf(n); } catch (e) { return mlEscape(pr(n)); } },
      // Insert a palette token at the caret in the expression input; place the caret inside "()".
      insertToken(it) {
        const el = this.$refs.exprInput;
        const cur = this.fForm.expression || '';
        let s = cur.length, e = cur.length;
        if (el && el.selectionStart != null) { s = el.selectionStart; e = el.selectionEnd; }
        const tok = it.t;
        this.fForm.expression = cur.slice(0, s) + tok + cur.slice(e);
        this.onExpr();
        const caret = s + tok.length - (tok.endsWith('()') ? 1 : 0);
        this.$nextTick(() => { if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch (_) { /* */ } } });
      },
      /* ---- settings: theme (appearance mode) + UI language, persisted per user ---- */
      // Ported verbatim from RegiBase (js/regibase.js) — the reference app I was told to match.
      // Handles both #hex and rgb() forms of --color-main-background; the earlier rgb()-only
      // version failed on a hex Light theme and fell back to the OS setting (the "won't go light" bug).
      parseColor(s) {
        if (!s) return null;
        s = s.trim();
        let m = s.match(/^#([0-9a-f]{3})$/i);
        if (m) { const h = m[1]; return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]; }
        m = s.match(/^#([0-9a-f]{6})$/i);
        if (m) { const h = m[1]; return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; }
        m = s.match(/rgba?\(([^)]+)\)/i);
        if (m) { const p = m[1].split(',').map((x) => parseFloat(x)); return [p[0], p[1], p[2]]; }
        return null;
      },
      detectNcDark() {
        try {
          const bg = getComputedStyle(document.body).getPropertyValue('--color-main-background');
          const rgb = this.parseColor(bg);
          if (rgb) { const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255; return lum < 0.5; }
        } catch (e) { /* ignore */ }
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      },
      applyTheme() {
        const dark = this.theme === 'dark' ? true : this.theme === 'light' ? false : this.detectNcDark();
        const el = document.getElementById('formulabase-root');
        if (el) el.setAttribute('data-fbtheme', dark ? 'dark' : 'light');
      },
      previewTheme() { this.theme = this.settingsForm.theme || 'auto'; this.applyTheme(); },
      async applyLanguage(lang) {
        if (!lang || lang === 'auto') { i18nOverride = null; }
        else {
          try { const r = await api('i18n/' + encodeURIComponent(lang)); i18nOverride = (r && r.translations) ? r.translations : {}; }
          catch (e) { i18nOverride = null; }
        }
        this.locale++;
        // emoji names/keywords are language-specific too — drop them so the picker refetches
        this.emoji = { groups: [], names: {} };
      },
      async loadSettings() {
        try {
          const s = await api('settings');
          this.theme = s.theme || 'auto';
          this.language = s.language || 'auto';
          this.languages = s.languages || this.languages;
          this.exportFolder = s.export_folder || '';
          this.sideWidthPct = clampSideWidthPct(s.steps_width_pct);
          this.versionKeep = s.version_keep == null ? 10 : s.version_keep;
          this.versionWhen = s.version_when || 'manual';
          this.setAiWidth(s.ai_width);
          this.setTplHidden(s.tpl_hidden);
          this.applyTheme();
          await this.applyLanguage(this.language);
        } catch (e) { this.applyTheme(); }
      },
      openSettings() {
        this._themeBefore = this.theme;
        this._sideWidthPctBefore = this.sideWidthPct;
        this.settingsTab = 'look';
        this.settingsForm = { theme: this.theme, language: this.language, stepsWidthPct: this.sideWidthPct, versionKeep: this.versionKeep, versionWhen: this.versionWhen, aiWidthW: this.aiWidthW, aiWidthU: this.aiWidthU };
        this.sideOpen = false;
        this.modal = 'settings';
      },
      cancelSettings() {
        this.theme = this._themeBefore || 'auto';
        this.sideWidthPct = clampSideWidthPct(this._sideWidthPctBefore);
        this.applyTheme();
        this.modal = null;
      },
      previewStepsWidth() { this.sideWidthPct = clampSideWidthPct(this.settingsForm.stepsWidthPct); },
      setAiWidth(w) { const a = parseAiWidth(w); this.aiWidthW = a.w; this.aiWidthU = a.u; },
      /** The column's width for CSS: a percentage is of the window's width. */
      aiWidth() { return clampAiWidth(this.aiWidthW, this.aiWidthU).replace(/%$/, 'vw'); },
      /** The width as it is kept: "500px" or "30%". */
      aiWidthNow() { return clampAiWidth(this.aiWidthW, this.aiWidthU); },
      // ---- the edge between the work and the AI assistant (the owner, 2026-10-06) ----
      // Dragged, the column takes the width the pointer leaves it, in the unit the setting is
      // kept in (a percentage stays a percentage of the window's width), within the limits
      // Settings allows and never past the column's own 70% of the window. Let go, it is kept
      // where Settings keeps it. A double click puts back 500px; ← → move it 10px.
      aiGripDown(e) {
        if (e.button !== 0) return;
        this._aiGrip = { x: e.clientX, w: e.currentTarget.parentElement.getBoundingClientRect().width, was: this.aiWidthNow() };
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* the moves still come while the pointer is over it */ }
        document.documentElement.classList.add('fb-col-resizing');
        e.preventDefault();
      },
      aiGripMove(e) {
        if (this._aiGrip) this.aiGripPx(this._aiGrip.w + this._aiGrip.x - e.clientX);
      },
      aiGripUp() {
        const g = this._aiGrip;
        if (!g) return;
        this._aiGrip = null;
        document.documentElement.classList.remove('fb-col-resizing');
        if (this.aiWidthNow() !== g.was) this.aiGripSave();
      },
      aiGripPx(px) {
        const win = window.innerWidth || document.documentElement.clientWidth || 1000;
        px = Math.max(1, Math.min(px, win * 0.7)); // a pointer past the right edge is the narrowest, not "no width"
        this.setAiWidth(this.aiWidthU === '%' ? clampAiWidth(px / win * 100, '%') : clampAiWidth(Math.round(px), 'px'));
      },
      aiGripKey(e) {
        const d = { ArrowLeft: 10, ArrowRight: -10 }[e.key];
        if (!d) return;
        e.preventDefault();
        this.aiGripPx(e.currentTarget.parentElement.getBoundingClientRect().width + d);
        clearTimeout(this._aiGripT);
        this._aiGripT = setTimeout(() => this.aiGripSave(), 400);
      },
      aiGripReset() { this.setAiWidth('500px'); this.aiGripSave(); },
      async aiGripSave() {
        clearTimeout(this._aiGripT);
        const w = this.aiWidthNow();
        if (this.settingsForm) { this.settingsForm.aiWidthW = this.aiWidthW; this.settingsForm.aiWidthU = this.aiWidthU; }
        try { await api('settings', { method: 'PUT', body: JSON.stringify({ ai_width: w }) }); } catch (e) { /* kept on this page at least */ }
      },
      // ---- the right button (the owner, 2026-10-04) ----
      // The browser's own menu is kept off everywhere in the app. In its place a menu of the
      // app's own offers what the screen already offers for the thing under the pointer: a
      // formula card, a collection in the sidebar, or a text field (whose cut, copy and paste
      // would otherwise be lost with the browser's menu). Nothing that is not already a button.
      onContextMenu(e) {
        const tg = e.target;
        if (!tg || tg.nodeType !== 1) return;
        e.preventDefault();
        if (tg.closest('.fb-ctxmenu')) return;
        this.closeCtx();
        const ctx = { kind: '', formula: null, coll: null, hasSel: true, canCut: true, canPaste: false };
        ctxField = null;
        const field = tg.closest('input, textarea');
        const textual = field && (field.tagName === 'TEXTAREA' || /^(text|search|url|email|tel|password|number|)$/.test(field.type || ''));
        if (textual) {
          if (field.disabled) return;
          ctx.kind = 'field';
          ctxField = field;
          let hasSel = true;
          // A number input keeps its selection to itself; its items stay enabled.
          try { hasSel = field.selectionStart !== field.selectionEnd; } catch (err) { hasSel = true; }
          ctx.hasSel = hasSel;
          ctx.canCut = hasSel && !field.readOnly;
          ctx.canPaste = !field.readOnly && !!(navigator.clipboard && navigator.clipboard.readText);
        } else {
          const card = tg.closest('.fb-card[data-fid]');
          const item = tg.closest('.coll-item[data-cid]');
          if (card) {
            ctx.kind = 'formula';
            ctx.formula = this.formulas.find((f) => String(f.id) === card.getAttribute('data-fid')) || null;
            if (!ctx.formula) return;
            this.activeId = ctx.formula.id;
          } else if (item) {
            ctx.kind = 'coll';
            ctx.coll = this.collections.find((c) => String(c.id) === item.getAttribute('data-cid')) || null;
            if (!ctx.coll) return;
          } else {
            // A dialog or the assistant: nothing of the app's to offer there; only no browser menu.
            if (tg.closest('.modal-mask, .fb-ai, .fb-aibar')) return;
            ctx.kind = 'empty';
          }
        }
        Object.assign(this.ctx, ctx);
        this.placeCtx(e.clientX, e.clientY);
      },
      /** Put the menu where the pointer is and keep it on the screen (measured once it is drawn). */
      placeCtx(x, y) {
        this.ctx.x = Math.max(6, Math.min(x, window.innerWidth - 250));
        this.ctx.y = Math.max(6, Math.min(y, window.innerHeight - 160));
        this.ctx.open = true;
        this.$nextTick(() => {
          const el = document.querySelector('#formulabase-root .fb-ctxmenu');
          if (!el) return;
          const r = el.getBoundingClientRect();
          if (r.right > window.innerWidth - 6) this.ctx.x = Math.max(6, window.innerWidth - r.width - 6);
          if (r.bottom > window.innerHeight - 6) this.ctx.y = Math.max(6, window.innerHeight - r.height - 6);
        });
      },
      closeCtx() { if (this.ctx.open) this.ctx.open = false; },
      // On a phone the steps and the history stand right under the open card, so they move when
      // another card is opened: the card just touched is kept where it is under the finger.
      holdCard(id) {
        const box = this.$el && this.$el.querySelector && this.$el.querySelector('.content');
        const card = box && id != null && box.querySelector('.fb-card[data-fid="' + id + '"]');
        if (!card || getComputedStyle(card.parentElement).display !== 'contents') return; // only where they do stand between the cards
        const y = card.getBoundingClientRect().top;
        this.$nextTick(() => { const d = card.getBoundingClientRect().top - y; if (d && card.isConnected) box.scrollTop += d; });
      },
      // The same rights the collection's own buttons go by (canSettings / isOwner), for a
      // collection that is not the open one.
      ctxCollCanSettings(c) { return ['owner', 'delete'].includes((c && c.perm) || 'owner'); },
      ctxCollIsOwner(c) { return c ? c.is_owner !== false : false; },
      /** One item of the menu: the very methods the buttons on the screen call. */
      async ctxDo(what) {
        const f = this.ctx.formula, c = this.ctx.coll, field = ctxField;
        this.closeCtx();
        switch (what) {
          case 'edit': if (f) this.openFormulaModal(f); break;
          case 'copy-expr': if (f) this.copyExpr(f); break;
          case 'output': if (f) this.openExportDialog(f); break;
          case 'versions': if (f) await this.openVersions(f.id); break;
          case 'delete': if (f) await this.removeFormula(f); break;
          case 'coll-open': if (c) await this.selectCollection(c.id); break;
          case 'coll-settings': if (c) this.openCollectionModal(c); break;
          case 'coll-share': if (c) { this.openCollectionModal(c); this.shareExpanded = true; } break;
          case 'coll-delete': if (c) await this.removeCollection(c); break;
          case 'cut': case 'copy': this.fieldClip(field, what); break;
          case 'paste': await this.fieldPaste(field); break;
          case 'selectall': if (field) { field.focus(); try { field.select(); } catch (e) { document.execCommand('selectAll'); } } break;
          case 'new-formula': this.openFormulaModal(); break;
          case 'templates': await this.openTemplates(); break;
          case 'new-coll': this.openCollectionModal(); break;
          default: break;
        }
      },
      /** Cut or copy from a text field as the keyboard would; the field still has its selection. */
      fieldClip(field, kind) {
        if (!field) return;
        field.focus();
        let ok = false;
        try { ok = document.execCommand(kind); } catch (e) { ok = false; }
        if (!ok) this.notify(T('The browser only allows this from the keyboard: {keys}', { keys: kind === 'cut' ? 'Ctrl+X' : 'Ctrl+C' }), 'error');
      },
      /**
       * Paste at the caret. Reading the clipboard needs the browser's leave, which it gives
       * only to a page the reader is using; when it says no, say which keys do work.
       */
      async fieldPaste(field) {
        if (!field) return;
        let text = '';
        try { text = await navigator.clipboard.readText(); }
        catch (e) { this.notify(T('The browser would not hand over the clipboard. Use {keys} instead.', { keys: 'Ctrl+V' }), 'error'); return; }
        if (!text) return;
        field.focus();
        let ok = false;
        // insertText replaces the selection and fires the input event the way typing does, so
        // v-model sees it. Where it is refused (Firefox), the text is put in by hand and told.
        try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
        if (!ok) {
          try { field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end'); }
          catch (e) { field.value = text; }
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }
      },
      // ---- the AI assistant (through AI-Hub; the owner, 2026-10-04) ----
      // It answers in words only: it reads what the browser sends with each question
      // (the open collection, the selected formula with its values) and changes nothing.
      async aiLoad() {
        try {
          const st = await api('ai/status');
          Object.assign(this.ai, { show: !!st.show, ready: !!st.ready, reason: st.reason || '', model: st.model || '',
            read: Array.isArray(st.read) ? st.read : [], search: !!st.search, imagesOk: !!st.images });
        } catch (e) { this.ai.show = false; }
        if (this.ai.show) await this.aiRestore();
      },
      // ---- the conversation lasts while this tab is open and the person stays logged in
      // (the owner, 2026-10-06). Each collection has its own, as before; its token is kept in
      // this tab's sessionStorage, so a reload goes on with it and a new tab starts afresh.
      // AI-Hub keeps what was said, for the login it was said in, so after logging out and in
      // again it starts afresh too.
      aiConvKey() { return AI_CONV_KEY + ':' + (this.currentId == null ? '' : this.currentId); },
      aiConvToken(make) {
        let id = this.ai.conv;
        if (!id) { try { id = sessionStorage.getItem(this.aiConvKey()) || ''; } catch (e) { id = ''; } }
        if (!id && make) {
          const bytes = new Uint8Array(16);
          (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(bytes) : bytes.forEach((b, i) => { bytes[i] = Math.floor(Math.random() * 256); });
          id = 'fb' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
          try { sessionStorage.setItem(this.aiConvKey(), id); } catch (e) { /* kept for this page only */ }
        }
        this.ai.conv = id;
        return id;
      },
      /** Another collection (or the first one opened): its own conversation, if this tab has one. */
      aiSwitch() {
        this.ai.ask += 1;
        Object.assign(this.ai, { msgs: [], busy: false, busyText: '', error: '', conv: '', saved: null, saving: '', note: '' });
        if (this.ai.show) this.aiRestore();
      },
      /** What AI-Hub still keeps of this collection's conversation in this tab, back on the screen. */
      async aiRestore() {
        const id = this.aiConvToken(false);
        if (!id || this.ai.msgs.length) return;
        try {
          const r = await hub('?app=formulabase&conversation=' + encodeURIComponent(id));
          const turns = Array.isArray(r && r.turns) ? r.turns : [];
          if (!this.ai.msgs.length && this.ai.conv === id) {
            this.ai.msgs = turns.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
              .map((m) => ({ role: m.role, text: m.text }));
            this.aiScroll();
          }
        } catch (e) { /* nothing to show: a new conversation */ }
      },
      /**
       * Save the conversation to Files as Markdown (AI-Hub/FormulaBase/…), or have the AI sum
       * it up once and save the summary. AI-Hub does both, from what it keeps.
       */
      async aiSave(summary) {
        const id = this.aiConvToken(false);
        if (!id || !this.ai.msgs.length || this.ai.busy || this.ai.saving) return;
        this.ai.error = '';
        this.ai.saved = null;
        this.ai.saving = summary ? 'summary' : 'plain';
        this.aiScroll();
        try {
          let file = null;
          if (!summary) {
            file = await hub('/save', { app: 'formulabase', conversation: id });
          } else {
            const r = await hub('/summary', { app: 'formulabase', conversation: id });
            if (!r || !r.id) throw new Error((r && r.error) || 'not-ready');
            const until = Date.now() + 10 * 60 * 1000;
            while (Date.now() < until && !file) {
              await new Promise((res) => setTimeout(res, 1500));
              const x = await hub('/result/' + encodeURIComponent(r.id));
              if (x.state === 'running') continue;
              if (x.state === 'done' && x.file) { file = x.file; break; }
              throw new Error(x.error || x.state);
            }
            if (!file) throw new Error('timeout');
          }
          if (!file || !file.path) throw new Error('not-saved');
          this.ai.saved = { path: file.path, url: file.url || '' };
        } catch (e) {
          const m = String((e && e.message) || e || '');
          this.ai.error = m === 'empty' || m === 'HTTP 404' ? this.t('There is nothing kept of this conversation to save.')
            : (summary && ['busy', 'not-ready', 'timeout'].indexOf(m) >= 0 ? this.aiError(e) : this.t('The conversation could not be saved.'));
        } finally {
          this.ai.saving = '';
          this.aiScroll();
        }
      },
      aiNotReady() {
        return {
          'no-key': this.t('AI-Hub has no API key yet.'),
          'no-cli': this.t('AI-Hub\'s command line tool is not set up.'),
          'no-model': this.t('AI-Hub has no model chosen yet.'),
          'no-store': this.t('AI-Hub cannot keep an answer on this server.'),
        }[this.ai.reason] || this.t('The assistant is not ready.');
      },
      aiToggle() {
        this.ai.open = !this.ai.open;
        if (this.ai.open) {
          this.$nextTick(() => { const ta = this.$el && this.$el.querySelector('.fb-ai textarea'); if (ta) ta.focus(); this.aiScroll(); });
        }
      },
      /** A new conversation. An answer still on its way to the old one is dropped. */
      aiClear() {
        this.ai.ask += 1;
        const old = this.aiConvToken(false);
        if (old) hub('/forget', { app: 'formulabase', conversation: old }).catch(() => {});
        try { sessionStorage.removeItem(this.aiConvKey()); } catch (e) { /* nothing kept */ }
        Object.assign(this.ai, { msgs: [], busy: false, busyText: '', error: '', conv: '', saved: null, note: '' });
      },
      aiKey(e) {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !this.ai.composing && e.keyCode !== 229) {
          e.preventDefault();
          this.aiSend();
        }
      },
      aiScroll() { this.$nextTick(() => { const box = this.$refs.aiMsgs; if (box) box.scrollTop = box.scrollHeight; }); },
      // ---- copying a message, and images with a question (the owner, 2026-10-06) ----
      /**
       * Copy one message as it stands on the screen: the person's own words, or the answer's
       * plain text (Markdown marks and all). The clipboard API where the browser offers it,
       * otherwise a hidden text box and the copy command.
       */
      async aiCopy(m) {
        const text = String((m && m.text) || '');
        let ok = false;
        try {
          if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
        } catch (e) { ok = false; }
        if (!ok) {
          const prev = document.activeElement;
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
          document.body.appendChild(ta);
          ta.select();
          try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
          document.body.removeChild(ta);
          if (prev && prev.focus) { try { prev.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
        }
        if (!ok) { return; }
        m.copied = (m.copied || 0) + 1;
        const mark = m.copied;
        setTimeout(() => { if (m.copied === mark) { m.copied = 0; } }, 1500);
      },
      /** A pasted image goes with the question; pasted words are pasted as ever (text from Word or Excel brings a picture of itself too). */
      aiPaste(e) {
        const cd = e.clipboardData;
        const files = Array.from((cd && cd.files) || []);
        if (!files.length) { return; }
        let text = '';
        try { text = cd.getData('text/plain') || ''; } catch (err) { text = ''; }
        if (text.trim()) { return; }
        e.preventDefault();
        this.aiAddFiles(files);
      },
      aiHasFiles(e) {
        const types = e.dataTransfer && e.dataTransfer.types;
        return !!types && Array.from(types).includes('Files');
      },
      aiDragOver(e) {
        if (!this.aiHasFiles(e)) { return; }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        this.ai.drop = true;
      },
      aiDragLeave(e) {
        if (!e.currentTarget || !e.currentTarget.contains(e.relatedTarget)) { this.ai.drop = false; }
      },
      aiDrop(e) {
        this.ai.drop = false;
        if (!this.aiHasFiles(e)) { return; }
        e.preventDefault();
        this.aiAddFiles(Array.from(e.dataTransfer.files || []));
      },
      /**
       * Photos chosen with the button. The box is emptied, so that the same photo can be chosen
       * again after × has taken it off. A phone takes a moment to make large photos smaller: until
       * then nothing is sent, or the question would go without them.
       */
      async aiPicked(e) {
        const files = Array.from(e.target.files || []);
        e.target.value = '';
        if (!files.length) { return; }
        this.ai.adding = true;
        try { await this.aiAddFiles(files); } finally { this.ai.adding = false; }
      },
      /**
       * Add images to the question: PNG, JPEG, GIF or WebP, up to 4, at most 5 MB each. A photo
       * longer than 2000px is made smaller here first; anything refused says why under the
       * thumbnails. AI-Hub checks all of it again on the server.
       */
      async aiAddFiles(files) {
        const MAX_N = 4;
        const MAX_BYTES = 5 * 1024 * 1024;
        const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
        this.ai.attNote = '';
        if (!this.ai.ready) { return; }
        if (!this.ai.imagesOk) { this.ai.attNote = this.t('This AI connection cannot send images.'); return; }
        for (const f of files) {
          if (!TYPES.includes(f.type)) { this.ai.attNote = this.t('Only PNG, JPEG, GIF and WebP images can be sent.'); continue; }
          if (this.ai.images.length >= MAX_N) { this.ai.attNote = this.t('Up to 4 images can be sent at once.'); break; }
          let img = null;
          try { img = await this.aiPrepImage(f, MAX_BYTES); } catch (e) { this.ai.attNote = this.t('The image could not be read.'); continue; }
          if (!img) { this.ai.attNote = this.t('An image can be at most 5 MB.'); continue; }
          if (this.ai.images.length >= MAX_N) { this.ai.attNote = this.t('Up to 4 images can be sent at once.'); break; }
          this.ai.images.push(img);
        }
        this.aiScroll();
      },
      /** One image, ready to send: made smaller if its long side is over 2000px; null when it is still over the size limit. */
      async aiPrepImage(file, maxBytes) {
        const LONG = 2000;
        let blob = file;
        const src = URL.createObjectURL(file);
        try {
          const im = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = src; });
          const w = im.naturalWidth; const h = im.naturalHeight;
          if (!w || !h) { throw new Error('unreadable'); }
          if (Math.max(w, h) > LONG) {
            const k = LONG / Math.max(w, h);
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
            const g = c.getContext('2d');
            const encode = (type) => new Promise((resolve) => c.toBlob(resolve, type, 0.9));
            g.drawImage(im, 0, 0, c.width, c.height);
            blob = await encode(file.type === 'image/jpeg' || file.type === 'image/webp' ? file.type : 'image/png');
            if (blob && blob.size > maxBytes && blob.type !== 'image/jpeg') {
              // A photo kept as PNG can still be too large: as JPEG, on white (JPEG has no transparency).
              g.globalCompositeOperation = 'destination-over';
              g.fillStyle = '#fff';
              g.fillRect(0, 0, c.width, c.height);
              blob = await encode('image/jpeg');
            }
            if (!blob) { throw new Error('unreadable'); }
          }
        } finally { URL.revokeObjectURL(src); }
        if (blob.size > maxBytes) { return null; }
        const url = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = reject; r.readAsDataURL(blob); });
        const comma = url.indexOf(',');
        return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), name: file.name || '', type: blob.type || file.type, size: blob.size, url, data: url.slice(comma + 1) };
      },
      aiUnattach(k) {
        this.ai.images.splice(k, 1);
        this.ai.attNote = '';
      },
      /** What the model is shown: the open collection's formulas, and the selected one with its values and result. */
      aiContext() {
        const out = { collection: this.current ? this.current.name : '', formulas: [], selected: null };
        const vars = (f) => (f.variables || []).map((v) => ({ key: v.key, label: v.label || '', unit: v.unit || '', default: v.default == null ? '' : String(v.default), type: v.type || '' }));
        for (const f of this.formulas.slice(0, 60)) {
          out.formulas.push({ name: f.name, expression: f.expression, variables: vars(f), result_unit: f.result_unit || '', description: (f.description || '').slice(0, 300) });
        }
        const f = this.activeFormula;
        if (f) {
          const values = {}; const src = this.inputs[f.id] || {};
          for (const v of f.variables || []) { const raw = src[v.key]; values[v.key] = (raw === '' || raw == null) ? this.ph(v) : String(raw); }
          const r = this.result(f);
          out.selected = { name: f.name, expression: f.expression, variables: vars(f), result_unit: f.result_unit || '', values,
            result: r.ok ? r.text + (f.result_unit ? ' ' + f.result_unit : '') : '' };
        }
        return out;
      },
      // a tool's name in the page's language (AI-Hub sends the name it was registered with)
      aiToolLabel(a) {
        const names = { list_collections: 'Look at the collections', find_formulas: 'Find formulas', calculate: 'Work out a formula',
          search_templates: 'Search the templates', add_templates: 'Add templates', create_formulas: 'Add formulas', update_formulas: 'Change formulas',
          delete_formulas: 'Delete formulas', create_collection: 'Make a collection', update_collection: 'Change a collection',
          delete_collection: 'Delete a collection', restore_deleted: 'Bring back what was deleted' };
        return names[a.tool] ? this.t(names[a.tool]) : (a.label || a.tool);
      },
      aiError(e) {
        const m = String((e && e.message) || e || '');
        if (m === 'busy') return this.t('Too many questions at once. Wait a moment and ask again.');
        if (m === 'not-ready') return this.aiNotReady();
        if (m === 'not-allowed' || m === 'user-not-allowed') return this.t('The administrator has not allowed the assistant for you.');
        if (m === 'app-not-allowed') return this.t('AI-Hub does not allow FormulaBase to ask.');
        if (m === 'timeout') return this.t('No answer came back in time.');
        if (m === 'no-images') return this.t('This AI connection cannot send images.');
        if (m === 'too-many-images') return this.t('Up to 4 images can be sent at once.');
        if (m === 'image-too-large') return this.t('An image can be at most 5 MB.');
        if (m === 'image-type') return this.t('Only PNG, JPEG, GIF and WebP images can be sent.');
        return this.t('The assistant could not answer: {e}', { e: m });
      },
      async aiSend() {
        const text = this.ai.input.trim();
        const images = this.ai.images.slice();
        if ((!text && !images.length) || this.ai.busy || this.ai.adding || !this.ai.ready) return;
        this.ai.input = '';
        this.ai.error = '';
        this.ai.images = [];
        this.ai.attNote = '';
        this.ai.saved = null;
        this.ai.note = '';
        this.ai.msgs.push({ role: 'user', text, images: images.map((im) => ({ url: im.url, name: im.name })) });
        this.aiScroll();
        await this.aiRound(text, images);
      },
      /** One question and its answer: ask, then poll for the result every 1.5 s, up to 10 minutes. */
      async aiRound(message, images = []) {
        const ticket = this.ai.ask;
        // A turn that had images says how many; the images themselves go with their own question only.
        const history = this.ai.msgs.slice(0, -1).map((m) => (m.images && m.images.length ? { role: m.role, text: m.text, images: m.images.length } : { role: m.role, text: m.text }));
        this.ai.busy = true;
        this.aiScroll();
        let answer = null;
        let fresh = false;
        let changed = false;
        let actions = [];
        try {
          const r = await api('ai/ask', { method: 'POST', body: JSON.stringify({ history, message, context: this.aiContext(), conversation: this.aiConvToken(true),
            images: images.map((im) => ({ type: im.type, data: im.data })) }) });
          if (!r || !r.id) throw new Error((r && r.error) || 'not-ready');
          const until = Date.now() + 10 * 60 * 1000;
          while (Date.now() < until) {
            await new Promise((res) => setTimeout(res, 1500));
            if (ticket !== this.ai.ask) return;
            const x = await api('ai/result/' + encodeURIComponent(r.id));
            if (x.state === 'running') continue;
            if (x.state === 'done') { answer = String(x.text || ''); fresh = !!x.fresh; changed = (x.tools || []).some((n) => AI_WRITE_TOOLS.includes(n)); actions = Array.isArray(x.actions) ? x.actions : []; break; }
            throw new Error(x.error || x.state);
          }
          if (answer === null) throw new Error('timeout');
        } catch (e) {
          if (ticket === this.ai.ask) { this.ai.busy = false; this.ai.error = this.aiError(e); this.aiScroll(); }
          return;
        }
        if (ticket !== this.ai.ask) return;
        // AI-Hub no longer kept the conversation (a new login, or twelve hours unused): what the
        // screen still showed before this question is gone from the AI too, so it goes from here.
        if (fresh && this.ai.msgs.length > 1) {
          this.ai.msgs = this.ai.msgs.slice(-1);
          this.ai.note = this.t('The earlier conversation had ended, so this one starts afresh.');
        }
        // what the tools actually did, from AI-Hub's record of the calls (not the model's words)
        this.ai.msgs.push({ role: 'assistant', text: answer.trim(), actions: actions.filter((a) => a && a.kind !== 'read') });
        this.ai.busy = false;
        this.aiScroll();
        // the assistant changed something: show it (2026-11-07)
        if (changed) {
          try {
            this.collections = await api('collections');
            if (this.currentId != null && !this.collections.some((c) => c.id === this.currentId)) {
              this.currentId = this.collections.length ? this.collections[0].id : null;
            }
            await this.loadFormulas();
          } catch (e) { /* the page shows it on the next load */ }
        }
      },
      async saveSettings() {
        try {
          const s = await api('settings', {
            method: 'PUT',
            body: JSON.stringify({
              theme: this.settingsForm.theme,
              language: this.settingsForm.language,
              steps_width_pct: this.settingsForm.stepsWidthPct,
              version_keep: this.settingsForm.versionKeep,
              version_when: this.settingsForm.versionWhen,
              ai_width: clampAiWidth(this.settingsForm.aiWidthW, this.settingsForm.aiWidthU),
            }),
          });
          this.theme = s.theme || 'auto';
          this.language = s.language || 'auto';
          this.languages = s.languages || this.languages;
          this.sideWidthPct = clampSideWidthPct(s.steps_width_pct);
          this.versionKeep = s.version_keep == null ? 10 : s.version_keep;
          this.versionWhen = s.version_when || 'manual';
          this.setAiWidth(s.ai_width);
          this.applyTheme();
          await this.applyLanguage(this.language);
          this.modal = null;
          this.notify(T('Settings saved'), 'success');
        } catch (e) { this.notify(T('Could not save.'), 'error'); }
      },
      ph(v) { return (v.default !== '' && v.default != null) ? String(v.default) : '0'; },
      scopeFor(f) {
        const scope = {}; const src = this.inputs[f.id] || {};
        // solving, and no answer (yet): the default would be taken for the empty box and shown as if it were one
        const key = this.solveFor[f.id];
        if (key && (this.solveWait[f.id] || src[key] === '' || src[key] == null)) return null;
        for (const v of f.variables) {
          const val = inputValue(v, src[v.key]);
          if (val == null) return null;
          scope[v.key] = val;
        }
        return scope;
      },
      vkind(v) { return vkind(v); },
      kindHint(v) {
        const k = vkind(v);
        return k === 'list' ? T('A list of numbers separated by commas, e.g. 1, 2, 3')
          : k === 'matrix' ? T('Rows separated by semicolons, e.g. 1, 2; 3, 4')
            : T('A complex number, e.g. 3+4i');
      },
      result(f) {
        const scope = this.scopeFor(f);
        if (!scope) return { ok: false, err: false, text: '—' };
        try {
          ML._takeDiverged(); ML._takeImprecise();
          const val = evalTop(parseAST(f.expression), scope);
          const diverged = ML._takeDiverged(), imprecise = ML._takeImprecise();
          if (!valueOk(val)) return { ok: false, err: true, text: diverged ? '⚠ ' + T('The integral does not converge.') : imprecise ? '⚠ ' + T('The integral could not be calculated accurately enough. It may not converge.') : ((val === Infinity || val === -Infinity) ? '∞' : '—') };
          return { ok: true, err: false, text: fmtAny(val, f.decimals, fmtNum), value: val };
        } catch (e) { return { ok: false, err: true, text: '⚠ ' + (e.budget ? T('The calculation is too large to finish.') : (e.message || 'error')) }; }
      },
      /* reverse calculation: pick a variable, enter the target result, solve for it numerically */
      isSolving(f, key) { return this.solveFor[f.id] === key; },
      setVar(f, key, val) {
        const inputs = this.inputs[f.id] || (this.inputs[f.id] = {});
        inputs[key] = val;
        if (this.solveFor[f.id] && this.solveFor[f.id] !== key) this.solveSoon(f);
      },
      setTarget(f, val) { this.solveTarget[f.id] = val; this.solveSoon(f); },
      // once the typing pauses: solving after every character held the page up
      solveSoon(f) {
        const timers = this._solveT || (this._solveT = {});
        clearTimeout(timers[f.id]);
        this.solveErr[f.id] = false;
        this.solveWait[f.id] = true;
        this.stopSolve(f);
        timers[f.id] = setTimeout(() => { const now = this.formulas.find((x) => x.id === f.id); if (now) this.applySolve(now); }, 300);
      },
      // whatever search is under way, its answer is no longer wanted
      stopSolve(f) { const runs = this._solveRun || (this._solveRun = {}); runs[f.id] = (runs[f.id] || 0) + 1; },
      // no longer solving: a box left empty by a failed search gets its value back
      endSolve(f) {
        const key = this.solveFor[f.id]; if (!key) return;
        const inputs = this.inputs[f.id];
        if (inputs && (inputs[key] === '' || inputs[key] == null)) inputs[key] = this.solveNow[f.id];
        clearTimeout((this._solveT || {})[f.id]);
        this.stopSolve(f);
        this.solveFor[f.id] = null; this.solveErr[f.id] = false; this.solveWait[f.id] = false;
      },
      toggleSolve(f, key) {
        const was = this.solveFor[f.id];
        this.endSolve(f);
        if (was === key) return;
        if (!this.solveTarget[f.id]) {
          const r = this.result(f);
          this.solveTarget[f.id] = r.ok ? String(r.value) : '';
        }
        const held = (this.inputs[f.id] || {})[key];
        this.solveNow[f.id] = held == null ? '' : held;
        this.solveFor[f.id] = key;
        this.applySolve(f);
      },
      async applySolve(f) {
        const runs = this._solveRun || (this._solveRun = {});
        const run = (runs[f.id] = (runs[f.id] || 0) + 1);
        this.solveWait[f.id] = false;
        const key = this.solveFor[f.id];
        if (!key) return;
        const inputs = this.inputs[f.id] || (this.inputs[f.id] = {});
        const raw = this.solveTarget[f.id];
        const target = Number(raw);
        this.solveErr[f.id] = false;
        if (raw === '' || raw == null || isNaN(target)) { inputs[key] = ''; return; }
        const scope = {}; let now = null;
        for (const v of f.variables) {
          if (v.key === key) { now = inputValue(v, this.solveNow[f.id]); continue; }
          const val = inputValue(v, inputs[v.key]);
          if (val == null) { inputs[key] = ''; return; }
          scope[v.key] = val;
        }
        let x = null;
        this.solveWait[f.id] = 'busy';
        try { x = await solveInSlices(f.expression, scope, key, target, now, () => runs[f.id] === run); } catch (e) { x = null; }
        const box = this.inputs[f.id]; // the list may have been read again meanwhile
        if (runs[f.id] !== run || !box) return;
        this.solveWait[f.id] = false;
        if (x == null || !isFinite(x)) { box[key] = ''; this.solveErr[f.id] = solveVar.late ? 'late' : true; return; }
        box[key] = String(x);
      },
      async loadCollections() {
        try {
          this.collections = await api('collections');
          if (this.collections.length && this.currentId == null) await this.selectCollection(this.collections[0].id);
        } catch (e) { /* ignore */ }
        this.loading = false;
      },
      async selectCollection(id) { this.sideOpen = false; this.currentId = id; await this.loadFormulas(); },
      async loadFormulas() {
        if (this.currentId == null) { this.formulas = []; this.loadedId = null; return; }
        // A newer request (or a switch to another collection) wins: an answer that
        // arrives late is thrown away, or the heading showed one collection and the
        // cards another (REVIEW C9).
        const want = this.currentId;
        const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
        const list = await api('collections/' + want + '/formulas');
        if (seq !== this.loadSeq || want !== this.currentId) return;
        // The same collection read again -- after one formula was saved, added,
        // deleted or put back -- keeps what was typed into the others. Everything
        // used to go back to the defaults, and the numbers typed were gone for good
        // (REVIEW C8). Only a switch to another collection starts afresh.
        const same = this.loadedId === want;
        const old = same ? (this.inputs || {}) : {};
        this.formulas = list;
        const inputs = {};
        for (const f of this.formulas) {
          inputs[f.id] = {};
          const had = old[f.id];
          for (const v of (f.variables || [])) {
            inputs[f.id][v.key] = (had && Object.prototype.hasOwnProperty.call(had, v.key))
              ? had[v.key]
              : ((v.default !== '' && v.default != null) ? v.default : '');
          }
        }
        this.inputs = inputs;
        const alive = new Set(this.formulas.map((f) => String(f.id)));
        const keep = (m) => { const out = {}; if (same) { for (const k of Object.keys(m || {})) if (alive.has(String(k))) out[k] = m[k]; } return out; };
        this.history = keep(this.history);
        this.solveFor = keep(this.solveFor);
        this.solveTarget = keep(this.solveTarget);
        this.solveErr = keep(this.solveErr);
        this.solveNow = keep(this.solveNow);
        this.solveWait = keep(this.solveWait);
        if (!same || !this.formulas.some((f) => f.id === this.activeId)) {
          this.activeId = this.formulas.length ? this.formulas[0].id : null;
        }
        this.loadedId = want;
        if (this.activeId != null) this.loadHistory(this.activeId);
      },
      /* history (persisted server-side, per user, per formula) */
      fmtTime(iso) { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString(); },
      async loadHistory(fid) {
        if (fid == null) return;
        try { this.history[fid] = await api('formulas/' + fid + '/history'); } catch (e) { this.history[fid] = []; }
      },
      async record(f) {
        const r = this.result(f); if (!r.ok) return;
        const src = this.inputs[f.id] || {};
        const snap = {}; const parts = [];
        for (const v of f.variables) { const val = (src[v.key] === '' || src[v.key] == null) ? v.default : src[v.key]; snap[v.key] = val; parts.push((v.label || v.key) + '=' + val + (v.unit ? v.unit : '')); }
        const body = JSON.stringify({ inputs: snap, label: parts.join(', '), result: r.text, unit: f.result_unit || '' });
        try {
          const entry = await api('formulas/' + f.id + '/history', { method: 'POST', body });
          const list = this.history[f.id] || (this.history[f.id] = []);
          list.unshift(entry);
          if (list.length > 50) list.length = 50;
          this.notify(T('Recorded'), 'success');
        } catch (e) { this.notify(T('Could not record the calculation.'), 'error'); }
      },
      restore(f, h) { this.endSolve(f); const dst = this.inputs[f.id] || (this.inputs[f.id] = {}); for (const k in h.inputs) dst[k] = h.inputs[k]; this.activeId = f.id; },
      async deleteHistory(f, i) {
        const list = this.history[f.id] || []; const entry = list[i]; if (!entry) return;
        try { await api('history/' + entry.id, { method: 'DELETE' }); list.splice(i, 1); } catch (e) { this.notify(T('Could not delete.'), 'error'); }
      },
      async clearHistory(f) {
        try { await api('formulas/' + f.id + '/history', { method: 'DELETE' }); this.history[f.id] = []; } catch (e) { this.notify(T('Could not clear history.'), 'error'); }
      },
      /* icon (emoji) picker — the Unicode set is ~150 KB, so it is loaded on first use only */
      async loadEmoji() {
        if (this.emoji.groups.length || this.emojiLoading) return;
        this.emojiLoading = true;
        try {
          const r = await api('emoji/' + encodeURIComponent(this.language || 'auto'));
          this.emoji = { groups: r.groups || [], names: r.names || {} };
        } catch (e) { /* the calculation tab still works without it */ }
        this.emojiLoading = false;
      },
      openIconPicker() {
        this.iconPickerOpen = !this.iconPickerOpen;
        if (!this.iconPickerOpen) return;
        this.emojiQuery = '';
        this.loadEmoji();
      },
      // CLDR short name for the tooltip; the stored value is "name|keyword keyword".
      emojiName(em) {
        const n = this.emoji.names[em];
        return n ? n.split('|')[0] : em;
      },
      /* collections */
      openCollectionModal(c) {
        this.collForm = c ? { id: c.id, name: c.name, icon: c.icon, color: c.color, description: c.description || '' } : { id: null, name: '', icon: '🧮', color: '#2563eb', description: '' };
        this.iconPickerOpen = false;
        this.sharePanel = { shares: [], q: '', results: [], searching: false, recipient: null, recipientName: '', perm: 'view', err: '', busy: false };
        this.permOpen = false;
        this.shareExpanded = false;
        this.sideOpen = false;
        this.modal = 'collection';
        if (c && this.isOwner) this.loadShares();
      },
      exportCollectionOds() {
        if (!this.collForm.id) return;
        window.location.href = BASE + 'api/collections/' + this.collForm.id + '/export?format=ods';
      },
      // ---- internal sharing (owner side) ----
      shareBadge(c) { if (!c) return ''; if (c.shared_by_me) return '🔗'; if (c.shared_with_me) return '👥'; return ''; },
      shareBadgeTitle(c) { if (!c) return ''; if (c.shared_by_me) return T('Shared by you'); if (c.shared_with_me) return T('Shared with you'); return ''; },
      async loadShares() {
        if (!this.collForm.id) return;
        try { const r = await api('collections/' + this.collForm.id + '/shares'); this.sharePanel.shares = r.shares || []; }
        catch (e) { /* not owner or none */ }
      },
      async searchShareUsers() {
        const q = this.sharePanel.q.trim();
        if (!q) { this.sharePanel.results = []; return; }
        this.sharePanel.searching = true;
        try {
          const r = await api('users/search?q=' + encodeURIComponent(q));
          const already = new Set(this.sharePanel.shares.map((s) => s.recipient_uid));
          this.sharePanel.results = (r.users || []).filter((u) => !already.has(u.uid));
        } catch (e) { this.sharePanel.results = []; }
        finally { this.sharePanel.searching = false; }
      },
      pickShareUser(u) { this.sharePanel.recipient = u.uid; this.sharePanel.recipientName = u.name; this.sharePanel.results = []; this.sharePanel.q = ''; },
      clearShareRecipient() { this.sharePanel.recipient = null; this.sharePanel.recipientName = ''; },
      async addShare() {
        const sp = this.sharePanel;
        sp.err = '';
        if (!sp.recipient || !this.collForm.id) return;
        sp.busy = true;
        try {
          const body = { recipient: sp.recipient, perm: sp.perm };
          const s = await api('collections/' + this.collForm.id + '/shares', { method: 'POST', body: JSON.stringify(body) });
          this.sharePanel.shares.push(s);
          this.clearShareRecipient();
          sp.perm = 'view';
          await this.loadCollections();
          this.notify(T('Shared'), 'success');
        } catch (e) { sp.err = e.message || String(e); }
        finally { sp.busy = false; }
      },
      async changeSharePerm(s, perm) {
        try { const r = await api('collections/' + this.collForm.id + '/shares/' + encodeURIComponent(s.recipient_uid), { method: 'PATCH', body: JSON.stringify({ perm }) }); s.perm = r.perm; }
        catch (e) { this.notify(e.message || String(e), 'error'); }
      },
      async removeShare(s) {
        if (!confirm(T('Stop sharing with {name}?', { name: s.recipient_name || s.recipient_uid }))) return;
        try {
          await api('collections/' + this.collForm.id + '/shares/' + encodeURIComponent(s.recipient_uid), { method: 'DELETE' });
          this.sharePanel.shares = this.sharePanel.shares.filter((x) => x.recipient_uid !== s.recipient_uid);
          await this.loadCollections();
        } catch (e) { this.notify(e.message || String(e), 'error'); }
      },
      // ---- full backup / restore ----
      openBackup() { this.backupForm = { password: '', busy: false, err: '' }; this.modal = { type: 'backup' }; },
      openRestore() { this.restoreForm = { password: '', busy: false, err: '', fileName: '', dataUrl: '', confirm: false, mode: 'overwrite' }; this.modal = { type: 'restore' }; },
      async doBackup() {
        this.backupForm.busy = true; this.backupForm.err = '';
        try {
          const res = await fetch(BASE + 'api/backup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'requesttoken': freshToken() },
            credentials: 'same-origin',
            body: JSON.stringify({ password: this.backupForm.password || '' }),
          });
          if (!res.ok) { let m = ''; try { m = (await res.json()).error; } catch (e) { /* ignore */ } throw new Error(m || res.statusText); }
          const blob = await res.blob();
          const uid = (window.OC && OC.getCurrentUser && OC.getCurrentUser()) ? OC.getCurrentUser().uid : 'user';
          const d = new Date();
          const ymd = '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
          const fname = 'FormulaBase-' + uid + '_' + ymd + '_backup.zip';
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
          this.modal = null; this.notify(T('Backup downloaded'), 'success');
        } catch (e) { this.backupForm.err = e.message || String(e); }
        finally { this.backupForm.busy = false; }
      },
      onRestoreFile(e) {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        // The file chosen before is let go of at once: until the new one is read,
        // there is nothing to send. Pressing Restore in that moment sent the file
        // chosen before -- an older backup over everything, in overwrite mode
        // (REVIEW C11). A read that finishes after yet another file was chosen is
        // thrown away.
        this.restoreForm.fileName = f.name;
        this.restoreForm.dataUrl = '';
        const token = (this.restoreToken = (this.restoreToken || 0) + 1);
        const r = new FileReader();
        r.onload = () => { if (token === this.restoreToken) this.restoreForm.dataUrl = String(r.result || ''); };
        r.readAsDataURL(f);
      },
      async doRestore() {
        if (!this.restoreForm.dataUrl) { this.restoreForm.err = T('Please choose a file'); return; }
        if (this.restoreForm.mode === 'overwrite' && !this.restoreForm.confirm) { this.restoreForm.err = T('Please check the confirmation box'); return; }
        this.restoreForm.busy = true; this.restoreForm.err = '';
        try {
          const res = await api('restore', { method: 'POST', body: JSON.stringify({ password: this.restoreForm.password || '', dataUrl: this.restoreForm.dataUrl, mode: this.restoreForm.mode }) });
          this.modal = null;
          this.notify(T('Restored') + '（' + T('Imported {n} formulas', { n: res.formulas }) + '）', 'success');
          this.currentId = null; this.formulas = [];
          await this.loadCollections();
        } catch (e) { this.restoreForm.err = e.message || String(e); }
        finally { this.restoreForm.busy = false; }
      },
      async saveCollection() {
        const name = (this.collForm.name || '').trim(); if (!name) return;
        const body = JSON.stringify({ name, icon: this.collForm.icon || '🧮', color: this.collForm.color, description: this.collForm.description || '' });
        try {
          if (this.collForm.id) {
            const upd = await api('collections/' + this.collForm.id, { method: 'PATCH', body });
            const i = this.collections.findIndex((c) => c.id === upd.id); if (i >= 0) this.collections[i] = upd;
          } else {
            const created = await api('collections', { method: 'POST', body });
            this.collections.push(created); await this.selectCollection(created.id);
          }
          this.modal = null;
        } catch (e) { this.notify(T('Could not save.'), 'error'); }
      },
      /** From the collection's dialog (no argument: the button hands over its click event), or from the right button on a collection in the sidebar. */
      async removeCollection(coll) {
        const id = (coll && !(coll instanceof Event) && coll.id) ? coll.id : this.collForm.id;
        if (!id) return;
        if (!window.confirm(T('Delete this collection and all its formulas?'))) return;
        try {
          await api('collections/' + id, { method: 'DELETE' });
          this.collections = this.collections.filter((c) => c.id !== id);
          if (this.currentId === id) { this.currentId = null; this.formulas = []; if (this.collections.length) await this.selectCollection(this.collections[0].id); }
          this.modal = null;
        } catch (e) { this.notify(T('Could not delete.'), 'error'); }
      },
      /* formulas */
      md(s) { return mdRender(s); },
      openFormulaModal(f) {
        // Edit what's actually on screen, not the raw stored string: older formulas (and
        // anything added from a template before it was localized at add-time) may still hold
        // the English canonical text used as the t() lookup key. Prefilling with t(...) means
        // the edit form always matches the displayed card, and saving without further changes
        // quietly upgrades that one record to real text in the current language.
        //
        // But what is SAVED is what was there, unless the writer changed it. Common
        // English words (Distance, Speed, Time, Notes) are translation keys too, so a
        // formula the writer named in English was saved back in Japanese after only
        // the decimals were changed -- and a shared collection's owner lost their
        // wording without seeing it (REVIEW C10). Each field remembers what it held
        // and what was shown; saveFormula writes the stored text back when the shown
        // text was left alone.
        const shown = (raw) => (raw ? this.t(raw) : raw);
        this.fForm = f
          ? {
            id: f.id, _base: f.updated_at, saveError: '', name: shown(f.name), expression: f.expression, description: f.description ? shown(f.description) : '',
            variables: JSON.parse(JSON.stringify(f.variables || [])).map((v) => Object.assign(v, { label: v.label ? shown(v.label) : v.label, _rawLabel: v.label, _shownLabel: v.label ? shown(v.label) : v.label, type: v.type || (vkind(v) === 'number' ? '' : vkind(v)) })),
            result_unit: f.result_unit, decimals: f.decimals, notes: f.notes ? shown(f.notes) : '', exprError: '',
            _raw: { name: f.name, description: f.description || '', notes: f.notes || '' },
            _shown: { name: shown(f.name), description: f.description ? shown(f.description) : '', notes: f.notes ? shown(f.notes) : '' },
          }
          : { id: null, name: '', expression: '', description: '', variables: [], result_unit: '', decimals: 2, notes: '', exprError: '', saveError: '' };
        this.mdPreview = false;
        this.onExpr(); this.modal = 'formula';
      },
      onExpr() {
        const expr = (this.fForm.expression || '').trim();
        if (!expr) { this.fForm.exprError = ''; return; }
        const scope = {};
        for (const v of this.fForm.variables) if (v.key) { const val = v.type ? inputValue(v, v.default) : 1; scope[v.key] = val == null ? (v.type === 'list' ? [1, 2] : v.type === 'matrix' ? [[1, 0], [0, 1]] : 1) : val; }
        for (const k of extractVars(expr)) if (!(k in scope)) scope[k] = 1;
        try { evalTop(parseAST(expr), scope); this.fForm.exprError = ''; } catch (e) { this.fForm.exprError = e.budget ? T('The calculation is too large to finish.') : (e.message || 'invalid'); }
      },
      detectVars() {
        const have = {}; for (const v of this.fForm.variables) if (v.key) have[v.key] = 1;
        for (const k of extractVars(this.fForm.expression)) if (!have[k]) { this.fForm.variables.push({ key: k, label: '', unit: '', default: '', type: '' }); have[k] = 1; }
        this.onExpr();
      },
      async saveFormula() {
        const name = (this.fForm.name || '').trim();
        if (!name) { this.fForm.exprError = T('Name is required'); return; }
        this.onExpr(); if (this.fForm.exprError) return;
        // A field left as it was shown goes back as it was stored (REVIEW C10).
        const R = this.fForm._raw || null; const S = this.fForm._shown || {};
        const back = (field, now) => (R && (now || '') === (S[field] || '') ? R[field] : now);
        const vars = this.fForm.variables.filter((v) => (v.key || '').trim()).map((v) => Object.assign({ key: v.key.trim(), label: (v._shownLabel !== undefined && (v.label || '') === (v._shownLabel || '')) ? (v._rawLabel || '') : (v.label || ''), unit: v.unit || '', default: v.default === '' ? '' : v.default }, v.type ? { type: v.type } : {}));
        // _baseUpdatedAt: the server refuses (409) when the formula has changed since this window was opened
        const body = JSON.stringify({ ...(this.fForm._base ? { _baseUpdatedAt: this.fForm._base } : {}), name: back('name', name) || name, expression: this.fForm.expression || '', description: back('description', this.fForm.description || '') || '', variables: vars, result_unit: this.fForm.result_unit || '', decimals: this.fForm.decimals == null ? 2 : this.fForm.decimals, notes: back('notes', this.fForm.notes || '') || '' });
        try {
          if (this.fForm.id) await api('formulas/' + this.fForm.id, { method: 'PUT', body });
          else await api('collections/' + this.currentId + '/formulas', { method: 'POST', body });
          this.modal = null; await this.loadFormulas();
        } catch (e) {
          if (e.status !== 409) { this.notify(T('Could not save.'), 'error'); return; }
          // what was typed stays in the window; the list behind it shows the formula as it is now
          this.fForm.saveError = T('This formula was changed elsewhere while you were editing it, so your changes were not saved. Copy anything you need, then close this window and open the formula again.');
          try { await this.loadFormulas(); } catch (x) { /* the message matters more */ }
        }
      },
      // ---- per-formula version history ----
      async openVersions(id) {
        if (!id) return;
        const f = this.formulas.find((x) => x.id === id);
        this.vers = { open: true, id, title: (f && this.t(f.name)) || '', list: [] };
        await this.reloadVersions();
      },
      async reloadVersions() {
        try {
          const r = await api('formulas/' + this.vers.id + '/versions');
          this.vers.list = r.versions || [];
        } catch (e) { this.notify(T('Could not read the versions.'), 'error'); }
      },
      async restoreVersion(number) {
        if (!window.confirm(T('Put version #{n} back? What is in the formula now is kept as a version of its own.', { n: String(number).padStart(2, '0') }))) return;
        try {
          const back = await api('formulas/' + this.vers.id + '/versions/restore', { method: 'POST', body: JSON.stringify({ number }) });
          await this.reloadVersions();
          await this.loadFormulas();
          if (this.fForm.id === this.vers.id && back) this.openFormulaModal(back);
          this.notify(T('Version #{n} restored', { n: String(number).padStart(2, '0') }), 'success');
        } catch (e) { this.notify(T('Could not restore.'), 'error'); }
      },
      fmtVerTime(s) {
        try { const d = new Date(s); if (isNaN(d)) return s; return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
        catch (e) { return s; }
      },
      async removeFormula(f) {
        if (!window.confirm(T('Delete this formula?'))) return;
        try { await api('formulas/' + f.id, { method: 'DELETE' }); await this.loadFormulas(); }
        catch (e) { this.notify(T('Could not delete.'), 'error'); }
      },
      /* templates: the search index loads once when the picker opens; a category's full
         body (description/notes/variables) loads only the first time it's expanded. */
      async openTemplates() {
        this.tplSearch = ''; this.tplOpen = {}; this.modal = 'templates';
        await this.loadTplIndex();
      },
      async loadTplIndex() {
        if (this.tplIndexLoaded) return;
        try { this.tplIndex = await api('templates/index'); this.tplIndexLoaded = true; }
        catch (e) { this.notify(T('Could not load templates.'), 'error'); }
      },
      isTplHidden(tp) {
        const h = this.tplHidden;
        return !!(h.names[tp.name] || h.subs[tp.cat] || h.groups[tp.group]);
      },
      setTplHidden(v) {
        const o = (a) => { const m = {}; (Array.isArray(a) ? a : []).forEach((x) => { m[String(x)] = true; }); return m; };
        v = v || {};
        this.tplHidden = { groups: o(v.groups), subs: o(v.subs), names: o(v.names) };
      },
      /* Template settings: works on a draft of hidden names; Save stores it compactly
         (a whole group or subcategory as one entry). The dialog closes only by ✕, Cancel or Save. */
      async openTplSettings() {
        this.tplSet = { hid: {}, openG: {}, openS: {}, from: this.modal };
        this.modal = 'tplsettings';
        await this.loadTplIndex();
        const hid = {};
        for (const tp of this.tplIndex) if (this.isTplHidden(tp)) hid[tp.name] = true;
        this.tplSet.hid = hid;
      },
      closeTplSettings() { this.modal = this.tplSet.from === 'settings' ? 'settings' : null; },
      tplSetFold(kind, key) {
        const k = kind === 'g' ? 'openG' : 'openS';
        this.tplSet[k] = Object.assign({}, this.tplSet[k], { [key]: !this.tplSet[k][key] });
      },
      tplSetToggle(names, show) {
        const hid = Object.assign({}, this.tplSet.hid);
        names.forEach((n) => { if (show) delete hid[n]; else hid[n] = true; });
        this.tplSet.hid = hid;
      },
      tplSetShowAll() { this.tplSet.hid = {}; },
      async saveTplSettings() {
        const out = { groups: [], subs: [], names: [] };
        for (const G of this.tplSetTree) {
          if (G.state === 'none') { out.groups.push(G.g); continue; }
          for (const S of G.subs) {
            if (S.state === 'none') out.subs.push(S.cat);
            else if (S.state === 'some') S.names.forEach((n) => { if (this.tplSet.hid[n]) out.names.push(n); });
          }
        }
        try {
          const s = await api('settings', { method: 'PUT', body: JSON.stringify({ tpl_hidden: out }) });
          this.setTplHidden(s.tpl_hidden);
          this.notify(T('Settings saved'), 'success');
          this.closeTplSettings();
        } catch (e) { this.notify(T('Could not save.'), 'error'); }
      },
      async ensureCatLoaded(cat) {
        if (this.tplCache[cat] || this.tplLoading[cat]) return;
        this.tplLoading = Object.assign({}, this.tplLoading, { [cat]: true });
        try {
          const items = await api('templates/cat/' + encodeURIComponent(cat));
          this.tplCache = Object.assign({}, this.tplCache, { [cat]: items });
        } catch (e) { this.notify(T('Could not load templates.'), 'error'); }
        finally { this.tplLoading = Object.assign({}, this.tplLoading, { [cat]: false }); }
      },
      toggleGroup(cat) {
        const opening = !this.tplOpen[cat];
        this.tplOpen = Object.assign({}, this.tplOpen, { [cat]: opening });
        if (opening) this.ensureCatLoaded(cat);
      },
      // tplCache holds every template in the category regardless of search; restrict what's
      // actually rendered to the names that matched in templatesByCat (the search index pass).
      catItems(g) {
        const cached = this.tplCache[g.cat] || [];
        const names = new Set(g.items.map((it) => it.name));
        return cached.filter((tp) => names.has(tp.name));
      },
      isGroupOpen(cat) { if ((this.tplSearch || '').trim()) return true; return !!this.tplOpen[cat]; },
      catIcon(cat) {
        for (const G of TAXONOMY) for (const S of G.subs) if (S.s === cat) return S.i;
        return CAT_ICONS[cat] || '🧮';
      },
      async addTemplate(tp) {
        try {
          if (this.currentId == null) {
            const created = await api('collections', { method: 'POST', body: JSON.stringify({ name: T('My formulas'), icon: '🧮', color: '#2563eb' }) });
            this.collections.push(created); this.currentId = created.id;
          }
          // Templates are stored/matched by their English canonical string (used as the t()
          // lookup key), so the browse list and card can show it translated. But once added,
          // this becomes the user's OWN formula: bake in the current UI language's text now,
          // so it edits and reads the same as anything they typed themselves — not an English
          // key that only *looks* translated because it happens to pass through t() on display.
          const body = JSON.stringify({
            name: this.t(tp.name),
            expression: tp.expression,
            description: tp.description ? this.t(tp.description) : '',
            // Units too: "h" becomes 時間, "people" 人. Symbols with no entry (kg, m/s) stay as they are.
            variables: (tp.variables || []).map((v) => Object.assign({}, v, { label: v.label ? this.t(v.label) : v.label, unit: v.unit ? this.t(v.unit) : v.unit })),
            result_unit: tp.result_unit ? this.t(tp.result_unit) : '',
            decimals: tp.decimals == null ? 2 : tp.decimals,
            notes: tp.notes ? this.t(tp.notes) : '',
          });
          await api('collections/' + this.currentId + '/formulas', { method: 'POST', body });
          await this.loadFormulas();
          this.notify(T('Added'), 'success');
        } catch (e) { this.notify(T('Could not save.'), 'error'); }
      },
    },
    watch: {
      activeId(id) { this.holdCard(id); if (id != null && !this.history[id]) this.loadHistory(id); },
      // another collection is another subject: the assistant starts a new conversation
      currentId() { this.aiSwitch(); },
      // search force-opens every matching group; make sure their bodies are actually loaded
      tplSearch() {
        if (!(this.tplSearch || '').trim()) return;
        for (const g of this.templatesByCat) this.ensureCatLoaded(g.cat);
      },
    },
    mounted() {
      rootProxy = this;
      try { const el = document.getElementById('formulabase-root'); if (el) this.version = el.getAttribute('data-version') || ''; } catch (e) { /* */ }
      this.loadSettings();
      this.loadCollections();
      this.aiLoad();
      // The right button, everywhere in the app (the owner, 2026-10-04): the browser's menu
      // never shows; the app's own closes on a click elsewhere, Escape, a scroll or a resize.
      try {
        const root = document.getElementById('formulabase-root');
        if (root) root.addEventListener('contextmenu', (e) => this.onContextMenu(e));
        document.addEventListener('mousedown', (e) => {
          if (this.ctx.open && !(e.target && e.target.closest && e.target.closest('.fb-ctxmenu'))) this.closeCtx();
        }, true);
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.ctx.open) { e.stopPropagation(); this.closeCtx(); } }, true);
        window.addEventListener('scroll', () => this.closeCtx(), true);
        window.addEventListener('resize', () => this.closeCtx());
      } catch (e) { /* */ }
      // Re-evaluate the auto theme when the OS/Nextcloud scheme changes.
      try {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        const onChange = () => { if (this.theme === 'auto') this.applyTheme(); };
        if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);
      } catch (e) { /* */ }
    },
  }).mount('#formulabase-root');

  function fmtNum(v, dec) {
    dec = (dec == null ? 2 : dec);
    v = Number(v);
    if (!isFinite(v)) return String(v);
    // toFixed rounds the binary value (1.005 → "1.00"); round as written first, like a spreadsheet's display
    const fixed = (Math.abs(v) < 1e21 ? VAL.roundDec(v, dec) : v).toFixed(dec);
    // If a non-zero value collapses to 0 at the chosen precision, show significant
    // figures instead of a misleading "0.00" (keeps normal-range display untouched).
    if (v !== 0 && parseFloat(fixed) === 0) {
      const a = Math.abs(v);
      if (a < 1e-4) return v.toExponential(3);            // e.g. 6.213e-21
      let d = 3 - Math.floor(Math.log10(a));              // ~4 significant figures
      d = Math.max(dec, Math.min(12, d));
      return v.toFixed(d).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    }
    const parts = fixed.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }
})();
