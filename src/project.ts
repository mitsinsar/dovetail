// Project files (.dovetail): a zip holding the model as it was opened (STL or
// STEP) and the settings, so a split can be reopened and changed later.
// Also reads .stlsplit projects saved by the older STL Splitter app: their
// model, bed and cut planes carry over.
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';

export const PROJECT_EXT = '.dovetail';
export const LEGACY_EXT = '.stlsplit';
const VERSION = 1;

export interface ProjectFile<S> {
  name: string; // model name without extension
  fileName: string; // the model's file name as opened, e.g. rook.step
  model: ArrayBuffer;
  state: Partial<S>;
}

export const isProjectFile = (name: string) => /\.(dovetail|stlsplit)$/i.test(name);

export function writeProject<S>(p: ProjectFile<S>): Uint8Array {
  return zipSync({
    'project.json': strToU8(JSON.stringify({ version: VERSION, name: p.name, fileName: p.fileName, state: p.state }, null, 2)),
    [`model${p.fileName.match(/\.[^.]+$/)?.[0].toLowerCase() ?? '.stl'}`]: new Uint8Array(p.model),
  });
}

/** Read a .dovetail or .stlsplit project. Unknown or missing settings are left out of `state`. */
export function readProject<S>(bytes: ArrayBuffer): ProjectFile<S> {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(new Uint8Array(bytes)); } catch { throw new Error('Not a project file'); }
  const modelKey = Object.keys(files).find((k) => /^model\.(stl|step|stp)$/i.test(k));
  if (!files['project.json'] || !modelKey) throw new Error('Project file is missing its model or settings');
  const meta = JSON.parse(strFromU8(files['project.json']));
  if (meta.version > VERSION) throw new Error('This project was saved by a newer version of Dovetail');
  const m = files[modelKey];
  const model = m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength) as ArrayBuffer;
  const ext = modelKey.slice(modelKey.indexOf('.'));
  const name = String(meta.name ?? 'model');
  let state = (meta.state ?? {}) as Record<string, unknown>;
  if (!meta.fileName) {
    // STL Splitter project: keep what maps onto Dovetail
    const s = state as { scale?: number; bed?: number[]; margin?: number; minPart?: number; design?: { specs?: unknown[] } };
    state = { scale: s.scale, bed: s.bed, margin: s.margin, minPart: s.minPart, specs: s.design?.specs };
  }
  return { name, fileName: meta.fileName ?? `${name}${ext}`, model, state: state as Partial<S> };
}
