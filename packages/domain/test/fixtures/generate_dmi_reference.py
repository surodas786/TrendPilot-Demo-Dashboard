"""
Reference values for the Wilder DMI (+DI, -DI, ADX) used by packages/domain/test/dmiFilter.test.ts.

Reference implementation: TA-Lib (C library, Python wrapper `TA-Lib`), functions PLUS_DI, MINUS_DI
and ADX. TA-Lib uses Wilder smoothing with ONE period for DI and ADX, so references exist for the
period pairs (14, 14) and (10, 10). TA-Lib seeds Wilder's running sums slightly differently from
TrendPilot (it sums period-1 values and then applies one smoothing step), so early values differ by
design; after the warm-up the seed's influence decays as (1 - 1/n)^k and the series converge.

Candles: deterministic, synthetic 5-minute OHLC around 2650 (XAU-like scale), produced by the LCG
below. They are not market data; they exist so anyone can regenerate the same file:

    pip install "TA-Lib>=0.6" numpy
    python generate_dmi_reference.py > dmi_reference_talib.json

Generated 9 Dec 2026 with TA-Lib 0.8.4 / numpy 2.5.5.
"""
import json
import sys

import numpy as np
import talib

COUNT = 600
START = 1796688000000  # 2026-12-08T00:00:00Z (ms), 5-minute bars
STEP = 300000


def lcg(seed):
    x = seed
    while True:
        x = (x * 1103515245 + 12345) % 2147483648
        yield x / 2147483648


def candles(seed=20261209):
    r = lcg(seed)
    close = 2650.0
    out = []
    for i in range(COUNT):
        # Regimes: trend up, range, trend down, range (so ADX moves through low and high values).
        drift = [0.35, 0.0, -0.4, 0.05][(i // 150) % 4]
        o = close
        close = max(1.0, o + drift + (next(r) - 0.5) * 3.0)
        h = max(o, close) + next(r) * 1.5
        l = min(o, close) - next(r) * 1.5
        out.append({"openTime": START + i * STEP, "open": f"{o:.2f}", "high": f"{h:.2f}", "low": f"{l:.2f}", "close": f"{close:.2f}"})
    return out


def main():
    cs = candles()
    h = np.array([float(c["high"]) for c in cs])
    l = np.array([float(c["low"]) for c in cs])
    c = np.array([float(c["close"]) for c in cs])
    ref = {}
    for n in (14, 10):
        adx = talib.ADX(h, l, c, timeperiod=n)
        pdi = talib.PLUS_DI(h, l, c, timeperiod=n)
        mdi = talib.MINUS_DI(h, l, c, timeperiod=n)
        ref[str(n)] = [
            {"index": i, "adx": float(adx[i]), "plusDi": float(pdi[i]), "minusDi": float(mdi[i])}
            for i in range(len(cs))
            if not (np.isnan(adx[i]) or np.isnan(pdi[i]) or np.isnan(mdi[i]))
        ]
    json.dump({
        "source": "TA-Lib " + talib.__version__ + " (PLUS_DI, MINUS_DI, ADX); see generate_dmi_reference.py",
        "intervalMinutes": 5,
        "candles": cs,
        "reference": ref,
    }, sys.stdout, indent=0)


if __name__ == "__main__":
    main()
