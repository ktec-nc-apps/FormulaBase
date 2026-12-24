"""Writes template_audit_2026_12_25_expected.json: values for the templates corrected after the read-through
of 25 December 2026, worked out here from the definitions (exact integers and fractions, mpmath)
and not with the app.  python3 template_audit_2026_12_25_reference.py"""
import json, os
from fractions import Fraction as Fr
from math import ceil, floor, gcd
import mpmath as mp
import sympy

mp.mp.dps = 40
cases, rules = [], []
group = ''


def add(name, want, tol=1e-9, **values):
    want = 'none' if want is None else float(want)
    cases.append({'group': group, 'name': name, 'values': values, 'want': want, 'tol': tol})


def rule(name, holds):
    """`holds` is a condition on the example values, worked out in the app's own notation."""
    rules.append({'group': group, 'name': name, 'holds': holds})


F = lambda x: Fr(str(x))
M = lambda x: mp.mpf(str(x))

group = 'ord'  # 1/n in decimal by long division: how long the repeating block is (1 when it ends)
for n in (1, 2, 4, 5, 8, 10, 25, 1024, 3, 7, 12, 13, 17, 97):
    seen, r, k = {}, 1 % n, 0
    while r not in seen:
        seen[r] = k
        r, k = r * 10 % n, k + 1
    add('Period of the Decimal Expansion of 1/n', k - seen[r], n=n)
for n in (2, 4, 8, 52):  # by shuffling a deck: the top card stays on top
    deck, k = list(range(n)), 0
    while k == 0 or deck != list(range(n)):
        deck, k = [c for p in zip(deck[:n // 2], deck[n // 2:]) for c in p], k + 1
    add('Perfect Shuffles to Restore a Deck (Out-Shuffle)', k, n=n)

group = 'digits'
for b in (2, 3, 5, 7, 10, 16):
    for k in (1, 3, 5, 6, 9):
        for d in (-1, 0, 1):
            n, m, c = b ** k + d, b ** k + d, 0
            while m:
                m, c = m // b, c + 1
            add('Number of Digits in Base b', c, n=n, b=b)
add('Number of Digits in Base b', 12, n=999999999999, b=10)

group = 'leading'
for a, b, d in ((2, 10, 4), (3, 10, 5), (3, 10, 8), (2, 1000, 3), (7, 77, 9), (5, 20, 10), (12, 13, 6), (10, 3, 2)):
    s = str(a ** b)
    add('Leading Digits of a^b', int(s[:d].ljust(d, '0')), a=a, b=b, d=d)

group = 'verdict'
digits = lambda n: sum(map(int, str(n)))
for n in (1, 2, 4, 7, 22, 27, 58, 85, 666, 667, 4937774, 4937775, 4937776, 1000000165):
    f = sympy.factorint(n)
    add('Smith Number Test', n > 1 and not sympy.isprime(n) and digits(n) == sum(digits(p) * k for p, k in f.items()), n=n)
for n in (1, 2, 12, 5040, 2162160, 6746328388800):
    h = mp.harmonic(n)
    add('Lagarias Inequality Check', int(sympy.divisor_sigma(n)) <= h + mp.exp(h) * mp.log(h) + mp.mpf(10) ** -30, n=n)
for n in (-5, 0, 1, 2, 3, 21, 325, 1000004, 1000003, 1000000007, 1000000009):
    add('Sum of Two Squares Test', n >= 0 and all(p % 4 != 3 or k % 2 == 0 for p, k in sympy.factorint(n).items() if n > 1), n=n)
for a, n in ((10, 13), (5, 13), (0, 7), (3, 8), (1, 8)):
    add('Quadratic Residue Test', any((x * x - a) % n == 0 for x in range(n)), a=a, n=n)
add('Quadratic Residue Test', None, a=4, n=1000003)
for n in (1, 2, 3, 12, 720, 721):
    add('Highly Composite Number Test', all(sympy.divisor_count(m) < sympy.divisor_count(n) for m in range(1, n)), n=n)
add('Highly Composite Number Test', None, n=1081080)

group = 'pow2'
for n in (0, 1, 2, 3, 1024, 1023, 2 ** 40, 2 ** 40 + 1, 2 ** 52 - 1, 2 ** 53):
    add('Power of Two Test', n > 0 and n & (n - 1) == 0, n=n)

group = 'primes'
for n in range(6):
    add("Pépin's Test for Fermat Numbers", sympy.isprime(2 ** 2 ** n + 1), n=n)
for n in (1, 2, 3, 4, 5, 7, 11, 13, 17, 19, 23, 37, 97, 101):
    m = n - 1
    while m and m % 2 == 0: m //= 2
    while m and m % 3 == 0: m //= 3
    add('Pierpont Prime Test', sympy.isprime(n) and m == 1, n=n)
for a, n in ((2, 561), (2, 15), (2, 1105), (3, 9), (3, 27), (3, 81), (3, 121), (2, 7), (5, 25)):
    add('Euler–Jacobi Pseudoprime Test', not sympy.isprime(n) and gcd(a, n) == 1 and (pow(a, (n - 1) // 2, n) - sympy.jacobi_symbol(a, n)) % n == 0, a=a, n=n)

group = 'lcg'
x = 12345
for _ in range(8):
    add('Linear Congruential Generator Step', (1103515245 * x + 12345) % 2 ** 31, tol=0, x=x)
    x = (1103515245 * x + 12345) % 2 ** 31
add('Linear Congruential Generator Step', (16807 * 2147483646) % 2147483647, tol=0, a=16807, c=0, m=2147483647, x=2147483646)

group = 'ceil'  # exact fractions
for area, tile, waste in ((9, '0.09', 10), ('1.2', '0.09', 5), ('28.8', '0.018', 0), (12, '0.09', 10)):
    add('Tiles needed', ceil(F(area) / F(tile) * (1 + F(waste) / 100)), area=area, tile_area=tile, waste=waste)
for w, r in (('37.1', '5.3'), (40, 5), (41, 5)):
    add('Wallpaper rolls', ceil(F(w) / F(r)), wall_area=w, roll_area=r)
for l, s in (('16.8', '2.4'), ('42.0', '2.8'), (25, '2.4')):
    add('Fence Posts Needed', ceil(F(l) / F(s)) + 1, flen=l, spacing=s)
for ev, a, fl, uf, mf in ((550, 168, 2500, '0.55', '0.7'), (500, 60, 4000, '0.6', '0.8')):
    add('Number of Luminaires (Lumen Method)', ceil(F(ev) * a / (fl * F(uf) * F(mf))), ev=ev, a=a, fl=fl, uf=uf, mf=mf)
for s, m in ((10, '0.98'), (5, '0.7'), (5, '0.98'), (15, 5)):
    add('Sample Size for Estimating a Mean', ceil((F('1.96') * s / F(m)) ** 2), z='1.96', sigma=s, margin_error=m)
for n0, nn in ((101, 4950), (801, 2800), (385, 2000)):
    add('Sample Size with Finite Population Correction', ceil(n0 / (1 + Fr(n0 - 1, nn))), n0=n0, nn=nn)
for n, al in ((149, '0.18'), (500, '0.1')):
    add('Conformal Prediction Quantile Level', Fr(ceil((n + 1) * (1 - F(al))), n), n=n, al=al)
for p, b, o, g in ((100, 4, '0.1', 40), (70, 2, '0.2', 80)):
    add('GPUs Needed to Hold a Model', ceil(p * b * (1 + F(o)) / g), np0=p, bb=b, oh=o, gm=g)
for r, k, s, u in ((290, 700, 2900, '0.7'), (50, 400, 2000, '0.7')):
    add('GPUs Needed for a Request Rate', ceil(r * k / (s * F(u))), rq=r, tk=k, tps=s, ut=u)
data = [i * i for i in range(1, 101)]
for tp in ('0.29', '0.1'):
    k = floor(100 * F(tp))
    add('Trimmed Mean', Fr(sum(data[k:100 - k]), 100 - 2 * k), x=', '.join(map(str, data)), tp=tp)
for t, s in (('6.6', '0.1'), ('0.3', '0.1'), (65, 30)):
    add('Step Decay Learning Rate', F('0.1') * F('0.5') ** floor(F(t) / F(s)), lr='0.1', gm='0.5', t=t, s=s)

group = 'wind'  # the heading that holds the track, found numerically; then the speed along the track
for tas, w, th in ((250, 30, 2), (250, 30, mp.pi / 2), (250, 30, 0), (250, 30, mp.pi), (60, 45, 1)):
    crab = mp.findroot(lambda h: tas * mp.sin(h) - w * mp.sin(th), mp.asin(w * mp.sin(th) / tas))
    add('Ground Speed (Wind Triangle)', tas * mp.cos(crab) - w * mp.cos(th), TAS=tas, Ws=w, theta=float(th))

group = 'dateline'
for la1, lo1, la2, lo2 in ((-18, 179, -14, -172), (-14, -172, -18, 179), (35, 139, 40, 145), (50, 170, 52, -175), (10, -20, 12, 30)):
    # both ends as angles; the short way east or west; the length and the course of the loxodrome integrated
    p1, p2, dl = mp.radians(la1), mp.radians(la2), mp.radians((lo2 - lo1 + 540) % 360 - 180)
    q = mp.quad(lambda p: 1 / mp.cos(p), [p1, p2])
    course = mp.atan2(dl, q)
    v = dict(lat1=la1, lat2=la2, lon1=lo1, lon2=lo2)
    add('Rhumb Line Distance (Mercator)', 6371 * (p2 - p1) / mp.cos(course), **v)
    add('Rhumb Line Bearing (Mercator)', mp.degrees(course) % 360, **v)
    add('Equirectangular Approximation Distance', 6371 * mp.hypot(dl * mp.cos((p1 + p2) / 2), p2 - p1), **v)
    add('Convergence of Meridians', mp.degrees(dl) * mp.sin(p1), lat=la1, lon1=lo1, lon2=lo2)

group = 'wave'  # an irregular sea, m0 = Hs^2 / 16; energy rho g m0 moving at the group speed g T / (4 pi)
for h, t in ((2, 8), (3, 10)):
    add('Deep-Water Wave Power', 1025 * M('9.81') * (M(h) ** 2 / 16) * M('9.81') * t / (4 * mp.pi), H=h, T=t)

group = 'baro'  # ISO 2533 standard atmosphere
for p in (900, 700, 500, 300):
    n = M('9.80665') * M('0.0289644') / (M('8.31432') * M('0.0065'))
    add('Barometric Altitude', M('288.15') / M('0.0065') * (1 - (p / M('1013.25')) ** (1 / n)), tol=2e-4, p=p)
for h in (500, 1500, 8000):
    add('Barometric Altitude', h, tol=1e-9, p0=1000, p=float(1000 * (1 - M(h) / 44330) ** M('5.255')))

group = 'air'  # U.S. Standard Atmosphere 1976, table 3
AIR = (('0.78084', '28.0134'), ('0.209476', '31.9988'), ('0.00934', '39.948'), ('0.000314', '44.00995'))
air = sum(F(x) * F(m) for x, m in AIR) / sum(F(x) for x, _ in AIR)
for m in ('44.01', '16.04', '28.9'):
    add('Vapor Density (Relative to Air)', F(m) / air, tol=5e-4, molar_mass=m)

group = 'aqi'
for c in (20, '9.1', '35.4'):
    add('Air Quality Index (linear)', 51 + F(49) * (F(c) - F('9.1')) / (F('35.4') - F('9.1')), C=c)

group = 'oks'  # cocoapi cocoeval.py: vars = (sigmas * 2)**2, e = d2 / vars / area / 2; shoulder sigma 0.079
add('Object Keypoint Similarity (One Keypoint)', mp.exp(-M(36) / (2 * M('0.079')) ** 2 / 10000 / 2))

group = 'latency'
for n in (1, 2, 500):
    add('End-to-End Generation Latency', F('0.3') + Fr(n - 1, 60), nout=n)

group = 'topk'
for ps, k in ((('0.4', '0.2', '0.2', '0.2'), 2), (('0.4', '0.25', '0.15', '0.1', '0.06', '0.04'), 3), (('0.3', '0.3', '0.4'), 1)):
    cut = sorted(map(F, ps))[-k]
    kept = [F(p) if F(p) >= cut else 0 for p in ps]
    for j in range(len(ps)):
        add('Top-k Sampling Renormalised Probability', kept[j] / sum(kept), p=', '.join(ps), k=k, j=j + 1)

group = 'f1'  # from counts: F = (1 + b^2) TP / ((1 + b^2) TP + b^2 FN + FP)
add('F-beta Score', 0, prec=0, rec=0)
add('F-beta Score', 5 * F('0.48') / (4 * F('0.8') + F('0.6')), prec='0.8', rec='0.6', beta=2)
f1 = [2 * F(p) * F(r) / (F(p) + F(r)) if F(p) + F(r) else Fr(0) for p, r in (('0.9', '0.8'), (0, 0), ('0.75', '0.5'))]
add('Macro-Averaged F1', sum(f1) / 3, pr='0.9, 0, 0.75', rc='0.8, 0, 0.5')
add('Weighted-Average F1', (112 * f1[0] + 50 * f1[1] + 30 * f1[2]) / 192, pr='0.9, 0, 0.75', rc='0.8, 0, 0.5', sup='112, 50, 30')

group = 'xi'  # mean of -ln(E'/E) with E'/E spread evenly between ((A-1)/(A+1))^2 and 1
for a in (1, 2, 12, 238):
    al = (Fr(a - 1, a + 1)) ** 2
    al = M(al.numerator) / al.denominator
    xi = mp.quad(lambda u: -mp.log(u), [al, 1] if al else [0, mp.mpf(1) / 100, 1]) / (1 - al)
    add('Average Logarithmic Energy Loss per Collision (ξ)', xi, tol=1e-8, a=a)
    add('Collisions to Thermalise a Neutron', mp.log(M(2000000) / M('0.025')) / xi, tol=1e-8, a=a)

group = 'fresnel'  # with the complex cosine beyond the critical angle
for n1, n2, ti in ((1.5, 1, 45), (1.5, 1, 80), (1.5, 1, 30), (1, 1.5, 45), (1, 1.5, 0)):
    c1 = mp.cos(mp.radians(ti)); c2 = mp.sqrt(mp.mpc(1 - (M(n1) / M(n2) * mp.sin(mp.radians(ti))) ** 2))
    add('Fresnel Reflectance (s-Polarised)', abs((n1 * c1 - n2 * c2) / (n1 * c1 + n2 * c2)) ** 2, n1=n1, n2=n2, ti=ti)
    add('Fresnel Reflectance (p-Polarised)', abs((n1 * c2 - n2 * c1) / (n1 * c2 + n2 * c1)) ** 2, n1=n1, n2=n2, ti=ti)

group = 'slits'  # the field summed over the opening
lm = M('633e-9')
for th in (0, 1):
    s = 2 * mp.pi * mp.sin(mp.radians(th)) / lm
    slit = mp.quad(lambda y: mp.cos(s * y), [M('-1e-5'), 0, M('1e-5')]) / M('2e-5')
    add('Single-Slit Diffraction Intensity', slit ** 2, tol=1e-8, a=0.00002, th=th, i0=1)
    add('Double-Slit Intensity with Diffraction Envelope', (slit * mp.cos(s * M('5e-5'))) ** 2, tol=1e-8, a=0.00002, d=0.0001, th=th, i0=1)
    add('Multi-Slit Grating Intensity', abs(mp.fsum(mp.expj(s * M('2e-6') * k) for k in range(10)) / 10) ** 2, tol=1e-8, nn=10, d=0.000002, th=th, i0=1)
    r = M('1e-4')
    disc = mp.quad(lambda y: 2 * mp.sqrt(r * r - y * y) * mp.cos(s * y), mp.linspace(-r, r, 9)) / (mp.pi * r * r)
    add('Airy Pattern Intensity (Circular Aperture)', disc ** 2, tol=1e-7, dd=0.0002, th=th / 10, i0=1) if th == 0 else None

group = 'entropy'
for p in (0, 1, '0.1', '0.5'):
    h = -sum(x * mp.log(x, 2) for x in (M(p), 1 - M(p)) if x)
    add('Shannon Entropy (Binary)', h, p=p)
    add('Binary Symmetric Channel Capacity', 1 - h, p=p)

group = 'yates'  # sum over the cells of max(0, |O - E| - 1/2)^2 / E
for t in ((10, 10, 10, 10), (12, 10, 11, 10), (30, 10, 20, 25)):
    a, b, c, d = t; n = sum(t); x = Fr(0)
    for o, r, k in ((a, a + b, a + c), (b, a + b, b + d), (c, c + d, a + c), (d, c + d, b + d)):
        e = Fr(r * k, n); x += max(Fr(0), abs(o - e) - Fr(1, 2)) ** 2 / e
    add('Chi-Square Test for a 2×2 Table (Yates)', x, a=a, b=b, c=c, d=d, nn=n)

group = 'tails'
for z in ('2.5', '-2.5', 8, 9, 20, 0):
    add('z-Test p-Value (Two-Sided)', mp.erfc(abs(M(z)) / mp.sqrt(2)), z=z)
for x in (1, 0, 9, -3):
    add('Normal Upper-Tail Probability', mp.erfc((M(x) - 0) / mp.sqrt(2)) / 2, x=x, mu=0, sg=1)
for xb in (105, 200):
    add('Probability a Sample Mean Exceeds a Value', mp.erfc((M(xb) - 100) / (15 / mp.sqrt(25)) / mp.sqrt(2)) / 2, xb=xb, mu=100, sg=15, n=25)
for lo in (115, 205, 220, 235):
    f = lambda t: mp.npdf(t, 100, 15)
    cut = [lo, lo + 5, lo + 30, lo + 150]
    add('Mean of a Left-Truncated Normal Distribution', mp.quad(lambda t: t * f(t), cut) / mp.quad(f, cut), tol=1e-9, mu=100, sg=15, lo=lo)
for r, n in (('0.45', 30), ('0.9', 100), ('-0.9', 100), (0, 20)):
    t = abs(M(r)) * mp.sqrt((n - 2) / (1 - M(r) ** 2))
    add('p-Value for a Correlation (Two-Sided)', mp.betainc(M(n - 2) / 2, M(1) / 2, 0, (n - 2) / (n - 2 + t * t), regularized=True), tol=1e-8, r=r, n=n)
for xb in (103, 150, 90):
    t = abs(M(xb) - 100) / (10 / mp.sqrt(M(25)))
    add('One-Sample t-Test p-Value (Two-Sided)', mp.betainc(12, M(1) / 2, 0, 24 / (24 + t * t), regularized=True), tol=1e-8, xb=xb, mu=100, s=10, n=25)
for m1, m2 in ((82, 78), (182, 78), (78, 82)):
    a, b = M(8) ** 2 / 30, M(10) ** 2 / 35
    v = (a + b) ** 2 / (a * a / 29 + b * b / 34); t = abs(M(m1) - m2) / mp.sqrt(a + b)
    add("Welch's t-Test p-Value (Two-Sided)", mp.betainc(v / 2, M(1) / 2, 0, v / (v + t * t), regularized=True), tol=1e-8, m1=m1, s1=8, n1=30, m2=m2, s2=10, n2=35)
Q = lambda x, k: mp.gammainc(M(k) / 2, M(x) / 2, mp.inf, regularized=True)
for o, e in (((18, 22, 20, 25, 15), (20,) * 5), ((60, 0, 10, 10, 20), (20,) * 5), ((20,) * 5, (20,) * 5)):
    add('Chi-Square Goodness-of-Fit p-Value', Q(sum(Fr((x - y) ** 2, y) for x, y in zip(o, e)).__float__(), 4), tol=1e-8, o=', '.join(map(str, o)), ex=', '.join(map(str, e)), np=0)
for ps in (('0.08', '0.12', '0.05', '0.2'), ('1e-9', '1e-8', '1e-7')):
    add("Fisher's Method for Combining p-Values", Q(-2 * mp.fsum(mp.log(M(p)) for p in ps), 2 * len(ps)), tol=1e-8, p=', '.join(ps))
for l0, l1, df in ((-120, -115, 2), (-120, -20, 2), (-115, -115, 1)):
    add('Likelihood-Ratio Test p-Value', Q(2 * (l1 - l0), df), tol=1e-8, l0=l0, l1=l1, df=df)
for b, c in ((40, 22), (400, 22)):
    add('McNemar Test p-Value (Comparing Two Classifiers)', mp.erfc(mp.sqrt(M((b - c) ** 2) / (b + c) / 2)), tol=1e-8, b=b, c=c)
for k, n, p in ((60, 100, '0.1'), (0, 10, '0.3'), (10, 10, '0.3'), (11, 10, '0.3'), (3, 10, '0.3')):
    add('Binomial Probability of at Least k Successes', sum(Fr(sympy.binomial(n, i).p) * F(p) ** i * (1 - F(p)) ** (n - i) for i in range(k, n + 1)), tol=1e-9, k=k, n=n, p=p)

group = 'acos'  # to 1e-7 rad: near 0 and pi an arccosine in double precision has no more
for a, b in (((1, 1, 1), (1, 1, 1)), ((1, 1, 1), (-2, -2, -2)), ((5, 3, 2), (5, 3, 2)), ((1, 0, 0), (1, 1, 0))):
    u, v = sympy.Matrix(a), sympy.Matrix(b)
    ang = mp.mpf(sympy.N(sympy.acos(sympy.nsimplify(u.dot(v)) / (sympy.sqrt(u.dot(u)) * sympy.sqrt(v.dot(v)))), 30))
    add('Angle Between Vectors (3D)', ang, tol=1e-7, **dict(zip(('a1', 'a2', 'a3', 'b1', 'b2', 'b3'), a + b)))
    add('Angle between two vectors (3D)', ang, tol=1e-7, **dict(zip(('x1', 'y1', 'z1', 'x2', 'y2', 'z2'), a + b)))
for a, k in (((1, 3), 1), ((3, 1), -2), ((-5, 6), 3)):
    add('Angle between two vectors (2D)', 0 if k > 0 else mp.pi, tol=1e-7, x1=a[0], y1=a[1], x2=a[0] * k, y2=a[1] * k)
for x, l1, l2, want in (('0.1', '0.4', '0.3', mp.pi), ('0.7', '0.4', '0.3', 0), ('0.8', '0.4', '0.3', None)):
    add('2-Link Arm Elbow Angle (Inverse Kinematics)', want, tol=1e-7, x=x, y=0, l1=l1, l2=l2)

group = 'hosts'
for h, w in ((0, 0), (1, 0), (2, 2), (8, 254)):
    add('Usable Hosts per Subnet', w, h=h)

group = 'defaults'
rule('Adiabatic Work (Ideal Gas)', 'abs(P1 * V1^gamma / (P2 * V2^gamma) - 1) < 0.005')
rule('Polytropic Process Work', 'abs(P1 * V1^npoly / (P2 * V2^npoly) - 1) < 0.005')
rule('Polytropic Exponent from Two States', 'and(p2 * v2 > p1 * v1, p2 * v2^1.4 < p1 * v1^1.4)')
# Debye, Hueckel and Onsager, 1:1 salt in water at 25 C: 60.6 + 0.230 * 126 S cm2/mol per sqrt(mol/L)
rule("Kohlrausch's Law (Molar Conductivity)", 'abs(Kc / ((60.6 + 0.230 * Lambda0 * 1e4) * 1e-4) - 1) < 0.02')
rule('Thomas Precession Rate', 'abs(gamma * sqrt(1 - (v / c)^2) - 1) < 0.001')
rule('Neutron Diffusion Length', 'abs(sqrt(D / Sa) / 2.85 - 1) < 0.01')
rule('Kozeny-Carman Pressure Gradient', '1.2 * u * dp / (mu * (1 - eps)) < 10')
rule('Poiseuille Flow Rate', '1000 * (r^2 * dp / (8 * mu * l)) * 2 * r / mu < 2300')
rule('Stokes Drag', '1000 * v * 2 * r / mu < 1')
rule('Ekman Number', 'nu > 1e-5')
rule('Lewis Number', 'abs(alpha / (0.6 / (1000 * 4182)) - 1) < 0.01')
rule('Nozzle Thrust Coefficient', 'F / (pc * At) < 2.25')
rule('Fresh Water Allowance', 'D / (100 * TPC) < 15')
add('Hamming Distance between Two Integers', bin(0b1011101 ^ 0b1001001).count('1'))

if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, 'template_audit_2026_12_25_expected.json'), 'w', encoding='utf-8') as f:
        f.write('{"cases": [\n' + ',\n'.join(json.dumps(c, ensure_ascii=False) for c in cases) + '\n],\n"rules": [\n' + ',\n'.join(json.dumps(r, ensure_ascii=False) for r in rules) + '\n]}\n')
    print(len(cases), 'cases', len(rules), 'rules')
