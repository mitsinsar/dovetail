// A small side-view drawing of the chosen connector, redrawn as its settings
// change, so the shape can be judged without zooming into the model.
import { flareOf, type ConnectorType } from './core/connectors';
import { PART_COLORS, PIN_COLOR } from './Viewer';

const W = 300, H = 132, PAD = 14;
const TONGUE = PART_COLORS[0], SOCKET = PART_COLORS[1]; // the two halves, colored like parts in the 3D view
const EXPLODE = 16; // px pulled apart, so the joint reads as two pieces

interface Props {
  type: ConnectorType;
  radius: number; // peg/dowel radius; dovetail half of the narrow width
  depth: number; // reach into each side
  clearance: number; // per side
  angle: number; // dovetail flare, degrees
  len: (mm: number) => string;
}

/** A clearance of 0.15 mm is invisible at drawing scale: show it, but never thinner than 1.5 px. */
const gapPx = (g: number, s: number) => (g > 0 ? Math.max(1.5, g * s) : 0);

export function JoinPreview({ type, radius, depth, clearance, angle, len }: Props) {
  return (
    <svg className="join-preview" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${type} connector, side view`}>
      {type === 'peg' && <Peg r={radius} d={depth} g={clearance} len={len} />}
      {type === 'dowel' && <Dowel r={radius} d={depth} g={clearance} len={len} />}
      {type === 'dovetail' && <Dovetail w={radius} d={depth} g={clearance} angle={angle} len={len} />}
    </svg>
  );
}

interface Dims { r: number; d: number; g: number; len: Props['len'] }

/** The peg grows out of one half into a matching hole in the other. */
function Peg({ r, d, g, len }: Dims) {
  const blockW = d + 8, blockH = 2 * (r + g) + 8;
  const s = Math.min((W - 2 * PAD - EXPLODE - d * 2) / (2 * blockW), (H - 2 * PAD - 20) / blockH);
  const cy = PAD + 4 + (blockH * s) / 2, bh = blockH * s, top = cy - bh / 2;
  const face = W / 2 - (d * s) / 2 - EXPLODE / 2; // the peg half's face
  const sockFace = face + d * s + EXPLODE;
  const gp = gapPx(g, s), hd = (d + g) * s;
  return (
    <g>
      <rect x={face - blockW * s} y={top} width={blockW * s} height={bh} fill={TONGUE} />
      <rect x={face - 0.5} y={cy - r * s} width={d * s + 0.5} height={2 * r * s} fill={TONGUE} />
      <path fill={SOCKET} fillRule="evenodd" d={`M${sockFace},${top}h${blockW * s}v${bh}h${-blockW * s}z
        M${sockFace},${cy - r * s - gp}h${hd}v${2 * r * s + 2 * gp}h${-hd}z`} />
      <Dim x1={face} x2={face + d * s} y={top + bh + 10} text={`${len(d)} long`} />
      <text x={face - blockW * s + 6} y={top + 13} className="lbl">Ø {len(2 * r)}</text>
      <text x={sockFace + blockW * s - 6} y={top + 13} className="lbl" textAnchor="end">gap {len(g)}</text>
    </g>
  );
}

/** Two halves side by side, a blind hole in each, a loose pin bridging them. */
function Dowel({ r, d, g, len }: Dims) {
  const holeD = 2 * (r + g), hole = d + g, pinL = 2 * d - 0.6;
  const blockW = hole + 6, blockH = holeD + 8;
  const s = Math.min((W - 2 * PAD - EXPLODE) / (2 * blockW), (H - 2 * PAD - 20) / blockH);
  const cy = PAD + 4 + (blockH * s) / 2, bh = blockH * s, top = cy - bh / 2;
  const leftFace = W / 2 - EXPLODE / 2, rightFace = W / 2 + EXPLODE / 2;
  const hd = holeD * s, pd = Math.max(2, 2 * r * s);
  return (
    <g>
      <path d={`M${leftFace - blockW * s},${top}h${blockW * s}v${(bh - hd) / 2}h${-hole * s}v${hd}h${hole * s}v${(bh - hd) / 2}h${-blockW * s}z`} fill={TONGUE} />
      <path d={`M${rightFace + blockW * s},${top}h${-blockW * s}v${(bh - hd) / 2}h${hole * s}v${hd}h${-hole * s}v${(bh - hd) / 2}h${blockW * s}z`} fill={SOCKET} />
      <rect x={W / 2 - (pinL * s) / 2} y={cy - pd / 2} width={pinL * s} height={pd} rx={1} fill={PIN_COLOR} />
      <Dim x1={W / 2 - (pinL * s) / 2} x2={W / 2 + (pinL * s) / 2} y={top + bh + 10} text={`pin ${len(pinL)}`} />
      <text x={leftFace - blockW * s + 6} y={top + 13} className="lbl">Ø {len(2 * r)}</text>
      <text x={rightFace + blockW * s - 6} y={top + 13} className="lbl" textAnchor="end">gap {len(g)}</text>
    </g>
  );
}

/** Looking along the slide: the tenon flares up out of the lower half into the slot above. */
function Dovetail({ w, d, g, angle, len }: { w: number; d: number; g: number; angle: number; len: Props['len'] }) {
  const flare = flareOf({ angle });
  const tip = 2 * w + 2 * d * flare;
  const blockW = tip + 2 * g + 16, lowH = 8, highH = d + 7;
  const s = Math.min((W - 2 * PAD) / blockW, (H - 2 * PAD - EXPLODE - 24) / (lowH + highH));
  const cx = W / 2, bw = blockW * s, gp = gapPx(g, s);
  const face = PAD + highH * s + EXPLODE; // top of the lower half
  const slotFace = face - EXPLODE; // bottom of the upper half
  const half = (y: number) => (w + y * flare) * s; // tenon half-width y mm above the face
  const ds = d * s;
  return (
    <g>
      <path fill={TONGUE} d={`M${cx - bw / 2},${face + lowH * s}V${face}H${cx - half(0)}L${cx - half(d)},${face - ds}H${cx + half(d)}L${cx + half(0)},${face}H${cx + bw / 2}V${face + lowH * s}z`} />
      <path fill={SOCKET} d={`M${cx - bw / 2},${PAD}H${cx + bw / 2}V${slotFace}H${cx + half(0) + gp}L${cx + half(d) + gp},${slotFace - ds - gp}H${cx - half(d) - gp}L${cx - half(0) - gp},${slotFace}H${cx - bw / 2}z`} />
      <Dim x1={cx - half(0)} x2={cx + half(0)} y={face + lowH * s + 10} text={`${len(2 * w)} wide`} />
      <text x={cx + bw / 2 + 6} y={face - ds / 2 + 4} className="lbl">{len(d)} deep</text>
      <text x={cx - bw / 2 - 6} y={face - ds / 2 + 4} className="lbl" textAnchor="end">{angle}° flare</text>
      <text x={cx + bw / 2 + 6} y={PAD + 12} className="lbl">gap {len(g)}</text>
    </g>
  );
}

/** A dimension line with end ticks and a centred label. */
function Dim({ x1, x2, y, text }: { x1: number; x2: number; y: number; text: string }) {
  return (
    <g className="dim">
      <path d={`M${x1},${y - 4}v8M${x2},${y - 4}v8M${x1},${y}H${x2}`} />
      <text x={(x1 + x2) / 2} y={y + 13} textAnchor="middle">{text}</text>
    </g>
  );
}
