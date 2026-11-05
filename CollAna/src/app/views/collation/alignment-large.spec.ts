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
    expect(error, diag).toBeLessThan(6);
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
});
