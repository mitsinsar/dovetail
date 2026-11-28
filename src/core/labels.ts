// Engraved numbers that pair up cut faces: every piece of every cut face gets a
// number, carved into both sides so the parts show what goes where. Labels sit
// where they clear the connectors, as close to the middle of the face as they can.
import type { CrossSection, Manifold, ManifoldToplevel, Mat4, SimplePolygon } from 'manifold-3d';
import type { Plane, Vec3 } from './ops';
import { containsPoint, type BBox, type IndexedMesh } from './mesh';
import { planeSection, connectorKeepout, DOVETAIL_FLARE, type Connector, type ConnectorType, type FaceLink } from './connectors';

export interface FaceLabel { plane: number; number: number; point: Vec3 }

export const LABEL_DEPTH = 0.6; // mm engraved into each face

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

const SEGMENTS7: Record<string, string> = {
  0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg',
};

/** Seven-segment digits `h` tall, centered on the origin, as CCW rectangles. */
function digits(text: string, h: number): SimplePolygon[] {
  const w = 0.6 * h, t = Math.max(0.8, 0.15 * h), gap = 0.3 * h;
  const total = text.length * w + (text.length - 1) * gap;
  const seg: Record<string, number[]> = {
    a: [0, h - t, w, h], d: [0, 0, w, t], g: [0, (h - t) / 2, w, (h + t) / 2],
    f: [0, h / 2 - t / 2, t, h], b: [w - t, h / 2 - t / 2, w, h], e: [0, 0, t, h / 2 + t / 2], c: [w - t, 0, w, h / 2 + t / 2],
  };
  return [...text].flatMap((ch, i) => [...SEGMENTS7[ch]].map((sg) => {
    const [x0, y0, x1, y1] = seg[sg], ox = -total / 2 + i * (w + gap), oy = -h / 2;
    return [[ox + x0, oy + y0], [ox + x1, oy + y0], [ox + x1, oy + y1], [ox + x0, oy + y1]] as SimplePolygon;
  }));
}
const textWidth = (text: string, h: number) => text.length * 0.6 * h + (text.length - 1) * 0.3 * h;

function inside(polys: SimplePolygon[], x: number, y: number) {
  let odd = false; // even-odd over all contours handles holes
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) odd = !odd;
    }
  }
  return odd;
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

/**
 * Pieces of a cut face once the other cuts are taken into account: the face is
 * split along each other plane's trace, so every piece belongs to one pair of parts.
 */
function faceRegions(wasm: ManifoldToplevel, section: CrossSection, planes: Plane[], k: number, u: Vec3, v: Vec3): CrossSection[] {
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

/** Index of the body that has material at p (a tiny probe cube). */
function bodyAt(wasm: ManifoldToplevel, bodies: Manifold[], p: Vec3) {
  return bodies.findIndex((body) => {
    const bb = body.boundingBox();
    for (let k = 0; k < 3; k++) if (p[k] < bb.min[k] - 0.1 || p[k] > bb.max[k] + 0.1) return false;
    const probe = wasm.Manifold.cube([0.2, 0.2, 0.2], true).translate(p);
    const hit = body.intersect(probe);
    const yes = hit.volume() > 1e-6;
    probe.delete(); hit.delete();
    return yes;
  });
}

/**
 * Number every piece of every cut face of `solid` and engrave the number into
 * the two bodies that meet there, reading right way round on each. Replaces
 * entries of `bodies` in place. Connectors already applied are kept clear of.
 */
export function engraveLabels(wasm: ManifoldToplevel, solid: Manifold, bodies: Manifold[], planes: Plane[], connectors: Connector[],
  clearance: Record<ConnectorType, number>): FaceLabel[] {
  const labels: FaceLabel[] = [];
  planes.forEach((pl, k) => {
    const n = pl.normal;
    const { cs: section, u, v } = planeSection(solid, pl);
    // text reads upright when the face is upright: "up" is world Z laid onto the face
    let up: Vec3 = [-n[0] * n[2], -n[1] * n[2], 1 - n[2] * n[2]];
    if (Math.hypot(...up) < 0.3) up = v;
    const ul = Math.hypot(...up);
    up = [up[0] / ul, up[1] / ul, up[2] / ul];
    const right = cross(up, n);
    const keep = connectors.filter((c) => c.plane === k).map((c) => connectorKeepout(c, n, c.clearance ?? clearance[c.type]));

    for (const region of faceRegions(wasm, section, planes, k, u, v)) {
      const text = String(labels.length + 1);
      const { min, max } = region.bounds();
      const [cx, cy] = centroid(region.toPolygons());
      let pick = null as { p: Vec3; h: number } | null;
      for (const h of [Math.min(10, Math.max(4, Math.min(max[0] - min[0], max[1] - min[1]) * 0.25)), 4]) {
        const R = Math.hypot(textWidth(text, h), h) / 2;
        const room = region.offset(-(R + 1.5), 'Round');
        const polys = room.toPolygons(), b = room.bounds();
        room.delete();
        const step = Math.max(0.5, Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]) / 30);
        let best = -Infinity;
        for (let x = b.min[0]; x <= b.max[0]; x += step) {
          for (let y = b.min[1]; y <= b.max[1]; y += step) {
            if (!inside(polys, x, y)) continue;
            const p: Vec3 = [0, 1, 2].map((i) => u[i] * x + v[i] * y + n[i] * pl.offset) as Vec3;
            const clear = Math.min(Infinity, ...keep.map((o) => {
              const d: Vec3 = [p[0] - o.c[0], p[1] - o.c[1], p[2] - o.c[2]];
              return (o.across ? Math.abs(dot(d, o.across)) : Math.hypot(...d)) - o.r;
            }));
            if (clear < R + 1) continue;
            // clear of connectors first, then close to the middle of the face
            const score = Math.min(clear, R + 4) * 1000 - Math.hypot(x - cx, y - cy);
            if (score > best) { best = score; pick = { p, h }; }
          }
        }
        if (pick) break;
      }
      region.delete();
      if (!pick) continue;
      const { p, h } = pick;
      const ia = bodyAt(wasm, bodies, p.map((x, i) => x + n[i] * (LABEL_DEPTH + 0.5)) as Vec3);
      const ib = bodyAt(wasm, bodies, p.map((x, i) => x - n[i] * (LABEL_DEPTH + 0.5)) as Vec3);
      if (ia < 0 || ib < 0 || ia === ib) continue;
      labels.push({ plane: k, number: labels.length + 1, point: p });
      const glyph = wasm.CrossSection.ofPolygons(digits(text, h), 'NonZero');
      const prism = glyph.extrude(LABEL_DEPTH + 1);
      glyph.delete();
      // the -n side (viewed from +n) reads with `right`; the +n side (viewed from -n) mirrored
      const onB = prism.transform([...right, 0, ...up, 0, ...n, 0, ...p.map((x, i) => x - n[i] * LABEL_DEPTH), 1] as Mat4);
      const onA = prism.transform([...right.map((x) => -x), 0, ...up, 0, ...n, 0, ...p.map((x, i) => x - n[i]), 1] as Mat4);
      prism.delete();
      const A = bodies[ia], B = bodies[ib];
      bodies[ia] = A.subtract(onA);
      bodies[ib] = B.subtract(onB);
      A.delete(); B.delete(); onA.delete(); onB.delete();
    }
    section.delete();
  });
  return labels;
}

/**
 * Which two parts meet where: one link per labelled face piece and per dovetail,
 * with the label number and the dovetail's slide direction. `a` is the part on
 * the plane's normal side.
 */
export function faceLinks(parts: { mesh: IndexedMesh; bbox: BBox }[], planes: Plane[], labels: FaceLabel[], dovetails: Connector[]): FaceLink[] {
  const owner = (p: Vec3) => parts.findIndex((pt) =>
    p.every((x, i) => x >= pt.bbox.min[i] && x <= pt.bbox.max[i]) && containsPoint(pt.mesh, p));
  const sides = (k: number, p: Vec3, d: number) => {
    const n = planes[k].normal;
    return [owner(p.map((x, i) => x + n[i] * d) as Vec3), owner(p.map((x, i) => x - n[i] * d) as Vec3)];
  };
  const links: FaceLink[] = [];
  const link = (k: number, a: number, b: number) => {
    if (a < 0 || b < 0 || a === b) return null;
    let l = links.find((x) => x.plane === k && x.a === a && x.b === b);
    if (!l) links.push(l = { plane: k, a, b });
    return l;
  };
  for (const m of labels) {
    const [a, b] = sides(m.plane, m.point, LABEL_DEPTH + 0.5);
    const l = link(m.plane, a, b);
    if (l) l.label = m.number;
  }
  for (const c of dovetails) {
    const n = planes[c.plane]?.normal;
    if (!n) continue;
    // beside the slot, inside both parts (the tenon itself belongs to one side)
    const across = cross(c.slide, n), half = c.radius + c.depth * DOVETAIL_FLARE + 1.5;
    for (const s of [1, -1]) {
      const [a, b] = sides(c.plane, c.at.map((x, i) => x + across[i] * half * s) as Vec3, 1);
      const l = link(c.plane, a, b);
      if (l) { l.slide = c.slide; break; }
    }
  }
  return links;
}
