// Zero-dependency LVGLUI virtual-clock sensor simulator example (lvglui-sim-v1).
//
// Run together with headless rendering:
//   node cli/lvglui.mjs render --project <dir> \
//     --sim "node examples/demo-sensor/sim_sensor.mjs" \
//     --sim-duration 2000 --tick-ms 16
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
while (t < durationMs) {
  seq += 1;
  const temp = Number((22.0 + Math.sin((seq + seed) * 0.6) * 4.5).toFixed(1));
  const hum = Number((48.0 + Math.cos(seq * 0.4) * 6.0).toFixed(1));
  emit({
    set: { temp, hum, online: true },
    push: [
      { topic: 'pulse', value: 70 + (seq % 12) },
      { topic: 'log', value: `sample#${seq}@${t}ms` },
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
  t = Number(ack?.t ?? t + stepMs);
  if (ack?.done) break;
}

emit({ done: true });
rl.close();
