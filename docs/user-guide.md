# User guide

A walk through splitting a model, from file to slicer. The screenshots use the demo chess rook (520 mm tall); you can make it yourself with `npm run demo:model`.

## 1. Open a model

Drop an STL or STEP file anywhere on the page, or click **Open or drop an STL or STEP**. Binary and ASCII STL both work, and so do `.step` and `.stp` files from CAD. No model at hand? **Try a sample** opens the demo rook. The first STEP file takes a few seconds longer while the STEP reader loads.

![The rook loaded, flagged as too big](images/screenshots/02-loaded.png)

Under the file name you'll see the model's size, triangle count and a fit badge:

| Badge | Meaning |
|---|---|
| <code>fits</code> | Fits the bed as it is |
| <code>fits rotated</code> | Fits if turned 90° on the bed |
| <code>too big</code> | Needs cutting |

**Display units.** The **mm / cm / in** switch at the top sets the unit for every length in the app, shown and typed. Everything is stored in millimetres, so switching never changes the model.

**Repair.** An STL with small holes, faces turned the wrong way or doubled faces is repaired as it loads, and the status line says what was fixed. If it can't be closed, you get an error asking you to repair it elsewhere first.

**File units.** STEP files carry their units and are converted to mm, so there's no unit switch for them; you can still type a **Longest side** to rescale. STL files carry no units, so check the size. If it's wrong, switch between **mm / cm / inch / µm**, or type the real length of the longest side into **Longest side**. Files whose longest side is over 3 m are assumed to be in micrometres, which is what some CAD tools export.

## 2. Choose your printer

Pick your printer from the list; it sets the bed size and the slicer you'll export to. Choose **Custom bed size** to type X, Y and Z yourself. Your choice is remembered in this browser.

| Setting | What it does | Default |
|---|---|---|
| **Gap** | Space between parts on a plate (mm) | 4 |
| **Margin** | Space kept free around the edge of the bed, for brims and skirts (mm) | 2 |
| **Min part** | Smallest part auto-split may create, and how far cuts stay from a feature edge (mm) | 20 |

## 3. Split

### Auto-split

Click **Auto-split**. Dovetail works out how many cuts each axis needs and places them where the model's cross-section is small, away from sudden changes in shape. The model is cut straight away and the parts appear in an exploded view.

![Auto-split: two cuts and pegs](images/screenshots/03-auto-split.png)

Use the **Explode** slider to pull the parts apart or put them back together. Hover a part in the list to highlight it.

**Cut corners when it saves plates** (on by default) adds a cut just inside the rail of a frame or U shape when the grid would leave L-shaped corner parts. Straight pieces pack far tighter. Cuts added this way are tagged *corner* in the list.

The same model on a smaller printer gets a grid of cuts:

![The rook on a 180 mm bed: five cuts, 16 parts](images/screenshots/08-small-printer.png)

### Manual planes

Click **+ Plane** to add a cut on the model's longest axis, or click any plane in the list to edit it:

- **X / Y / Z** picks the axis the plane is perpendicular to
- **Position** moves it along that axis
- **Tilt** rotates it up to ±60° around the two other axes

The active plane is drawn in orange, the others in blue. Click a plane in the 3D view to pick it, then drag it to move the cut. Click **Cut** to apply. Editing any plane clears the last cut, so you can try ideas freely. **Clear** removes all planes.

![A tilted plane through the tower](images/screenshots/06-manual-plane.png)

## 4. Connectors

Pick **Peg**, **Dowel**, **Dovetail** or **None**. Connectors are placed on every cut face automatically, so every pair of parts that touch gets joined, also where two cuts cross. They're placed again when you change the type or size.

The sliders under the drawing set the size to aim for:

- **Dovetail**: **Width** at the face, **Depth**, **Flare** (the angle of each side) and **Gap per side**
- **Peg**: **Diameter**, **Length** and **Gap per side**
- **Dowel**: **Diameter**, **Depth each side** and **Gap per side**

Faces too small for that size get a smaller connector. A dovetail that doesn't fit at all becomes a peg. Wide faces get several dovetails side by side. The drawing shows the connector from the side and follows any connector you edit.

**Number matching faces** (on by default) engraves the same number, 0.6 mm deep, into both sides of each cut face, placed clear of the connectors. The part list shows each part's numbers (#1, #2, …). With dovetails, the list also gives an order to slide the parts together in, or warns when dovetails on one part run different ways.

![Dovetail slots on the cut faces](images/screenshots/05-dovetails.png)

| Type | What you print | Default clearance |
|---|---|---|
| **Peg** | A peg on one part, a hole in the other | 0.15 mm |
| **Dowel** | Holes in both parts, plus a loose pin | 0.10 mm |
| **Dovetail** | A flared tenon on one part that slides into a slot in the other | 0.25 mm |

Clearance is **per side**: a 10 mm peg with 0.15 mm clearance goes into a 10.3 mm hole.

### Edit a single connector

Click a connector in the list to select it. A ring marks it in the 3D view. You can:

- change its type
- change its **Diameter** (pegs, dowels) or **Width** and **Flare** (dovetails) and **Depth**
- set a **Clearance override** just for this one
- **Remove** it

**Re-place automatically** throws away your edits and starts again. A connector marked *not applied* couldn't be placed because the face there is too thin.

### Test your clearance first

Printers differ. Before printing a big model, click **Test coupon** to download a small strip with six holes or slots from 0.05 to 0.30 mm clearance, plus the matching key. Count the notches above the hole that fits the way you like and set **Gap per side** to that value.

## 5. Plates and export

Once the parts are cut, switch from **Assembly** to **Plates**. Each part is laid on its best flat face and packed onto as few plates as possible. The part list shows which plate each part is on (P1, P2, …), and a **supports** tag when the part has overhangs that will need support in that pose.

To print a part another way up, click its **↻** button: it moves to the next of up to six poses and the plates are repacked. A part you've turned keeps an orange ↻, and keeps its pose when you change connectors or clearances. Undo puts it back.

![Parts packed onto three plates](images/screenshots/04-plates.png)

**Filament & time** under the part list gives a rough estimate for the material and infill you choose: a 1.2 mm solid shell plus infill, at an average flow you can set. Hover a part for its own estimate; with more than one plate you also get one per plate.

Click **Export for &lt;your slicer&gt;**:

| Slicer | You get |
|---|---|
| Bambu Studio, OrcaSlicer | One `.3mf` project with every plate set up |
| PrusaSlicer 2.9+ | One `.3mf` project with every bed set up |
| Cura / other | A `.zip` with one `.3mf` per plate |

**STL zip** downloads every part (and pin) as a separate STL, already oriented. **STEP zip** does the same with STEP files, for opening the parts in CAD. Each part is a solid made of flat faces: flat areas such as cut faces become a single face, curved surfaces stay as their triangles.

If you need more plates than your slicer supports in one project (36 for Bambu and Orca, 9 for Prusa), you get one file per plate instead.

## Projects and undo

**Save project** downloads a `.dovetail` file holding the model as you opened it (STL or STEP) and every setting: printer, cuts, connectors, labels, clearances and estimate settings. Open it like a model to carry on where you left off. Projects saved by the older STL Splitter app (`.stlsplit`) open too, with their model, bed and cuts.

**Undo** and **redo** (the arrows at the top, or ⌘Z / ⇧⌘Z) step through changes to cuts and connectors. A drag counts as one step.

## Tips

- **Hollow or thin models.** Connectors need wall around them. If many faces are skipped, move or remove planes that cross thin walls, or place cuts by hand where the model is solid.
- **Glue.** Connectors align parts; they aren't meant to hold a heavy model on their own. Use CA glue or plastic weld for a permanent join.
- **Changed printer after cutting?** Dovetail repacks the plates. If a part no longer fits, it tells you to run Auto-split again.
