// Rough filament and print-time estimate from a part's geometry. Slicers will
// differ; this is for planning ("about 300 g, about 9 h"), not quoting.
import type { IndexedMesh } from './mesh';

export const MATERIALS = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21 } as const; // g/cm³
export type Material = keyof typeof MATERIALS;

export interface PrintSettings {
  material: Material;
  infill: number; // 0..1
  flow: number; // average mm³/s the printer pushes, travel and slowdowns included
}

const SHELL = 1.2; // mm of solid walls, top and bottom skins
const FILAMENT_AREA = Math.PI * 0.875 ** 2; // 1.75 mm filament, mm²

export function surfaceArea(mesh: IndexedMesh) {
  const p = mesh.positions, ix = mesh.indices;
  let area = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return area;
}

export interface Estimate { grams: number; meters: number; hours: number }

/** Printed plastic = a solid shell over the surface + infill of what's left inside. */
export function estimate(mesh: IndexedMesh, volume: number, s: PrintSettings): Estimate {
  const shell = Math.min(volume, surfaceArea(mesh) * SHELL);
  const plastic = shell + (volume - shell) * s.infill; // mm³
  return { grams: (plastic / 1000) * MATERIALS[s.material], meters: plastic / FILAMENT_AREA / 1000, hours: plastic / s.flow / 3600 };
}

export const addEstimates = (es: Estimate[]): Estimate =>
  es.reduce((t, e) => ({ grams: t.grams + e.grams, meters: t.meters + e.meters, hours: t.hours + e.hours }), { grams: 0, meters: 0, hours: 0 });

export const fmtHours = (h: number) => (h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.floor(h)} h ${String(Math.round((h % 1) * 60)).padStart(2, '0')} min`);
