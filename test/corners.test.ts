import Module from 'manifold-3d';
import { autoSplit, addCornerCuts } from '../src/core/autosplit';
import { rodFrame } from './rodframe';

const w = await Module(); w.setup();
const { Manifold } = w;
const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };
const bed256 = { bed: [256, 256, 256] as [number, number, number], margin: 2, minPart: 20 };

function run(name: string, solid: any, opts = bed256) {
  const t0 = Date.now();
  const grid = autoSplit(solid, opts).cuts;
  const r = addCornerCuts(w, solid, grid, opts);
  const fmt = (cs: typeof grid) => cs.map((c) => 'XYZ'[c.axis] + c.pos.toFixed(1)).join(' ');
  console.log(`${name}: grid ${fmt(grid)} | +${fmt(r.added) || 'none'} | plates ${r.platesBefore} → ${r.platesAfter} (${Date.now() - t0} ms)`);
  return r;
}

// on a 220 bed the L-shaped corners hog the plates; a cut just inside a side rail frees one
const rods = run('rod frame 650×955, 220 bed', rodFrame(w, 650, 955, 10), { ...bed256, bed: [220, 220, 250] });
assert(rods.platesAfter < rods.platesBefore, 'corner cuts should save the rod frame a plate');
assert(rods.added.length > 0 && rods.added.every((c) => c.axis === 0 && ((c.pos > 9 && c.pos < 13) || (c.pos > 637 && c.pos < 641))), 'cuts sit just past the side rails');
const low = run('rod frame 650×955, 200 tall bed', rodFrame(w), { ...bed256, bed: [256, 256, 200] });
assert(low.platesAfter < low.platesBefore, 'low bed: corner cuts save plates');
const bars = run('bar frame 650×955', Manifold.cube([650, 955, 20]).subtract(Manifold.cube([610, 915, 40]).translate([20, 20, -10])));
assert(bars.platesAfter <= bars.platesBefore, 'never worse');
const block = run('block 600×300×100', Manifold.cube([600, 300, 100]));
assert(block.added.length === 0, 'a solid block has no corners to cut');
const arch = run('arch', Manifold.cube([400, 60, 180]).subtract(Manifold.cylinder(60, 120, 120, 64).rotate([90, 0, 0]).translate([200, 60, 0])));
assert(arch.added.length === 0, 'the arch already fits one plate');
console.log('corners ok');
