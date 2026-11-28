// Light mesh repair for STLs that aren't quite watertight: duplicate faces,
// faces wound the wrong way, and open holes. Works on a welded indexed mesh.
import type { IndexedMesh } from './mesh';

export interface RepairReport { dropped: number; flipped: number; holes: number }

/**
 * 1. drop duplicate triangles (both copies of a face doubled back on itself),
 * 2. wind every triangle the same way as its neighbours, then turn each
 *    connected shell outward (positive volume),
 * 3. close each boundary loop with a fan around its centroid.
 */
export function repairMesh(mesh: IndexedMesh): { mesh: IndexedMesh; report: RepairReport } {
  const pos = Array.from(mesh.positions);
  let tris: number[][] = [];
  for (let t = 0; t < mesh.indices.length; t += 3) tris.push([mesh.indices[t], mesh.indices[t + 1], mesh.indices[t + 2]]);
  const report: RepairReport = { dropped: 0, flipped: 0, holes: 0 };

  // 1. duplicates
  const seen = new Map<string, number>();
  const drop = new Set<number>();
  tris.forEach((t, i) => {
    const key = [...t].sort((a, b) => a - b).join();
    const j = seen.get(key);
    if (j === undefined) { seen.set(key, i); return; }
    const same = [0, 1, 2].some((r) => tris[j][0] === t[r] && tris[j][1] === t[(r + 1) % 3]);
    drop.add(i);
    if (!same) drop.add(j); // a face and its reverse: an internal wall, remove both
  });
  report.dropped = drop.size;
  tris = tris.filter((_, i) => !drop.has(i));

  // 2. consistent winding, by flood fill across edges shared by exactly two faces
  const edgeKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  const byEdge = new Map<string, number[]>();
  tris.forEach((t, i) => [0, 1, 2].forEach((r) => {
    const k = edgeKey(t[r], t[(r + 1) % 3]);
    const l = byEdge.get(k);
    if (l) l.push(i); else byEdge.set(k, [i]);
  }));
  const hasDirected = (t: number[], a: number, b: number) => [0, 1, 2].some((r) => t[r] === a && t[(r + 1) % 3] === b);
  const before = tris.map((t) => [...t]);
  const done = new Uint8Array(tris.length);
  for (let s = 0; s < tris.length; s++) {
    if (done[s]) continue;
    const shell = [s];
    done[s] = 1;
    for (let q = 0; q < shell.length; q++) {
      const t = tris[shell[q]];
      for (let r = 0; r < 3; r++) {
        const a = t[r], b = t[(r + 1) % 3], share = byEdge.get(edgeKey(a, b))!;
        if (share.length !== 2) continue;
        const o = share[0] === shell[q] ? share[1] : share[0];
        if (done[o]) continue;
        // a neighbour must run the shared edge the other way (b → a)
        if (hasDirected(tris[o], a, b)) tris[o].reverse();
        done[o] = 1;
        shell.push(o);
      }
    }
    // shell inside out? (signed volume < 0)
    let vol = 0;
    for (const i of shell) {
      const [a, b, c] = tris[i].map((v) => v * 3);
      vol += pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1])
        - pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c])
        + pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
    }
    if (vol < 0) for (const i of shell) tris[i].reverse();
  }
  report.flipped = tris.filter((t, i) => !hasDirected(before[i], t[0], t[1])).length;

  // 3. holes: every edge used once is on a boundary; walk the loops
  const open = new Map<number, number[]>(); // from → to, running opposite to the existing face
  for (const t of tris) {
    for (let r = 0; r < 3; r++) {
      const a = t[r], b = t[(r + 1) % 3];
      if (byEdge.get(edgeKey(a, b))!.length !== 1) continue;
      const l = open.get(b);
      if (l) l.push(a); else open.set(b, [a]);
    }
  }
  for (const start of [...open.keys()]) {
    while (open.get(start)?.length) {
      const loop = [start];
      let at = open.get(start)!.pop()!;
      while (at !== start && open.get(at)?.length && loop.length < 100000) { loop.push(at); at = open.get(at)!.pop()!; }
      if (at !== start || loop.length < 3) continue;
      const c = pos.length / 3;
      for (let k = 0; k < 3; k++) pos.push(loop.reduce((s, v) => s + pos[v * 3 + k], 0) / loop.length);
      loop.forEach((v, i) => tris.push([v, loop[(i + 1) % loop.length], c]));
      report.holes++;
    }
  }

  return { mesh: { positions: new Float32Array(pos), indices: new Uint32Array(tris.flat()) }, report };
}

export function describeRepair(r: RepairReport) {
  const bits = [
    r.holes && `closed ${r.holes} hole${r.holes === 1 ? '' : 's'}`,
    r.flipped && `turned ${r.flipped} face${r.flipped === 1 ? '' : 's'} the right way`,
    r.dropped && `removed ${r.dropped} duplicate face${r.dropped === 1 ? '' : 's'}`,
  ].filter(Boolean);
  return bits.length ? `Repaired the mesh: ${bits.join(', ')}.` : 'Repaired the mesh.';
}
