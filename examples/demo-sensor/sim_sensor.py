"""Virtual-clock sensor simulator for examples/demo-sensor (lvglui-sim-v1).

Run with:
  lvglui render --project . \
    --sim "python -u examples/demo-sensor/sim_sensor.py" \
    --sim-duration 2000 --tick-ms 16 --strict-sim

No installation is needed: lvglui automatically appends sdk/python to
PYTHONPATH for simulator child processes.
"""

import math

from lvglui_sim import duration_ms, push, seed, send, wait

step_ms = 250
total_ms = duration_ms()
t = 0
seq = 0
while t < total_ms:
    seq += 1
    temp = round(22.0 + math.sin((seq + seed()) * 0.6) * 4.5, 1)
    lux = 320 + (seq % 5) * 40
    status = "OK" if temp < 26.0 else "WARM"
    send(temp=temp, lux=lux, status=status)
    push("pulse", 70 + (seq % 12))
    if not wait(step_ms):
        break
    t += step_ms
