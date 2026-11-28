import Module from 'manifold-3d';
import { fromManifold, toManifold } from '../src/core/ops';
import { repairMesh, describeRepair } from '../src/core/repair';

const w = await Module(); w.setup();
const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };

// a sphere-ish part with a missing face, a flipped face and a doubled face
const good = fromManifold(w.Manifold.cylinder(30, 10, 10, 24).add(w.Manifold.cube([30, 5, 5])));
const idx = Array.from(good.indices);
const tri = (t: number) => idx.slice(3 * t, 3 * t + 3);
const broken = [...tri(1).reverse(), ...tri(2), ...tri(2)];
for (let t = 3; t < idx.length / 3; t++) broken.push(...tri(t)); // triangle 0 left out: a hole
const mesh = { positions: good.positions, indices: new Uint32Array(broken) };

let failed = false;
try { toManifold(w, mesh).delete(); } catch { failed = true; }
assert(failed, 'the broken mesh should not load as-is');

const { mesh: fixed, report } = repairMesh(mesh);
console.log(describeRepair(report), report);
const m = toManifold(w, fixed);
const want = w.Manifold.cylinder(30, 10, 10, 24).add(w.Manifold.cube([30, 5, 5])).volume();
console.log('volume', m.volume().toFixed(1), 'expected', want.toFixed(1));
assert(Math.abs(m.volume() - want) / want < 0.01, 'repaired volume should match');
assert(report.holes === 1 && report.flipped === 1 && report.dropped === 1, 'report counts');

// an inside-out mesh gets turned outward
const inverted = { positions: good.positions, indices: new Uint32Array(idx.map((_, i) => idx[i - (i % 3) + 2 - (i % 3)])) };
const out = repairMesh(inverted);
assert(toManifold(w, out.mesh).volume() > 0 && out.report.flipped === idx.length / 3, 'inside-out mesh should be flipped');
console.log('repair ok');
