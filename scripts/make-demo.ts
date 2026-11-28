// Builds the demo model used for the docs: a 520 mm chess rook, too tall for
// any common printer, with round cut faces that show the connectors well.
//   npx tsx scripts/make-demo.ts demo/rook.stl
import Module from 'manifold-3d';
import { writeFileSync } from 'fs';
import { writeSTL } from '../src/core/stl';
import { fromManifold } from '../src/core/ops';
import { makeRook } from '../src/core/sample';

const w = await Module(); w.setup();
const model = makeRook(w);
writeFileSync(process.argv[2] ?? 'demo/rook.stl', new Uint8Array(writeSTL(fromManifold(model))));
console.log('genus', model.genus(), 'volume', (model.volume() / 1000).toFixed(0), 'cm³', 'bbox', JSON.stringify(model.boundingBox()));
