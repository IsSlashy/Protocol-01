// Test tooling (not product code). WP10f item 3: the exit crowd rule measured in simulation (test/wp10f.sim.ts); one JSON line per row
import { exitMeasure } from '../../../packages/pool-core/test/wp10f.sim.ts';
const users = (process.argv[2] ?? '60,200').split(',').map(Number);
const rules = (process.argv[3] ?? '0:0,1:19').split(',').map((s) => s.split(':').map(Number));
const N = Number(process.argv[4] ?? 300);
for (const u of users) for (const [min, spread] of rules) {
  const t0 = Date.now();
  const m = exitMeasure(u, min, spread, N);
  console.log(JSON.stringify({ others: u, min, spread, ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Math.round(v * 100) / 100])), ms: Date.now() - t0 }));
}
