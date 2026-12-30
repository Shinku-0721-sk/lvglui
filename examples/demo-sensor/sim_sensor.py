"""Virtual-clock sensor simulator for examples/demo-sensor (lvglui-sim-v1).

Run with:
  lvglui render --project . \
    --sim "python -u examples/demo-sensor/sim_sensor.py" \
    --sim-duration 2000 --tick-ms 16 --strict-sim

No installation is needed: lvglui automatically appends sdk/python to
PYTHONPATH for simulator child processes.
"""

import math

from lvglui_sim import duration_ms, last_events, push, seed, send, wait

step_ms = 250
total_ms = duration_ms()
t = 0
seq = 0
auto_mode = False
while t < total_ms:
    seq += 1
    if auto_mode:
        temp = round(21.0 + math.sin((seq + seed()) * 0.4) * 0.5, 1)
        status = "AUTO"
    else:
        temp = round(22.0 + math.sin((seq + seed()) * 0.6) * 4.5, 1)
        status = "OK" if temp < 26.0 else "WARM"
    lux = 320 + (seq % 5) * 40
    send(temp=temp, lux=lux, status=status)
    push("pulse", 70 + (seq % 12))
    cont = wait(step_ms)
    for ev in last_events():
        if ev.get("topic") == "auto_mode":
            auto_mode = bool(ev.get("value"))
    if not cont:
        break
    t += step_ms
