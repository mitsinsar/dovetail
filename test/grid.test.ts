// Every pair of neighbouring parts gets a connector, also where cuts cross and on hollow parts.
import Module from 'manifold-3d';
import { cutBodies, planeFrom, toParts } from '../src/core/ops';
import { placeConnectors, applyConnectors, DEFAULT_CLEARANCE, type ConnectorType } from '../src/core/connectors';

const w = await Module(); w.setup();
const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };

function joined(name: string, solid: InstanceType<typeof w.Manifold>, planes: ReturnType<typeof planeFrom>[], type: ConnectorType) {
  const settings = { type, clearance: DEFAULT_CLEARANCE, maxPerFace: 4, minPart: 20 };
  const { connectors } = placeConnectors(w, solid, planes, settings);
  const bodies = cutBodies(solid, planes);
  const vols = bodies.map((b) => b.volume());
  const before = toParts(bodies);
  // parts whose boxes share a face patch (enough for axis-aligned test cuts)
  const pairs = new Set<string>();
  before.forEach((a, i) => before.forEach((b, j) => {
    if (j <= i) return;
    const ov = [0, 1, 2].map((k) => Math.min(a.bbox.max[k], b.bbox.max[k]) - Math.max(a.bbox.min[k], b.bbox.min[k]));
    if (ov.filter((o) => Math.abs(o) < 0.01).length === 1 && ov.every((o) => o > -0.01) && ov.filter((o) => o > 5).length === 2) pairs.add(`${i}-${j}`);
  }));
  // which pairs a connector actually lands between: probe each side like applyConnectors does
  const applied = applyConnectors(w, cutBodies(solid, planes), planes, connectors, DEFAULT_CLEARANCE);
  const used = connectors.filter((c) => applied.used.has(c.id));
  const hit = new Set<string>();
  for (const c of used) {
    const n = planes[c.plane].normal;
    const side = (s: number) => before.findIndex((p) => {
      const q = [0, 1, 2].map((k) => c.at[k] + n[k] * s);
      return [0, 1, 2].every((k) => q[k] >= p.bbox.min[k] - 0.01 && q[k] <= p.bbox.max[k] + 0.01);
    });
    hit.add(`${Math.min(side(0.4), side(-0.4))}-${Math.max(side(0.4), side(-0.4))}`);
  }
  const missing = [...pairs].filter((p) => !hit.has(p));
  // no slot may cut a part in two, and every part keeps most of its material
  applied.bodies.forEach((b, i) => {
    const pieces = b.decompose();
    assert(pieces.length === 1, `${name} ${type}: part ${i} stays in one piece (${pieces.length})`);
    pieces.forEach((x) => x.delete());
    assert(b.volume() > vols[i] * 0.8, `${name} ${type}: part ${i} keeps its material`);
  });
  console.log(`${name} ${type}: ${pairs.size} touching pairs, ${used.length} connectors, missing ${JSON.stringify(missing)}`);
  return missing;
}

// a block cut into 3 columns and 2 rows: every face is crossed by another cut
const block = w.Manifold.cube([300, 120, 200]);
const grid = [planeFrom(0, 0, 0, [100, 0, 0]), planeFrom(0, 0, 0, [200, 0, 0]), planeFrom(2, 0, 0, [0, 0, 100])];
for (const t of ['dovetail', 'peg'] as const) assert(joined('grid', block, grid, t).length === 0, `grid ${t}: every pair joined`);

// a hollow box (6 mm walls, open top) cut into quarters and a lid row: faces are rings and thin strips
const box = w.Manifold.cube([240, 160, 120]).subtract(w.Manifold.cube([228, 148, 120]).translate([6, 6, 6]));
const quarters = [planeFrom(0, 0, 0, [120, 0, 0]), planeFrom(1, 0, 0, [0, 80, 0]), planeFrom(2, 0, 0, [0, 0, 60])];
for (const t of ['dovetail', 'peg'] as const) assert(joined('box', box, quarters, t).length === 0, `box ${t}: every pair joined`);

// a ring face: a thick tube cut across
const tube = w.Manifold.cylinder(150, 50, 50, 64).subtract(w.Manifold.cylinder(150, 30, 30, 64));
assert(joined('tube', tube, [planeFrom(2, 0, 0, [0, 0, 75])], 'dovetail').length === 0, 'tube: joined');
console.log('grid ok');
