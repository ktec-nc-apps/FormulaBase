"""Writes template_corrections_expected.json: values for the templates corrected in December 2026,
worked out here from the published definitions and not with the app.  python3 template_corrections_reference.py"""
import json, os
from fractions import Fraction as Fr
import mpmath as mp

mp.mp.dps = 30
out = []


def add(name, want, tol=1e-9, **values):
    out.append({'name': name, 'values': values, 'want': want, 'tol': tol})


# Watson, Watson and Batt 1980: men 2.447 - 0.09516 age + 0.1074 cm + 0.3362 kg; women -2.097 + 0.1069 cm + 0.2466 kg
for age, h, w in ((50, 175, 75), (20, 180, 80), (80, 165, 60)):
    add('Total Body Water (Watson)', float(Fr('2.447') - Fr('0.09516') * age + Fr('0.1074') * h + Fr('0.3362') * w), age=age, h=h, w=w, sx=0)
    add('Total Body Water (Watson)', float(Fr('-2.097') + Fr('0.1069') * h + Fr('0.2466') * w), age=age, h=h, w=w, sx=1)

# Notification 1113 (2001): qa = 30 + 0.6 Nsw, each Nsw counted as at most 150
for n in (0, 15, 100, 150, 151, 400):
    add('Allowable Bearing Capacity from Screw Weight Sounding (Nsw)', float(30 + Fr(6, 10) * min(n, 150)), Nsw=n)

# A caplet pays nominal * tau * max(F - K, 0) at T + tau, with F fixed at T: the expectation of the payoff
# over the lognormal distribution of F, integrated, and discounted from the day it is paid
for v in ({}, {'r': 0.1, 'tau_y': 1}, {'T': 5, 'K': 0.05}, {'sigma': 0.6, 'tau_y': 0.5}):
    p = dict(nom=1000000, tau_y=0.25, fwd=0.04, K=0.035, sigma=0.3, T=1, r=0.04); p.update(v)
    q = {k: mp.mpf(str(x)) for k, x in p.items()}
    s = q['sigma'] * mp.sqrt(q['T'])
    edge = (mp.log(q['K'] / q['fwd']) + s * s / 2) / s
    pay = mp.quad(lambda z: (q['fwd'] * mp.exp(s * z - s * s / 2) - q['K']) * mp.npdf(z), [edge, edge + 2, edge + 5, edge + 12, edge + 30])
    add('Black Caplet Price', float(q['nom'] * q['tau_y'] * pay * mp.exp(-q['r'] * (q['T'] + q['tau_y']))), **v)

# The number of the period in which what came in, discounted, first covers what went out; none: never ("inf")
for r, cf in (('0.08', (-10000, 3000, 4200, 6800)), ('0.08', (-10000, 3000, 4200, 3000)), ('0.08', (-10000, 5000)), ('0', (-10000, 5000, 5000)), ('0', (-10000, 5000, 4999)), ('0.05', (-1000,) + (200,) * 6)):
    total, paid = Fr(0), None
    for year, flow in enumerate(cf):
        total += flow / (1 + Fr(r)) ** year
        if total >= 0:
            paid = year
            break
    add('Discounted Payback Period', 'inf' if paid is None else float(paid), r=float(r), cf=', '.join(map(str, cf)))

json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'template_corrections_expected.json'), 'w'), indent=1)
print(len(out))
