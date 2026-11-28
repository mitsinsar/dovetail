// Assembly order for sliding joints: a part can go on only if every dovetail
// it shares with parts already in place slides the same way.
import type { FaceLink } from './connectors';

export interface Assembly {
  order: number[]; // part indices, first to last
  stuck: number[]; // parts that can't be slid in, whatever the order
}

const parallel = (a: number[], b: number[]) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) > 0.99;

/** Can part `p` slide into place next to the parts in `placed`? */
function fits(p: number, placed: Set<number>, links: FaceLink[]) {
  const axes = links.filter((l) => l.slide && ((l.a === p && placed.has(l.b)) || (l.b === p && placed.has(l.a)))).map((l) => l.slide!);
  return axes.every((ax) => parallel(ax, axes[0]));
}

const touches = (p: number, placed: Set<number>, links: FaceLink[]) =>
  links.some((l) => (l.a === p && placed.has(l.b)) || (l.b === p && placed.has(l.a)));

/** Next parts that can go on, ones touching the placed parts first. */
function candidates(count: number, placed: Set<number>, links: FaceLink[]) {
  const free = [...Array(count).keys()].filter((p) => !placed.has(p) && fits(p, placed, links));
  return [...free.filter((p) => touches(p, placed, links)), ...free.filter((p) => !touches(p, placed, links))];
}

/**
 * An order in which every part can be slid into place. Depth-first over the
 * parts placed so far (remembering dead ends), so it finds an order whenever one
 * exists; past 24 parts, a greedy pass that may give up early. When there is no
 * full order, returns the longest one found and the parts left over.
 */
export function assemblyOrder(count: number, links: FaceLink[]): Assembly {
  if (count <= 24) {
    const dead = new Set<number>(), order: number[] = [];
    const go = (mask: number): boolean => {
      if (order.length === count) return true;
      if (dead.has(mask)) return false;
      for (const p of candidates(count, new Set(order), links)) {
        order.push(p);
        if (go(mask | (1 << p))) return true;
        order.pop();
      }
      dead.add(mask);
      return false;
    };
    if (go(0)) return { order, stuck: [] };
  }
  let best: number[] = [];
  for (let start = 0; start < count && best.length < count; start++) {
    const order = [start], placed = new Set(order);
    for (let next = candidates(count, placed, links)[0]; next !== undefined; next = candidates(count, placed, links)[0]) {
      order.push(next); placed.add(next);
    }
    if (order.length > best.length) best = order;
  }
  return { order: best, stuck: [...Array(count).keys()].filter((p) => !best.includes(p)) };
}
