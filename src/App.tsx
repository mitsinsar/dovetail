import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { zipSync } from 'fflate';
import { Viewer, PlatesView, PART_COLORS } from './Viewer';
import { JoinPreview } from './JoinPreview';
import { call } from './worker/client';
import { sizeOf, type BBox, type IndexedMesh } from './core/mesh';
import { planeFrom, type Part, type Plane, type Vec3 } from './core/ops';
import { writeSTL } from './core/stl';
import { writeSTEP } from './core/step';
import { write3MF } from './core/threemf';
import { fitOf, layoutOnPlate, type Fit } from './core/layout';
import type { PackResult } from './core/pack';
import { PRINTERS, SLICERS, CUSTOM_PRINTER, type SlicerId } from './core/printers';
import { exportForSlicer } from './core/slicers';
import { assemblyOrder } from './core/assembly';
import { estimate, addEstimates, fmtHours, MATERIALS, type Estimate, type Material, type PrintSettings } from './core/estimate';
import { DEFAULT_CLEARANCE, DEFAULT_SIZES, DOVETAIL_ANGLE, COUPON_CLEARANCES, protrusionReserve, type Connector, type ConnectorSettings, type ConnectorSizes, type ConnectorType, type FaceLink } from './core/connectors';
import { writeProject, readProject, isProjectFile, PROJECT_EXT, LEGACY_EXT } from './project';
import { download } from './download';

// remembered per browser; storage can be unavailable (private mode), so never rely on it
const STORE_KEY = 'stl-splitter:printer';
function loadPrinterPrefs(): { printer: string; slicer: SlicerId; bed: Vec3 } {
  const fallback = { printer: 'bambu-p1', slicer: 'bambu' as SlicerId, bed: [256, 256, 256] as Vec3 };
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
    if (v && Array.isArray(v.bed) && v.bed.length === 3 && SLICERS.some((s) => s.id === v.slicer)) return v;
  } catch { /* ignore */ }
  return fallback;
}
function savePrinterPrefs(v: { printer: string; slicer: SlicerId; bed: Vec3 }) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(v)); } catch { /* ignore */ }
}
const BRANDS = [...new Set(PRINTERS.map((p) => p.brand))];

const CONN_TYPES: { id: ConnectorType | 'none'; label: string }[] = [
  { id: 'peg', label: 'Peg' }, { id: 'dowel', label: 'Dowel' }, { id: 'dovetail', label: 'Dovetail' }, { id: 'none', label: 'None' },
];

type Axis = 0 | 1 | 2;
const AXES = ['X', 'Y', 'Z'] as const;

interface Loaded { name: string; mesh: IndexedMesh; bbox: BBox; volume: number; triangles: number; scale: number; rawMax: number; format: 'stl' | 'step' }

/** A cut plane as the user edits it: axis, absolute position (mm), two tilts (deg). `corner`: added by auto-split to straighten an L. */
interface PlaneSpec { axis: Axis; pos: number; tiltA: number; tiltB: number; corner?: boolean }

// STL has no units: the file's numbers are multiplied by this to get mm.
const FILE_UNITS = [
  { label: 'mm', scale: 1 },
  { label: 'cm', scale: 10 },
  { label: 'inch', scale: 25.4 },
  { label: 'µm', scale: 0.001 },
] as const;

/** Units lengths are shown and typed in. Everything is stored in mm. */
const UNITS = [
  { label: 'mm', mm: 1, dp: 1, dp3: 0 },
  { label: 'cm', mm: 10, dp: 2, dp3: 1 },
  { label: 'in', mm: 25.4, dp: 2, dp3: 2 },
] as const;
type Unit = (typeof UNITS)[number];
const UNIT_KEY = 'dovetail:unit';
function savedUnit(): Unit {
  try { return UNITS.find((u) => u.label === localStorage.getItem(UNIT_KEY)) ?? UNITS[0]; } catch { return UNITS[0]; }
}

/** Everything about the split that undo steps through. */
interface Snapshot {
  specs: PlaneSpec[]; connType: ConnectorType | 'none'; clearance: Record<ConnectorType, number>; sizes: ConnectorSizes; labels: boolean;
  connectors: Connector[] | null; applied: Set<string>; parts: Part[] | null; pins: Part[]; cutPlanes: Plane[];
  links: FaceLink[]; layout: PackResult | null; poses: Poses;
}

/** What a project file saves. */
interface ProjectState {
  scale: number; bed: Vec3; printer: string; slicer: SlicerId; margin: number; minPart: number; gap: number;
  specs: PlaneSpec[]; connType: ConnectorType | 'none'; clearance: Record<ConnectorType, number>; sizes?: ConnectorSizes; labels: boolean;
  cornerCuts: boolean; connectors: Connector[] | null; cut: boolean; print: PrintSettings; poses: Poses;
}

/** Per part (then pins), the pose option the user picked, or null to let packing choose. */
type Poses = (number | null)[];

const HISTORY = 100;
const SUPPORT_MM2 = 50; // less overhang than this prints fine without support
const centerOf = (b: BBox): Vec3 => [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
const planesOf = (specs: PlaneSpec[], c: Vec3) => specs.map((s) => {
  const pt: Vec3 = [...c];
  pt[s.axis] = s.pos;
  return planeFrom(s.axis, s.tiltA, s.tiltB, pt);
});
const otherAxes = (a: Axis) => [0, 1, 2].filter((k) => k !== a) as [Axis, Axis];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export default function App() {
  const [loaded, setLoadedState] = useState<Loaded | null>(null);
  const loadedRef = useRef<Loaded | null>(null); // for async steps that outlive the render that started them
  const setLoaded = (l: Loaded | null) => { loadedRef.current = l; setLoadedState(l); };
  const [loadCount, setLoadCount] = useState(0);
  const [fileName, setFileName] = useState('');
  const source = useRef<{ fileName: string; bytes: ArrayBuffer } | null>(null); // the file as opened, for saving projects
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const [prefs] = useState(loadPrinterPrefs);
  const [bed, setBed] = useState<Vec3>(prefs.bed);
  const [printerId, setPrinterId] = useState(prefs.printer);
  const [slicer, setSlicer] = useState<SlicerId>(prefs.slicer);
  const [margin, setMargin] = useState(2);
  const [minPart, setMinPart] = useState(20);
  const [cornerCuts, setCornerCuts] = useState(true);

  const [specs, setSpecs] = useState<PlaneSpec[]>([]);
  const [active, setActive] = useState<number | null>(null);

  const [parts, setParts] = useState<Part[] | null>(null);
  const [cutPlanes, setCutPlanes] = useState<Plane[]>([]);
  const [links, setLinks] = useState<FaceLink[]>([]);
  const [explode, setExplode] = useState(15);
  const [hovered, setHovered] = useState<number | null>(null);
  const [gap, setGap] = useState(4);
  const [layout, setLayout] = useState<PackResult | null>(null);
  const [poses, setPoses] = useState<Poses>([]);
  const [view, setView] = useState<'assembly' | 'plates'>('assembly');
  const packTimer = useRef<number>();
  const packSeq = useRef(0); // only the newest pack request may set the layout
  const cutSeq = useRef(0); // only the newest cut may set the parts

  const [connType, setConnType] = useState<ConnectorType | 'none'>('peg');
  const [clearance, setClearance] = useState<Record<ConnectorType, number>>(DEFAULT_CLEARANCE);
  const [sizes, setSizes] = useState<ConnectorSizes>(DEFAULT_SIZES);
  const [labels, setLabels] = useState(true);
  const [connectors, setConnectors] = useState<Connector[] | null>(null); // null = auto-place on next cut
  const [applied, setApplied] = useState<Set<string>>(new Set());
  const [pins, setPins] = useState<Part[]>([]);
  const [activeConn, setActiveConn] = useState<string | null>(null);
  const recutTimer = useRef<number>();
  const [print, setPrint] = useState<PrintSettings>({ material: 'PLA', infill: 0.15, flow: 10 });

  const [unit, setUnitState] = useState<Unit>(savedUnit);
  const setUnit = (u: Unit) => { setUnitState(u); try { localStorage.setItem(UNIT_KEY, u.label); } catch { /* private mode */ } };
  const len = (mm: number, extra = 0) => `${(mm / unit.mm).toFixed(unit.dp + extra)} ${unit.label}`;
  const small = (mm: number) => len(mm, unit.label === 'mm' ? 1 : 2); // clearances and other tenths of a mm
  const len3 = (s: number[]) => `${s.map((v) => (v / unit.mm).toFixed(unit.dp3)).join(' × ')} ${unit.label}`;

  const center = useMemo<Vec3>(() => (loaded ? centerOf(loaded.bbox) : [0, 0, 0]), [loaded]);
  const planes = useMemo(() => planesOf(specs, center), [specs, center]);

  // ── undo / redo ──
  const past = useRef<Snapshot[]>([]), future = useRef<Snapshot[]>([]);
  const lastStep = useRef<{ key: string; at: number } | null>(null);
  const [, setHistoryTick] = useState(0);
  const snapshot = (): Snapshot => ({ specs, connType, clearance, sizes, labels, connectors, applied, parts, pins, cutPlanes, links, layout, poses });
  /** Record the state before an edit. Edits with the same `key` in quick succession (a drag) are one step. */
  const remember = (key?: string) => {
    const now = Date.now();
    if (key && lastStep.current?.key === key && now - lastStep.current.at < 1000) { lastStep.current.at = now; return; }
    past.current = [...past.current.slice(-(HISTORY - 1)), snapshot()];
    future.current = [];
    lastStep.current = key ? { key, at: now } : null;
    setHistoryTick((n) => n + 1);
  };
  const restore = (s: Snapshot) => {
    cutSeq.current++; window.clearTimeout(recutTimer.current); invalidatePack();
    setSpecs(s.specs); setConnType(s.connType); setClearance(s.clearance); setSizes(s.sizes); setLabels(s.labels);
    setConnectors(s.connectors); setApplied(s.applied); setParts(s.parts); setPins(s.pins); setCutPlanes(s.cutPlanes);
    setLinks(s.links); setLayout(s.layout); setPoses(s.poses); setActiveConn(null); setBusy(null);
    setActive((a) => (a !== null && a < s.specs.length ? a : null));
    if (!s.parts) setView('assembly');
    else if (!s.layout) doPack(s.parts, s.pins, bed, gap, margin, s.poses);
    lastStep.current = null;
    setHistoryTick((n) => n + 1);
  };
  const undo = () => { const s = past.current.pop(); if (!s) return; future.current.push(snapshot()); restore(s); };
  const redo = () => { const s = future.current.pop(); if (!s) return; past.current.push(snapshot()); restore(s); };
  const undoRef = useRef({ undo, redo });
  undoRef.current = { undo, redo };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      if (e.target instanceof Element && e.target.closest('input, select, textarea')) return;
      e.preventDefault();
      if (e.shiftKey) undoRef.current.redo(); else undoRef.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** Clear the last cut (any edit to the planes invalidates it). */
  const clearCut = () => {
    cutSeq.current++;
    setParts(null); setPins([]); setLinks([]); setConnectors(null); setActiveConn(null); setLayout(null); setPoses([]); setView('assembly');
    invalidatePack();
  };
  const editSpecs = (next: PlaneSpec[], key?: string) => {
    remember(key);
    setSpecs(next); clearCut();
  };

  const settingsFor = (type = connType, clr = clearance, mp = minPart, sz = sizes): ConnectorSettings =>
    ({ type, clearance: clr, maxPerFace: 4, minPart: mp, sizes: sz });

  const load = useCallback(async (name: string, file?: ArrayBuffer, scale?: number): Promise<Loaded | null> => {
    setError(null); setInfo(null); setSpecs([]); setActive(null); setBusy('Loading…');
    cutSeq.current++;
    setParts(null); setPins([]); setLinks([]); setConnectors(null); setActiveConn(null); setLayout(null); setView('assembly');
    past.current = []; future.current = [];
    const res = await call<'loaded'>({ type: 'load', file, scale }, file ? [file] : []);
    setBusy(null);
    if (res.type === 'error') { setError(res.message); setLoaded(null); return null; }
    const { repaired, ...rest } = res;
    const next = { name, ...rest };
    setLoaded(next);
    setLoadCount((n) => n + 1);
    if (repaired) setInfo(repaired);
    return next;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Open model bytes; keeps a copy for saving a project (the worker takes the original). */
  const openModel = (name: string, file: string, bytes: ArrayBuffer, scale?: number) => {
    source.current = { fileName: file, bytes: bytes.slice(0) };
    setFileName(file);
    return load(name, bytes, scale);
  };

  const doAutoSplit = async () => {
    setBusy(cornerCuts ? 'Finding cut positions and corner cuts…' : 'Finding cut positions…'); setError(null);
    const res = await call<'autosplit'>({ type: 'autosplit', bed, margin, minPart, reserve: protrusionReserve(connType, minPart, sizes), cornerCuts });
    setBusy(null);
    if (res.type === 'error') { setError(res.message); return; }
    const added = res.corners?.added ?? [];
    const next = res.result.cuts.map((c) => ({
      axis: c.axis, pos: c.pos, tiltA: 0, tiltB: 0, corner: added.some((a) => a.axis === c.axis && a.pos === c.pos) || undefined,
    }));
    editSpecs(next); setActive(null);
    setInfo(!next.length ? 'Already fits the bed; no cuts needed'
      : added.length ? `${plural(next.length - added.length, 'cut')} + ${plural(added.length, 'corner cut')}: ${res.corners!.platesBefore} → ${plural(res.corners!.platesAfter, 'plate')}`
        : `${plural(next.length, 'cut')} placed in ${res.ms.toFixed(0)} ms`);
    if (next.length) doCut(next);
  };

  const doCut = async (from: PlaneSpec[] = specs, conns: Connector[] | null = null, settings = settingsFor(), withLabels = labels, keepPoses?: Poses) => {
    const box = loadedRef.current?.bbox;
    if (!box) return;
    const pl = planesOf(from, centerOf(box));
    const seq = ++cutSeq.current;
    setBusy(conns ? 'Updating connectors…' : 'Cutting…'); setError(null);
    const res = await call<'cut'>({ type: 'cut', planes: pl, connectors: conns, settings, labels: withLabels });
    if (seq !== cutSeq.current) return; // undone, or a newer cut is on its way
    setBusy(null);
    if (res.type === 'error') { setError(res.message); return; }
    setParts(res.parts); setPins(res.pins); setCutPlanes(pl); setLinks(res.links); setHovered(null);
    // same parts as before (a connector edit): keep the poses the user picked
    const same = parts && pins && res.parts.length === parts.length && res.pins.length === pins.length;
    const nextPoses = keepPoses ?? (same ? poses : []);
    setPoses(nextPoses);
    doPack(res.parts, res.pins, bed, gap, margin, nextPoses);
    setConnectors(res.connectors); setApplied(new Set(res.applied));
    if (!conns && res.skipped) setInfo(`${res.skipped} cut face(s) too thin for a connector`);
  };

  /** Drop any scheduled or in-flight pack: its parts or bed are out of date. */
  const invalidatePack = () => {
    window.clearTimeout(packTimer.current);
    return ++packSeq.current;
  };
  /** Orient every part and pack onto plates (in the worker). */
  const doPack = async (ps: Part[], pn: Part[], b = bed, g = gap, m = margin, pz: Poses = poses) => {
    const seq = invalidatePack();
    setLayout(null);
    const meshes = [...ps, ...pn].map((p) => p.mesh);
    const res = await call<'pack'>({ type: 'pack', meshes, bed: b, gap: g, margin: m, poses: meshes.map((_, i) => pz[i] ?? null) });
    if (seq !== packSeq.current) return;
    if (res.type === 'error') { setError(res.message); return; }
    setLayout(res.result);
  };
  const repackSoon = (b = bed, g = gap, m = margin) => {
    if (!parts) return;
    window.clearTimeout(packTimer.current);
    packTimer.current = window.setTimeout(() => doPack(parts, pins, b, g, m), 400);
  };

  /** Lay part `i` on its next pose option and repack. */
  const nextPose = (i: number) => {
    const p = layout?.placed.find((x) => x.index === i);
    if (!parts || !p || p.poses < 2) return;
    remember();
    const next = [...poses];
    next[i] = (p.pose + 1) % p.poses;
    setPoses(next);
    doPack(parts, pins, bed, gap, margin, next);
  };

  const choosePrinter = (id: string) => {
    setPrinterId(id);
    const pr = PRINTERS.find((p) => p.id === id);
    if (!pr) { savePrinterPrefs({ printer: id, slicer, bed }); return; }
    setBed(pr.bed); setSlicer(pr.slicer);
    savePrinterPrefs({ printer: id, slicer: pr.slicer, bed: pr.bed });
    repackSoon(pr.bed);
    if (parts && loaded) {
      const big = parts.some((p) => fitOf(sizeOf(p.bbox), pr.bed) === 'too-big');
      if (big) setInfo('Some parts are too big for this printer — run Auto-split again');
    }
  };
  const chooseSlicer = (id: SlicerId) => { setSlicer(id); savePrinterPrefs({ printer: printerId, slicer: id, bed }); };
  const editBed = (b: Vec3) => {
    setBed(b); setPrinterId(CUSTOM_PRINTER);
    savePrinterPrefs({ printer: CUSTOM_PRINTER, slicer, bed: b });
    repackSoon(b);
  };

  /** Re-cut shortly after the last edit, so sliders stay responsive. */
  const recutSoon = (conns: Connector[] | null, settings = settingsFor(), withLabels = labels) => {
    window.clearTimeout(recutTimer.current);
    recutTimer.current = window.setTimeout(() => doCut(specs, conns, settings, withLabels), 350);
  };

  const changeConnType = (t: ConnectorType | 'none') => {
    if (t === connType) return;
    remember();
    setConnType(t); setActiveConn(null);
    if (parts) doCut(specs, null, settingsFor(t));
  };

  const changeClearance = (t: ConnectorType, v: number) => {
    remember(`clr-${t}`);
    const next = { ...clearance, [t]: v };
    setClearance(next);
    if (parts) recutSoon(connectors, settingsFor(connType, next));
  };

  /** New sizes to aim for: connectors are placed again, as a type change does. */
  const changeSize = <T extends ConnectorType>(t: T, patch: Partial<ConnectorSizes[T]>, key: string) => {
    remember(`size-${t}-${key}`);
    const next = { ...sizes, [t]: { ...sizes[t], ...patch } };
    setSizes(next); setActiveConn(null);
    if (parts) recutSoon(null, settingsFor(connType, clearance, minPart, next));
  };

  const changeLabels = (on: boolean) => {
    remember();
    setLabels(on);
    if (parts) doCut(specs, connectors, settingsFor(), on);
  };

  const updateConn = (id: string, patch: Partial<Connector>, key?: string) => {
    if (!connectors) return;
    remember(key && `${key}-${id}`);
    const next = connectors.map((c) => (c.id === id ? { ...c, ...patch } : c));
    setConnectors(next);
    recutSoon(next);
  };

  const removeConn = (id: string) => {
    if (!connectors) return;
    remember();
    const next = connectors.filter((c) => c.id !== id);
    setConnectors(next); setActiveConn(null);
    doCut(specs, next);
  };

  const exportCoupon = async () => {
    const type = connType === 'none' ? 'peg' : connType;
    const { radius, depth, angle } = sizeOf3(type, sizes);
    const res = await call<'coupon'>({ type: 'coupon', connector: type, radius, depth, angle });
    if (res.type === 'error') { setError(res.message); return; }
    const placed = layoutOnPlate(res.parts.map((p) => p.mesh), bed);
    const note = await download(write3MF(placed.map((mesh, i) => ({ name: res.parts[i].name, mesh }))), `coupon_${type}.3mf`, 'model/3mf');
    if (note) { setInfo(note); return; }
    setInfo(`Coupon: holes 1–${COUPON_CLEARANCES.length} = ${COUPON_CLEARANCES.map(small).join(' / ')} (count the notches)`);
  };

  const addPlane = () => {
    if (!loaded) return;
    // longest axis is the most likely to need another cut
    const s = sizeOf(loaded.bbox);
    const axis = s.indexOf(Math.max(...s)) as Axis;
    editSpecs([...specs, { axis, pos: center[axis], tiltA: 0, tiltB: 0 }]);
    setActive(specs.length);
  };

  const updateActive = (patch: Partial<PlaneSpec>, key?: string) => {
    if (active === null) return;
    editSpecs(specs.map((s, i) => (i === active ? { ...s, ...patch, corner: undefined } : s)), key && `${key}-${active}`);
  };

  /** Plane `i` dragged in the 3D view so its offset along the normal is `offset`. */
  const dragPlane = (i: number, offset: number) => {
    if (!loaded) return;
    const s = specs[i], n = planes[i].normal;
    const pos = Math.min(loaded.bbox.max[s.axis], Math.max(loaded.bbox.min[s.axis], s.pos + (offset - planes[i].offset) / n[s.axis]));
    editSpecs(specs.map((x, k) => (k === i ? { ...x, pos, corner: undefined } : x)), `pos-${i}`);
  };

  const removeActive = () => {
    if (active === null) return;
    editSpecs(specs.filter((_, i) => i !== active));
    setActive(null);
  };

  const letter = (i: number) => `${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}`;
  const partName = (i: number) => `${loaded?.name ?? 'part'}_${letter(i)}`;
  const objName = (i: number) => (parts && i >= parts.length ? `${loaded!.name}_pin${i - parts.length + 1}` : partName(i));
  const placedOf = (i: number) => layout?.placed.find((x) => x.index === i);
  const labelsOf = (i: number) => links.filter((l) => l.label && (l.a === i || l.b === i)).map((l) => l.label!);

  const assembly = useMemo(() => (parts && links.some((l) => l.slide) ? assemblyOrder(parts.length, links) : null), [parts, links]);

  // filament and time: parts and pins all get printed
  const estimates = useMemo(() => (parts ? [...parts, ...pins].map((p) => estimate(p.mesh, p.volume, print)) : null), [parts, pins, print]);
  const total = estimates ? addEstimates(estimates) : null;
  const perPlate = layout && estimates && layout.plates > 1
    ? [...Array(layout.plates).keys()].map((k) => addEstimates(layout.placed.filter((p) => p.plate === k).map((p) => estimates[p.index]))) : null;
  const fmtEstimate = (e: Estimate) =>
    `${e.grams < 10 ? e.grams.toFixed(1) : Math.round(e.grams)} g · ${e.meters.toFixed(e.meters < 10 ? 1 : 0)} m · ${fmtHours(e.hours)}`;

  /** Every part + pin, oriented and placed on its plate (falls back to a simple layout while packing). */
  const allExports = () => {
    if (!parts) return [];
    if (layout) return layout.placed.map((p) => ({ name: objName(p.index), mesh: p.mesh, plate: p.plate }));
    const meshes = [...parts, ...pins].map((p) => p.mesh);
    return layoutOnPlate(meshes, bed).map((mesh, i) => ({ name: objName(i), mesh, plate: 0 }));
  };

  const slicerInfo = SLICERS.find((x) => x.id === slicer)!;

  /** Project for the chosen slicer: one multi-plate file, or a zip of per-plate files. */
  const exportForChosenSlicer = () => {
    if (!layout) return;
    const objs = allExports();
    const out = exportForSlicer(slicer, objs, layout.plates, bed, loaded!.name, slicerInfo.maxPlates);
    download(out.data, out.filename, out.kind === 'zip' ? 'application/zip' : 'model/3mf').then((note) => note && setInfo(note));
    if (out.kind === 'zip' && slicer !== 'generic') setInfo(`${slicerInfo.label} supports up to ${slicerInfo.maxPlates} plates; exported one file per plate instead`);
  };

  /** Every part and pin as its own file, zipped. */
  const exportZip = (format: 'stl' | 'step') => {
    const files: Record<string, Uint8Array> = {};
    for (const p of allExports()) {
      files[`${p.name}.${format}`] = format === 'stl' ? new Uint8Array(writeSTL(p.mesh, p.name)) : writeSTEP([p.mesh], p.name);
    }
    download(zipSync(files), `${loaded!.name}_${format}_parts.zip`, 'application/zip').then((note) => note && setInfo(note));
  };

  // ── projects ──
  const saveProject = () => {
    if (!loaded || !source.current) return;
    const state: ProjectState = {
      scale: loaded.scale, bed, printer: printerId, slicer, margin, minPart, gap, specs, connType, clearance, sizes, labels, cornerCuts,
      connectors: parts ? connectors : null, cut: !!parts, print, poses,
    };
    download(writeProject<ProjectState>({ name: loaded.name, fileName: source.current.fileName, model: source.current.bytes, state }),
      `${loaded.name}${PROJECT_EXT}`, 'application/zip').then((note) => note && setInfo(note));
  };

  const openProject = async (bytes: ArrayBuffer) => {
    let p;
    try { p = readProject<ProjectState>(bytes); } catch (e) { setError(String((e as Error).message)); return; }
    const s = p.state;
    if (s.bed) { setBed(s.bed); setPrinterId(s.printer ?? CUSTOM_PRINTER); }
    if (s.slicer && SLICERS.some((x) => x.id === s.slicer)) setSlicer(s.slicer);
    if (s.margin !== undefined) setMargin(s.margin);
    if (s.minPart !== undefined) setMinPart(s.minPart);
    if (s.gap !== undefined) setGap(s.gap);
    if (s.print) setPrint(s.print);
    if (s.cornerCuts !== undefined) setCornerCuts(s.cornerCuts);
    const type = s.connType ?? connType, clr = s.clearance ?? clearance, withLabels = s.labels ?? labels;
    const sz = s.sizes ? { ...DEFAULT_SIZES, ...s.sizes } : sizes;
    setConnType(type); setClearance(clr); setSizes(sz); setLabels(withLabels);
    const next = await openModel(p.name, p.fileName, p.model, s.scale);
    if (!next) return;
    const specsIn = (s.specs ?? []).map((x) => ({ axis: x.axis, pos: x.pos, tiltA: x.tiltA ?? 0, tiltB: x.tiltB ?? 0, corner: x.corner }));
    setSpecs(specsIn);
    setInfo(`Opened ${p.name}${PROJECT_EXT}`);
    if (specsIn.length && (s.cut ?? true)) doCut(specsIn, s.connectors ?? null, settingsFor(type, clr, s.minPart ?? minPart, sz), withLabels, s.poses ?? []);
  };

  const openSample = async () => {
    setBusy('Making the sample…'); setError(null);
    const res = await call<'sample'>({ type: 'sample' });
    setBusy(null);
    if (res.type === 'error') { setError(res.message); return; }
    openModel(res.name, `${res.name}.stl`, res.file);
  };

  const onFile = useCallback(async (file: File) => {
    const bytes = await file.arrayBuffer();
    if (isProjectFile(file.name)) { openProject(bytes); return; }
    openModel(file.name.replace(/\.(stl|step|stp)$/i, ''), file.name, bytes);
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const openPicker = () => fileInput.current?.click();

  const modelSize = loaded ? sizeOf(loaded.bbox) : null;
  const act = active !== null ? specs[active] : null;
  const aConn = connectors?.find((c) => c.id === activeConn) ?? null;
  const connLabel = (c: Connector) => `${AXES[specs[c.plane]?.axis ?? 0]} ${specs[c.plane] ? len(specs[c.plane].pos) : ''}`;
  const tooBig = parts?.filter((p) => fitOf(sizeOf(p.bbox), bed) === 'too-big').length ?? 0;

  // the connector the drawing shows: the one being edited, else a typical one of the chosen type
  const preview = useMemo(() => {
    if (aConn) return { type: aConn.type, radius: aConn.radius, depth: aConn.depth, angle: aConn.angle ?? DOVETAIL_ANGLE, clearance: aConn.clearance ?? clearance[aConn.type] };
    if (connType === 'none') return null;
    return { type: connType, ...sizeOf3(connType, sizes), clearance: clearance[connType] };
  }, [aConn, connType, sizes, clearance]);

  return (
    <div className="app"
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); }}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) onFile(f); }}>
      <input ref={fileInput} type="file" hidden accept={`.stl,.step,.stp,${PROJECT_EXT},${LEGACY_EXT}`}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
      <aside className="panel">
        <header>
          <h1>Dovetail</h1>
          <span className="tag">v{__APP_VERSION__}</span>
          <div className="seg mini" title="Units for every length">
            {UNITS.map((u) => (
              <button key={u.label} className={unit.label === u.label ? 'on' : ''} onClick={() => setUnit(u)}>{u.label}</button>
            ))}
          </div>
          <span className="history">
            <button title="Undo (⌘Z)" disabled={!past.current.length} onClick={undo}>↶</button>
            <button title="Redo (⇧⌘Z)" disabled={!future.current.length} onClick={redo}>↷</button>
          </span>
        </header>

        <section>
          <button className="file" onClick={openPicker}>
            {loaded ? `↺ ${fileName}` : 'Open or drop an STL or STEP'}
          </button>
          {loaded && modelSize && (
            <div className="meta">
              <span>{len3(modelSize)}</span>
              <span>{loaded.triangles.toLocaleString()} tris</span>
              <FitBadge fit={fitOf(modelSize, bed)} />
            </div>
          )}
          {loaded?.format === 'stl' && (
            <div className="seg units">
              {FILE_UNITS.map((u) => (
                <button key={u.label} className={loaded.scale === u.scale ? 'on' : ''} title={`The file's numbers are in ${u.label}`}
                  onClick={() => loaded.scale !== u.scale && load(loaded.name, undefined, u.scale)}>{u.label}</button>
              ))}
            </div>
          )}
          {loaded && (
            <div className="realsize">
              <LengthInput key={`${loadCount}-${loaded.scale}`} label="Longest side" mm={loaded.rawMax * loaded.scale} unit={unit} lazy suffix={unit.label}
                onChange={(mm) => mm > 0 && load(loaded.name, undefined, mm / loaded.rawMax)} />
            </div>
          )}
          {loaded?.format === 'stl' && loaded.rawMax > 3000 && (
            <p className="hint">STL files carry no units. If the size above is wrong, type the real length of the longest side.</p>
          )}
          <div className="links">
            {!loaded && <button className="link" onClick={openSample} disabled={!!busy}>Try a sample</button>}
            {loaded && <button className="link" onClick={saveProject}>Save project</button>}
          </div>
        </section>

        <section>
          <h2>Printer</h2>
          <select className="select" value={printerId} onChange={(e) => choosePrinter(e.target.value)}>
            {BRANDS.map((b) => (
              <optgroup key={b} label={b}>
                {PRINTERS.filter((p) => p.brand === b).map((p) => (
                  <option key={p.id} value={p.id}>{p.brand} {p.model} ({p.bed[0]}×{p.bed[1]})</option>
                ))}
              </optgroup>
            ))}
            <option value={CUSTOM_PRINTER}>Custom bed size</option>
          </select>
          <label className="slicer">
            <span>Slicer</span>
            <select className="select" value={slicer} onChange={(e) => chooseSlicer(e.target.value as SlicerId)}>
              {SLICERS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </label>
          <div className="row3">
            {AXES.map((a, k) => (
              <LengthInput key={a} label={a} mm={bed[k]} unit={unit}
                onChange={(mm) => { const b = [...bed] as Vec3; b[k] = mm; editBed(b); }} />
            ))}
          </div>
          <div className="row3 settings">
            <LengthInput label="Gap" mm={gap} unit={unit} onChange={(mm) => { setGap(mm); repackSoon(bed, mm); }} />
            <LengthInput label="Margin" mm={margin} unit={unit} onChange={(mm) => { setMargin(mm); repackSoon(bed, gap, mm); }} />
            <LengthInput label="Min part" mm={minPart} unit={unit} onChange={(mm) => setMinPart(mm || 1)} />
          </div>
        </section>

        <section className={!loaded ? 'disabled' : ''}>
          <h2>Cuts {specs.length > 0 && <span className="count">{specs.length}</span>}</h2>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="primary" onClick={doAutoSplit} disabled={!loaded || !!busy}>Auto-split</button>
            <button onClick={addPlane} disabled={!loaded || !!busy}>+ Plane</button>
          </div>
          <label className="check">
            <input type="checkbox" checked={cornerCuts} onChange={(e) => setCornerCuts(e.target.checked)} />
            <span>Cut corners when it saves plates <em>(turns L-shaped parts into straight ones that pack tightly)</em></span>
          </label>

          {specs.length > 0 && (
            <ul className="planes">
              {specs.map((s, i) => (
                <li key={i} className={active === i ? 'sel' : ''} onClick={() => setActive(active === i ? null : i)}>
                  <b>{AXES[s.axis]}</b>
                  <span>{len(s.pos)}{(s.tiltA || s.tiltB) ? ` · ${s.tiltA}° / ${s.tiltB}°` : ''}
                    {s.corner && <small className="tag corner" title="Added to straighten an L-shaped part">corner</small>}</span>
                </li>
              ))}
            </ul>
          )}

          {act && loaded && (
            <div className="editor">
              <div className="seg">
                {AXES.map((a, k) => (
                  <button key={a} className={act.axis === k ? 'on' : ''}
                    onClick={() => act.axis !== k && updateActive({ axis: k as Axis, pos: center[k] })}>{a}</button>
                ))}
              </div>
              <Slider label="Position" value={act.pos}
                min={loaded.bbox.min[act.axis]} max={loaded.bbox.max[act.axis]} step={0.5}
                display={len(act.pos)} onChange={(v) => updateActive({ pos: v }, 'pos')} />
              <Slider label={`Tilt ${AXES[otherAxes(act.axis)[0]]}`} value={act.tiltA} min={-60} max={60} step={1}
                display={`${act.tiltA}°`} onChange={(v) => updateActive({ tiltA: v }, 'tiltA')} />
              <Slider label={`Tilt ${AXES[otherAxes(act.axis)[1]]}`} value={act.tiltB} min={-60} max={60} step={1}
                display={`${act.tiltB}°`} onChange={(v) => updateActive({ tiltB: v }, 'tiltB')} />
              <button className="link danger" onClick={removeActive}>Remove plane</button>
            </div>
          )}

          {specs.length > 0 && (
            <div className="actions">
              <button className="primary" onClick={() => doCut()} disabled={!!busy || !!parts}>{parts ? 'Cut ✓' : 'Cut'}</button>
              <button onClick={() => { editSpecs([]); setActive(null); setInfo(null); }}>Clear</button>
            </div>
          )}
        </section>

        <section className={!loaded ? 'disabled' : ''}>
          <h2>Connectors {connectors && connectors.length > 0 && <span className="count">{applied.size}</span>}</h2>
          <div className="seg four">
            {CONN_TYPES.map((t) => (
              <button key={t.id} className={connType === t.id ? 'on' : ''} onClick={() => changeConnType(t.id)}>{t.label}</button>
            ))}
          </div>
          {preview && <JoinPreview {...preview} len={(mm) => (mm < 1 ? small(mm) : len(mm))} />}
          {connType !== 'none' && (
            <div className="sizes">
              {connType === 'dovetail' ? (<>
                <Slider label="Width" value={sizes.dovetail.width} min={4} max={30} step={0.5} display={len(sizes.dovetail.width)}
                  onChange={(v) => changeSize('dovetail', { width: v }, 'w')} />
                <Slider label="Depth" value={sizes.dovetail.depth} min={2} max={20} step={0.5} display={len(sizes.dovetail.depth)}
                  onChange={(v) => changeSize('dovetail', { depth: v }, 'd')} />
                <Slider label="Flare" value={sizes.dovetail.angle} min={0} max={30} step={1} display={`${sizes.dovetail.angle}°`}
                  onChange={(v) => changeSize('dovetail', { angle: v }, 'a')} />
              </>) : (<>
                <Slider label="Diameter" value={sizes[connType].diameter} min={2} max={16} step={0.5} display={len(sizes[connType].diameter)}
                  onChange={(v) => changeSize(connType, { diameter: v }, 'dia')} />
                <Slider label={connType === 'dowel' ? 'Depth each side' : 'Length'} value={sizes[connType].depth} min={3} max={25} step={0.5}
                  display={len(sizes[connType].depth)} onChange={(v) => changeSize(connType, { depth: v }, 'd')} />
              </>)}
              <Slider label="Gap per side" value={clearance[connType]} min={0} max={0.8} step={0.05} display={small(clearance[connType])}
                onChange={(v) => changeClearance(connType, v)} />
              <p className="note">Faces too small for this size get smaller {connType === 'dovetail' ? 'dovetails, or pegs' : `${connType}s`}.</p>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={labels} onChange={(e) => changeLabels(e.target.checked)} />
            <span>Number matching faces <em>(engraved, so you know what goes where)</em></span>
          </label>
          <button className="link" onClick={exportCoupon} disabled={!!busy}>
            ↓ Test coupon for {connType === 'none' ? 'peg' : connType} ({small(COUPON_CLEARANCES[0])}–{small(COUPON_CLEARANCES[COUPON_CLEARANCES.length - 1])})
          </button>

          {parts && connectors && connectors.length > 0 && (
            <ul className="planes conns">
              {connectors.map((c, i) => (
                <li key={c.id} className={`${activeConn === c.id ? 'sel' : ''} ${applied.has(c.id) ? '' : 'unused'}`}
                  onClick={() => setActiveConn(activeConn === c.id ? null : c.id)}>
                  <b>{i + 1}</b>
                  <span>{connLabel(c)} · {c.type} {c.type === 'dovetail' ? `${len(c.radius * 2)} wide` : `⌀${len(c.radius * 2)}`} × {len(c.depth)}
                    {c.clearance !== undefined ? ` · ${small(c.clearance)}` : ''}{applied.has(c.id) ? '' : ' · not applied'}</span>
                </li>
              ))}
            </ul>
          )}

          {aConn && (
            <div className="editor">
              <div className="seg">
                {(['peg', 'dowel', 'dovetail'] as ConnectorType[]).map((t) => (
                  <button key={t} className={aConn.type === t ? 'on' : ''} onClick={() => aConn.type !== t && updateConn(aConn.id, { type: t })}>{t}</button>
                ))}
              </div>
              <Slider label={aConn.type === 'dovetail' ? 'Width' : 'Diameter'} value={aConn.radius * 2} min={2} max={30} step={0.5}
                display={len(aConn.radius * 2)} onChange={(v) => updateConn(aConn.id, { radius: v / 2 }, 'radius')} />
              <Slider label="Depth" value={aConn.depth} min={2} max={30} step={0.5}
                display={len(aConn.depth)} onChange={(v) => updateConn(aConn.id, { depth: v }, 'depth')} />
              {aConn.type === 'dovetail' && (
                <Slider label="Flare" value={aConn.angle ?? DOVETAIL_ANGLE} min={0} max={30} step={1}
                  display={`${aConn.angle ?? DOVETAIL_ANGLE}°`} onChange={(v) => updateConn(aConn.id, { angle: v }, 'angle')} />
              )}
              <LengthInput label="Clearance override" mm={aConn.clearance ?? clearance[aConn.type]} unit={unit} extraDp={2} className="override" suffix={unit.label}
                onChange={(mm) => updateConn(aConn.id, { clearance: mm }, 'clearance')} />
              <button className="link danger" onClick={() => removeConn(aConn.id)}>Remove connector</button>
            </div>
          )}

          {parts && connectors && (
            <button className="link" onClick={() => { remember(); setActiveConn(null); doCut(specs, null); }} disabled={!!busy}>↺ Re-place automatically</button>
          )}
        </section>

        {parts && (
          <section>
            <h2>Parts <span className="count">{parts.length}</span>
              {pins.length > 0 && <span className="count" style={{ marginLeft: 4 }}>+{pins.length} pins</span>}
              {tooBig > 0 && <span className="fit too-big" style={{ marginLeft: 6 }}>{tooBig} too big</span>}</h2>
            <div className="seg">
              <button className={view === 'assembly' ? 'on' : ''} onClick={() => setView('assembly')}>Assembly</button>
              <button className={view === 'plates' ? 'on' : ''} onClick={() => setView('plates')} disabled={!layout}>
                {layout ? `Plates · ${layout.plates}` : 'Packing…'}
              </button>
            </div>
            {view === 'assembly' && (
              <Slider label="Explode" value={explode} min={0} max={80} step={1} display={len(explode)} onChange={setExplode} />
            )}
            <ul className="parts">
              {parts.map((p, i) => (
                <li key={i} className={hovered === i ? 'sel' : ''} title={estimates ? fmtEstimate(estimates[i]) : undefined}
                  onMouseEnter={() => setHovered(i)} onMouseLeave={() => setHovered(null)}>
                  <i style={{ background: PART_COLORS[i % PART_COLORS.length] }} />
                  <b>{letter(i)}</b>
                  <span><span className="size">{len3(sizeOf(p.bbox))}</span>
                    {labelsOf(i).length > 0 && <small className="joins">{labelsOf(i).map((n) => `#${n}`).join(' ')}</small>}</span>
                  {layout && <em className="plate-no">P{(placedOf(i)?.plate ?? 0) + 1}</em>}
                  <em className="badges">
                    {(placedOf(i)?.overhang ?? 0) > SUPPORT_MM2 && <span className="fit rotate" title={`About ${Math.round(placedOf(i)!.overhang / 100)} cm² of overhang in this pose`}>supports</span>}
                    {(!layout || fitOf(sizeOf(p.bbox), bed) !== 'fits') && <FitBadge fit={fitOf(sizeOf(p.bbox), bed)} />}
                    {layout && (placedOf(i)?.poses ?? 0) > 1 && (
                      <button className={`pose${poses[i] != null ? ' on' : ''}`} onClick={() => nextPose(i)}
                        title={`Lay it on another face (${placedOf(i)!.pose + 1} of ${placedOf(i)!.poses}${poses[i] != null ? ', picked by you' : ''})`}>↻</button>
                    )}
                  </em>
                </li>
              ))}
            </ul>
            {assembly && (assembly.stuck.length
              ? <p className="warn">{assembly.stuck.map(letter).join(', ')} can't slide into place: {assembly.stuck.length === 1 ? 'its' : 'their'} dovetails run different ways. Use pegs or dowels there, or move a cut.</p>
              : <p className="note">Assemble in this order: <b>{assembly.order.map(letter).join(' → ')}</b></p>)}
            <details className="estimate">
              <summary>Filament & time {total && <em>≈ {fmtEstimate(total)}</em>}</summary>
              <div className="row2">
                <label className="num"><span>Material</span>
                  <select value={print.material} onChange={(e) => setPrint({ ...print, material: e.target.value as Material })}>
                    {Object.keys(MATERIALS).map((m) => <option key={m}>{m}</option>)}
                  </select></label>
                <PlainInput label="Infill" suffix="%" value={Math.round(print.infill * 100)} min={0} max={100}
                  onChange={(v) => setPrint({ ...print, infill: v / 100 })} />
              </div>
              <div className="row1">
                <PlainInput label="Average flow" suffix="mm³/s" value={print.flow} min={1} max={100}
                  onChange={(v) => setPrint({ ...print, flow: v })} />
              </div>
              {perPlate && perPlate.map((e, k) => <p key={k} className="estimate-line">Plate {k + 1}: {fmtEstimate(e)}</p>)}
              <p className="note">Rough: a 1.2 mm solid shell plus infill at an average flow. Your slicer will differ.</p>
            </details>
            <div className="actions">
              <button className="primary" onClick={exportForChosenSlicer} disabled={!layout} title={slicerInfo.note}>
                {layout ? `Export for ${slicerInfo.label.split(' / ')[0]}` : 'Packing…'}
              </button>
              <button onClick={() => exportZip('stl')}>STL zip</button>
              <button onClick={() => exportZip('step')} title="Each part as a STEP solid, for editing in CAD">STEP zip</button>
            </div>
            {layout && <p className="export-note">{slicerInfo.note}{layout.plates > slicerInfo.maxPlates ? ` — over ${slicerInfo.maxPlates} plates, so one file per plate` : ''}</p>}
          </section>
        )}

        <footer>
          {busy && <div className="busy">{busy}</div>}
          {!busy && info && <div className="info">{info}</div>}
          {error && <div className="error">{error}</div>}
          {loaded && view === 'assembly' && (
            <p className="next">{active !== null && !parts ? 'Drag the orange plane to move the cut · ' : 'Click a plane to pick it · '}drag to orbit · right-drag to pan · scroll to zoom</p>
          )}
        </footer>
      </aside>

      <main className="view">
        {loaded && view === 'plates' && layout ? (
          <PlatesView key={`p${loadCount}`} bed={bed} plates={layout.plates} highlight={hovered === null ? null : layout.placed.findIndex((x) => x.index === hovered)}
            placed={layout.placed.map((p) => ({
              mesh: p.mesh, plate: p.plate, fits: p.fits,
              color: parts && p.index < parts.length ? PART_COLORS[p.index % PART_COLORS.length] : '#d9dde3',
            }))} />
        ) : loaded ? (
          <Viewer key={loadCount} model={loaded.mesh} bbox={loaded.bbox} bed={bed}
            previewPlanes={planes} activePlane={active} parts={parts} cutPlanes={cutPlanes}
            explode={explode} selected={hovered} pins={pins}
            marker={aConn && cutPlanes[aConn.plane] ? { at: aConn.at, normal: cutPlanes[aConn.plane].normal, radius: aConn.radius } : null}
            onPickPlane={setActive} onDragPlane={dragPlane} />
        ) : (
          <div className="empty">
            <div className="drop">
              <h2>Drop an STL or STEP anywhere</h2>
              <p>Split it to fit your printer, join the parts, and export a ready-to-slice project.</p>
              <div className="actions">
                <button className="primary" onClick={openPicker} disabled={!!busy}>Open file…</button>
                <button onClick={openSample} disabled={!!busy}>Try a sample</button>
              </div>
              <small>Also opens {PROJECT_EXT} projects.</small>
            </div>
          </div>
        )}
        {dragOver && <div className="dropping">Drop to open</div>}
      </main>
    </div>
  );
}

/** The connector size auto-placement aims for, as radius / depth / flare. */
function sizeOf3(type: ConnectorType, sz: ConnectorSizes) {
  if (type === 'dovetail') return { radius: sz.dovetail.width / 2, depth: sz.dovetail.depth, angle: sz.dovetail.angle };
  return { radius: sz[type].diameter / 2, depth: sz[type].depth, angle: DOVETAIL_ANGLE };
}

function Slider({ label, value, min, max, step, display, onChange }:
  { label: string; value: number; min: number; max: number; step: number; display: string; onChange: (v: number) => void }) {
  return (
    <label className="slider">
      <span>{label}</span><em>{display}</em>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(+e.target.value)} />
    </label>
  );
}

/**
 * Number field for a length stored in mm but typed in `unit`. Keeps the user's
 * text while they type and reformats when the value or unit changes elsewhere.
 * `lazy` reports only on blur / Enter (for edits that are expensive to apply);
 * `extraDp` shows more decimals, for small lengths like clearances.
 */
function LengthInput({ label, mm, unit, onChange, lazy, extraDp = 0, suffix, className = '' }: {
  label: string; mm: number; unit: Unit; onChange: (mm: number) => void; lazy?: boolean; extraDp?: number; suffix?: string; className?: string;
}) {
  const shown = () => String(+(mm / unit.mm).toFixed(unit.dp + extraDp));
  const [text, setText] = useState(shown);
  useEffect(() => {
    if (!(Math.abs(parseFloat(text) * unit.mm - mm) <= 1e-6 * Math.max(1, mm))) setText(shown());
  }, [mm, unit]); // eslint-disable-line react-hooks/exhaustive-deps
  const report = (t: string) => { const v = parseFloat(t); if (v >= 0) onChange(v * unit.mm); };
  const commit = () => {
    const v = parseFloat(text);
    if (v >= 0 && Math.abs(v * unit.mm - mm) > 1e-6) report(text); else setText(shown());
  };
  return (
    <label className={`num ${className}`}>
      <span>{label}</span>
      <input type="number" min={0} step="any" value={text}
        onChange={(e) => { setText(e.target.value); if (!lazy) report(e.target.value); }}
        onBlur={lazy ? commit : () => setText(shown())}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
      {suffix && <span className="suffix">{suffix}</span>}
    </label>
  );
}

/** A plain number (percent, flow) applied on blur / Enter, clamped to [min, max]. */
function PlainInput({ label, suffix, value, min, max, onChange }:
  { label: string; suffix: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const v = parseFloat(text);
    if (Number.isFinite(v) && v !== value) onChange(Math.min(max, Math.max(min, v))); else setText(String(value));
  };
  return (
    <label className="num">
      <span>{label}</span>
      <input type="number" min={min} max={max} step="any" value={text}
        onChange={(e) => setText(e.target.value)} onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
      <span className="suffix">{suffix}</span>
    </label>
  );
}

function FitBadge({ fit }: { fit: Fit }) {
  const text = { fits: 'fits', rotate: 'fits rotated', 'too-big': 'too big' }[fit];
  return <span className={`fit ${fit}`}>{text}</span>;
}
