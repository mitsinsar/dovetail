// A rectangular frame of round rods, like a light or picture frame: the model where
// grid cuts leave L-shaped corners that each hog a plate.
import type { ManifoldToplevel } from 'manifold-3d';

export function rodFrame(w: ManifoldToplevel, W = 650, D = 955, r = 8) {
  const { Manifold } = w;
  const rod = (len: number) => Manifold.cylinder(len, r, r, 32, true);
  const parts = [
    rod(W).rotate([0, 90, 0]).translate([W / 2, 0, r]), rod(W).rotate([0, 90, 0]).translate([W / 2, D, r]),
    rod(D).rotate([90, 0, 0]).translate([0, D / 2, r]), rod(D).rotate([90, 0, 0]).translate([W, D / 2, r]),
    ...[[0, 0], [W, 0], [0, D], [W, D]].map(([x, y]) => Manifold.sphere(r, 32).translate([x, y, r])),
  ];
  return Manifold.union(parts);
}
