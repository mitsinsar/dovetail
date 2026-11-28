// STEP (ISO 10303) import and export.
// Import tessellates the B-rep with OpenCascade (occt-import-js, loaded lazily).
// Export writes each mesh as a faceted MANIFOLD_SOLID_BREP in AP214, merging
// coplanar neighbouring triangles into single planar faces, so flat cut faces
// open in CAD as one face instead of hundreds of triangles.
import type { IndexedMesh } from './mesh';

/** The subset of the occt-import-js module we use. */
export interface Occt {
  ReadStepFile(content: Uint8Array, params: object | null): {
    success: boolean;
    meshes: { attributes: { position: { array: ArrayLike<number> } }; index: { array: ArrayLike<number> } }[];
  };
}

/** Tessellation fine enough for printing: 0.01 mm chordal error, ~6° per segment on curves. */
const TESSELLATION = { linearUnit: 'millimeter', linearDeflectionType: 'absolute_value', linearDeflection: 0.01, angularDeflection: 0.1 };

/** True when the bytes start like a STEP file. */
export function isSTEP(buf: ArrayBuffer): boolean {
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 64)));
  return head.trimStart().startsWith('ISO-10303-21');
}

/** Tessellate a STEP file into one triangle soup (9 floats per triangle) per body, in mm. */
export function parseSTEP(occt: Occt, buf: ArrayBuffer): Float32Array[] {
  const res = occt.ReadStepFile(new Uint8Array(buf), TESSELLATION);
  if (!res.success) throw new Error('Could not read this STEP file');
  const soups = res.meshes.map(({ attributes, index }) => {
    const p = attributes.position.array, ix = index.array;
    const out = new Float32Array(ix.length * 3);
    for (let i = 0; i < ix.length; i++) {
      const v = ix[i] * 3;
      out[i * 3] = p[v]; out[i * 3 + 1] = p[v + 1]; out[i * 3 + 2] = p[v + 2];
    }
    return out;
  }).filter((s) => s.length > 0);
  if (soups.length === 0) throw new Error('This STEP file has no solid geometry');
  return soups;
}

// ---------------------------------------------------------------- export

const PLANE_TOL = 1e-4; // mm: max distance of a vertex from a merged face's plane
const NORMAL_TOL = 1e-6; // 1 - cos(angle) between normals of merged triangles

/** STEP REAL: always has a decimal point, no exponent for ordinary values. */
function real(v: number, digits = 6): string {
  if (Math.abs(v) < 0.5 * 10 ** -digits) return '0.';
  let s = String(Math.round(v * 10 ** digits) / 10 ** digits);
  if (s.includes('e')) s = v.toExponential(digits).replace(/e/, 'E');
  else if (!s.includes('.')) s += '.';
  return s;
}

/** Escape a string for a STEP literal (apostrophes doubled, ASCII only). */
function str(s: string): string {
  return `'${s.replace(/[^\x20-\x7e]/g, '_').replace(/'/g, "''").replace(/\\/g, '\\\\')}'`;
}

class Writer {
  lines: string[] = [];
  n = 0;
  add(e: string): number { this.lines.push(`#${++this.n}=${e};`); return this.n; }
  point(x: number, y: number, z: number) { return this.add(`CARTESIAN_POINT('',(${real(x)},${real(y)},${real(z)}))`); }
  dir(x: number, y: number, z: number) { return this.add(`DIRECTION('',(${real(x, 10)},${real(y, 10)},${real(z, 10)}))`); }
}

/**
 * Group triangles into planar faces. Returns a face id per triangle plus the
 * face plane (unit normal). Degenerate triangles join a neighbouring face.
 */
function planarFaces(p: Float32Array, ix: Uint32Array, twin: Int32Array) {
  const nt = ix.length / 3;
  const normals = new Float64Array(nt * 3);
  const degenerate = new Uint8Array(nt);
  for (let t = 0; t < nt; t++) {
    const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-10) { degenerate[t] = 1; continue; }
    normals[t * 3] = nx / len; normals[t * 3 + 1] = ny / len; normals[t * 3 + 2] = nz / len;
  }
  const face = new Int32Array(nt).fill(-1);
  const planes: { n: [number, number, number]; seed: number }[] = [];
  const onPlane = (t: number, nx: number, ny: number, nz: number, d: number) => {
    for (let k = 0; k < 3; k++) {
      const v = ix[t * 3 + k] * 3;
      if (Math.abs(p[v] * nx + p[v + 1] * ny + p[v + 2] * nz - d) > PLANE_TOL) return false;
    }
    return true;
  };
  const stack: number[] = [];
  const grow = (seed: number, nx: number, ny: number, nz: number) => {
    const id = planes.length;
    planes.push({ n: [nx, ny, nz], seed });
    const v0 = ix[seed * 3] * 3;
    const d = p[v0] * nx + p[v0 + 1] * ny + p[v0 + 2] * nz;
    face[seed] = id;
    stack.push(seed);
    while (stack.length) {
      const t = stack.pop()!;
      for (let e = 0; e < 3; e++) {
        const u = twin[t * 3 + e];
        if (u < 0) continue;
        const o = (u / 3) | 0;
        if (face[o] !== -1) continue;
        const same = degenerate[o]
          || normals[o * 3] * nx + normals[o * 3 + 1] * ny + normals[o * 3 + 2] * nz > 1 - NORMAL_TOL;
        if (same && onPlane(o, nx, ny, nz, d)) { face[o] = id; stack.push(o); }
      }
    }
  };
  for (let t = 0; t < nt; t++) {
    if (face[t] === -1 && !degenerate[t]) grow(t, normals[t * 3], normals[t * 3 + 1], normals[t * 3 + 2]);
  }
  // degenerate triangles no face could absorb become their own faces on a nominal plane
  for (let t = 0; t < nt; t++) if (face[t] === -1) grow(t, 0, 0, 1);
  return { face, planes };
}

/** Write one or more meshes as a single-part AP214 STEP file in millimetres. */
export function writeSTEP(meshes: IndexedMesh[], name = 'part'): Uint8Array {
  const w = new Writer();
  const date = new Date().toISOString().slice(0, 19);
  const ctx = w.add(`APPLICATION_CONTEXT('core data for automotive mechanical design processes')`);
  w.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#${ctx})`);
  const pctx = w.add(`PRODUCT_CONTEXT('',#${ctx},'mechanical')`);
  const prod = w.add(`PRODUCT(${str(name)},${str(name)},'',(#${pctx}))`);
  w.add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(#${prod}))`);
  const form = w.add(`PRODUCT_DEFINITION_FORMATION('','',#${prod})`);
  const dctx = w.add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${ctx},'design')`);
  const pdef = w.add(`PRODUCT_DEFINITION('design','',#${form},#${dctx})`);
  const pshape = w.add(`PRODUCT_DEFINITION_SHAPE('','',#${pdef})`);
  const len = w.add(`(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))`);
  const ang = w.add(`(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))`);
  const sol = w.add(`(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())`);
  const unc = w.add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-04),#${len},'distance_accuracy_value','confusion accuracy')`);
  const gctx = w.add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((#${len},#${ang},#${sol}))REPRESENTATION_CONTEXT('Context3D','3D'))`);
  const origin = w.add(`AXIS2_PLACEMENT_3D('',#${w.point(0, 0, 0)},#${w.dir(0, 0, 1)},#${w.dir(1, 0, 0)})`);

  const solids: number[] = [];
  for (const mesh of meshes) solids.push(...writeSolids(w, mesh, name));
  const rep = w.add(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(name)},(${[origin, ...solids].map((i) => `#${i}`).join(',')}),#${gctx})`);
  w.add(`SHAPE_DEFINITION_REPRESENTATION(#${pshape},#${rep})`);

  const header = [
    'ISO-10303-21;',
    'HEADER;',
    `FILE_DESCRIPTION(('Dovetail export'),'2;1');`,
    `FILE_NAME(${str(name)},'${date}',(''),(''),'Dovetail','Dovetail','');`,
    `FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));`,
    'ENDSEC;',
    'DATA;',
  ];
  const text = [...header, ...w.lines, 'ENDSEC;', 'END-ISO-10303-21;', ''].join('\n');
  return new TextEncoder().encode(text);
}

/** Emit one MANIFOLD_SOLID_BREP per connected shell of the mesh; returns their ids. */
function writeSolids(w: Writer, mesh: IndexedMesh, name: string): number[] {
  const { positions: p, indices: ix } = mesh;
  const nt = ix.length / 3, nv = p.length / 3;
  if (nt === 0) return [];

  // half-edge e = t*3+k runs ix[t*3+k] -> ix[t*3+(k+1)%3]; twin[e] is the opposite half-edge
  const key = (a: number, b: number) => a * nv + b;
  const byKey = new Map<number, number>();
  for (let e = 0; e < nt * 3; e++) byKey.set(key(ix[e], ix[e - (e % 3) + ((e % 3) + 1) % 3]), e);
  const twin = new Int32Array(nt * 3).fill(-1);
  for (let e = 0; e < nt * 3; e++) {
    const a = ix[e], b = ix[e - (e % 3) + ((e % 3) + 1) % 3];
    twin[e] = byKey.get(key(b, a)) ?? -1;
  }
  const head = (e: number) => ix[e - (e % 3) + ((e % 3) + 1) % 3];

  const { face, planes } = planarFaces(p, ix, twin);

  // shared topology: vertex points and one edge curve per undirected boundary edge
  const vtx = new Int32Array(nv).fill(-1);
  const pts = new Int32Array(nv).fill(-1);
  const vertex = (i: number) => {
    if (vtx[i] < 0) {
      pts[i] = w.point(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      vtx[i] = w.add(`VERTEX_POINT('',#${pts[i]})`);
    }
    return vtx[i];
  };
  const edgeCurve = new Map<number, number>(); // key(min,max) -> EDGE_CURVE id (oriented min -> max)
  const orientedEdge = (e: number) => {
    const a = ix[e], b = head(e);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const k = key(lo, hi);
    let ec = edgeCurve.get(k);
    if (ec === undefined) {
      const vl = vertex(lo), vh = vertex(hi);
      const dx = p[hi * 3] - p[lo * 3], dy = p[hi * 3 + 1] - p[lo * 3 + 1], dz = p[hi * 3 + 2] - p[lo * 3 + 2];
      const l = Math.hypot(dx, dy, dz) || 1;
      const vec = w.add(`VECTOR('',#${w.dir(dx / l, dy / l, dz / l)},${real(l)})`);
      const line = w.add(`LINE('',#${pts[lo]},#${vec})`);
      ec = w.add(`EDGE_CURVE('',#${vl},#${vh},#${line},.T.)`);
      edgeCurve.set(k, ec);
    }
    return w.add(`ORIENTED_EDGE('',*,*,#${ec},${a === lo ? '.T.' : '.F.'})`);
  };

  // boundary half-edges of each face, bucketed by face
  const boundary: number[][] = planes.map(() => []);
  for (let e = 0; e < nt * 3; e++) {
    const t = (e / 3) | 0;
    const o = twin[e] < 0 ? -1 : face[(twin[e] / 3) | 0];
    if (o !== face[t]) boundary[face[t]].push(e);
  }

  // connected shells via union-find over faces
  const parent = planes.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let e = 0; e < nt * 3; e++) {
    if (twin[e] < 0) continue;
    const a = find(face[(e / 3) | 0]), b = find(face[(twin[e] / 3) | 0]);
    if (a !== b) parent[a] = b;
  }

  const shellFaces = new Map<number, number[]>();
  for (let f = 0; f < planes.length; f++) {
    const loops = traceLoops(boundary[f], ix, head);
    if (loops.length === 0) continue;
    const [nx, ny, nz] = planes[f].n;
    // outer loop: the one enclosing the largest area counter-clockwise around the normal
    let outer = 0, best = -Infinity;
    loops.forEach((loop, i) => {
      let ax = 0, ay = 0, az = 0;
      for (const e of loop) {
        const a = ix[e] * 3, b = head(e) * 3;
        ax += p[a + 1] * p[b + 2] - p[a + 2] * p[b + 1];
        ay += p[a + 2] * p[b] - p[a] * p[b + 2];
        az += p[a] * p[b + 1] - p[a + 1] * p[b];
      }
      const area = ax * nx + ay * ny + az * nz;
      if (area > best) { best = area; outer = i; }
    });
    const bounds = loops.map((loop, i) => {
      const el = w.add(`EDGE_LOOP('',(${loop.map((e) => `#${orientedEdge(e)}`).join(',')}))`);
      return w.add(`${i === outer ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',#${el},.T.)`);
    });
    const s = ix[planes[f].seed * 3];
    vertex(s);
    const ref = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0]; // any direction not parallel to the normal
    const d = ref[0] * nx + ref[1] * ny + ref[2] * nz;
    const rx = ref[0] - d * nx, ry = ref[1] - d * ny, rz = ref[2] - d * nz, rl = Math.hypot(rx, ry, rz);
    const ax = w.add(`AXIS2_PLACEMENT_3D('',#${pts[s]},#${w.dir(nx, ny, nz)},#${w.dir(rx / rl, ry / rl, rz / rl)})`);
    const plane = w.add(`PLANE('',#${ax})`);
    const af = w.add(`ADVANCED_FACE('',(${bounds.map((b) => `#${b}`).join(',')}),#${plane},.T.)`);
    const root = find(f);
    if (!shellFaces.has(root)) shellFaces.set(root, []);
    shellFaces.get(root)!.push(af);
  }

  const solids: number[] = [];
  let i = 0;
  for (const faces of shellFaces.values()) {
    const shell = w.add(`CLOSED_SHELL('',(${faces.map((f) => `#${f}`).join(',')}))`);
    const label = shellFaces.size > 1 ? `${name}_${++i}` : name;
    solids.push(w.add(`MANIFOLD_SOLID_BREP(${str(label)},#${shell})`));
  }
  return solids;
}

/** Chain a face's boundary half-edges into closed loops. */
function traceLoops(edges: number[], ix: Uint32Array, head: (e: number) => number): number[][] {
  const out = new Map<number, number[]>(); // start vertex -> outgoing boundary half-edges
  for (const e of edges) {
    const a = ix[e];
    if (!out.has(a)) out.set(a, []);
    out.get(a)!.push(e);
  }
  const used = new Set<number>();
  const loops: number[][] = [];
  for (const start of edges) {
    if (used.has(start)) continue;
    const loop: number[] = [];
    let e = start;
    while (!used.has(e)) {
      used.add(e);
      loop.push(e);
      if (head(e) === ix[start]) break; // closed
      const next = out.get(head(e))?.find((n) => !used.has(n));
      if (next === undefined) break;
      e = next;
    }
    loops.push(loop);
  }
  return loops;
}
