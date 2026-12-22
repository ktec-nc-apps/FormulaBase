#!/usr/bin/env python3
"""Reference values for gamma(), besseli() and besselj(): mpmath at 60 digits. Writes special_reference.json."""
import json
import os
from mpmath import mp, mpf, gamma, besseli, besselj

mp.dps = 60
out = []


def add(expr, v):
    v = float(v)
    if 1e-300 < abs(v) < 1e300:
        out.append({'expr': expr, 'want': v})


for x in (0.1, 0.5, 1.5, 4.7, 10.25, 33.3, 99.9, 139.5, 140.99, 141.01, 141.5, 142.3, 143.2, 150.5, 160.25, 165.75, 169.9,
          -0.5, -3.3, -20.7, -100.5, -141.5, -150.25, -165.6):
    add('gamma(%r)' % x, gamma(mpf(x)))
for n in (0, 1, 2, 3, 5, 8, 12, 20, 30, 50, 75, 100, 141, 150, 200, 300):
    for x in (0.1, 1.0, 2.5, 9.5, 15.0, 29.0, 31.0, 60.0, 150.0, 400.0, 690.0, -2.5, -31.0):
        add('besseli(%d, %r)' % (n, x), besseli(n, mpf(x)))
for n in (0.5, 1.3, 4.7, 9.5, 20.5, 60.5, 100.25, 141.5, 180.5, 250.3, -0.5, -4.7, -9.3, -20.5, -60.3, -100.25, -145.5, -180.25):
    for x in (0.3, 2.5, 9.5, 29.0, 31.0, 40.0, 100.0, 300.0):
        add('besseli(%r, %r)' % (n, x), besseli(mpf(n), mpf(x)))
for n in (0, 1, 2, 3, 5, 8, 12, 20, 30, 50, 75, 100, 300):
    for x in (0.001, 0.1, 1.0, 2.5, 9.5, 29.0, 31.0, 49.5, 99.5, 250.0, -2.5, -31.0):
        v = besselj(n, mpf(x))
        if abs(v) > 1e-3 or n > abs(x):  # next to a zero of J the digits of x itself run out
            add('besselj(%d, %r)' % (n, x), v)
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'special_reference.json'), 'w') as f:
    json.dump(out, f, indent=0)
print(len(out))
