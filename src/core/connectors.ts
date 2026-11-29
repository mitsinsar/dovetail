// Connectors: auto-placement on cut faces + boolean application to parts.
import type { CrossSection, Manifold, ManifoldToplevel, Mat4, SimplePolygon } from 'manifold-3d';
import type { Plane, Vec3 } from './ops';

export type ConnectorType = 'peg' | 'dowel' | 'dovetail';

export interface Connector {
  id: string;
  plane: number; // index into the plane list
  type: ConnectorType;
  at: Vec3; // centre on the cut plane, world mm
  radius: number; // peg/dowel radius; dovetail half of the narrow width
  depth: number; // how far it reaches into each side
  slide: Vec3; // dovetail slide direction (unit, in plane); unused otherwise
  length: number; // dovetail tenon length along `slide`
  clearance?: number; // per-connector override (mm per side)
  angle?: number; // dovetail flare of each side, degrees (default 15)
}

/** Sizes auto-placement aims for; faces too small for them get smaller ones. */
export interface ConnectorSizes {
  peg: { diameter: number; depth: number };
  dowel: { diameter: number; depth: number }; // depth into each side
  dovetail: { width: number; depth: number; angle: number }; // width at the face, flare in degrees
}

export const DEFAULT_SIZES: ConnectorSizes = {
  peg: { diameter: 8, depth: 8 },
  dowel: { diameter: 6, depth: 10 },
  dovetail: { width: 10, depth: 8, angle: 15 },
};

export interface ConnectorSettings {
  type: ConnectorType | 'none';
  clearance: Record<ConnectorType, number>; // mm per side
  maxPerFace: number;
  minPart: number;
  sizes?: ConnectorSizes; // DEFAULT_SIZES when left out
}

export const DEFAULT_CLEARANCE: Record<ConnectorType, number> = { peg: 0.15, dowel: 0.1, dovetail: 0.25 };
const WALL = 1.2; // min material around a hole
export const DOVETAIL_ANGLE = 15;
/** Sideways growth of a dovetail per mm of depth. */
export const flareOf = (c: { angle?: number }) => Math.tan(((c.angle ?? DOVETAIL_ANGLE) * Math.PI) / 180);
const DOVE_WALL = 1.6; // mm of face kept each side of a dovetail slot

// ---------- small vector helpers ----------
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => mul(a, 1 / (Math.hypot(...a) || 1));

/** Orthonormal in-plane basis (u, v) for normal n. u is horizontal when possible. */
export function planeBasis(n: Vec3): [Vec3, Vec3] {
  const ref: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = norm(cross(ref, n));
  return [u, cross(n, u)];
}

/** Column-major matrix mapping local (x, y, z) to world x*a + y*b + z*c + t. */
function frame(a: Vec3, b: Vec3, c: Vec3, t: Vec3): Mat4 {
  return [...a, 0, ...b, 0, ...c, 0, ...t, 1] as Mat4;
}
/** Inverse of an orthonormal frame (world -> local). */
function inverseFrame(a: Vec3, b: Vec3, c: Vec3, t: Vec3): Mat4 {
  return [a[0], b[0], c[0], 0, a[1], b[1], c[1], 0, a[2], b[2], c[2], 0, -dot(a, t), -dot(b, t), -dot(c, t), 1] as Mat4;
}

// ---------- 2D helpers ----------
function pointInPolys(x: number, y: number, polys: SimplePolygon[]) {
  let inside = false; // even-odd over all contours handles holes
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function centroid(polys: SimplePolygon[]): [number, number] {
  let a = 0, cx = 0, cy = 0;
  for (const p of polys) {
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const f = p[j][0] * p[i][1] - p[i][0] * p[j][1];
      a += f; cx += (p[j][0] + p[i][0]) * f; cy += (p[j][1] + p[i][1]) * f;
    }
  }
  return a ? [cx / (3 * a), cy / (3 * a)] : [0, 0];
}

/** Largest inset distance at which the region still has area (≈ half its thinnest width). */
function maxInset(region: CrossSection): number {
  const b = region.bounds();
  let lo = 0, hi = Math.min(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 2;
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) / 2;
    const r = region.offset(-mid);
    if (r.isEmpty() || r.area() < 1e-4) hi = mid; else lo = mid;
    r.delete();
  }
  return lo;
}

/** Spread k points inside `polys` (grid candidates + farthest-point sampling from the middle). */
function spreadPoints(polys: SimplePolygon[], k: number, minGap: number, seed: [number, number]): [number, number][] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of polys) for (const [x, y] of p) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const step = Math.max((maxX - minX) / 40, (maxY - minY) / 40, 0.25);
  const cands: [number, number][] = [];
  for (let x = minX; x <= maxX; x += step) for (let y = minY; y <= maxY; y += step) if (pointInPolys(x, y, polys)) cands.push([x, y]);
  if (!cands.length) return [];
  const d2 = (a: [number, number], b: [number, number]) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  const first = pointInPolys(seed[0], seed[1], polys) ? seed : cands.reduce((m, c) => (d2(c, seed) < d2(m, seed) ? c : m));
  if (k === 1) return [first];
  // for k > 1 start from the two extremes of the long axis, then fill in
  const chosen: [number, number][] = [];
  let far = cands.reduce((m, c) => (d2(c, first) > d2(m, first) ? c : m));
  chosen.push(far);
  while (chosen.length < k) {
    let best: [number, number] | null = null, bestD = -1;
    for (const c of cands) {
      const d = Math.min(...chosen.map((q) => d2(c, q)));
      if (d > bestD) { bestD = d; best = c; }
    }
    if (!best || Math.sqrt(bestD) < minGap) break;
    chosen.push(best);
    far = best;
  }
  return chosen;
}

/** Cross-section of the solid on a plane, in that plane's (u, v) coordinates. */
export function planeSection(solid: Manifold, plane: Plane) {
  const n = plane.normal;
  const [u, v] = planeBasis(n);
  const origin = mul(n, plane.offset);
  const local = solid.transform(inverseFrame(u, v, n, origin));
  const cs = local.slice(0);
  local.delete();
  return { cs, u, v, n, origin };
}

/**
 * Pieces of a cut face once the other cuts are taken into account: the face is
 * split along each other plane's trace, so every piece belongs to one pair of parts.
 */
export function faceRegions(wasm: ManifoldToplevel, section: CrossSection, planes: Plane[], k: number, u: Vec3, v: Vec3): CrossSection[] {
  let regions = section.decompose();
  const pl = planes[k], BIG = 1e5;
  planes.forEach((q, j) => {
    // trace of plane q on plane k, in (u, v) coords: a x + b y = c
    const a = dot(q.normal, u), b = dot(q.normal, v), len = Math.hypot(a, b);
    if (j === k || len < 1e-6) return;
    const c = (q.offset - dot(q.normal, pl.normal) * pl.offset) / len, na = a / len, nb = b / len;
    const p0 = [na * c, nb * c], t = [-nb, na];
    const half = (side: number) => wasm.CrossSection.ofPolygons([[
      [p0[0] - t[0] * BIG, p0[1] - t[1] * BIG], [p0[0] + t[0] * BIG, p0[1] + t[1] * BIG],
      [p0[0] + t[0] * BIG + side * na * BIG, p0[1] + t[1] * BIG + side * nb * BIG],
      [p0[0] - t[0] * BIG + side * na * BIG, p0[1] - t[1] * BIG + side * nb * BIG],
    ]], 'NonZero');
    const halves = [half(1), half(-1)];
    regions = regions.flatMap((r) => {
      const out = halves.flatMap((h) => { const x = r.intersect(h); const parts = x.decompose(); x.delete(); return parts; })
        .filter((x) => { if (x.isEmpty()) { x.delete(); return false; } return true; });
      r.delete();
      return out;
    });
    halves.forEach((h) => h.delete());
  });
  return regions;
}

// ---------- auto placement ----------
/**
 * Connectors for every piece of every cut face (see faceRegions), so each pair
 * of parts that touch gets joined. Dovetails go where the face is wide enough,
 * shrunk to fit if need be; pieces too small for one get pegs instead.
 */
export function placeConnectors(wasm: ManifoldToplevel, solid: Manifold, planes: Plane[], s: ConnectorSettings): { connectors: Connector[]; skipped: number } {
  const out: Connector[] = [];
  let skipped = 0;
  if (s.type === 'none') return { connectors: out, skipped };
  const sizes = s.sizes ?? DEFAULT_SIZES;
  // space claimed by connectors so far, so a dovetail doesn't cross one on another cut near a corner
  // (connectors on the same cut but another piece of it sit in other parts and can't meet)
  const taken: Box[] = [];
  // every piece of every cut face, smallest first: a small piece has few spots that fit, so it picks
  // before a big neighbour's connectors take the shared corner
  const pieces: { pi: number; region: CrossSection; area: number; u: Vec3; v: Vec3; n: Vec3; to3: (x: number, y: number) => Vec3 }[] = [];
  planes.forEach((plane, pi) => {
    const { cs, u, v, n, origin } = planeSection(solid, plane);
    const to3 = (x: number, y: number) => add(origin, add(mul(u, x), mul(v, y)));
    for (const region of faceRegions(wasm, cs, planes, pi, u, v)) {
      const area = region.area();
      if (area < 4) region.delete(); else pieces.push({ pi, region, area, u, v, n, to3 });
    }
    cs.delete();
  });
  pieces.sort((a, b) => a.area - b.area);
  for (const { pi, region, u, v, n, to3 } of pieces) {
    const t = maxInset(region);
    const polys = region.toPolygons();

    if (s.type === 'dovetail') {
      const dts = placeDovetails(polys, u, v, n, to3, {
        ...sizes.dovetail, depth: Math.min(sizes.dovetail.depth, depthCap(s.minPart)), clearance: s.clearance.dovetail, max: s.maxPerFace,
      }, taken.filter((t) => t.plane !== pi));
      if (dts.length) {
        for (const dt of dts) {
          const c: Connector = { ...dt, id: `${pi}-${out.length}`, plane: pi };
          out.push(c); taken.push({ ...connectorBox(c, n, s.clearance.dovetail), plane: pi });
        }
        region.delete(); continue;
      }
      // otherwise fall through to a peg
    }
    const type: ConnectorType = s.type === 'dowel' ? 'dowel' : 'peg';
    const clr = s.clearance[type], want = sizes[type];
    const r = Math.min(want.diameter / 2, (t - WALL - clr) * 0.8);
    if (r < 1.2) { skipped++; region.delete(); continue; }
    const inset = region.offset(-(r + clr + WALL));
    if (inset.isEmpty()) { skipped++; inset.delete(); region.delete(); continue; }
    const ip = inset.toPolygons();
    const b = inset.bounds();
    const long = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]);
    const k = Math.max(1, Math.min(s.maxPerFace, 1 + Math.floor(long / (r * 7))));
    // a smaller peg than asked for gets proportionally shorter
    const depth = Math.max(3, Math.min(depthCap(s.minPart), want.depth * (r / (want.diameter / 2))));
    // seed at the deepest point of the region so a single connector sits in the thickest spot
    const deep = region.offset(-t * 0.9);
    const seed = deep.isEmpty() ? centroid(ip) : centroid(deep.toPolygons());
    deep.delete();
    for (const [x, y] of spreadPoints(ip, k, r * 4, seed)) {
      const c: Connector = { id: `${pi}-${out.length}`, plane: pi, type, at: to3(x, y), radius: round(r), depth: round(depth), slide: u, length: 0 };
      out.push(c); taken.push({ ...connectorBox(c, n, clr), plane: pi });
    }
    inset.delete();
    region.delete();
  }
  // list them cut by cut, as before
  out.sort((a, b) => a.plane - b.plane);
  return { connectors: out, skipped };
}

type Pt = [number, number];
/** An oriented box: centre, three unit axes and the half size along each. */
interface Box { c: Vec3; axes: [Vec3, Vec3, Vec3]; half: number[]; plane?: number }

/** How far a dovetail slot runs past its tenon, so it opens out of a part that flares out below the face. */
const slotOverrun = (depth: number) => 2 * depth + 4;

/**
 * World box around what a connector cuts or adds (slot, hole, tenon, peg). A slot's overrun past the
 * tenon is left out: it only removes material where the part bulges past the face, never at a crossing cut.
 */
function connectorBox(c: Connector, n: Vec3, clr: number): Box {
  if (c.type === 'dovetail') {
    const across = norm(cross(c.slide, n));
    return { c: c.at, axes: [c.slide, across, n], half: [c.length / 2, c.radius + c.depth * flareOf(c) + clr, c.depth + clr] };
  }
  const [u, v] = planeBasis(n), r = c.radius + clr;
  return { c: c.at, axes: [u, v, n], half: [r, r, c.depth + clr] };
}
/** Material kept between connectors on different faces, so the corner between two slots isn't a sliver. */
const CORNER_WALL = 3;
/** Whether two boxes, each grown by half the corner wall, overlap (separating axis test). */
function boxesMeet(a: Box, b: Box) {
  const g = CORNER_WALL / 2, ha = a.half.map((x) => x + g), hb = b.half.map((x) => x + g);
  const d = add(b.c, mul(a.c, -1));
  const tests: Vec3[] = [...a.axes, ...b.axes];
  for (const x of a.axes) for (const y of b.axes) { const cz = cross(x, y); if (Math.hypot(...cz) > 1e-6) tests.push(norm(cz)); }
  for (const t of tests) {
    const ra = a.axes.reduce((s, x, i) => s + ha[i] * Math.abs(dot(x, t)), 0);
    const rb = b.axes.reduce((s, x, i) => s + hb[i] * Math.abs(dot(x, t)), 0);
    if (Math.abs(dot(d, t)) >= ra + rb) return false;
  }
  return true;
}
interface DoveWant { width: number; depth: number; angle: number; clearance: number; max: number }
interface DoveSpot { o: number; p: number; q: number; scale: number; half: number }

/** Where the line across = o runs through material, as [from, to] intervals along the slide. */
function chords(edges: [Pt, Pt][], o: number): [number, number][] {
  const xs: number[] = [];
  for (const [a, b] of edges) {
    if ((a[1] > o) !== (b[1] > o)) xs.push(a[0] + ((o - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
  }
  xs.sort((x, y) => x - y);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]);
  return out;
}

/** True if no face edge enters the box [p, q] × [o - h, o + h] (along × across), i.e. the box is all material. */
function clear(edges: [Pt, Pt][], p: number, q: number, o: number, h: number) {
  const x0 = p, x1 = q, y0 = o - h, y1 = o + h;
  for (const [a, b] of edges) {
    // Liang–Barsky: does the segment have a piece of positive length strictly inside the box?
    let t0 = 0, t1 = 1;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const tests: [number, number][] = [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]];
    let out = false;
    for (const [pp, qq] of tests) {
      if (Math.abs(pp) < 1e-12) { if (qq <= 1e-6) { out = true; break; } continue; }
      const r = qq / pp;
      if (pp < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r);
      if (t0 >= t1) { out = true; break; }
    }
    if (!out && (t1 - t0) * Math.hypot(dx, dy) > 1e-3) return false;
  }
  return true;
}

/** Spots on one slide direction, best first: (across offset, chord along the slide, size). */
function doveSpots(polys: SimplePolygon[], s: Pt, w: DoveWant): DoveSpot[] {
  const a: Pt = [-s[1], s[0]];
  const edges: [Pt, Pt][] = [];
  let lo = Infinity, hi = -Infinity;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const P = (q: Pt): Pt => [q[0] * s[0] + q[1] * s[1], q[0] * a[0] + q[1] * a[1]];
      const e: [Pt, Pt] = [P(poly[j] as Pt), P(poly[i] as Pt)];
      edges.push(e);
      lo = Math.min(lo, e[0][1]); hi = Math.max(hi, e[0][1]);
    }
  }
  const flare = Math.tan((w.angle * Math.PI) / 180);
  const halfAt = (scale: number) => (w.width * scale) / 2 + w.depth * scale * flare + w.clearance + DOVE_WALL;
  const spots: DoveSpot[] = [];
  const steps = Math.min(80, Math.max(8, Math.ceil(hi - lo)));
  for (let i = 1; i < steps; i++) {
    const o = lo + ((hi - lo) * i) / steps;
    for (const [p, q] of chords(edges, o)) {
      if (q - p < 2) continue;
      // the ends of the chord may run out past a curved or slanted rim: the tenon is trimmed to the
      // part and the slot opens out through the side, so only the middle has to be all material
      const fits = (scale: number) => {
        const h = halfAt(scale), end = Math.min((q - p) * 0.2, h);
        return clear(edges, p + end, q - end, o, h);
      };
      let scale = 1;
      if (!fits(1)) {
        // biggest size that fits, to within 2 %, but no smaller than 2 mm deep and wide
        let lo = Math.max(2 / w.depth, 2 / w.width), hi = 1;
        if (lo >= 1 || !fits(lo)) continue;
        while (hi - lo > 0.02) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
        scale = lo;
      }
      spots.push({ o, p, q, scale, half: halfAt(scale) });
    }
  }
  return spots;
}

/** Pick up to `max` spread-out, non-overlapping spots, biggest and most central first. */
function pickSpots(spots: DoveSpot[], max: number, centre: Pt): DoveSpot[] {
  if (!spots.length) return [];
  const best = Math.max(...spots.map((x) => x.scale));
  const good = spots.filter((x) => x.scale >= best * 0.8);
  const mid = (x: DoveSpot): Pt => [(x.p + x.q) / 2, x.o];
  const d = (x: DoveSpot, y: Pt) => Math.hypot(mid(x)[0] - y[0], mid(x)[1] - y[1]);
  const big = good.filter((x) => x.scale >= best * 0.95);
  const first = big.reduce((m, x) => (d(x, centre) < d(m, centre) ? x : m));
  const overlaps = (x: DoveSpot, y: DoveSpot) => x.p < y.q && y.p < x.q && Math.abs(x.o - y.o) < x.half + y.half;
  // how many fit: one per ~6 tenon widths across the face
  const lo = Math.min(...good.map((x) => x.o)), hi = Math.max(...good.map((x) => x.o));
  const want = Math.max(1, Math.min(max, 1 + Math.floor((hi - lo) / (first.half * 6))));
  if (want === 1) return [first];
  // spread evenly across the face, each in the middle of its own share, so none hugs an edge
  // (the edge is often where another cut crosses, and a slot there leaves a thin corner)
  const chosen: DoveSpot[] = [];
  for (let i = 0; i < want; i++) {
    const target: Pt = [centre[0], lo + ((hi - lo) * (i + 0.5)) / want];
    let pick: DoveSpot | null = null, gap = Infinity;
    for (const x of good) {
      if (chosen.some((c) => overlaps(x, c))) continue;
      // close to the target across the face; a smaller size costs as much as being a tenon width off
      const g = Math.abs(x.o - target[1]) + Math.abs(mid(x)[0] - target[0]) * 0.25 + (1 - x.scale / best) * first.half * 10;
      if (g < gap) { gap = g; pick = x; }
    }
    if (pick && Math.abs(pick.o - target[1]) < (hi - lo) / want) chosen.push(pick);
  }
  return chosen.length ? chosen : [first];
}

/**
 * Dovetails on one face piece. The slide runs vertically when Z lies in the
 * plane (prints and assembles naturally), else along whichever principal axis
 * holds bigger joints. Each tenon runs the full chord of the face it sits on.
 */
function placeDovetails(polys: SimplePolygon[], u: Vec3, v: Vec3, n: Vec3, to3: (x: number, y: number) => Vec3, w: DoveWant, taken: Box[]) {
  const [cx, cy] = centroid(polys);
  // candidate slides, preferred first: vertical when Z lies in the plane (prints and assembles naturally),
  // else the face's short then long principal axis; the plane's own axes as fallbacks for L- and ring-shaped faces
  const dirs: Pt[] = [];
  if (Math.abs(n[2]) < 0.15) {
    const up: Pt = norm2([u[2], v[2]]);
    dirs.push(up, [-up[1], up[0]]);
  } else {
    const m = moments(polys);
    const major = 0.5 * Math.atan2(2 * m.sxy, m.sxx - m.syy);
    dirs.push([Math.cos(major + Math.PI / 2), Math.sin(major + Math.PI / 2)], [Math.cos(major), Math.sin(major)]);
  }
  for (const d of [[1, 0], [0, 1]] as Pt[]) if (dirs.every((e) => Math.abs(e[0] * d[0] + e[1] * d[1]) < 0.985)) dirs.push(d);
  const options = dirs.map((s) => {
    const a: Pt = [-s[1], s[0]];
    const s3 = norm(add(mul(u, s[0]), mul(v, s[1])));
    const make = (x: DoveSpot) => {
      const m = (x.p + x.q) / 2;
      return {
        type: 'dovetail' as const, at: to3(s[0] * m + a[0] * x.o, s[1] * m + a[1] * x.o),
        radius: round((w.width * x.scale) / 2), depth: round(w.depth * x.scale), angle: w.angle,
        slide: s3, length: round(x.q - x.p + 2),
      };
    };
    // drop spots that would run into a connector already placed on another face
    // a spot that runs into a connector on another cut tries smaller sizes before giving up
    const minScale = Math.max(2 / w.depth, 2 / w.width);
    const meets = (x: DoveSpot) => { const b = connectorBox({ ...make(x), id: '', plane: 0 }, n, w.clearance); return taken.some((t) => boxesMeet(t, b)); };
    const free = doveSpots(polys, s, w).flatMap((x) => {
      for (let k = x.scale; k >= minScale; k *= 0.85) {
        const y = { ...x, scale: k, half: x.half - (x.scale - k) * (w.width / 2 + w.depth * Math.tan((w.angle * Math.PI) / 180)) };
        if (!meets(y)) return [y];
      }
      return [];
    });
    const picked = pickSpots(free, w.max, [cx * s[0] + cy * s[1], cx * a[0] + cy * a[1]]);
    return { picked: picked.map(make), // size counts first, count only a little: a direction that fits more dovetails only in the corners
    // beside a crossing cut must not beat one with a full-size dovetail in the middle
    score: picked.length ? Math.max(...picked.map((x) => x.scale)) + 0.1 * picked.length : 0 };
  });
  // the first direction wins unless another holds clearly bigger dovetails
  return options.reduce((best, o, i) => (o.score > best.score * (i ? 1.3 : 1) ? o : best), options[0]).picked;
}

const norm2 = (p: Pt): Pt => { const l = Math.hypot(p[0], p[1]) || 1; return [p[0] / l, p[1] / l]; };

/** Area, centroid and central second moments of a polygon set (holes wind the other way). */
function moments(polys: SimplePolygon[]) {
  let A = 0, cx = 0, cy = 0, xx = 0, yy = 0, xy = 0;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [x0, y0] = poly[j], [x1, y1] = poly[i];
      const c = x0 * y1 - x1 * y0;
      A += c / 2; cx += ((x0 + x1) * c) / 6; cy += ((y0 + y1) * c) / 6;
      xx += ((x0 * x0 + x0 * x1 + x1 * x1) * c) / 12;
      yy += ((y0 * y0 + y0 * y1 + y1 * y1) * c) / 12;
      xy += ((x0 * y1 + 2 * x0 * y0 + 2 * x1 * y1 + x1 * y0) * c) / 24;
    }
  }
  cx /= A; cy /= A;
  return { A, cx, cy, sxx: xx - A * cx * cx, syy: yy - A * cy * cy, sxy: xy - A * cx * cy };
}

/** Longest a connector may reach into a part, so it never comes out the far side of a thin one. */
const depthCap = (minPart: number) => Math.max(3, minPart * 0.8);

/** Room auto-split should leave per segment so protruding connectors still fit the bed. */
export function protrusionReserve(type: ConnectorType | 'none', minPart: number, sizes = DEFAULT_SIZES) {
  return type === 'peg' || type === 'dovetail' ? 2 * Math.min(depthCap(minPart), sizes[type].depth) : 0;
}

const round = (x: number) => Math.round(x * 100) / 100;

/** Area on a cut face other features (labels) must stay clear of: a disc, or with `across`, a band through `c`. */
export interface Keepout { c: Vec3; r: number; across?: Vec3 }

/** The part of the face a connector takes up, plus 1 mm. */
export function connectorKeepout(c: Connector, n: Vec3, clr: number): Keepout {
  if (c.type === 'dovetail') return { c: c.at, r: c.radius + c.depth * flareOf(c) + clr + 1, across: norm(cross(c.slide, n)) };
  return { c: c.at, r: c.radius + clr + (c.type === 'peg' ? 0 : WALL) + 1 };
}

/** Two parts meeting on a piece of a cut face: `a` on the normal side, `b` on the other. */
export interface FaceLink { plane: number; a: number; b: number; label?: number; slide?: Vec3 }

// ---------- application ----------
export interface AppliedResult { bodies: Manifold[]; pins: Manifold[]; used: Set<string> }

/** True if a tiny cube at p overlaps the body. */
function contains(wasm: ManifoldToplevel, body: Manifold, p: Vec3) {
  const bb = body.boundingBox();
  for (let k = 0; k < 3; k++) if (p[k] < bb.min[k] - 0.1 || p[k] > bb.max[k] + 0.1) return false;
  const probe = wasm.Manifold.cube([0.2, 0.2, 0.2], true).translate(p);
  const hit = body.intersect(probe);
  const yes = hit.volume() > 1e-6;
  probe.delete(); hit.delete();
  return yes;
}

/**
 * Apply connectors to the cut bodies. The body on the +normal side (A) gets
 * pegs/tenons; the body on the -normal side (B) gets matching holes/slots.
 * Dowels put holes in both and add a loose pin.
 */
export function applyConnectors(wasm: ManifoldToplevel, bodies: Manifold[], planes: Plane[], connectors: Connector[],
  clearance: Record<ConnectorType, number>): AppliedResult {
  const { Manifold, CrossSection } = wasm;
  const pins: Manifold[] = [];
  const used = new Set<string>();
  const seg = 32;

  for (const c of connectors) {
    const n = planes[c.plane]?.normal;
    if (!n) continue;
    const ia = bodies.findIndex((b) => contains(wasm, b, add(c.at, mul(n, 0.4))));
    const ib = bodies.findIndex((b) => contains(wasm, b, add(c.at, mul(n, -0.4))));
    if (ia < 0 || ib < 0 || ia === ib) continue;
    const clr = c.clearance ?? clearance[c.type];
    const [u, v] = planeBasis(n);
    const A = bodies[ia], B = bodies[ib];

    if (c.type === 'peg') {
      // right-handed frame with local z pointing into B (-n)
      const into = frame(v, u, mul(n, -1), c.at);
      const shaft = Manifold.cylinder(c.depth, c.radius, c.radius, seg).transform(into);
      const clipped = shaft.intersect(B); // never sticks out of a short neighbour
      const root = Manifold.cylinder(0.1, c.radius, c.radius, seg).translate([0, 0, -0.05]).transform(into);
      const peg = clipped.add(root);
      const hole = Manifold.cylinder(c.depth + clr + 0.05, c.radius + clr, c.radius + clr, seg).translate([0, 0, -0.05]).transform(into);
      bodies[ia] = A.add(peg);
      bodies[ib] = B.subtract(hole);
      shaft.delete(); clipped.delete(); root.delete(); peg.delete(); hole.delete();
    } else if (c.type === 'dowel') {
      const along = frame(u, v, n, c.at);
      const hole = Manifold.cylinder(2 * (c.depth + clr), c.radius + clr, c.radius + clr, seg, true).transform(along);
      bodies[ia] = A.subtract(hole);
      bodies[ib] = B.subtract(hole);
      hole.delete();
      pins.push(Manifold.cylinder(2 * c.depth - 0.6, c.radius, c.radius, seg, true).transform(along));
    } else {
      // trapezoid in (across, depth) space, extruded along the slide direction
      const across = norm(cross(c.slide, n)); // in-plane, perpendicular to slide
      const w = c.radius, d = c.depth, f = d * flareOf(c);
      const tri = CrossSection.ofPolygons([[[-w, -0.05], [w, -0.05], [w + f, d], [-w - f, d]]]);
      const slotCs = tri.offset(clr, 'Miter');
      const place = frame(across, mul(n, -1), c.slide, c.at); // y goes into B, z along the slide
      // a connector switched to dovetail by hand has no length yet: run it across the face (clipped to B below)
      const len = c.length > 0 ? c.length : 2000;
      const tenonRaw = Manifold.extrude(tri, len, 0, 0, [1, 1], true).transform(place);
      const tenon = tenonRaw.intersect(B); // only where B has material
      // the slot runs past the tenon far enough to open out of B where B flares out below the face,
      // but not so far that it cuts into the next wall along the line
      const slot = Manifold.extrude(slotCs, len + slotOverrun(d), 0, 0, [1, 1], true).transform(place);
      bodies[ia] = A.add(tenon);
      bodies[ib] = B.subtract(slot);
      tri.delete(); slotCs.delete(); tenonRaw.delete(); tenon.delete(); slot.delete();
    }
    A.delete(); B.delete();
    used.add(c.id);
  }
  return { bodies, pins, used };
}

// ---------- clearance test coupon ----------
export const COUPON_CLEARANCES = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3];

/**
 * One strip with a hole/slot per clearance (notches on the front edge count
 * 1..N), plus the matching key: a peg tab, a pin, or a dovetail tab.
 */
export function makeCoupon(wasm: ManifoldToplevel, type: ConnectorType, radius = 4, depth = 8, angle = DOVETAIL_ANGLE): { name: string; solid: Manifold }[] {
  const { Manifold, CrossSection } = wasm;
  const flare = flareOf({ angle });
  const seg = 48;
  const n = COUPON_CLEARANCES.length;
  const pitch = type === 'dovetail' ? radius * 2 + depth * flare * 2 + 8 : radius * 2 + 7;
  const width = type === 'dovetail' ? 20 : radius * 2 + 8;
  const height = depth + 3;
  let strip = Manifold.cube([pitch * n + 4, width, height]);
  COUPON_CLEARANCES.forEach((clr, i) => {
    const cx = 2 + pitch * (i + 0.5);
    if (type === 'dovetail') {
      // slot opens on the top face and runs through the strip along Y
      const w = radius, d = depth, f = d * flare;
      const cs = CrossSection.ofPolygons([[[-w, -0.05], [w, -0.05], [w + f, d], [-w - f, d]]]).offset(clr, 'Miter');
      const slot = Manifold.extrude(cs, width + 2).transform(frame([1, 0, 0], [0, 0, -1], [0, 1, 0], [cx, -1, height]));
      strip = strip.subtract(slot);
    } else {
      const hole = Manifold.cylinder(depth + 1, radius + clr, radius + clr, seg).translate([cx, width / 2, height - depth]);
      strip = strip.subtract(hole);
    }
    for (let m = 0; m <= i; m++) { // notch count = index + 1
      const notch = Manifold.cube([0.8, 1.2, 1.2]).translate([cx - (i * 1.6) / 2 + m * 1.6 - 0.4, -0.01, height - 1.2]);
      strip = strip.subtract(notch);
    }
  });
  const parts = [{ name: `coupon_${type}_strip`, solid: strip }];
  if (type === 'peg') {
    const base = Manifold.cube([radius * 2 + 8, radius * 2 + 8, 3]);
    parts.push({ name: 'coupon_peg_key', solid: base.add(Manifold.cylinder(depth, radius, radius, seg).translate([radius + 4, radius + 4, 3])) });
  } else if (type === 'dowel') {
    // pin printed lying flat would need supports; standing it up is fine at this size
    parts.push({ name: 'coupon_dowel_pin', solid: Manifold.cylinder(depth * 2 - 0.6, radius, radius, seg) });
  } else {
    const w = radius, d = depth, f = d * flare;
    const cs = CrossSection.ofPolygons([[[-w, 0], [w, 0], [w + f, d], [-w - f, d]]]);
    const tab = Manifold.extrude(cs, 20).transform(frame([1, 0, 0], [0, 0, 1], [0, -1, 0], [w + f + 4, 20, 3]));
    parts.push({ name: 'coupon_dovetail_key', solid: Manifold.cube([2 * (w + f) + 8, 20, 3]).add(tab) });
  }
  return parts;
}
