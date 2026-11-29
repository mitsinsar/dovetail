# How it works

Dovetail is a static web app. Everything below happens in your browser; there is no server. This page explains each stage of the pipeline and where it lives in the code.

![Pipeline](images/pipeline.png)

## Architecture

```
┌──────────────────────── main thread ────────────────────────┐      ┌───────────── Web Worker ─────────────┐
│ App.tsx      side panel, state, export                      │      │ geo.worker.ts                        │
│ Viewer.tsx   three.js scene (React Three Fiber)             │ ───▶ │   manifold-3d (WASM)                 │
│ worker/client.ts   promise RPC: call({ type: 'cut', … })    │ ◀─── │   load · autosplit · cut · pack      │
└─────────────────────────────────────────────────────────────┘      │   coupon                             │
                                                                      └──────────────────────────────────────┘
```

- **UI** (`src/App.tsx`, `src/Viewer.tsx`): React with React Three Fiber. Only holds plain indexed meshes for display.
- **Worker** (`src/worker/`): owns the loaded solid and does every heavy operation, so the page never freezes. Requests and responses are typed in `protocol.ts`; mesh buffers are transferred, not copied.
- **Core** (`src/core/`): pure functions over manifold-3d and typed arrays. The same code runs in the worker and in the Node tests.

| Module | Job |
|---|---|
| `stl.ts` | Read binary and ASCII STL, write binary STL |
| `mesh.ts` | Indexed mesh type, bounding box, vertex welding |
| `ops.ts` | Mesh ⇄ manifold conversion, plane math, cut and split into bodies |
| `autosplit.ts` | Cross-section profiles and cut placement |
| `connectors.ts` | Connector placement, peg/dowel/dovetail booleans, test coupon |
| `labels.ts` | Engraved face numbers, which parts meet where |
| `assembly.ts` | Slide-in order for dovetailed parts |
| `repair.ts` | Mesh repair for STLs that aren't watertight |
| `estimate.ts` | Filament and print-time estimate |
| `sample.ts` | The demo rook |
| `orient.ts` | Print orientation candidates |
| `pack.ts` | Multi-plate footprint packing |
| `layout.ts` | Bed-fit check, simple fallback layout |
| `threemf.ts` | 3MF writer |
| `step.ts` | STEP reader (via OpenCascade) and writer |
| `slicers.ts` | Slicer-native multi-plate projects |
| `printers.ts` | Printer presets and the slicer list |

## Load

An STL is a soup of triangles: every triangle repeats its three corners, and nothing says which triangles share an edge. `parseSTL` reads binary or ASCII, then `weld` merges vertices closer than 0.0001 mm into an indexed mesh and drops triangles that collapse. manifold-3d then builds a solid from it, merging any remaining open edges that share positions. If the result isn't watertight, `repairMesh` tries to fix it: it drops doubled faces (and face pairs that cancel out), winds every face the same way as its neighbours by flood fill, turns each shell outward, and closes each open boundary loop with a fan around its centre. This is retried with looser welding (0.001, then 0.01 mm). If it still isn't watertight, loading fails with an error rather than producing bad cuts later.

**STEP** is a B-rep: exact surfaces, not triangles. `parseSTEP` hands the file to OpenCascade ([occt-import-js](https://github.com/kovacsv/occt-import-js), ~7 MB of WebAssembly, fetched only when a STEP file is opened), which converts it to millimetres and tessellates each body to 0.01 mm chordal error and 0.1 rad per segment. OpenCascade meshes neighbouring faces with the same edge points, so welding gives a closed mesh. Each body becomes its own solid and they are unioned, since bodies in an assembly often touch or overlap (a bolt in its hole).

STL has no units. If the longest side is over 3000 units the file is assumed to be in micrometres (some CAD tools export that way) and scaled by 0.001. You can override the unit or type the real size; the worker keeps the raw triangle soup so rescaling doesn't need the file again.

## Cut

A cut plane is a unit normal and an offset. In the UI you pick an axis, a position and two tilts (±60°); `planeFrom` rotates the axis normal by the tilts and passes it through the chosen point.

`cutBodies` splits the solid by each plane in turn with manifold's `splitByPlane`, then breaks every piece into its disconnected bodies. That matters: one plane through a U shape gives three parts, not two. Manifold's booleans are exact and always return a closed solid, so every part is printable as is.

## Auto-split

![Auto-split chooses cuts from the cross-section profile](images/autosplit.png)

Auto-split answers two questions: how many cuts each axis needs, and where exactly to put them.

**How many.** The usable bed is the bed minus the margin on each side. For pegs and dovetails, which stick out of a cut face, it also reserves room for the protrusion so a part with a peg still fits. Model X and Y can go to either bed axis, so both assignments are tried and the one with fewer cells wins. An axis that's longer than its usable length needs at least `⌈length ÷ usable⌉ − 1` cuts.

**Where.** For each such axis, `crossSectionProfile` slices the solid at 241 evenly spaced positions and records the area of each slice. Every candidate position gets a cost:

```
cost(i) = area(i) / maxArea                       smaller face = less to join
        + 0.8 × maxChangeNearby(i) / maxArea      sudden change within ±min part = slivers
        + 0.15 × |pos(i) − evenGridPos| / maxSeg  tie-break toward similar part sizes
```

Cutting through empty space costs nothing, so cuts happily fall into gaps between features. A dynamic program then picks positions for all cuts on that axis at once, minimising the total cost subject to every segment being at least `min part` and at most the usable length. If no solution exists with the minimum number of cuts, it tries one, two or three more; if that still fails it falls back to an even grid.

**Corner cuts.** A grid through a frame or U shape leaves L-shaped corner parts, each filling most of a plate. For every part that fills little of its bounding box, `addCornerCuts` profiles the cross-section along each axis and proposes a cut where it drops from "through a whole rail" to "across one bar". Greedily, each round keeps the candidate that needs the fewest plates (counted by orienting and packing the parts as export would), then drops any added cut that isn't saving a plate. If the plate count doesn't go down, no corner cuts are added.

On the demo rook (520 mm, 256 mm bed) the even split would be at 173.3 and 346.7 mm. The first cut moves down to 169 mm because 173.3 is within `min part` of the decorative band at 190 mm, where the profile changes sharply. The second stays on the even split: the tower there is thin and plain.

## Connectors

![Peg, dowel and dovetail connectors](images/connectors.png)

### Placement

For every cut plane, `planeSection` takes the solid's cross-section on that plane in 2D. `faceRegions` splits it into separate regions (a hollow model can have several) and splits those again along every other cut plane's trace, so each region lies between exactly one pair of parts. Each region is handled on its own:

1. **How thick is it?** A binary search on inward offsets finds the largest inset at which the region still has area, roughly half its thinnest width.
2. **How big can a connector be?** Peg and dowel radius is the size set in the panel, capped at `0.8 × (thickness − 1.2 mm wall − clearance)`. Regions too thin for a 1.2 mm radius are skipped and reported.
3. **Where?** The region is shrunk by `radius + clearance + wall`, so a connector anywhere inside it keeps a wall around it. The first connector goes to the thickest spot; the rest are spread by farthest-point sampling over a grid of candidates. Long faces get more connectors, up to four.
4. **How deep?** The depth set in the panel, scaled down with the radius when that had to shrink, and capped at 80% of `min part` so it never reaches through a short part.

Face pieces from all cuts are handled smallest first: a small piece has few spots where a dovetail fits, so it picks before a big neighbour's connectors take the corner they share. Dovetails slide vertically when the cut is vertical (so they print and assemble naturally), otherwise along the face's short principal axis. The plane's own axes are tried as well, and another direction wins only if it holds clearly bigger joints; fitting more of them counts for little, so a direction with room only in the corners can't beat a full-size dovetail in the middle. For each direction, lines across the face are scanned. Where a line runs through material, the tenon would run that whole stretch, and the stretch is kept if a band as wide as the tenon's wide end plus clearance and a 1.6 mm wall each side is all material. The ends of the stretch may run out past a curved or slanted rim, since the tenon is trimmed to the part and the slot opens out through the side. If the requested size doesn't fit, a binary search finds the biggest scaled-down one that does (at least 2 mm wide and deep). A spot is shrunk, or dropped, if its slot would come within 3 mm of a connector on another cut (checked with boxes turned to each connector), which keeps the corner between two slots from becoming a sliver. The most central of the biggest spots goes first. Wide faces get up to four, spread evenly so each sits in the middle of its own share of the face rather than against an edge. A region with no spot gets a peg instead.

### Application

`applyConnectors` decides which body is on which side of the plane by probing a point just above and just below the connector. Then:

- **Peg**: a cylinder is added to the body on the `+normal` side, clipped to the other body so it never pokes through a thin neighbour. The other body gets a hole `clearance` wider all round and `clearance` deeper.
- **Dowel**: both bodies get a hole of `radius + clearance`; a separate pin, 0.6 mm shorter than the two holes together, is added to the parts list.
- **Dovetail**: a trapezoid is extruded along the slide direction. The tenon is added to one body (clipped to where the other has material) and the slot, offset outward by `clearance` with mitred corners, is subtracted from the other.

Changing a connector's size, type or clearance re-runs the cut with the edited list, after a short delay so sliders stay responsive.

### Face numbers

`engraveLabels` splits each cut face into the pieces between the other cuts' traces, so each piece belongs to one pair of parts, and numbers them. A number goes where its circle clears every connector on that face, as close to the middle of the piece as possible, at 4–10 mm tall. Seven-segment digits are extruded 0.6 mm into both sides, mirrored on one so both read the right way round, with "up" along world Z when the face is upright. `faceLinks` then probes just either side of each label and each dovetail to record which two parts meet there; `assemblyOrder` uses the dovetails' slide directions to find an order in which every part can slide into place.

### Test coupon

`makeCoupon` builds one strip with six holes or slots at 0.05, 0.10, 0.15, 0.20, 0.25 and 0.30 mm clearance. Small notches on the top edge count 1 to 6 so you can tell them apart after printing. The matching key (peg tab, pin or dovetail tab) is exported with it.

## Orient

Every part is laid down before packing. `orientCandidates` groups triangles by normal to find flat faces and scores putting each one on the bed:

```
score = 3.0 × overhang / totalArea      downward faces (steeper than 45°) not on the bed
      − 1.5 × contact / totalArea       area touching the bed
      + 0.6 × height / longestSide      lower is steadier and faster
```

Orientations that don't fit the bed are dropped unless nothing fits. The part is then turned around Z to its minimum-area bounding rectangle (rotating calipers on the convex hull). The six best distinct orientations are the part's pose options. Up to three of them that stay printable (not much taller than the best, not a tall thin tower, not much more overhang) are offered to the packer, which picks per part. When the user turns a part with ↻, `packPlates` gets that pose index and uses only it.

## Pack

Bounding-box packing wastes space around L shapes and round parts. `pack.ts` rasterises each candidate's real footprint (its XY projection) on a grid of about 160 cells across the bed, dilated by the gap between parts. Parts are placed bottom-left, trying all candidate orientations and four 90° rotations, on every open plate before opening a new one.

Greedy packing depends on the order parts arrive in, so it runs several orders (largest area, longest side, largest box, plus deterministic shuffles) and three strategies, and keeps the run with the fewest plates. The same input always packs the same way.

A part that fits no plate in any orientation gets a plate of its own and is flagged.

## Export

Each slicer works out which plate an object belongs to from where it sits in one shared world, so `slicers.ts` places every part at its plate's origin plus its spot on that plate, using each slicer's own layout:

| Slicer | Plate grid (from the slicer's source) | Limit |
|---|---|---|
| Bambu Studio / OrcaSlicer | `⌈√n⌉` columns, pitch = bed × 1.2, rows toward −Y (`PartPlate.cpp`). Plates are declared in `Metadata/model_settings.config`. | 36 |
| PrusaSlicer 2.9+ | Spiral grid, gap = min(100 mm, 0.3 × bed diagonal) (`MultipleBeds.cpp`) | 9 |
| Cura / other | No multi-plate 3MF: a zip with one 3MF per plate | — |

Over the limit, the export falls back to one file per plate. 3MF files are written by `threemf.ts` and zipped with fflate. **STL zip** writes one binary STL per part and pin, already oriented. **STEP zip** writes one AP214 file per part with `writeSTEP`: a `MANIFOLD_SOLID_BREP` per closed shell, with vertices and edges shared between faces. Neighbouring triangles on the same plane (normals within 1e-6, vertices within 0.0001 mm) are merged into one planar face, with its boundary traced from the edges it doesn't share and holes written as inner bounds, so a cut face arrives in CAD as one face. Curved areas stay one face per triangle, so a STEP file is several times the size of the matching STL.

## Estimate, projects, undo

`estimate` treats a part as a 1.2 mm solid shell over its surface plus infill of the rest, and turns that volume into grams (material density), metres of 1.75 mm filament and hours at an average flow. It's for planning, not quoting.

A project (`project.ts`) is a zip of `project.json` and the model file as opened. Undo keeps up to 100 snapshots of the cut state (planes, connectors, parts and layout), so stepping back doesn't need a recut.

## Tests

`npm test` runs the geometry tests in Node with no browser: STL round trips and welding, cuts that create several bodies, auto-split and corner cuts, connector application, face labels and assembly order, mesh repair, packing, the slicer plate layouts, and STEP round trips. `test/make-*.ts` write sample STLs for trying the app by hand (an arch too big for the bed, a picture frame in 1/100 mm, a plate in micrometres).
