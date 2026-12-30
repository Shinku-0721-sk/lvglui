// Zero-dependency LVGLUI virtual-clock sensor simulator example (lvglui-sim-v1).
//
// Run together with headless rendering:
//   node cli/lvglui.mjs render --project <dir> \
//     --sim "node examples/demo-sensor/sim_sensor.mjs" \
//     --sim-duration 2000 --tick-ms 16 --strict-sim
//
// Demonstrates the active `for`-loop protocol:
//   - `set`: incremental KV updates (updates only the specified keys)
//   - `push`: FIFO ring-buffer messages (never overwritten before UI reads them)
//   - `wait`: lockstep virtual-clock advance (deterministic, faster than real time)

import readline from 'node:readline';

const durationMs = Number(process.env.LVGLUI_DURATION_MS || '2000');
const seed = Number(process.env.LVGLUI_SEED || '1');
const stepMs = 250;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const nextAck = () => new Promise((resolve) => rl.once('line', resolve));

function emit(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let t = 0;
let seq = 0;
let autoMode = false;
while (t < durationMs) {
  seq += 1;
  const temp = autoMode
    ? Number((21.0 + Math.sin((seq + seed) * 0.4) * 0.5).toFixed(1))
    : Number((22.0 + Math.sin((seq + seed) * 0.6) * 4.5).toFixed(1));
  const lux = 320 + (seq % 5) * 40;
  const status = autoMode ? 'AUTO' : (temp < 26.0 ? 'OK' : 'WARM');
  emit({
    set: { temp, lux, status },
    push: [
      { topic: 'pulse', value: 70 + (seq % 12) },
    ],
    wait: stepMs,
  });
  const line = await nextAck();
  let ack;
  try {
    ack = JSON.parse(line);
  } catch {
    break;
  }
  if (Array.isArray(ack?.events)) {
    for (const ev of ack.events) {
      if (ev?.topic === 'auto_mode') autoMode = Boolean(ev.value);
    }
  }
  t = Number(ack?.t ?? t + stepMs);
  if (ack?.done) break;
}

emit({ done: true });
rl.close();
