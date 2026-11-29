import type { BBox, IndexedMesh } from '../core/mesh';
import type { Part, Plane, Vec3 } from '../core/ops';
import type { AutoSplitResult, CornerResult } from '../core/autosplit';
import type { Connector, ConnectorSettings, ConnectorType, FaceLink } from '../core/connectors';
import type { PackResult } from '../core/pack';

export type Request =
  | { type: 'load'; file?: ArrayBuffer; scale?: number } // no file = rescale the cached one; no scale = auto-detect
  | { type: 'cut'; planes: Plane[]; connectors: Connector[] | null; settings: ConnectorSettings; labels: boolean } // null = auto-place; labels = engrave matching numbers
  | { type: 'coupon'; connector: ConnectorType; radius: number; depth: number; angle?: number }
  | { type: 'pack'; meshes: IndexedMesh[]; bed: Vec3; gap: number; margin: number; poses: (number | null)[] } // poses: per part, a pinned pose option or null
  | { type: 'autosplit'; bed: Vec3; margin: number; minPart: number; reserve: number; cornerCuts: boolean } // cornerCuts: straighten L-shaped parts when that saves plates
  | { type: 'sample' }; // a model to try the app with

export type Response =
  | { type: 'loaded'; mesh: IndexedMesh; bbox: BBox; volume: number; triangles: number; scale: number; rawMax: number; format: 'stl' | 'step'; repaired?: string }
  | { type: 'cut'; parts: Part[]; pins: Part[]; connectors: Connector[]; applied: string[]; skipped: number; links: FaceLink[]; ms: number }
  | { type: 'coupon'; parts: { name: string; mesh: IndexedMesh }[] }
  | { type: 'pack'; result: PackResult; ms: number }
  | { type: 'autosplit'; result: AutoSplitResult; corners: CornerResult | null; ms: number }
  | { type: 'sample'; name: string; file: ArrayBuffer }
  | { type: 'error'; message: string };
