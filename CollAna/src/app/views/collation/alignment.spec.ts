import {
  buildInkMask,
  estimateAlignment,
  estimateLocalField,
  estimateSkew,
  estimateStaffMetrics,
  maskToDensity,
  resampleImage,
  type ImageLike,
  type SimilarityTransform,
} from './alignment';

/**
 * These tests work against synthetic ground truth: a page is generated, a
 * known transform is applied to it, and the estimator has to recover that
 * transform. That makes "is the alignment correct" a measurable question
 * instead of something only the eye can judge.
 */

const STAFF_SPACE = 8;
const STAFF_LINE = 2;

interface Canvas {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

function blankPage(width: number, height: number): Canvas {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return { data, width, height };
}

function fillRect(page: Canvas, x0: number, y0: number, w: number, h: number, value = 0): void {
  for (let y = Math.max(0, Math.round(y0)); y < Math.min(page.height, Math.round(y0 + h)); y++) {
    for (let x = Math.max(0, Math.round(x0)); x < Math.min(page.width, Math.round(x0 + w)); x++) {
      const i = (y * page.width + x) * 4;
      page.data[i] = value;
      page.data[i + 1] = value;
      page.data[i + 2] = value;
      page.data[i + 3] = 255;
    }
  }
}

function fillEllipse(page: Canvas, cx: number, cy: number, rx: number, ry: number): void {
  for (let y = Math.round(cy - ry); y <= cy + ry; y++) {
    for (let x = Math.round(cx - rx); x <= cx + rx; x++) {
      if (x < 0 || y < 0 || x >= page.width || y >= page.height) continue;
      const nx = (x - cx) / rx;
      const ny = (y - cy) / ry;
      if (nx * nx + ny * ny > 1) continue;
      const i = (y * page.width + x) * 4;
      page.data[i] = 0;
      page.data[i + 1] = 0;
      page.data[i + 2] = 0;
      page.data[i + 3] = 255;
    }
  }
}

/**
 * A page with staves and note heads. `seed` varies the note placement so two
 * pages can be made that are alike but not identical, which is exactly the
 * situation the tool is built for.
 */
function musicPage(width = 420, height = 560, seed = 1): Canvas {
  const page = blankPage(width, height);
  const systemHeight = (STAFF_SPACE + STAFF_LINE) * 4;
  const margin = 40;
  let random = seed * 7919;
  const next = () => {
    random = (random * 1103515245 + 12345) & 0x7fffffff;
    return random / 0x7fffffff;
  };

  for (let system = 0; system < 5; system++) {
    const top = margin + system * (systemHeight + 50);
    if (top + systemHeight > height - margin) break;

    for (let line = 0; line < 5; line++) {
      const y = top + line * (STAFF_SPACE + STAFF_LINE);
      fillRect(page, margin, y, width - 2 * margin, STAFF_LINE);
    }

    for (let note = 0; note < 9; note++) {
      const x = margin + 24 + note * ((width - 2 * margin - 40) / 9);
      const step = Math.floor(next() * 9);
      const cy = top + systemHeight - (step * (STAFF_SPACE + STAFF_LINE)) / 2;
      fillEllipse(page, x, cy, STAFF_SPACE * 0.62, STAFF_SPACE * 0.46);
      // stem
      fillRect(page, x + STAFF_SPACE * 0.5, cy - STAFF_SPACE * 3.2, 1.6, STAFF_SPACE * 3.2);
    }
  }
  return page;
}

/** Apply a known transform, producing the "second scan" of the same page. */
function transformPage(page: Canvas, t: SimilarityTransform, outW: number, outH: number): Canvas {
  const resampled = resampleImage(page, outW, outH, t);
  // Areas without a source stay transparent; make them paper so the result
  // looks like a real scan rather than a cut-out.
  for (let i = 0; i < resampled.data.length; i += 4) {
    if (resampled.data[i + 3] === 0) {
      resampled.data[i] = 255;
      resampled.data[i + 1] = 255;
      resampled.data[i + 2] = 255;
      resampled.data[i + 3] = 255;
    }
  }
  return { data: resampled.data, width: resampled.width, height: resampled.height };
}

/** Where the centre of the reference ends up under a transform. */
function mapPoint(t: SimilarityTransform, x: number, y: number): { x: number; y: number } {
  const cos = Math.cos(t.rotation);
  const sin = Math.sin(t.rotation);
  return {
    x: t.scale * (cos * x - sin * y) + t.tx,
    y: t.scale * (sin * x + cos * y) + t.ty,
  };
}

describe('staff metrics', () => {
  it('recovers line thickness and staff space from a synthetic page', () => {
    const page = musicPage();
    const metrics = estimateStaffMetrics(buildInkMask(page));

    expect(metrics).not.toBeNull();
    expect(metrics!.staffSpace).toBeCloseTo(STAFF_SPACE, 0);
    expect(metrics!.lineThickness).toBeCloseTo(STAFF_LINE, 0);
    expect(metrics!.staffHeight).toBeCloseTo(STAFF_SPACE + STAFF_LINE, 0);
  });

  it('returns null for an image without staves', () => {
    const page = blankPage(300, 300);
    fillEllipse(page, 150, 150, 80, 60);
    expect(estimateStaffMetrics(buildInkMask(page))).toBeNull();
  });

  it('scales with the page, which is what drives the scale estimate', () => {
    const page = musicPage();
    const bigger = transformPage(page, { scale: 1.5, rotation: 0, tx: 0, ty: 0 }, 630, 840);

    const base = estimateStaffMetrics(buildInkMask(page))!;
    const scaled = estimateStaffMetrics(buildInkMask(bigger))!;

    expect(scaled.staffHeight / base.staffHeight).toBeCloseTo(1.5, 1);
  });
});

describe('skew estimation', () => {
  it('finds no skew on a level page', () => {
    const density = maskToDensity(buildInkMask(musicPage()));
    expect(Math.abs(estimateSkew(density, 2.5 * Math.PI / 180))).toBeLessThan(0.004);
  });

  it('finds the angle of a rotated page', () => {
    const angle = 1.2 * Math.PI / 180;
    const page = musicPage();
    const centre = mapPoint({ scale: 1, rotation: angle, tx: 0, ty: 0 }, page.width / 2, page.height / 2);
    const rotated = transformPage(page, {
      scale: 1,
      rotation: angle,
      tx: page.width / 2 - centre.x,
      ty: page.height / 2 - centre.y,
    }, page.width, page.height);

    const density = maskToDensity(buildInkMask(rotated));
    // estimateSkew reports the slope it measured, so a page tilted by +angle
    // comes back as +angle; levelling it would be the negation.
    expect(estimateSkew(density, 2.5 * Math.PI / 180)).toBeCloseTo(angle, 2);
  });
});

describe('global alignment', () => {
  /** Build a moving image from a known transform and recover it. */
  function roundTrip(truth: SimilarityTransform, outW = 420, outH = 560) {
    const reference = musicPage();
    const moving = transformPage(reference, truth, outW, outH);
    const result = estimateAlignment(reference, moving);
    return { reference, moving, result };
  }

  /**
   * Compare transforms by what they do to the page rather than by their
   * parameters: a small rotation combined with a compensating shift can
   * describe the same mapping with different numbers.
   */
  function maxCornerError(
    a: SimilarityTransform,
    b: SimilarityTransform,
    width: number,
    height: number
  ): number {
    const corners = [[0, 0], [width, 0], [0, height], [width, height]];
    return Math.max(...corners.map(([x, y]) => {
      const pa = mapPoint(a, x, y);
      const pb = mapPoint(b, x, y);
      return Math.hypot(pa.x - pb.x, pa.y - pb.y);
    }));
  }

  /** Inverse of the transform used to build the moving image. */
  function inverse(t: SimilarityTransform): SimilarityTransform {
    const scale = 1 / t.scale;
    const rotation = -t.rotation;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    return {
      scale,
      rotation,
      tx: -scale * (cos * t.tx - sin * t.ty),
      ty: -scale * (sin * t.tx + cos * t.ty),
    };
  }

  it('recovers a pure translation', () => {
    const truth = { scale: 1, rotation: 0, tx: 17, ty: -23 };
    const { result } = roundTrip(truth);

    expect(result.score).toBeGreaterThan(0.6);
    expect(maxCornerError(result.transform, inverse(truth), 420, 560)).toBeLessThan(3);
  });

  it('recovers a scale change', () => {
    const truth = { scale: 1.08, rotation: 0, tx: 0, ty: 0 };
    const { result } = roundTrip(truth, 460, 610);

    expect(result.score).toBeGreaterThan(0.6);
    expect(result.transform.scale).toBeCloseTo(1 / 1.08, 2);
    expect(maxCornerError(result.transform, inverse(truth), 420, 560)).toBeLessThan(4);
  });

  it('recovers a rotation', () => {
    const truth = { scale: 1, rotation: 0.9 * Math.PI / 180, tx: 12, ty: 8 };
    const { result } = roundTrip(truth);

    expect(result.score).toBeGreaterThan(0.6);
    expect(result.transform.rotation).toBeCloseTo(-truth.rotation, 2);
    expect(maxCornerError(result.transform, inverse(truth), 420, 560)).toBeLessThan(4);
  });

  it('recovers scale, rotation and translation together', () => {
    const truth = { scale: 1.06, rotation: -0.8 * Math.PI / 180, tx: -14, ty: 19 };
    const { result } = roundTrip(truth, 460, 610);

    expect(result.score).toBeGreaterThan(0.6);
    expect(maxCornerError(result.transform, inverse(truth), 420, 560)).toBeLessThan(5);
  });

  it('still aligns when the two sources differ in a few symbols', () => {
    const reference = musicPage(420, 560, 1);
    const truth = { scale: 1.03, rotation: 0.5 * Math.PI / 180, tx: 9, ty: -11 };
    const moving = transformPage(reference, truth, 440, 580);
    // Introduce genuine differences — the point of the whole exercise.
    fillEllipse(moving, 150, 120, 6, 4);
    fillEllipse(moving, 260, 300, 6, 4);
    fillRect(moving, 300, 400, 3, 26);

    const result = estimateAlignment(reference, moving);
    expect(result.score).toBeGreaterThan(0.6);
    expect(maxCornerError(result.transform, inverse(truth), 420, 560)).toBeLessThan(5);
  });

  it('reports low confidence for unrelated images', () => {
    const reference = musicPage();
    const noise = blankPage(420, 560);
    for (let i = 0; i < 400; i++) {
      fillRect(noise, (i * 37) % 400, (i * 101) % 540, 9, 9);
    }

    const result = estimateAlignment(reference, noise);
    expect(result.score).toBeLessThan(0.55);
  });
});

describe('local displacement field', () => {
  it('reports near-zero residuals when the global transform already fits', () => {
    const reference = musicPage();
    const truth = { scale: 1, rotation: 0, tx: 6, ty: -4 };
    const moving = transformPage(reference, truth, 420, 560);

    const result = estimateAlignment(reference, moving);
    const field = estimateLocalField(reference, moving, result.transform, 3, 3, 4);

    const confident = field.flat().filter(n => n.confidence > 0.25);
    expect(confident.length).toBeGreaterThan(2);
    for (const node of confident) {
      expect(Math.hypot(node.dx, node.dy)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * Paper does not drift by whole pixels. A field that can only answer in
   * whole ones leaves the half-pixel behind that shows as a doubled staff
   * line — the very artefact the comparison must not read as a difference.
   */
  it('measures a residual that falls between two pixels', () => {
    const reference = musicPage();
    const moving = transformPage(
      reference, { scale: 1, rotation: 0, tx: 0.4, ty: -0.6 }, 420, 560
    );

    const field = estimateLocalField(
      reference, moving, { scale: 1, rotation: 0, tx: 0, ty: 0 }, 3, 3, 4
    );
    const confident = field.flat().filter(n => n.confidence > 0.25);

    expect(confident.length).toBeGreaterThan(2);
    for (const node of confident) {
      // The correction is the opposite of the shift that was applied. Read
      // Read between whole pixels the peak lands near the true residual but
      // not on it — the correlation of printed lines is not a clean parabola,
      // and depending on what sits in the patch the reading falls a little
      // short or a little long. Required here is the right direction and the
      // right order of magnitude; whole-pixel rounding would report a flat
      // zero for both axes.
      expect(node.dx).toBeLessThan(-0.15);
      expect(node.dx).toBeGreaterThan(-0.7);
      expect(node.dy).toBeGreaterThan(0.2);
      expect(node.dy).toBeLessThan(0.95);
    }
  });

  it('marks empty areas as unusable instead of inventing a shift', () => {
    const reference = blankPage(300, 300);
    fillRect(reference, 20, 20, 120, 120);
    const moving = blankPage(300, 300);
    fillRect(moving, 20, 20, 120, 120);

    const field = estimateLocalField(
      reference, moving, { scale: 1, rotation: 0, tx: 0, ty: 0 }, 2, 2, 3
    );
    // The bottom-right quadrant holds no ink at all.
    expect(field[1][1].confidence).toBe(0);
  });
});
