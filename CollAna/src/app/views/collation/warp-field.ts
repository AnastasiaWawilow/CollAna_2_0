/**
 * Control points placed by hand, turned into a displacement field.
 *
 * The local transformation lays a regular grid over the outlined area and
 * lets its nodes be dragged. That grid is a rendering structure: its nodes
 * sit where the raster puts them, which is practically never on the crease
 * that needs straightening. This module adds the other half — points and
 * lines the user places wherever the damage actually is — and turns them
 * into a displacement the grid can be resampled from.
 *
 * Interpolation is Moving Least Squares (similarity, Schaefer et al. 2006)
 * rather than thin plate splines. Both interpolate scattered displacements,
 * but TPS overshoots when control points sit close together and move against
 * each other — exactly the situation on both sides of a crease — and that
 * overshoot shows up as a ripple running alongside the fold. MLS has no such
 * term, and it needs no solver, which keeps the field cheap enough to rebuild
 * on every frame while a handle is being dragged.
 *
 * Free of DOM and Angular, so the geometry can be tested on its own.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Anything that says "content here belongs there" — grid node or free point. */
export interface Displacement {
  srcX: number;
  srcY: number;
  dstX: number;
  dstY: number;
}

/** Source/target pairs in the flat form the field evaluation wants. */
export interface ControlPoints {
  px: Float64Array;
  py: Float64Array;
  qx: Float64Array;
  qy: Float64Array;
  count: number;
}

/** Maps a position in the image to where its content belongs. */
export interface WarpField {
  map(x: number, y: number, out: Point2D): void;
  controlCount: number;
}

// ===== POLYLINES =====

export function polylineLength(points: Point2D[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

/**
 * Even spacing along the arc, `count` samples including both ends. A freehand
 * stroke arrives with whatever density the mouse happened to produce; left
 * alone, that unevenness would put most of the control points wherever the
 * hand was slow.
 */
export function resamplePolyline(points: Point2D[], count: number): Point2D[] {
  if (points.length === 0) return [];
  if (points.length === 1 || count < 2) return [{ ...points[0] }];

  const total = polylineLength(points);
  if (total <= 1e-9) return [{ ...points[0] }, { ...points[points.length - 1] }];

  const step = total / (count - 1);
  const out: Point2D[] = [{ ...points[0] }];

  let segment = 1;
  let walked = 0;              // arc length up to the start of `segment`
  for (let i = 1; i < count - 1; i++) {
    const target = i * step;
    while (segment < points.length - 1) {
      const len = Math.hypot(
        points[segment].x - points[segment - 1].x,
        points[segment].y - points[segment - 1].y
      );
      if (walked + len >= target) break;
      walked += len;
      segment++;
    }

    const a = points[segment - 1];
    const b = points[segment];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const t = Math.max(0, Math.min(1, (target - walked) / len));
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }

  out.push({ ...points[points.length - 1] });
  return out;
}

// ===== THE FIELD =====

/**
 * Flatten the control points into source/target pairs, plus unmoved anchors
 * on the border of `bounds`.
 *
 * The anchors do two things. They make the field decay towards the edge of
 * the working area instead of drifting off as a global similarity transform,
 * and they keep the problem well posed when everything the user placed sits
 * on one line — the common case, since a crease is traced with one stroke.
 */
export function buildControlPoints(
  displacements: Displacement[],
  bounds: Bounds | null
): ControlPoints {
  const px: number[] = [];
  const py: number[] = [];
  const qx: number[] = [];
  const qy: number[] = [];

  for (const d of displacements) {
    px.push(d.srcX);
    py.push(d.srcY);
    qx.push(d.dstX);
    qy.push(d.dstY);
  }

  if (bounds) {
    const xs = [bounds.minX, (bounds.minX + bounds.maxX) / 2, bounds.maxX];
    const ys = [bounds.minY, (bounds.minY + bounds.maxY) / 2, bounds.maxY];
    for (const x of xs) {
      for (const y of ys) {
        if (x === xs[1] && y === ys[1]) continue;   // the centre is not a border point
        px.push(x);
        py.push(y);
        qx.push(x);
        qy.push(y);
      }
    }
  }

  return {
    px: Float64Array.from(px),
    py: Float64Array.from(py),
    qx: Float64Array.from(qx),
    qy: Float64Array.from(qy),
    count: px.length,
  };
}

/**
 * Moving Least Squares, similarity variant.
 *
 * For a query point the control points are weighted by inverse squared
 * distance and the best similarity transform under those weights is applied.
 * Nearby points therefore dominate and are interpolated exactly, while far
 * away the transform degenerates into the identity the anchors prescribe.
 * Rotation and uniform scale are allowed but shear is not, which is what
 * keeps notation from being smeared as the field bends.
 */
export function createWarpField(control: ControlPoints): WarpField {
  const { px, py, qx, qy, count } = control;
  const weights = new Float64Array(count);

  return {
    controlCount: count,

    map(x: number, y: number, out: Point2D): void {
      if (count === 0) {
        out.x = x;
        out.y = y;
        return;
      }

      let sumW = 0;
      let pStarX = 0;
      let pStarY = 0;
      let qStarX = 0;
      let qStarY = 0;

      for (let i = 0; i < count; i++) {
        const dx = px[i] - x;
        const dy = py[i] - y;
        const d2 = dx * dx + dy * dy;

        // Sitting on a control point, the answer is that control point —
        // the weight would be infinite otherwise.
        if (d2 < 1e-8) {
          out.x = qx[i];
          out.y = qy[i];
          return;
        }

        const w = 1 / d2;
        weights[i] = w;
        sumW += w;
        pStarX += w * px[i];
        pStarY += w * py[i];
        qStarX += w * qx[i];
        qStarY += w * qy[i];
      }

      pStarX /= sumW;
      pStarY /= sumW;
      qStarX /= sumW;
      qStarY /= sumW;

      const vx = x - pStarX;
      const vy = y - pStarY;

      let mu = 0;
      let accX = 0;
      let accY = 0;

      for (let i = 0; i < count; i++) {
        const w = weights[i];
        const phx = px[i] - pStarX;
        const phy = py[i] - pStarY;
        const qhx = qx[i] - qStarX;
        const qhy = qy[i] - qStarY;

        mu += w * (phx * phx + phy * phy);

        const a = phx * vx + phy * vy;      // along the control offset
        const b = phx * vy - phy * vx;      // across it
        accX += w * (qhx * a - qhy * b);
        accY += w * (qhx * b + qhy * a);
      }

      // Every control point in one place: nothing to rotate about, so all
      // that is left of the similarity is the translation.
      if (mu < 1e-12) {
        out.x = x - pStarX + qStarX;
        out.y = y - pStarY + qStarY;
        return;
      }

      out.x = accX / mu + qStarX;
      out.y = accY / mu + qStarY;
    },
  };
}

/**
 * Where the content now showing at `p` came from — the field run backwards.
 *
 * Needed because a control point is placed on the live preview, and every one
 * after the first lands on a view the earlier ones have already moved. Taking
 * the pointer position as a source coordinate would misplace the new point by
 * exactly what the existing ones corrected.
 *
 * Fixed-point iteration is enough: the field is close to the identity, so
 * each pass removes most of what is left.
 */
export function invertField(field: WarpField, p: Point2D, iterations = 12): Point2D {
  const guess: Point2D = { x: p.x, y: p.y };
  const mapped: Point2D = { x: 0, y: 0 };

  for (let i = 0; i < iterations; i++) {
    field.map(guess.x, guess.y, mapped);
    const dx = p.x - mapped.x;
    const dy = p.y - mapped.y;
    if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3) break;
    guess.x += dx;
    guess.y += dy;
  }

  return guess;
}

/** Displacement the field asks for at a position — zero without control points. */
export function displacementAt(field: WarpField, x: number, y: number, out: Point2D): void {
  field.map(x, y, out);
  out.x -= x;
  out.y -= y;
}
