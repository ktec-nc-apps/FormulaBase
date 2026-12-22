"""Reference values for integral_reference.json, worked out with mpmath (nothing of FormulaBase is used).

  python3 -I integral_reference.py > integral_reference.json

Each case: (group, expression as typed into FormulaBase, the value). A value given as a closed form is
evaluated to 30 digits; Q(...) is mpmath's own quadrature with the difficult points named, done twice
at different working precisions, and the two must agree. 'diverges' marks an integral that has no value,
'undefined' an integrand with no real value on part of the range.
"""
import json
from mpmath import mp, mpf, quad, quadosc, inf, pi, e, exp, log, sin, cos, tan, sqrt, gamma, beta, zeta, erf, erfc, besselj, bessely, besseli, besselk, ellipk, ellipe, ellipf, e1, ei, si, ci, euler, catalan, atan, asin, acosh, asinh, li, fabs, floor, ncdf, power, polylog, fresnels, tanh, cosh, sinh, sech, factorial, airyai

mp.dps = 30


def Q(f, pts):
    out = []
    for d in (30, 45):
        mp.dps = d
        out.append(quad(f, [mpf(p) for p in pts], maxdegree=12))
    mp.dps = 30
    assert abs(out[0] - out[1]) <= mpf(10) ** -15 * max(abs(out[1]), mpf(10) ** -30), (pts, out)
    return out[1]


h = mpf(1) / 2
D = 'diverges'
C = [
    # ---- smooth, finite range
    ('smooth', 'integral(x,0,1,x^2)', mpf(1) / 3),
    ('smooth', 'integral(x,0,pi,sin(x))', 2),
    ('smooth', 'integral(x,-1,1,x^3)', 0),
    ('smooth', 'integral(x,0,2*pi,sin(x))', 0),
    ('smooth', 'integral(x,1,0,x)', -h),
    ('smooth', 'integral(x,0,1,exp(x))', e - 1),
    ('smooth', 'integral(x,0,1,4/(1+x^2))', pi),
    ('smooth', 'integral(x,2,1000000,1/ln(x)^2)', li(10**6) - mpf(10)**6 / log(mpf(10)**6) - li(2) + 2 / log(mpf(2))),
    ('smooth', 'integral(x,0,5,normcdf(x))', 5 * ncdf(5) + exp(-mpf(25) / 2) / sqrt(2 * pi) - 1 / sqrt(2 * pi)),
    ('smooth', 'integral(x,0,1,besselj(0,x))', Q(lambda x: besselj(0, x), [0, 1])),
    ('smooth', 'integral(x,0,3,erf(x)^2)', Q(lambda x: erf(x)**2, [0, 1, 3])),
    ('smooth', 'integral(x,0,5,gamma(x+1))', Q(lambda x: gamma(x + 1), [0, 1, 3, 5])),
    ('smooth', '4*integral(t,0,pi/2,sqrt(1-0.5*sin(t)^2))', 4 * ellipe(h)),
    ('smooth', 'integral(x,0,1,(1-cos(x))/x^2)', Q(lambda x: 2 * sin(x / 2)**2 / x**2, [0, 1])),
    ('smooth', 'integral(x,0,1,sin(x)/x)', si(1)),
    ('smooth', 'integral(x,-1,1,sin(x)/x)', 2 * si(1)),
    ('smooth', 'integral(x,0,1,(exp(x)-1)/x)', ei(1) - euler),
    ('smooth', 'integral(x,0,1e-9,1/(x+1e-12))', log(mpf(1001))),
    ('smooth', 'integral(x,0,1e-30,x)', mpf(10)**-60 / 2),
    ('smooth', 'integral(x,0,1e20,x)', mpf(10)**40 / 2),
    ('smooth', 'integral(x,1e6,1e6+1,1/x)', log(mpf(1000001) / 1000000)),
    ('smooth', 'integral(x,1e-20,3e-20,6.6e-34/x)', mpf('6.6e-34') * log(mpf(3))),
    # ---- corners and jumps
    ('jump', 'integral(x,-1,2,abs(x))', mpf(5) / 2),
    ('jump', 'integral(x,0,1,abs(x-0.3))', mpf('0.29')),
    ('jump', 'integral(x,0,10,floor(x))', 45),
    ('jump', 'integral(x,0,100,floor(x))', 4950),
    ('jump', 'integral(x,0,1,if(x<0.3,0,1))', mpf('0.7')),
    ('jump', 'integral(x,0,2,max(0,x-0.7))', mpf('0.845')),
    ('jump', 'integral(x,0,10,x-floor(x))', 5),
    ('jump', 'integral(x,0,1,abs(sin(50*x)))', (2 * 15 + 1 - cos(50 - 15 * pi)) / 50),
    ('jump', 'integral(x,-infinity,infinity,exp(-abs(x-2)))', 2),
    ('jump', 'integral(x,0,infinity,if(x<3,1,0))', 3),
    ('jump', 'integral(x,0,1,piecewise(x<0.25,1,x<0.5,2,3))', mpf('2.25')),
    # ---- nothing to add up
    ('zero', 'integral(x,0,1,0)', 0),
    ('zero', 'integral(x,0,1,0*sin(x))', 0),
    ('zero', 'integral(x,0,infinity,0*exp(-x))', 0),
    ('zero', 'integral(x,0,1,max(0,x-5))', 0),
    ('zero', 'integral(x,0,1,if(x>2,1,0))', 0),
    # ---- an end where the integrand is unbounded, but the area is finite
    ('end', 'integral(x,0,1,1/sqrt(x))', 2),
    ('end', 'integral(x,0,1,1/sqrt(1-x))', 2),
    ('end', 'integral(x,0,1,1/sqrt(1-x^2))', pi / 2),
    ('end', 'integral(x,-1,1,1/sqrt(1-x^2))', pi),
    ('end', 'integral(x,0,3,1/sqrt(9-x^2))', pi / 2),
    ('end', 'integral(x,-3,3,1/sqrt(9-x^2))', pi),
    ('end', 'integral(x,1,5,1/sqrt(5-x))', 4),
    ('end', 'integral(x,0,10,1/sqrt(10-x))', 2 * sqrt(mpf(10))),
    ('end', 'integral(x,1,2,1/sqrt(x-1))', 2),
    ('end', 'integral(x,1,2,1/sqrt(x^2-1))', acosh(mpf(2))),
    ('end', 'integral(x,0,1,1/sqrt(x*(1-x)))', pi),
    ('end', 'integral(x,0,2,sqrt(4-x^2))', pi),
    ('end', 'integral(x,0,1,(1-x)^(-1/3))', mpf(3) / 2),
    ('end', 'integral(x,0,1,x^(-0.9))', 10),
    ('end', 'integral(x,0,1,x^(-0.99))', 100),
    ('end', 'integral(x,0,1,x^(-0.999))', 1000),
    ('end', 'integral(x,0,1,(1-x)^(-0.9))', 10),
    ('end', 'integral(x,2,3,(x-2)^(-0.75))', 4),
    ('end', 'integral(x,0,1,x^0.1)', 1 / mpf('1.1')),
    ('end', 'integral(x,0,1,x^(-0.5)*(1-x)^(-0.25))', beta(h, mpf(3) / 4)),
    ('end', 'integral(x,0,1,ln(x))', -1),
    ('end', 'integral(x,0,1,ln(x)^2)', 2),
    ('end', 'integral(x,0,1,ln(1-x))', -1),
    ('end', 'integral(x,0,1,ln(x)/sqrt(x))', -4),
    ('end', 'integral(x,0,1,ln(x)*ln(1-x))', 2 - pi**2 / 6),
    ('end', 'integral(x,0,1,ln(x)/(1-x))', -pi**2 / 6),
    ('end', 'integral(x,0,1,ln(1+x)/x)', pi**2 / 12),
    ('end', 'integral(x,0,1,x*ln(x))', -mpf(1) / 4),
    ('end', 'integral(x,0,1,sqrt(-ln(x)))', sqrt(pi) / 2),
    ('end', 'integral(x,0,1,1/sqrt(-ln(x)))', sqrt(pi)),
    ('end', 'integral(x,0,pi/2,ln(sin(x)))', -pi / 2 * log(mpf(2))),
    ('end', 'integral(x,0,pi/2,sqrt(tan(x)))', pi / sqrt(mpf(2))),
    ('end', 'integral(x,0,pi/2,1/sqrt(sin(x)))', beta(mpf(1) / 4, h) / 2),
    ('end', 'integral(x,0,pi/2,1/sqrt(cos(x)))', beta(mpf(1) / 4, h) / 2),
    ('end', 'integral(t,0,0.5,1/sqrt(cos(t)-cos(0.5)))', sqrt(mpf(2)) * ellipk(sin(mpf(1) / 4)**2)),
    ('end', 'integral(x,0,1,exp(-x)/sqrt(x))', sqrt(pi) * erf(1)),
    ('end', 'integral(x,0,1,1/(1-x)^0.5+x)', mpf(5) / 2),
    ('end', 'integral(x,0,4,1/(sqrt(x)*(1+x)))', 2 * atan(mpf(2))),
    ('end', 'integral(x,0,1,x^(-x))', sum(mpf(k)**-k for k in range(1, 40))),
    ('end', 'integral(x,0,1,1/(x+1e-12))', log1 := log(1 + mpf(10)**12)),
    ('end', 'integral(x,0,1,1/(x+0.001))', log(mpf(1001))),
    ('end', 'integral(x,0.000001,1,1/x)', 6 * log(mpf(10))),
    ('end', 'integral(x,1e-12,1,1/x)', 12 * log(mpf(10))),
    # ---- unbounded inside the range
    ('inside', 'integral(x,-1,1,1/sqrt(abs(x)))', 4),
    ('inside', 'integral(x,-1,1,1/sqrt(abs(x-0.3)))', 2 * (sqrt(mpf('1.3')) + sqrt(mpf('0.7')))),
    ('inside', 'integral(x,0,2,abs(x-1)^(-0.5))', 4),
    ('inside', 'integral(x,0,3,ln(abs(x-1)))', 2 * log(mpf(2)) - 3),
    ('inside', 'integral(x,0,2,1/sqrt(abs(x^2-2)))', pi / 2 + acosh(sqrt(mpf(2)))),
    ('inside', 'integral(x,-8,8,x^(-1/3))', 0),
    ('inside', 'integral(x,-1,1,ln(abs(x)))', -2),
    # ---- infinite ranges
    ('infinite', 'integral(x,0,infinity,exp(-x))', 1),
    ('infinite', 'integral(x,0,infinity,exp(-x/3000))', 3000),
    ('infinite', 'integral(x,0,infinity,exp(-x/1e6))', 10**6),
    ('infinite', 'integral(x,0,infinity,exp(-x*1e6))', mpf(10)**-6),
    ('infinite', 'integral(x,0,infinity,exp(-x*1e15))', mpf(10)**-15),
    ('infinite', 'integral(x,1,infinity,1/x^2)', 1),
    ('infinite', 'integral(x,1,infinity,x^(-1.5))', 2),
    ('infinite', 'integral(x,1,infinity,x^(-1.1))', 10),
    ('infinite', 'integral(x,1,infinity,x^(-1.01))', 100),
    ('infinite', 'integral(x,10,infinity,1/(x*sqrt(x)))', 2 / sqrt(mpf(10))),
    ('infinite', 'integral(x,0,infinity,1/(1+x^2))', pi / 2),
    ('infinite', 'integral(x,-infinity,infinity,1/(1+x^2))', pi),
    ('infinite', 'integral(x,-infinity,0,exp(x))', 1),
    ('infinite', 'integral(x,infinity,0,exp(-x))', -1),
    ('infinite', 'integral(x,-infinity,infinity,exp(-x^2))', sqrt(pi)),
    ('infinite', 'integral(x,-infinity,infinity,normpdf(x))', 1),
    ('infinite', 'integral(x,-infinity,1.96,normpdf(x))', ncdf(mpf('1.96'))),
    ('infinite', 'integral(x,0,infinity,x^2*exp(-x))', 2),
    ('infinite', 'integral(x,0,infinity,x^10*exp(-x))', factorial(10)),
    ('infinite', 'integral(x,0,infinity,x^3/(exp(x)-1))', pi**4 / 15),
    ('infinite', 'integral(x,0,infinity,x/(exp(x)+1))', pi**2 / 12),
    ('infinite', 'integral(x,0,infinity,exp(-x)*ln(x))', -euler),
    ('infinite', 'integral(x,0,infinity,ln(x)/(1+x^2))', 0),
    ('infinite', 'integral(x,0,infinity,exp(-x)/sqrt(x))', sqrt(pi)),
    ('infinite', 'integral(x,0,infinity,1/(sqrt(x)*(1+x)))', pi),
    ('infinite', 'integral(x,0,infinity,exp(-sqrt(x)))', 2),
    ('infinite', 'integral(x,0,infinity,exp(-x^0.25))', 4 * factorial(3)),
    ('infinite', 'integral(x,1,infinity,exp(-x)/x)', e1(1)),
    ('infinite', 'integral(x,2,infinity,ln(x)/x^2)', (log(mpf(2)) + 1) / 2),
    ('infinite', 'integral(x,1,infinity,1/sqrt(x^4-1))', beta(mpf(1) / 4, h) / 4),
    ('infinite', 'integral(x,-infinity,infinity,1/cosh(x))', pi),
    ('infinite', 'integral(x,0,infinity,1/(exp(x)+exp(-x)))', pi / 4),
    ('infinite', 'integral(x,-infinity,infinity,exp(x)/(1+exp(x))^2)', 1),
    ('infinite', 'integral(x,5,infinity,1/(x^2-4))', log(mpf(7) / 3) / 4),
    ('infinite', 'integral(x,1e10,infinity,1/x^2)', mpf(10)**-10),
    ('infinite', 'integral(x,0,infinity,1/(x^2+1e-12))', pi / 2 * 10**6),
    ('infinite', 'integral(x,0,infinity,besselk(0,x))', pi / 2),
    ('infinite', 'integral(t,0,infinity,erfc(t))', 1 / sqrt(pi)),
    # ---- sharp or far-away peaks
    ('peak', 'integral(x,-infinity,infinity,exp(-(x-1000)^2/2))', sqrt(2 * pi)),
    ('peak', 'integral(x,-infinity,infinity,exp(-(x+250)^2/2))', sqrt(2 * pi)),
    ('peak', 'integral(x,-infinity,infinity,normpdf((x-100)/3)/3)', 1),
    ('peak', 'integral(x,0,infinity,exp(-(x-5000)^2/2))', sqrt(2 * pi)),
    ('peak', 'integral(x,-infinity,infinity,exp(-(x*1e5)^2))', sqrt(pi) / 10**5),
    ('peak', 'integral(x,0,1,exp(-((x-0.3)*1000)^2))', sqrt(pi) / 1000),
    ('peak', 'integral(x,0,1,exp(-((x-0.61803)*3000)^2))', sqrt(pi) / 3000),
    ('peak', 'integral(x,0,1,1+exp(-((x-0.3)*1000)^2))', 1 + sqrt(pi) / 1000),
    ('peak', 'integral(x,-1,1,1/(x^2+1e-8))', 2 * 10**4 * atan(mpf(10)**4)),
    ('peak', 'integral(x,0,1,1/((x-0.37)^2+1e-10))', 10**5 * (atan(mpf('0.63') * 10**5) + atan(mpf('0.37') * 10**5))),
    ('peak', 'integral(x,0,1,exp(-1e6*x))', (1 - exp(-mpf(10)**6)) / 10**6),
    ('peak', 'integral(x,0,1,exp(1000*(x-1)))', (1 - exp(-mpf(1000))) / 1000),
    ('peak', 'integral(x,0,1000000,exp(-x))', 1),
    ('peak', 'integral(x,0,10000,exp(-(x-7000)^2/2))', sqrt(2 * pi)),
    # ---- oscillating
    ('wave', 'integral(x,0,100,exp(-x)*sin(1000*x))', (1000 - exp(-mpf(100)) * (sin(mpf(100000)) + 1000 * cos(mpf(100000)))) / mpf(1000001)),
    ('wave', 'integral(x,0,infinity,exp(-x)*sin(1000*x))', mpf(1000) / 1000001),
    ('wave', 'integral(x,0,infinity,exp(-x)*cos(5*x))', mpf(1) / 26),
    ('wave', 'integral(x,0,1,sin(500*x))', (1 - cos(mpf(500))) / 500),
    ('wave', 'integral(x,0,1,cos(2000*x))', sin(mpf(2000)) / 2000),
    ('wave', 'integral(x,0,10,sin(x^2))', sqrt(pi / 2) * fresnels(10 * sqrt(2 / pi))),
    ('wave', 'integral(x,0,100,besselj(0,x))', Q(lambda x: besselj(0, x), list(range(0, 101, 4)))),
    ('wave', 'integral(x,0,pi,cos(20*sin(x)))', pi * besselj(0, 20)),
    ('wave', 'integral(x,-infinity,infinity,exp(-x^2)*cos(10*x))', sqrt(pi) * exp(-mpf(25))),
    ('wave', 'integral(x,0,infinity,sin(x)/x)', pi / 2),
    ('wave', 'integral(x,0,infinity,sin(x^2))', sqrt(pi / 8)),
    ('wave', 'integral(x,0,infinity,cos(x)/(1+x^2))', pi / (2 * e)),
    ('wave', 'integral(x,0,infinity,sin(x)/sqrt(x))', sqrt(pi / 2)),
    ('wave', 'integral(x,1,infinity,sin(x)/x^2)', sin(mpf(1)) - ci(1)),
    ('wave', 'integral(x,0,1,sin(1/x))', sin(mpf(1)) - ci(1)),
    ('wave', 'integral(x,-infinity,infinity,cos(x)/(1+x^2))', pi / e),
    # ---- one integral inside another
    ('nested', 'integral(x,0,1,integral(y,0,x,x*y))', mpf(1) / 8),
    ('nested', 'integral(x,0,1,integral(y,0,1,exp(x*y)))', ei(1) - euler),
    ('nested', 'integral(x,0,1,integral(y,0,x,integral(z,0,y,1)))', mpf(1) / 6),
    ('nested', 'integral(x,-1,1,integral(y,-sqrt(1-x^2),sqrt(1-x^2),1))', pi),
    ('nested', 'integral(x,0,1,sum(k,1,20,x^k))', sum(mpf(1) / (k + 1) for k in range(1, 21))),
    ('nested', 'integral(x,0,infinity,exp(-x)*integral(y,0,x,y))', 1),
    # ---- no value at all
    ('diverges', 'integral(x,0,1,1/x)', D),
    ('diverges', 'integral(x,0,1,1/x^2)', D),
    ('diverges', 'integral(x,0,1,x^(-1.001))', D),
    ('diverges', 'integral(x,0,1,1/(1-x))', D),
    ('diverges', 'integral(x,0,1,1/(1-x^2))', D),
    ('diverges', 'integral(x,0,1,1/(x-0.3))', D),
    ('diverges', 'integral(x,0,1,1/(x-0.3)^2)', D),
    ('diverges', 'integral(x,0,2,1/abs(x^2-2))', D),
    ('diverges', 'integral(x,-1,2,1/x)', D),
    ('diverges', 'integral(x,-1,1,1/x)', D),
    ('diverges', 'integral(x,-1,1,1/x^2)', D),
    ('diverges', 'integral(x,0,pi,tan(x))', D),
    ('diverges', 'integral(x,0,pi/2,tan(x))', D),
    ('diverges', 'integral(x,0,pi,1/sin(x))', D),
    ('diverges', 'integral(x,0,1,1/(x*ln(x)))', D),
    ('diverges', 'integral(x,1,2,1/ln(x))', D),
    ('diverges', 'integral(x,0,infinity,1)', D),
    ('diverges', 'integral(x,0,infinity,x)', D),
    ('diverges', 'integral(x,1,infinity,1/x)', D),
    ('diverges', 'integral(x,1,infinity,1/sqrt(x))', D),
    ('diverges', 'integral(x,2,infinity,1/(x*ln(x)))', D),
    ('diverges', 'integral(x,0,infinity,1/(1+x))', D),
    ('diverges', 'integral(x,0,infinity,exp(x))', D),
    ('diverges', 'integral(x,-infinity,infinity,x)', D),
    ('diverges', 'integral(x,-infinity,infinity,exp(-x))', D),
    ('diverges', 'integral(x,0,infinity,1/x^2)', D),
    ('diverges', 'integral(x,0,infinity,sin(x))', D),
    ('diverges', 'integral(x,0,infinity,x*sin(x))', D),
    ('diverges', 'integral(x,0,infinity,sin(x)^2)', D),
    # ---- converges, but far too slowly to be worked out in floating point: a number must not be shown unless right
    ('hard', 'integral(x,2,infinity,1/(x*ln(x)^2))', 1 / log(mpf(2))),
    ('hard', 'integral(x,0,0.5,1/(x*ln(x)^2))', 1 / log(mpf(2))),
    ('hard', 'integral(x,0,1,(1-x)^(-0.99))', 100),
    ('hard', 'integral(x,0,infinity,sin(x)^2/x^2)', pi / 2),
    ('hard', 'integral(x,0,infinity,besselj(0,x))', 1),
    ('hard', 'integral(x,-infinity,infinity,exp(-(x-1e9)^2))', sqrt(pi)),
    ('hard', 'integral(x,0,1,exp(-((x-0.3)*1e9)^2))', sqrt(pi) / 10**9),
    ('hard', 'integral(x,0,infinity,cos(x)*ln(x)/sqrt(x))', -sqrt(pi / 2) * (euler + pi / 2 + 2 * log(mpf(2)))),
    ('hard', 'integral(x,0,1,sin(1/x)/x)', pi / 2 - si(1)),
    # ---- a weak singular point, or a kink, anywhere inside
    *[('inside', f'integral(x,{a},{b},abs(x-({c}))^({p}))', ((mpf(c) - mpf(a)) ** (mpf(p) + 1) + (mpf(b) - mpf(c)) ** (mpf(p) + 1)) / (mpf(p) + 1)) for a, b, c, p in (
        ('-1', '1', '-0.569121', '-0.0540848'), ('-1', '1', '-0.706158', '0.6709547'), ('-1', '1', '0.037686', '-0.0131781'), ('-1', '1', '-0.560249', '-0.0971581'),
        ('-1', '1', '0.019749', '-0.064849'), ('-1', '1', '-0.152927', '-0.0154326'), ('-1', '1', '0.428813', '0.3166664'), ('-0.122', '282.758', '208.08781', '-0.0617'))],
    ('inside', 'integral(x,-2.961,113.199,ln(abs(x-51.735778))+20)', sum(d * (log(d) - 1) for d in (mpf('54.696778'), mpf('61.463222'))) + 20 * mpf('116.16')),
    # ---- a jump right beside an end
    ('edge', 'integral(x,-3,3,if(x<2.99986,0.0591641,2*x))', mpf('0.0591641') * mpf('5.99986') + 9 - mpf('2.99986') ** 2),
    ('edge', 'integral(x,0,3,if(x<2.9999,1,2))', mpf('3.0001')),
    ('edge', 'integral(x,0,1,if(x<0.0001,2,1))', mpf('1.0001')),
    ('edge', 'integral(x,-2,1,if(x<-1.9997,0.2,4)*(x+2)^(-0.5))', 2 * (mpf('0.2') * sqrt(mpf('0.0003')) + 4 * (sqrt(mpf(3)) - sqrt(mpf('0.0003'))))),
    ('edge', 'integral(x,1,3,if(x<2.99999,1,2)*(3-x)^(-0.75))', 4 * (mpf(2) ** mpf('0.25') + mpf('0.00001') ** mpf('0.25'))),
    ('edge', 'integral(x,1,infinity,if(x<1000,1,5)/x^2)', mpf('1.004')),
    # ---- no real value on part of the range
    ('undefined', 'integral(x,-1,1,sqrt(x))', 'undefined'),
    ('undefined', 'integral(x,-1,1,ln(x))', 'undefined'),
]
out = []
seen = set()
for g, ex, v in C:
    assert ex not in seen, ex
    seen.add(ex)
    c = {'group': g, 'expr': ex, 'want': v if isinstance(v, str) else float(mpf(v))}
    if 'cos(10*x)' in ex:
        c['abs'] = 1e-15  # the area of |f| is 1e11 times the answer: this is what rounding leaves
    out.append(c)
print('[\n' + ',\n'.join(' ' + json.dumps(c) for c in out) + '\n]')
