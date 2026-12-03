import { estimateAlignment, resampleImage, type SimilarityTransform } from './alignment';

/**
 * A page at the size a real import ends up at (~1000 px wide), which exercises
 * a deeper pyramid than the small fixtures do. A failure that only shows up at
 * this size points at the pyramid, not at the measurements.
 */

interface Canvas {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const SP = 10.6;
const LT = 2.4;

function blank(width: number, height: number): Canvas {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return { data, width, height };
}

function rect(p: Canvas, x0: number, y0: number, w: number, h: number): void {
  for (let y = Math.max(0, Math.round(y0)); y < Math.min(p.height, Math.round(y0 + h)); y++) {
    for (let x = Math.max(0, Math.round(x0)); x < Math.min(p.width, Math.round(x0 + w)); x++) {
      const i = (y * p.width + x) * 4;
      p.data[i] = 20; p.data[i + 1] = 18; p.data[i + 2] = 14; p.data[i + 3] = 255;
    }
  }
}

function ellipse(p: Canvas, cx: number, cy: number, rx: number, ry: number): void {
  for (let y = Math.round(cy - ry); y <= cy + ry; y++) {
    for (let x = Math.round(cx - rx); x <= cx + rx; x++) {
      if (x < 0 || y < 0 || x >= p.width || y >= p.height) continue;
      const nx = (x - cx) / rx, ny = (y - cy) / ry;
      if (nx * nx + ny * ny > 1) continue;
      const i = (y * p.width + x) * 4;
      p.data[i] = 20; p.data[i + 1] = 18; p.data[i + 2] = 14; p.data[i + 3] = 255;
    }
  }
}

function bigPage(width = 1063, height = 1181): Canvas {
  const page = blank(width, height);
  const margin = 83;
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  for (let system = 0; system < 6; system++) {
    const top = margin + system * 177;
    if (top + 4 * (SP + LT) > height - margin) break;
    for (let line = 0; line < 5; line++) {
      rect(page, margin, top + line * (SP + LT), width - 2 * margin, LT);
    }
    for (let note = 0; note < 14; note++) {
      const x = margin + 35 + note * 65;
      if (x > width - margin) break;
      const step = Math.floor(rnd() * 10);
      const cy = top + 4 * (SP + LT) - (step * (SP + LT)) / 2;
      ellipse(page, x, cy, SP * 0.64, SP * 0.48);
      rect(page, x + SP * 0.55, cy - SP * 3.4, 2.1, SP * 3.4);
    }
  }
  return page;
}

/**
 * Scan grain plus the brightness gradient a book spine leaves behind.
 * Deterministic, so a failure is reproducible.
 */
function speckle(page: Canvas, seed: number, strength = 26): Canvas {
  let state = (seed * 2654435761) & 0x7fffffff;
  const rnd = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff; };

  for (let y = 0; y < page.height; y++) {
    const shade = 20 * Math.sin((y / page.height) * Math.PI);
    for (let x = 0; x < page.width; x++) {
      const i = (y * page.width + x) * 4;
      const noise = (rnd() - 0.5) * strength - shade;
      for (let c = 0; c < 3; c++) {
        page.data[i + c] = Math.max(0, Math.min(255, page.data[i + c] + noise));
      }
    }
  }
  return page;
}

/** Soft ink edges, as a scanner's optics and a second resampling leave them. */
function blur(page: Canvas): Canvas {
  const src = Uint8ClampedArray.from(page.data);
  for (let y = 1; y < page.height - 1; y++) {
    for (let x = 1; x < page.width - 1; x++) {
      const i = (y * page.width + x) * 4;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            sum += src[i + (dy * page.width + dx) * 4 + c];
          }
        }
        page.data[i + c] = sum / 9;
      }
    }
  }
  return page;
}

function transformPage(page: Canvas, t: SimilarityTransform, outW: number, outH: number): Canvas {
  const r = resampleImage(page, outW, outH, t);
  for (let i = 0; i < r.data.length; i += 4) {
    if (r.data[i + 3] === 0) { r.data[i] = 255; r.data[i + 1] = 255; r.data[i + 2] = 255; r.data[i + 3] = 255; }
  }
  return { data: r.data, width: r.width, height: r.height };
}

function mapPoint(t: SimilarityTransform, x: number, y: number) {
  const cos = Math.cos(t.rotation), sin = Math.sin(t.rotation);
  return { x: t.scale * (cos * x - sin * y) + t.tx, y: t.scale * (sin * x + cos * y) + t.ty };
}

function inverse(t: SimilarityTransform): SimilarityTransform {
  const scale = 1 / t.scale, rotation = -t.rotation;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  return { scale, rotation, tx: -scale * (cos * t.tx - sin * t.ty), ty: -scale * (sin * t.tx + cos * t.ty) };
}

function maxCornerError(a: SimilarityTransform, b: SimilarityTransform, w: number, h: number): number {
  return Math.max(...[[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => {
    const pa = mapPoint(a, x, y), pb = mapPoint(b, x, y);
    return Math.hypot(pa.x - pb.x, pa.y - pb.y);
  }));
}

describe('alignment at import resolution', () => {
  it('recovers a realistic scan difference on a full-size page', () => {
    const reference = bigPage();
    const truth = { scale: 1.026, rotation: 0.7 * Math.PI / 180, tx: 24, ty: -13 };
    const moving = transformPage(reference, truth, 1063, 1181);

    const result = estimateAlignment(reference, moving);
    const error = maxCornerError(result.transform, inverse(truth), 1063, 1181);

    const diag = JSON.stringify({
      score: +result.score.toFixed(3),
      got: {
        scale: +result.transform.scale.toFixed(4),
        rotDeg: +((result.transform.rotation * 180) / Math.PI).toFixed(3),
        tx: Math.round(result.transform.tx),
        ty: Math.round(result.transform.ty),
      },
      expected: {
        scale: +(1 / truth.scale).toFixed(4),
        rotDeg: -0.7,
      },
      cornerError: +error.toFixed(2),
      staff: {
        ref: result.referenceStaff?.staffHeight,
        mov: result.movingStaff?.staffHeight,
      },
      ...result.diagnostics,
    });

    // The diagnostics ride along on every assertion, so a regression reports
    // which stage drifted instead of only that the total got worse.
    expect(result.score, diag).toBeGreaterThan(0.6);
    // Under one pixel: the two sources have to lie on each other closely
    // enough that a staff line stays a single line, not a double one. A staff
    // line is about two pixels thick at this size.
    expect(error, diag).toBeLessThan(1);
    expect(Math.abs(result.diagnostics.referenceSkewDeg), diag).toBeLessThan(0.1);
    expect(result.diagnostics.movingSkewDeg, diag).toBeCloseTo(0.7, 1);
  });

  /**
   * The failure this guards against is the nastiest one in the whole module:
   * shifted by exactly one system the staff lines line up again, and because
   * the lines carry most of the ink that wrong answer can score higher than
   * the right one. It does not look broken — the page appears aligned — but
   * every system is compared against its neighbour, so every difference found
   * afterwards is fiction.
   */
  it('picks the right system rather than one a whole system off', () => {
    const reference = bigPage();
    const truth = { scale: 1.026, rotation: 0.7 * Math.PI / 180, tx: 24, ty: -13 };
    // A differently sized sheet, as two real scans would be.
    const moving = transformPage(reference, truth, 1100, 1220);

    const result = estimateAlignment(reference, moving);
    const expected = inverse(truth);
    const systemSpacing = 177;

    const diag = JSON.stringify({
      score: +result.score.toFixed(3),
      ty: Math.round(result.transform.ty),
      expectedTy: Math.round(expected.ty),
      offBySystems: +((result.transform.ty - expected.ty) / systemSpacing).toFixed(2),
    });

    // Well under half a system: anything near ±177 means it locked on wrong.
    expect(Math.abs(result.transform.ty - expected.ty), diag).toBeLessThan(systemSpacing / 3);
    expect(Math.abs(result.transform.tx - expected.tx), diag).toBeLessThan(systemSpacing / 3);
    expect(result.score, diag).toBeGreaterThan(0.6);
  });

  /**
   * Two sheets never differ by a whole number of pixels. If the estimate can
   * only answer in whole ones, half a pixel is left over — and half a pixel is
   * what turns one staff line into two faint ones, which is exactly the
   * artefact the comparison afterwards must not be reading as a difference.
   */
  it('recovers a shift that falls between two pixels', () => {
    const reference = bigPage();
    const truth = { scale: 1.015, rotation: 0.3 * Math.PI / 180, tx: 12.4, ty: -7.6 };
    const moving = transformPage(bigPage(), truth, 1063, 1181);

    const result = estimateAlignment(reference, moving);
    const expected = inverse(truth);
    const error = maxCornerError(result.transform, expected, 1063, 1181);

    const diag = JSON.stringify({
      score: +result.score.toFixed(3),
      tx: +result.transform.tx.toFixed(2),
      ty: +result.transform.ty.toFixed(2),
      expectedTx: +expected.tx.toFixed(2),
      expectedTy: +expected.ty.toFixed(2),
      cornerError: +error.toFixed(2),
    });

    // Whole-pixel answers only would leave up to half a pixel on each axis,
    // and the fractional part of this shift is near the worst case.
    expect(Math.abs(result.transform.tx - expected.tx), diag).toBeLessThan(0.4);
    expect(Math.abs(result.transform.ty - expected.ty), diag).toBeLessThan(0.4);
    expect(error, diag).toBeLessThan(1);
  });

  /**
   * Grain and uneven lighting are what a real scan brings along, and they are
   * what the rotation estimate chokes on: the skew is then measured on a page
   * whose staff lines are no longer clean runs of ink. If the walk down the
   * pyramid can only correct the shift, that rotation error survives to full
   * resolution, where half a degree is several pixels at the page edges — the
   * alignment is applied askew, or thrown away as untrustworthy.
   */
  it('keeps the rotation on a grainy scan, not just the shift', () => {
    const reference = speckle(blur(bigPage()), 1);
    const truth = { scale: 1.04, rotation: 0.5 * Math.PI / 180, tx: -18, ty: 25 };
    const moving = speckle(blur(transformPage(bigPage(), truth, 1063, 1181)), 2);

    const result = estimateAlignment(reference, moving);
    const expected = inverse(truth);
    const error = maxCornerError(result.transform, expected, 1063, 1181);

    const diag = JSON.stringify({
      score: +result.score.toFixed(3),
      rotDeg: +((result.transform.rotation * 180) / Math.PI).toFixed(3),
      expectedRotDeg: +((expected.rotation * 180) / Math.PI).toFixed(3),
      cornerError: +error.toFixed(2),
    });

    // A fifth of a degree is about two pixels across this page — below what
    // the comparison afterwards would notice.
    const rotationErrorDeg = Math.abs((result.transform.rotation - expected.rotation) * 180 / Math.PI);
    expect(rotationErrorDeg, diag).toBeLessThan(0.05);
    expect(error, diag).toBeLessThan(1);
    // Above the threshold the view applies an alignment at — see
    // ALIGN_MIN_SCORE in collation.ts.
    expect(result.score, diag).toBeGreaterThan(0.6);
  });
});
