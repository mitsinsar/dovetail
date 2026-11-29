/// <reference lib="webworker" />
import Module, { type Manifold, type ManifoldToplevel } from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { weld, bboxOf } from '../core/mesh';
import { parseSTL, writeSTL } from '../core/stl';
import { isSTEP, parseSTEP, type Occt } from '../core/step';
import { toManifold, fromManifold, cutBodies, toParts, type Plane } from '../core/ops';
import { placeConnectors, applyConnectors, makeCoupon } from '../core/connectors';
import { autoSplit, addCornerCuts } from '../core/autosplit';
import { repairMesh, describeRepair } from '../core/repair';
import { engraveLabels, faceLinks } from '../core/labels';
import { makeRook } from '../core/sample';
import { packPlates } from '../core/pack';
import type { Request, Response } from './protocol';

let wasmP: Promise<ManifoldToplevel> | null = null;
function getWasm() {
  wasmP ??= Module({ locateFile: () => wasmUrl }).then((w) => { w.setup(); return w; });
  return wasmP;
}

// OpenCascade is ~7 MB of wasm, so it loads only when a STEP file is opened
let occtP: Promise<Occt> | null = null;
function getOcct() {
  occtP ??= Promise.all([import('occt-import-js'), import('occt-import-js/dist/occt-import-js.wasm?url')])
    .then(([m, url]) => (m.default as (o: object) => Promise<Occt>)({ locateFile: () => url.default }));
  return occtP;
}

let model: Manifold | null = null;
let soups: Float32Array[] | null = null; // last parsed file, unscaled: one soup per body
let format: 'stl' | 'step' = 'stl';

/** STL has no units. A part over 3 m is almost certainly in micrometers (Shapr3D, some CAD). */
function autoScale(maxDim: number) {
  return maxDim > 3000 ? 0.001 : 1;
}

function concat(parts: Float32Array[]) {
  if (parts.length === 1) return parts[0];
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function handle(req: Request): Promise<Response> {
  const wasm = await getWasm();
  switch (req.type) {
    case 'load': {
      if (req.file) {
        format = isSTEP(req.file) ? 'step' : 'stl';
        soups = format === 'step' ? parseSTEP(await getOcct(), req.file) : [parseSTL(req.file)];
      }
      if (!soups) return { type: 'error', message: 'No file loaded' };
      const raw = bboxOf(concat(soups));
      const rawMax = Math.max(...raw.max.map((v, k) => v - raw.min[k]));
      // STEP carries units and OpenCascade already converted them to mm
      const scale = req.scale ?? (format === 'step' ? 1 : autoScale(rawMax));
      model?.delete();
      model = null;
      const bodies: Manifold[] = [];
      let repaired: string | undefined;
      try {
        for (const soup of soups) {
          const scaled = scale === 1 ? soup : soup.map((v) => v * scale);
          try {
            bodies.push(toManifold(wasm, weld(scaled)));
          } catch (first) {
            // not watertight: repair, welding a little looser each time
            let fixed: Manifold | null = null;
            for (const tol of [1e-4, 1e-3, 1e-2]) {
              const r = repairMesh(weld(scaled, tol));
              try { fixed = toManifold(wasm, r.mesh); repaired = describeRepair(r.report); break; } catch { /* try looser */ }
            }
            if (!fixed) throw first;
            bodies.push(fixed);
          }
        }
        // bodies of a STEP assembly may touch or overlap, so merge them into one solid
        model = bodies.length === 1 ? bodies[0] : wasm.Manifold.union(bodies);
      } catch (e) {
        return { type: 'error', message: format === 'step'
          ? `A body in this STEP file did not tessellate into a closed solid and the automatic repair couldn't close it, so it can't be cut cleanly. (${String(e)})`
          : `Mesh is not watertight and the automatic repair couldn't close it, so it can't be cut cleanly. Repair it first (e.g. in PrusaSlicer or Meshmixer). (${String(e)})` };
      } finally {
        if (bodies.length > 1) for (const b of bodies) b.delete();
      }
      // send back manifold's own mesh so the view matches what gets cut
      const mesh = fromManifold(model);
      return { type: 'loaded', mesh, bbox: bboxOf(mesh.positions), volume: model.volume(), triangles: mesh.indices.length / 3, scale, rawMax, format, repaired };
    }
    case 'cut': {
      if (!model) return { type: 'error', message: 'No model loaded' };
      const t0 = performance.now();
      const planes = req.planes as Plane[];
      let skipped = 0;
      let connectors = req.connectors;
      if (!connectors) ({ connectors, skipped } = placeConnectors(wasm, model, planes, req.settings));
      const bodies = cutBodies(model, planes);
      const applied = applyConnectors(wasm, bodies, planes, connectors, req.settings.clearance);
      const used = connectors.filter((c) => applied.used.has(c.id));
      const labels = req.labels ? engraveLabels(wasm, model, applied.bodies, planes, used, req.settings.clearance) : [];
      const parts = toParts(applied.bodies);
      const pins = toParts(applied.pins, 'pin');
      const links = faceLinks(parts, planes, labels, used.filter((c) => c.type === 'dovetail'));
      return { type: 'cut', parts, pins, connectors, applied: [...applied.used], skipped, links, ms: performance.now() - t0 };
    }
    case 'coupon': {
      const parts = makeCoupon(wasm, req.connector, req.radius, req.depth, req.angle).map(({ name, solid }) => {
        const mesh = fromManifold(solid); solid.delete(); return { name, mesh };
      });
      return { type: 'coupon', parts };
    }
    case 'pack': {
      const t0 = performance.now();
      const result = packPlates(req.meshes, req.bed, req.gap, req.margin, req.poses);
      return { type: 'pack', result, ms: performance.now() - t0 };
    }
    case 'autosplit': {
      if (!model) return { type: 'error', message: 'No model loaded' };
      const t0 = performance.now();
      const opts = { bed: req.bed, margin: req.margin, minPart: req.minPart, reserve: req.reserve };
      const result = autoSplit(model, opts);
      const corners = req.cornerCuts && result.cuts.length ? addCornerCuts(wasm, model, result.cuts, opts) : null;
      if (corners) result.cuts = corners.cuts;
      return { type: 'autosplit', result, corners, ms: performance.now() - t0 };
    }
    case 'sample': {
      const rook = makeRook(wasm);
      const file = writeSTL(fromManifold(rook), 'rook');
      rook.delete();
      return { type: 'sample', name: 'rook', file };
    }
  }
}

self.onmessage = async (ev: MessageEvent<{ id: number; req: Request }>) => {
  const { id, req } = ev.data;
  let res: Response;
  try {
    res = await handle(req);
  } catch (e) {
    res = { type: 'error', message: String(e) };
  }
  const transfer: Transferable[] = [];
  if (res.type === 'loaded') transfer.push(res.mesh.positions.buffer, res.mesh.indices.buffer);
  if (res.type === 'sample') transfer.push(res.file);
  if (res.type === 'pack') for (const p of res.result.placed) transfer.push(p.mesh.positions.buffer);
  if (res.type === 'cut') for (const p of [...res.parts, ...res.pins]) transfer.push(p.mesh.positions.buffer, p.mesh.indices.buffer);
  (self as DedicatedWorkerGlobalScope).postMessage({ id, res }, transfer);
};
