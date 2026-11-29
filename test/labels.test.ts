// Engraved face numbers, part links, assembly order, project files and estimates.
import Module from 'manifold-3d';
import { cutBodies, planeFrom, toParts } from '../src/core/ops';
import { placeConnectors, applyConnectors, DEFAULT_CLEARANCE, type ConnectorType } from '../src/core/connectors';
import { engraveLabels, faceLinks } from '../src/core/labels';
import { assemblyOrder } from '../src/core/assembly';
import { estimate } from '../src/core/estimate';
import { writeProject, readProject } from '../src/project';
import { zipSync, strToU8 } from 'fflate';

const w = await Module(); w.setup();
const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };

function split(type: ConnectorType | 'none', labels: boolean) {
  const solid = w.Manifold.cube([300, 60, 40]);
  const planes = [planeFrom(0, 0, 0, [100, 0, 0]), planeFrom(0, 0, 0, [200, 0, 0])];
  const settings = { type, clearance: DEFAULT_CLEARANCE, maxPerFace: 4, minPart: 20 };
  const { connectors } = placeConnectors(w, solid, planes, settings);
  const applied = applyConnectors(w, cutBodies(solid, planes), planes, connectors, DEFAULT_CLEARANCE);
  const used = connectors.filter((c) => applied.used.has(c.id));
  const marks = labels ? engraveLabels(w, solid, applied.bodies, planes, used, DEFAULT_CLEARANCE) : [];
  const parts = toParts(applied.bodies);
  const links = faceLinks(parts, planes, marks, used.filter((c) => c.type === 'dovetail'));
  return { parts, marks, links, used };
}

for (const type of ['peg', 'dowel', 'dovetail', 'none'] as const) {
  const plain = split(type, false), marked = split(type, true);
  const lost = plain.parts.reduce((s, p) => s + p.volume, 0) - marked.parts.reduce((s, p) => s + p.volume, 0);
  console.log(`${type}: ${marked.marks.length} labels, ${marked.links.length} links ${JSON.stringify(marked.links.map((l) => [l.a, l.b, l.label, !!l.slide]))}, ${lost.toFixed(1)} mm³ engraved`);
  assert(marked.parts.length === 3, `${type}: three parts`);
  assert(marked.marks.length === 2, `${type}: one label per cut face`);
  assert(lost > 1, `${type}: labels remove material`);
  assert(marked.links.length === 2 && marked.links.every((l) => l.label && Math.abs(l.a - l.b) === 1), `${type}: links pair neighbouring parts`);
  if (type === 'dovetail') {
    assert(marked.links.every((l) => l.slide), 'dovetail links carry the slide');
    const order = assemblyOrder(3, marked.links);
    assert(order.order.length === 3 && order.stuck.length === 0, 'parallel dovetails assemble in some order');
  }
}

// crossing dovetails that slide different ways can't both go on last
const stuck = assemblyOrder(3, [
  { plane: 0, a: 0, b: 1, slide: [0, 0, 1] },
  { plane: 1, a: 1, b: 2, slide: [0, 1, 0] },
  { plane: 2, a: 0, b: 2, slide: [1, 0, 0] },
]);
assert(stuck.stuck.length > 0, 'conflicting slides leave a part stuck');

// project round trip, STEP model kept as STEP
const model = new TextEncoder().encode('ISO-10303-21;\nHEADER;').buffer as ArrayBuffer;
const p = readProject<{ bed: number[] }>(writeProject({ name: 'rook', fileName: 'rook.step', model, state: { bed: [256, 256, 256] } }).buffer as ArrayBuffer);
assert(p.fileName === 'rook.step' && p.name === 'rook' && p.model.byteLength === model.byteLength && p.state.bed?.[0] === 256, 'project round trip');
// legacy STL Splitter project
const legacy = zipSync({
  'project.json': strToU8(JSON.stringify({ version: 1, name: 'arch', state: { scale: 1, bed: [220, 220, 250], margin: 2, minPart: 20, design: { specs: [{ axis: 0, pos: 200, tiltA: 0, tiltB: 0 }] } } })),
  'model.stl': new Uint8Array(84),
});
const l = readProject<{ specs: unknown[]; bed: number[] }>(legacy.buffer as ArrayBuffer);
assert(l.fileName === 'arch.stl' && l.state.specs?.length === 1 && l.state.bed?.[0] === 220, 'legacy .stlsplit project');

// estimate: a 20 mm cube at 15 % infill
const cube = toParts([w.Manifold.cube([20, 20, 20])])[0];
const e = estimate(cube.mesh, cube.volume, { material: 'PLA', infill: 0.15, flow: 10 });
assert(e.grams > 3 && e.grams < 8 && e.hours > 0, `estimate looks sane (${e.grams.toFixed(1)} g)`);
console.log('labels ok');
