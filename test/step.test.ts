// STEP round trip: write meshes with writeSTEP, read them back through OpenCascade,
// and check the reimported solid matches (volume, watertight, face merging).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'manifold-3d';
import { weld } from '../src/core/mesh';
import { fromManifold, toManifold, cutByPlanes, planeFrom } from '../src/core/ops';
import { isSTEP, parseSTEP, writeSTEP, type Occt } from '../src/core/step';

const require = createRequire(import.meta.url);
const occt: Occt = await require('occt-import-js')();
const wasm = await Module(); wasm.setup();
const { Manifold } = wasm;

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failed++; };

function roundTrip(name: string, solid: InstanceType<typeof Manifold>) {
  const mesh = fromManifold(solid);
  const bytes = writeSTEP([mesh], name);
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  check(isSTEP(buf), `${name}: recognised as STEP`);
  const text = new TextDecoder().decode(bytes);
  const faces = (text.match(/ADVANCED_FACE\(/g) ?? []).length;
  const soups = parseSTEP(occt, buf);
  const back = soups.map((s) => toManifold(wasm, weld(s)));
  const vol = back.reduce((s, m) => s + m.volume(), 0);
  const ok = back.every((m) => m.status() === 'NoError');
  const rel = Math.abs(vol - solid.volume()) / solid.volume();
  check(ok && rel < 1e-4, `${name}: ${mesh.indices.length / 3} tris -> ${faces} faces, ${(bytes.length / 1024).toFixed(0)} KB, volume ${solid.volume().toFixed(1)} -> ${vol.toFixed(1)}`);
  return { faces, bodies: back.length };
}

// a box must collapse to 6 planar faces
check(roundTrip('box', Manifold.cube([40, 30, 20])).faces === 6, 'box: 6 faces');
// face with a hole (FACE_BOUND inner loops)
roundTrip('frame', Manifold.cube([100, 80, 10]).subtract(Manifold.cube([60, 40, 30]).translate([20, 20, -10])));
// curved surface: every triangle its own face
roundTrip('sphere', Manifold.sphere(20, 64));
// tilted cut through a cylinder, like a real part
const cyl = Manifold.cylinder(60, 25, 25, 96);
const [lower] = cutByPlanes(cyl, [planeFrom(2, 20, 10, [0, 0, 30])]);
roundTrip('cut cylinder', toManifold(wasm, lower.mesh));
// two separate shells in one mesh -> two solids
const two = Manifold.cube([10, 10, 10]).add(Manifold.cube([10, 10, 10]).translate([30, 0, 0]));
check(roundTrip('two shells', two).bodies === 2, 'two shells: two bodies');

// real CAD file from the occt test suite, with units in metres
const dir = 'node_modules/occt-import-js/test/testfiles';
const cube = readFileSync(`${dir}/cube-units/cube-m.step`);
const soups = parseSTEP(occt, cube.buffer.slice(cube.byteOffset, cube.byteOffset + cube.byteLength) as ArrayBuffer);
const m = toManifold(wasm, weld(soups[0]));
const bb = m.boundingBox();
check(soups.length === 1 && Math.abs(bb.max[0] - bb.min[0] - 1000) < 1e-3, `cube-m.step: ${soups.length} body, ${(bb.max[0] - bb.min[0]).toFixed(1)} mm wide (metres -> mm)`);
const rc = readFileSync(`${dir}/rounded-cube/rounded-cube.step`);
const rsoups = parseSTEP(occt, rc.buffer.slice(rc.byteOffset, rc.byteOffset + rc.byteLength) as ArrayBuffer);
const rm = toManifold(wasm, weld(rsoups[0]));
check(rm.status() === 'NoError', `rounded-cube.step: watertight after tessellation, ${rsoups[0].length / 9} tris, volume ${rm.volume().toFixed(1)}`);

if (failed) { console.log(`${failed} STEP checks failed`); process.exit(1); }
