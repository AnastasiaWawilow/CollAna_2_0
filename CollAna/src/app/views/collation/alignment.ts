/**
 * Automatic alignment of two scans of the same print.
 *
 * The goal is to bring a "moving" source onto a "reference" source precisely
 * enough that the remaining differences are the ones that matter musically,
 * not the ones introduced by scanning.
 *
 * The estimate is built in the order in which the parameters can be measured
 * most reliably, each step narrowing the search for the next:
 *
 *   1. Scale    — from the staff line spacing. In a music print this is the
 *                 natural unit of length and far more stable than page edges
 *                 or ink extent, which depend on cropping and margins.
 *   2. Rotation — from the skew that makes the staff lines horizontal.
 *   3. Shift    — coarse-to-fine over an image pyramid.
 *   4. Refine   — a small joint search over scale and rotation, because the
 *                 first two steps are quantised by the pixel grid.
 *
 * What is deliberately NOT done here: a fine-grained warp that could align
 * individual symbols. A displacement field dense enough to do that would also
 * be able to absorb genuine differences — it would make a changed note sit on
 * top of the original one. `estimateLocalField` therefore works on a coarse
 * grid and is meant for paper distortion, not for symbols.
 *
 * The module is free of DOM and Angular dependencies so it can be exercised
 * against synthetic ground truth in a unit test.
 */

export interface ImageLike {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

/** Binary ink map: 1 = ink, 0 = paper. */
export interface InkMask {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Ink coverage per pixel (0..1). Downsampling turns a mask into coverage. */
export interface DensityMap {
  data: Float32Array;
  width: number;
  height: number;
}

/** Density resampled into a different coordinate space, with its coverage. */
export interface WarpedDensity extends DensityMap {
  /** 1 where the pixel had a source pixel to read from. */
  valid: Uint8Array;
}

/**
 * Line and gap thickness of the staves, in pixels.
 * `staffHeight` (line + gap) is the unit everything else is measured in.
 */
export interface StaffMetrics {
  lineThickness: number;
  staffSpace: number;
  staffHeight: number;
  /** How many runs backed the estimate — low values mean low confidence. */
  samples: number;
}

/**
 * Maps a point of the moving image into the reference image:
 *
 *   p_ref = scale · R(rotation) · p_mov + (tx, ty)
 */
export interface SimilarityTransform {
  scale: number;
  /** Radians, positive = counter-clockwise in image coordinates. */
  rotation: number;
  tx: number;
  ty: number;
}

export interface AlignmentResult {
  transform: SimilarityTransform;
  /** Normalised overlap of the ink, 0..1. Below ~0.3 treat as failed. */
  score: number;
  referenceStaff: StaffMetrics | null;
  movingStaff: StaffMetrics | null;
  /** Machine-readable notes about what had to be guessed. */
  warnings: string[];
  /** Intermediate values, for diagnosing an estimate that went wrong. */
  diagnostics: AlignmentDiagnostics;
}

export interface AlignmentDiagnostics {
  /** Measured staff slope of each source, in degrees. */
  referenceSkewDeg: number;
  movingSkewDeg: number;
  /** Scale before the joint refinement, i.e. straight from the staff heights. */
  initialScale: number;
  /** Half-width the scale refinement opened with. */
  scaleSearchRange: number;
  /** Overlap after the coarse shift search, before any refinement. */
  coarseScore: number;
  pyramidLevels: number;
}

/**
 * An alignment that has been applied to an item, kept so it can be laid on
 * again after a re-render — the same arrangement the committed warps use.
 */
export interface CommittedAlignment {
  transform: SimilarityTransform;
  /** Canvas size the transform was measured against. */
  sourceWidth: number;
  sourceHeight: number;
  /** Canvas size it resamples into, i.e. the reference's. */
  targetWidth: number;
  targetHeight: number;
}

/** One node of the coarse displacement field, in reference pixels. */
export interface FieldNode {
  /** Position of the node in the reference image. */
  x: number;
  y: number;
  /** Residual shift of the moving content needed at this node. */
  dx: number;
  dy: number;
  /** 0..1; nodes without enough ink to match are reported as 0. */
  confidence: number;
}

export interface AlignmentOptions {
  /** Largest edge of the coarsest pyramid level. */
  coarsestSize?: number;
  /** Search radius at the coarsest level, as a fraction of the image. */
  coarseSearchFraction?: number;
  /** Smallest share of the page that must still overlap for a shift to count. */
  minOverlapFraction?: number;
  /** How many coarse hypotheses are carried forward to be judged. */
  coarseCandidates?: number;
  /** Half-width of the scale refinement, relative (0.02 = ±2 %). */
  scaleRefineRange?: number;
  /** Half-width of the rotation refinement, in radians. */
  rotationRefineRange?: number;
  /** Largest skew considered, in radians. */
  maxSkew?: number;
}

const DEFAULTS: Required<AlignmentOptions> = {
  coarsestSize: 64,
  // Two scans of the same page sit close to each other; a wider sweep only
  // buys more chances to lock onto the wrong system.
  coarseSearchFraction: 0.3,
  minOverlapFraction: 0.5,
  coarseCandidates: 8,
  scaleRefineRange: 0.02,
  rotationRefineRange: 0.5 * Math.PI / 180,
  maxSkew: 2.5 * Math.PI / 180,
};

// ---------------------------------------------------------------------------
// Preprocessing
// ---------------------------------------------------------------------------

/**
 * Luminance with transparent pixels counted as paper, so that an item which
 * already has its background removed is not read as one big ink blob.
 */
function toGray(img: ImageLike): Float32Array {
  const { data, width, height } = img;
  const gray = new Float32Array(width * height);

  for (let i = 0, p = 0; p < gray.length; i += 4, p++) {
    const alpha = data[i + 3] / 255;
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray[p] = lum * alpha + 255 * (1 - alpha);
  }
  return gray;
}

/** Separable box blur — O(N) regardless of radius, used for the background. */
function boxBlur(src: Float32Array, width: number, height: number, radius: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const window = radius * 2 + 1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) {
      sum += src[row + Math.min(width - 1, Math.max(0, x))];
    }
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum / window;
      const drop = Math.min(width - 1, Math.max(0, x - radius));
      const add = Math.min(width - 1, Math.max(0, x + radius + 1));
      sum += src[row + add] - src[row + drop];
    }
  }

  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) {
      sum += tmp[Math.min(height - 1, Math.max(0, y)) * width + x];
    }
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / window;
      const drop = Math.min(height - 1, Math.max(0, y - radius));
      const add = Math.min(height - 1, Math.max(0, y + radius + 1));
      sum += tmp[add * width + x] - tmp[drop * width + x];
    }
  }
  return out;
}

/**
 * Otsu's threshold over a 0..255 plane.
 *
 * Ties are broken by the middle of the maximising plateau, not by its first
 * entry. On a clean, strictly bimodal image every threshold between the two
 * peaks yields the same between-class variance; taking the first one would
 * return 0 and classify the whole image as paper.
 */
function otsuThreshold(values: Float32Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < values.length; i++) {
    hist[Math.min(255, Math.max(0, Math.round(values[i])))]++;
  }
  for (let i = 0; i < 256; i++) hist[i] /= values.length;

  let total = 0;
  for (let i = 0; i < 256; i++) total += i * hist[i];

  let w0 = 0, sum0 = 0, best = -1, first = 128, last = 128;
  for (let t = 0; t < 256; t++) {
    w0 += hist[t];
    if (w0 <= 0 || w0 >= 1) continue;
    sum0 += t * hist[t];
    const mean0 = sum0 / w0;
    const mean1 = (total - sum0) / (1 - w0);
    const between = w0 * (1 - w0) * (mean0 - mean1) ** 2;

    if (between > best * (1 + 1e-9)) {
      best = between;
      first = t;
      last = t;
    } else if (between >= best * (1 - 1e-9)) {
      last = t;
    }
  }
  return (first + last) / 2;
}

/**
 * Ink mask with the paper levelled out first: the local background is
 * estimated with a wide blur and divided out, so that an uneven scan does not
 * lose its darker half to a single global threshold.
 */
function normaliseIllumination(img: ImageLike): Float32Array {
  const { width, height } = img;
  const gray = toGray(img);

  const radius = Math.max(8, Math.round(Math.min(width, height) / 40));
  const background = boxBlur(gray, width, height, radius);

  const normalised = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const bg = Math.max(1, background[i]);
    normalised[i] = Math.min(255, (gray[i] / bg) * 255);
  }
  return normalised;
}

export function buildInkMask(img: ImageLike): InkMask {
  const normalised = normaliseIllumination(img);
  const threshold = otsuThreshold(normalised);
  const data = new Uint8Array(normalised.length);
  for (let i = 0; i < normalised.length; i++) {
    data[i] = normalised[i] < threshold ? 1 : 0;
  }
  return { data, width: img.width, height: img.height };
}

/**
 * How much of each pixel is covered by ink, 0..1 — the same measurement as
 * the mask, but without the final rounding to yes or no.
 *
 * That rounding is what puts a floor under the accuracy of every match. A
 * staff line does not begin and end on a pixel boundary: the pixel at its
 * edge is half paper, half ink, and that half is precisely where the sub-
 * pixel position of the line is written down. Threshold it and the line
 * snaps to whole pixels, and two scans that differ by a third of a pixel
 * become indistinguishable from two that line up exactly.
 *
 * The mask is still what the staff measurements and the skew need — run
 * lengths want a yes or no. The matching, which is where fractions of a
 * pixel decide, works on this.
 */
export function buildInkCoverage(img: ImageLike): DensityMap {
  const normalised = normaliseIllumination(img);
  const threshold = otsuThreshold(normalised);

  // Where "fully ink" sits: the average of everything the threshold calls
  // ink. Taking the darkest pixel instead would let a single speck of dirt
  // decide the scale for the whole page.
  let inkSum = 0;
  let inkCount = 0;
  for (let i = 0; i < normalised.length; i++) {
    if (normalised[i] < threshold) {
      inkSum += normalised[i];
      inkCount++;
    }
  }
  const paper = 255;
  const ink = inkCount > 0 ? inkSum / inkCount : 0;
  const span = Math.max(1, paper - ink);

  const data = new Float32Array(normalised.length);
  for (let i = 0; i < normalised.length; i++) {
    data[i] = Math.max(0, Math.min(1, (paper - normalised[i]) / span));
  }
  return { data, width: img.width, height: img.height };
}

/**
 * The same coverage with the staff lines taken out.
 *
 * Staff lines run the width of the system, and in a printed score they carry
 * most of the ink on the page. That is what makes the vertical alignment so
 * firm — and the horizontal one so soft. Slide the page sideways and the
 * lines still lie on each other: measured against two scans of one print, a
 * ten-pixel horizontal error costs one per cent of overlap, while two pixels
 * vertically cost twenty. The horizontal position is decided by a minority
 * of the ink, and it loses.
 *
 * With the lines gone, that minority is all that is left: bar lines, stems,
 * note heads — upright things, which is precisely what pins a page down
 * sideways. This map is used for nothing else; the staff lines are needed
 * everywhere the vertical fit is at stake.
 *
 * Removal is by run length: a staff line is an unbroken horizontal run of
 * ink far longer than any symbol is wide. Stems are upright and their runs
 * are a pixel or two; a note head is about one staff space across.
 */
export function suppressStaffLines(density: DensityMap, staffHeight: number): DensityMap {
  const { width, height } = density;
  const minRun = Math.max(8, Math.round(staffHeight * 4));
  const data = Float32Array.from(density.data);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const inked = x < width && density.data[row + x] > 0.35;
      if (inked && start < 0) start = x;
      if (!inked && start >= 0) {
        if (x - start >= minRun) data.fill(0, row + start, row + x);
        start = -1;
      }
    }
  }
  return { data, width, height };
}

export function maskToDensity(mask: InkMask): DensityMap {
  const data = new Float32Array(mask.data.length);
  for (let i = 0; i < data.length; i++) data[i] = mask.data[i];
  return { data, width: mask.width, height: mask.height };
}

/** Halve the resolution by averaging 2×2 blocks, turning ink into coverage. */
export function downsample2(src: DensityMap): DensityMap {
  const width = Math.max(1, src.width >> 1);
  const height = Math.max(1, src.height >> 1);
  const data = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const y0 = y * 2;
    const y1 = Math.min(src.height - 1, y0 + 1);
    for (let x = 0; x < width; x++) {
      const x0 = x * 2;
      const x1 = Math.min(src.width - 1, x0 + 1);
      data[y * width + x] = (
        src.data[y0 * src.width + x0] + src.data[y0 * src.width + x1] +
        src.data[y1 * src.width + x0] + src.data[y1 * src.width + x1]
      ) / 4;
    }
  }
  return { data, width, height };
}

/** Pyramid with level 0 at full resolution, each further level halved. */
export function buildPyramid(src: DensityMap, coarsestSize: number): DensityMap[] {
  const levels = [src];
  let current = src;
  while (Math.max(current.width, current.height) > coarsestSize &&
         current.width > 8 && current.height > 8) {
    current = downsample2(current);
    levels.push(current);
  }
  return levels;
}

// ---------------------------------------------------------------------------
// Staff metrics
// ---------------------------------------------------------------------------

/**
 * Peak of the histogram, refined to sub-pixel accuracy by the centroid of its
 * immediate neighbours.
 *
 * This matters more than it looks: run lengths are whole pixels, so a raw
 * peak quantises the staff height to integers. At a staff height of 10 px
 * that is a 10 % step — and since the scale estimate is a ratio of two staff
 * heights, that step would be larger than the scale difference being measured.
 */
function histogramMode(hist: Int32Array, from: number): { value: number; count: number } {
  let peak = from;
  let count = -1;
  for (let i = from; i < hist.length; i++) {
    if (hist[i] > count) {
      count = hist[i];
      peak = i;
    }
  }
  if (count <= 0) return { value: peak, count: 0 };

  const lo = Math.max(from, peak - 1);
  const hi = Math.min(hist.length - 1, peak + 1);
  let weighted = 0;
  let total = 0;
  for (let i = lo; i <= hi; i++) {
    weighted += i * hist[i];
    total += hist[i];
  }

  return { value: total > 0 ? weighted / total : peak, count };
}

/**
 * Staff line thickness and gap from vertical run lengths.
 *
 * Scanning columns top to bottom, the most frequent black run is the
 * thickness of a staff line and the most frequent white run the gap between
 * two of them — every staff contributes four of those gaps, which makes them
 * dominate the histogram even on a densely engraved page. Runs touching the
 * top or bottom edge are skipped because they are cut off.
 */
export function estimateStaffMetrics(mask: InkMask): StaffMetrics | null {
  const maxRun = Math.max(16, Math.min(256, Math.floor(mask.height / 4)));
  const black = new Int32Array(maxRun + 1);
  const white = new Int32Array(maxRun + 1);
  const columnStep = Math.max(1, Math.floor(mask.width / 400));
  let runs = 0;

  for (let x = 0; x < mask.width; x += columnStep) {
    let runValue = mask.data[x];
    let runStart = 0;

    for (let y = 1; y <= mask.height; y++) {
      const value = y < mask.height ? mask.data[y * mask.width + x] : -1;
      if (value === runValue) continue;

      const length = y - runStart;
      // Skip runs that touch an edge: their true length is unknown.
      if (runStart > 0 && y < mask.height && length <= maxRun) {
        if (runValue === 1) black[length]++;
        else white[length]++;
        runs++;
      }
      runValue = value;
      runStart = y;
    }
  }

  if (runs < 200) return null;

  const lineMode = histogramMode(black, 1);
  const spaceMode = histogramMode(white, 1);
  if (lineMode.count < 20 || spaceMode.count < 20) return null;

  const lineThickness = lineMode.value;
  const staffSpace = spaceMode.value;

  // A plausible staff has a gap several times the line thickness, and a line
  // that is thin relative to the page. Anything else is not a music staff.
  if (staffSpace < 2 || staffSpace > mask.height / 12) return null;
  if (lineThickness < 1 || lineThickness > staffSpace) return null;

  return {
    lineThickness,
    staffSpace,
    staffHeight: lineThickness + staffSpace,
    samples: lineMode.count + spaceMode.count,
  };
}

// ---------------------------------------------------------------------------
// Skew
// ---------------------------------------------------------------------------

/**
 * Sharpness of the horizontal projection after shearing by `tangent`.
 * Staff lines pile up into tall, narrow peaks exactly when they are level, so
 * the sum of squares of the profile peaks at the correct angle.
 */
function projectionSharpness(density: DensityMap, tangent: number): number {
  const { data, width, height } = density;
  const profile = new Float64Array(height);
  const cx = width / 2;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const value = data[row + x];
      if (value === 0) continue;

      // Spread over the two neighbouring rows instead of rounding. Rounding
      // makes the sharpness jump in steps, and on a crisp-edged page those
      // steps can put the maximum next to the true angle rather than on it.
      const shifted = y - (x - cx) * tangent;
      const base = Math.floor(shifted);
      const frac = shifted - base;
      if (base >= 0 && base < height) profile[base] += value * (1 - frac);
      if (base + 1 >= 0 && base + 1 < height) profile[base + 1] += value * frac;
    }
  }

  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < height; i++) {
    sum += profile[i];
    sumSq += profile[i] * profile[i];
  }
  // Normalised so that images with different amounts of ink stay comparable.
  return sum > 0 ? sumSq / (sum * sum) : 0;
}

/**
 * Measured slope of the staff lines, in radians — NOT the correction needed
 * to level them, which is its negation. Two sources are brought into line by
 * rotating one by the difference of their measured slopes.
 *
 * Coarse sweep first, then a finer sweep around the winner.
 */
/**
 * Coarsest pyramid level on which the staff lines still exist as lines.
 *
 * Skew is read off the staff lines, so the level has to resolve them. Halving
 * the resolution twice turns a 13 px staff into a 3 px grey band, and the
 * projection then measures noise — on a perfectly level page that produced a
 * confident half-degree of tilt that was never there.
 */
export function chooseSkewLevel(pyramid: DensityMap[], staff: StaffMetrics | null): number {
  const MIN_STAFF_PIXELS = 4;
  const MAX_PIXELS = 500_000;
  let level = 0;

  if (staff && staff.staffHeight > 0) {
    while (level + 1 < pyramid.length &&
           staff.staffHeight / (1 << (level + 1)) >= MIN_STAFF_PIXELS) {
      level++;
    }
  }
  // Never go finer than the budget allows, even if that costs accuracy.
  while (level + 1 < pyramid.length &&
         pyramid[level].width * pyramid[level].height > MAX_PIXELS) {
    level++;
  }
  return level;
}

export function estimateSkew(density: DensityMap, maxSkew: number): number {
  const sweep = (centre: number, half: number, steps: number): number => {
    let bestAngle = centre;
    let bestScore = -1;
    for (let i = 0; i <= steps; i++) {
      const angle = centre - half + (2 * half * i) / steps;
      const score = projectionSharpness(density, Math.tan(angle));
      if (score > bestScore) {
        bestScore = score;
        bestAngle = angle;
      }
    }
    return bestAngle;
  };

  const coarse = sweep(0, maxSkew, 24);
  const fine = sweep(coarse, (2 * maxSkew) / 24, 16);
  return fine;
}

// ---------------------------------------------------------------------------
// Resampling and correlation
// ---------------------------------------------------------------------------

function bilinear(src: DensityMap, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= src.width || y0 + 1 >= src.height) return NaN;

  const fx = x - x0;
  const fy = y - y0;
  const row0 = y0 * src.width;
  const row1 = row0 + src.width;

  const top = src.data[row0 + x0] * (1 - fx) + src.data[row0 + x0 + 1] * fx;
  const bottom = src.data[row1 + x0] * (1 - fx) + src.data[row1 + x0 + 1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/**
 * Resample `src` into a `outW`×`outH` grid of the reference space using the
 * inverse of `t`. Pixels without a source are marked invalid rather than
 * filled with paper, so that overlap can be normalised honestly.
 */
export function warpDensity(
  src: DensityMap,
  outW: number,
  outH: number,
  t: SimilarityTransform
): WarpedDensity {
  const data = new Float32Array(outW * outH);
  const valid = new Uint8Array(outW * outH);

  const cos = Math.cos(t.rotation);
  const sin = Math.sin(t.rotation);
  const inv = 1 / t.scale;
  // Inverse of p_ref = s·R·p_mov + t  →  p_mov = R(-θ)·(p_ref - t)/s
  const a = cos * inv;
  const b = sin * inv;

  for (let y = 0; y < outH; y++) {
    const dy = y - t.ty;
    for (let x = 0; x < outW; x++) {
      const dx = x - t.tx;
      const sx = a * dx + b * dy;
      const sy = -b * dx + a * dy;
      const sample = bilinear(src, sx, sy);
      const index = y * outW + x;
      if (Number.isNaN(sample)) continue;
      data[index] = sample;
      valid[index] = 1;
    }
  }
  return { data, valid, width: outW, height: outH };
}

/**
 * Cosine similarity of the ink over the overlapping area only. Restricting it
 * to the overlap keeps a large shift — which simply hides most of the page —
 * from scoring well just because little is left to disagree about.
 */
function correlate(
  ref: DensityMap,
  mov: WarpedDensity,
  shiftX: number,
  shiftY: number
): { score: number; overlap: number } {
  let dot = 0;
  let refSq = 0;
  let movSq = 0;
  let overlap = 0;

  const yStart = Math.max(0, shiftY);
  const yEnd = Math.min(ref.height, mov.height + shiftY);
  const xStart = Math.max(0, shiftX);
  const xEnd = Math.min(ref.width, mov.width + shiftX);

  for (let y = yStart; y < yEnd; y++) {
    const refRow = y * ref.width;
    const movRow = (y - shiftY) * mov.width;
    for (let x = xStart; x < xEnd; x++) {
      if (!mov.valid[movRow + x - shiftX]) continue;
      const r = ref.data[refRow + x];
      const m = mov.data[movRow + x - shiftX];
      dot += r * m;
      refSq += r * r;
      movSq += m * m;
      overlap++;
    }
  }

  if (overlap === 0 || refSq === 0 || movSq === 0) return { score: 0, overlap };
  return { score: dot / Math.sqrt(refSq * movSq), overlap };
}

/**
 * Where a parabola through three neighbouring scores has its peak, as an
 * offset from the middle one, in [-0.5, 0.5].
 *
 * Every search in this module steps in whole units — a pixel, a grid step —
 * and that is the floor of its accuracy. But the true optimum rarely sits on
 * a step: it lies between two of them, and the three scores around it say
 * where. On a page whose staff lines are two pixels thick, half a pixel is
 * the difference between one line and two.
 */
function parabolaPeak(before: number, middle: number, after: number): number {
  const curvature = before - 2 * middle + after;
  // Flat or a minimum rather than a maximum: nothing to read off.
  if (!(curvature < 0)) return 0;
  const offset = (0.5 * (before - after)) / curvature;
  return Math.max(-0.5, Math.min(0.5, offset));
}

/**
 * The shift that holds after the whole-pixel search, measured to a fraction
 * of a pixel from the scores on either side of it.
 */
function subPixelShift(
  ref: DensityMap,
  mov: WarpedDensity,
  dx: number,
  dy: number
): { dx: number; dy: number } {
  const middle = correlate(ref, mov, dx, dy).score;
  const left = correlate(ref, mov, dx - 1, dy).score;
  const right = correlate(ref, mov, dx + 1, dy).score;
  const up = correlate(ref, mov, dx, dy - 1).score;
  const down = correlate(ref, mov, dx, dy + 1).score;

  return {
    dx: dx + parabolaPeak(left, middle, right),
    dy: dy + parabolaPeak(up, middle, down),
  };
}

/**
 * Best shift, ranked by match quality but penalised for shrinking overlap.
 *
 * Without that penalty a music page defeats the search: six near-identical
 * systems mean a shift of two systems can lay a third of the page cleanly on
 * another third and, measured over the overlap alone, score higher than the
 * correct alignment of the whole page. The reported score stays the plain
 * similarity — only the ranking is overlap-aware.
 */
function searchTranslation(
  ref: DensityMap,
  mov: WarpedDensity,
  centreX: number,
  centreY: number,
  radius: number,
  minOverlapFraction: number
): { dx: number; dy: number; score: number } {
  const area = ref.width * ref.height;
  const minOverlap = area * minOverlapFraction;
  // Above this much overlap there is nothing left to penalise.
  const fullOverlap = area * 0.85;

  let best = { dx: centreX, dy: centreY, score: -1 };
  let bestRank = -1;

  for (let dy = centreY - radius; dy <= centreY + radius; dy++) {
    for (let dx = centreX - radius; dx <= centreX + radius; dx++) {
      const { score, overlap } = correlate(ref, mov, dx, dy);
      if (overlap < minOverlap) continue;

      const rank = score * Math.min(1, overlap / fullOverlap);
      if (rank > bestRank) {
        bestRank = rank;
        best = { dx, dy, score };
      }
    }
  }
  return best;
}

/**
 * The best shifts that are not variations of one another.
 *
 * A page of staves is periodic: shifting by exactly one system lays the staff
 * lines back on top of each other, and since the lines carry most of the ink,
 * that wrong shift scores almost as well as the right one — sometimes better.
 * The coarsest pyramid level cannot tell the two apart at all, because at that
 * size the page is reduced to a striped pattern with no notes left in it.
 *
 * So the coarse stage does not decide. It proposes, and a finer level that
 * still contains notes picks the winner.
 */
function topTranslations(
  ref: DensityMap,
  mov: WarpedDensity,
  radius: number,
  minOverlapFraction: number,
  count: number,
  separation: number
): { dx: number; dy: number; score: number }[] {
  const area = ref.width * ref.height;
  const minOverlap = area * minOverlapFraction;
  const fullOverlap = area * 0.85;
  const scored: { dx: number; dy: number; score: number; rank: number }[] = [];

  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const { score, overlap } = correlate(ref, mov, dx, dy);
      if (overlap < minOverlap) continue;
      scored.push({ dx, dy, score, rank: score * Math.min(1, overlap / fullOverlap) });
    }
  }

  scored.sort((a, b) => b.rank - a.rank);

  const picked: { dx: number; dy: number; score: number }[] = [];
  for (const candidate of scored) {
    if (picked.length >= count) break;
    const tooClose = picked.some(p =>
      Math.abs(p.dx - candidate.dx) < separation && Math.abs(p.dy - candidate.dy) < separation
    );
    if (!tooClose) picked.push({ dx: candidate.dx, dy: candidate.dy, score: candidate.score });
  }
  return picked;
}

/** Scale, rotation and shift as one estimate, with the score behind it. */
interface Estimate {
  scale: number;
  rotation: number;
  /** Shift in full-resolution pixels, regardless of the level it was won on. */
  tx: number;
  ty: number;
  score: number;
}

/**
 * Where the centre of the moving image lands under a transform.
 *
 * Scaling or turning the page swings it around the origin, so the best shift
 * moves with it. Predicting that move keeps the shift search window small
 * instead of having to be wide enough to cover it.
 */
function centreOffset(
  t: { scale: number; rotation: number },
  cx: number,
  cy: number
): { x: number; y: number } {
  const cos = Math.cos(t.rotation);
  const sin = Math.sin(t.rotation);
  return {
    x: t.scale * (cos * cx - sin * cy),
    y: t.scale * (sin * cx + cos * cy),
  };
}

/**
 * One joint correction of scale, rotation and shift on a single pyramid level.
 *
 * Nine settings are tried — one step either way in scale and in rotation — and
 * the shift is searched afresh for each of them, because turning or resizing
 * the page moves the best shift along with it. The winner is then read between
 * the steps: the scores of its neighbours say where the true optimum lies, and
 * that is what lifts the result below the step size this level can resolve.
 */
function refineOnLevel(
  ref: DensityMap,
  mov: DensityMap,
  current: Estimate,
  factor: number,
  scaleStep: number,
  rotationStep: number,
  searchRadius: number,
  minOverlapFraction: number
): Estimate {
  const cx = mov.width / 2;
  const cy = mov.height / 2;
  const anchor = centreOffset(current, cx, cy);

  const scores: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let best = { ...current, score: -1 };
  let bestI = 0;
  let bestJ = 0;

  for (let i = -1; i <= 1; i++) {
    const candidateScale = current.scale * (1 + scaleStep * i);
    for (let j = -1; j <= 1; j++) {
      const candidate = {
        scale: candidateScale,
        rotation: current.rotation + rotationStep * j,
      };
      const warped = warpDensity(
        mov, ref.width, ref.height, { ...candidate, tx: 0, ty: 0 }
      );

      const moved = centreOffset(candidate, cx, cy);
      const found = searchTranslation(
        ref, warped,
        Math.round(current.tx * factor + anchor.x - moved.x),
        Math.round(current.ty * factor + anchor.y - moved.y),
        searchRadius, minOverlapFraction
      );

      scores[i + 1][j + 1] = found.score;
      if (found.score > best.score) {
        const sub = subPixelShift(ref, warped, found.dx, found.dy);
        best = {
          ...candidate,
          tx: sub.dx / factor,
          ty: sub.dy / factor,
          score: found.score,
        };
        bestI = i;
        bestJ = j;
      }
    }
  }

  // Only a winner in the middle has a measured neighbour on both sides. One at
  // the edge means the optimum lies further out than this pass reached — the
  // next pass, or the next level, starts from there and carries on.
  if (bestI === 0 && bestJ === 0) {
    const scaleOffset = parabolaPeak(scores[0][1], scores[1][1], scores[2][1]);
    const rotationOffset = parabolaPeak(scores[1][0], scores[1][1], scores[1][2]);
    best.scale = current.scale * (1 + scaleStep * scaleOffset);
    best.rotation = current.rotation + rotationStep * rotationOffset;
  }

  return best;
}

// ---------------------------------------------------------------------------
// Global alignment
// ---------------------------------------------------------------------------

/**
 * Estimate the similarity transform that puts `moving` onto `reference`.
 *
 * `score` is what tells you whether to trust the result: it is the normalised
 * ink overlap after alignment. Two scans of the same page reach well above
 * 0.6; anything near 0.3 means the estimate did not lock on and the result
 * should be discarded rather than applied.
 */
export function estimateAlignment(
  reference: ImageLike,
  moving: ImageLike,
  options: AlignmentOptions = {}
): AlignmentResult {
  const opts = { ...DEFAULTS, ...options };
  const warnings: string[] = [];

  const refMask = buildInkMask(reference);
  const movMask = buildInkMask(moving);

  const refStaff = estimateStaffMetrics(refMask);
  const movStaff = estimateStaffMetrics(movMask);

  let scale = 1;
  if (refStaff && movStaff) {
    scale = refStaff.staffHeight / movStaff.staffHeight;
  } else {
    // No staves found — fall back to the page proportions and widen the
    // refinement later, because this guess is much weaker.
    scale = reference.width / moving.width;
    warnings.push('staff-metrics-unavailable');
  }

  // Matched on coverage, not on the mask: the soft edge of a line is where
  // its position below one pixel is recorded — see buildInkCoverage.
  const refDensity = buildInkCoverage(reference);
  const movDensity = buildInkCoverage(moving);
  const refPyramid = buildPyramid(refDensity, opts.coarsestSize);
  const movPyramid = buildPyramid(movDensity, opts.coarsestSize);

  // Each source gets the coarsest level that still resolves its own staves.
  const refSkew = estimateSkew(refPyramid[chooseSkewLevel(refPyramid, refStaff)], opts.maxSkew);
  const movSkew = estimateSkew(movPyramid[chooseSkewLevel(movPyramid, movStaff)], opts.maxSkew);
  let rotation = refSkew - movSkew;
  const initialScale = scale;

  const levels = Math.min(refPyramid.length, movPyramid.length);

  // --- coarse: gather hypotheses at the smallest level ---------------------
  const coarse = levels - 1;
  const coarseRef = refPyramid[coarse];
  const coarseScaleFactor = 1 / (1 << coarse);
  const midLevel = Math.min(levels - 1, Math.max(0, levels - 3));
  const midFactorEarly = 1 / (1 << midLevel);

  const coarseWarped = warpDensity(
    movPyramid[coarse], coarseRef.width, coarseRef.height,
    { scale, rotation, tx: 0, ty: 0 }
  );
  const coarseRadius = Math.max(
    4,
    Math.round(Math.max(coarseRef.width, coarseRef.height) * opts.coarseSearchFraction)
  );
  const candidates = topTranslations(
    coarseRef, coarseWarped, coarseRadius, opts.minOverlapFraction,
    opts.coarseCandidates, 2
  );
  const coarseScore = candidates.length ? candidates[0].score : 0;
  let appliedScaleRange = 0;

  // --- decide between them where notes are still visible -------------------
  let tx = 0;
  let ty = 0;
  {
    const midRef = refPyramid[midLevel];
    const midWarped = warpDensity(
      movPyramid[midLevel], midRef.width, midRef.height,
      { scale, rotation, tx: 0, ty: 0 }
    );
    // Each coarse pixel stands for 2^(coarse-mid) pixels here, so the window
    // only has to cover the step the coarse grid could not resolve.
    const window = Math.max(2, 1 << (coarse - midLevel));
    let best = { tx: 0, ty: 0, score: -1 };

    for (const candidate of candidates) {
      const found = searchTranslation(
        midRef, midWarped,
        Math.round((candidate.dx / coarseScaleFactor) * midFactorEarly),
        Math.round((candidate.dy / coarseScaleFactor) * midFactorEarly),
        window, opts.minOverlapFraction
      );
      if (found.score > best.score) {
        best = { tx: found.dx / midFactorEarly, ty: found.dy / midFactorEarly, score: found.score };
      }
    }
    tx = best.tx;
    ty = best.ty;
  }

  // --- refine scale and rotation at a middle level -------------------------
  //
  // The starting scale is only as good as the staff measurement behind it, so
  // the search opens as wide as that measurement is uncertain and then closes
  // in over two passes. A single narrow pass would never reach the truth when
  // the staff height was off by a pixel.
  {
    const midRef = refPyramid[midLevel];
    const midFactor = midFactorEarly;

    let scaleRange: number;
    if (refStaff && movStaff) {
      const smallest = Math.min(refStaff.staffHeight, movStaff.staffHeight);
      scaleRange = Math.max(opts.scaleRefineRange, 0.75 / smallest);
    } else {
      scaleRange = Math.max(opts.scaleRefineRange * 8, 0.12);
    }
    appliedScaleRange = scaleRange;
    let rotationRange = opts.rotationRefineRange;

    // Centre of the moving image at this level. Changing scale or rotation
    // swings the whole image around the origin, which moves the best shift as
    // well; predicting that move keeps the search window small instead of
    // having to be wide enough to cover it.
    const movLevel = movPyramid[midLevel];
    const cx = movLevel.width / 2;
    const cy = movLevel.height / 2;

    const STEPS = 3;
    const PASSES = 3;

    for (let pass = 0; pass < PASSES; pass++) {
      let bestCombo = { scale, rotation, tx, ty, score: -1 };
      const anchorX = scale * (Math.cos(rotation) * cx - Math.sin(rotation) * cy);
      const anchorY = scale * (Math.sin(rotation) * cx + Math.cos(rotation) * cy);

      for (let i = -STEPS; i <= STEPS; i++) {
        const candidateScale = scale * (1 + (scaleRange * i) / STEPS);
        for (let j = -STEPS; j <= STEPS; j++) {
          const candidateRotation = rotation + (rotationRange * j) / STEPS;
          const warped = warpDensity(
            movLevel, midRef.width, midRef.height,
            { scale: candidateScale, rotation: candidateRotation, tx: 0, ty: 0 }
          );

          const movedX = candidateScale *
            (Math.cos(candidateRotation) * cx - Math.sin(candidateRotation) * cy);
          const movedY = candidateScale *
            (Math.sin(candidateRotation) * cx + Math.cos(candidateRotation) * cy);

          const found = searchTranslation(
            midRef, warped,
            Math.round(tx * midFactor + anchorX - movedX),
            Math.round(ty * midFactor + anchorY - movedY),
            3, opts.minOverlapFraction
          );
          if (found.score > bestCombo.score) {
            bestCombo = {
              scale: candidateScale,
              rotation: candidateRotation,
              tx: found.dx / midFactor,
              ty: found.dy / midFactor,
              score: found.score,
            };
          }
        }
      }

      scale = bestCombo.scale;
      rotation = bestCombo.rotation;
      tx = bestCombo.tx;
      ty = bestCombo.ty;
      // Each pass narrows to the spacing of the last one, so three passes get
      // from a few percent down to roughly a tenth of a percent.
      scaleRange /= STEPS;
      rotationRange /= STEPS;
    }
  }

  // --- walk the pyramid down, refining the whole estimate each time --------
  //
  // Scale and rotation are refined along with the shift, not only the shift.
  // The block above works on a level where the page is a few hundred pixels
  // tall; half a degree of skew moves nothing there, so a rotation that is
  // plainly wrong scores as well as the right one. The error only becomes
  // visible further down — and if the walk down can correct nothing but the
  // shift, it carries that wrong rotation all the way to full resolution,
  // where it costs several pixels at the page edges. The result is an
  // alignment that looks askew and a score so low that it is then discarded
  // as untrustworthy.
  //
  // The step is therefore tied to the level: one pixel at this resolution is
  // the smallest correction that can be seen here. Two passes per level, the
  // second at half the step, then the parabola between the steps — that is
  // what brings the staff lines onto each other rather than merely near.
  let score = 0;
  for (let level = midLevel - 1; level >= 0; level--) {
    const levelRef = refPyramid[level];
    const movLevel = movPyramid[level];
    const factor = 1 / (1 << level);

    let estimate: Estimate = { scale, rotation, tx, ty, score };
    let scaleStep = 1 / Math.max(32, levelRef.width);
    let rotationStep = 1 / Math.max(32, levelRef.height);
    // Full resolution gets a single pass: it is where the staff lines are
    // actually two pixels thick and the estimate has to be right, but it is
    // also where every warp costs a whole page, so it refines once and the
    // parabola does the rest. The levels above it, being cheap, settle twice.
    const passes = level === 0 ? 1 : 2;

    for (let pass = 0; pass < passes; pass++) {
      // The first pass may still have to travel; the second only settles.
      const radius = pass === 0 && level > 0 ? 2 : 1;
      estimate = refineOnLevel(
        levelRef, movLevel, estimate, factor,
        scaleStep, rotationStep, radius, opts.minOverlapFraction
      );
      scaleStep /= 2;
      rotationStep /= 2;
    }

    scale = estimate.scale;
    rotation = estimate.rotation;
    tx = estimate.tx;
    ty = estimate.ty;
    score = estimate.score;
  }

  if (score <= 0) {
    // midLevel was already the finest level available.
    const warped = warpDensity(
      movPyramid[0], refPyramid[0].width, refPyramid[0].height,
      { scale, rotation, tx: 0, ty: 0 }
    );
    score = correlate(refPyramid[0], warped, Math.round(tx), Math.round(ty)).score;
  }

  if (score < 0.3) warnings.push('low-confidence');

  return {
    transform: { scale, rotation, tx, ty },
    score,
    referenceStaff: refStaff,
    movingStaff: movStaff,
    warnings,
    diagnostics: {
      referenceSkewDeg: (refSkew * 180) / Math.PI,
      movingSkewDeg: (movSkew * 180) / Math.PI,
      initialScale,
      scaleSearchRange: appliedScaleRange,
      coarseScore,
      pyramidLevels: levels,
    },
  };
}

// ---------------------------------------------------------------------------
// Local displacement field
// ---------------------------------------------------------------------------

/**
 * Residual shifts on a coarse grid, for paper that did not stay flat.
 *
 * The search radius is intentionally small — a node may correct the kind of
 * drift a sheet of paper accumulates, not move a symbol onto a different one.
 * Nodes with too little ink to match reliably come back with confidence 0 and
 * are filled in from their neighbours, so an empty margin never drags the
 * grid around.
 */
export function estimateLocalField(
  reference: ImageLike,
  moving: ImageLike,
  transform: SimilarityTransform,
  rows: number,
  cols: number,
  searchRadius: number
): FieldNode[][] {
  const refDensity = buildInkCoverage(reference);
  const warped = warpDensity(
    buildInkCoverage(moving), reference.width, reference.height, transform
  );

  // The patch covers most of the node's own cell. Anything much smaller
  // lands in the gap between two systems on a sparse page and reports "no
  // ink" for a node that actually sits over plenty of music.
  const cell = Math.min(reference.width / cols, reference.height / rows);
  const patch = Math.max(32, searchRadius * 6, Math.round(cell * 0.9));
  const field: FieldNode[][] = [];

  for (let r = 0; r < rows; r++) {
    const row: FieldNode[] = [];
    const cy = Math.round(((r + 0.5) * reference.height) / rows);

    for (let c = 0; c < cols; c++) {
      const cx = Math.round(((c + 0.5) * reference.width) / cols);
      const node = matchPatch(refDensity, warped, cx, cy, patch, searchRadius);
      row.push({ x: cx, y: cy, ...node });
    }
    field.push(row);
  }

  fillLowConfidenceNodes(field);
  return field;
}

function matchPatch(
  ref: DensityMap,
  mov: WarpedDensity,
  cx: number,
  cy: number,
  patch: number,
  radius: number
): { dx: number; dy: number; confidence: number } {
  const half = Math.floor(patch / 2);
  const x0 = Math.max(0, cx - half);
  const y0 = Math.max(0, cy - half);
  const x1 = Math.min(ref.width, cx + half);
  const y1 = Math.min(ref.height, cy + half);

  // Without ink on both sides there is nothing to match.
  let refInk = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * ref.width;
    for (let x = x0; x < x1; x++) refInk += ref.data[row + x];
  }
  const area = Math.max(1, (x1 - x0) * (y1 - y0));
  if (refInk / area < 0.01) return { dx: 0, dy: 0, confidence: 0 };

  let best = { dx: 0, dy: 0, score: -1 };
  let secondBest = -1;
  // Kept so the peak can be read between the whole pixels afterwards.
  const span = 2 * radius + 1;
  const scores = new Float32Array(span * span).fill(-1);

  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      let dot = 0, refSq = 0, movSq = 0, seen = 0;

      for (let y = y0; y < y1; y++) {
        const refRow = y * ref.width;
        const my = y - dy;
        if (my < 0 || my >= mov.height) continue;
        const movRow = my * mov.width;
        for (let x = x0; x < x1; x++) {
          const mx = x - dx;
          if (mx < 0 || mx >= mov.width) continue;
          if (!mov.valid[movRow + mx]) continue;
          const a = ref.data[refRow + x];
          const b = mov.data[movRow + mx];
          dot += a * b;
          refSq += a * a;
          movSq += b * b;
          seen++;
        }
      }

      if (seen < area * 0.5 || refSq === 0 || movSq === 0) continue;
      const score = dot / Math.sqrt(refSq * movSq);
      scores[(dy + radius) * span + (dx + radius)] = score;
      if (score > best.score) {
        secondBest = best.score;
        best = { dx, dy, score };
      } else if (score > secondBest) {
        secondBest = score;
      }
    }
  }

  if (best.score <= 0) return { dx: 0, dy: 0, confidence: 0 };

  // A peak on the edge of the window is not a peak — the real optimum lies
  // outside what was searched, so the value would be an underestimate
  // pretending to be a measurement.
  if (Math.abs(best.dx) === radius || Math.abs(best.dy) === radius) {
    return { dx: 0, dy: 0, confidence: 0 };
  }

  // A peak that barely stands out from its surroundings is not a match but a
  // coincidence — repeated notation looks alike in every direction.
  const margin = secondBest > 0 ? Math.max(0, best.score - secondBest) : best.score;
  const confidence = Math.max(0, Math.min(1, best.score * (0.5 + Math.min(0.5, margin * 10))));

  // Paper drift is not a whole number of pixels, and rounding it to one would
  // leave exactly the half-pixel offset that shows up as a doubled staff line.
  // The peak is interior — the edge case returned above — so both neighbours
  // were measured.
  const at = (dx: number, dy: number) => scores[(dy + radius) * span + (dx + radius)];
  const left = at(best.dx - 1, best.dy);
  const right = at(best.dx + 1, best.dy);
  const up = at(best.dx, best.dy - 1);
  const down = at(best.dx, best.dy + 1);

  return {
    dx: best.dx + (left >= 0 && right >= 0 ? parabolaPeak(left, best.score, right) : 0),
    dy: best.dy + (up >= 0 && down >= 0 ? parabolaPeak(up, best.score, down) : 0),
    confidence,
  };
}

/**
 * Replace unusable nodes by the confidence-weighted average of the usable
 * ones, falling back to zero displacement when there is nothing to borrow.
 */
function fillLowConfidenceNodes(field: FieldNode[][]): void {
  const MIN_CONFIDENCE = 0.25;
  const usable = field.flat().filter(n => n.confidence >= MIN_CONFIDENCE);
  if (!usable.length) {
    field.flat().forEach(n => { n.dx = 0; n.dy = 0; });
    return;
  }

  for (const row of field) {
    for (const node of row) {
      if (node.confidence >= MIN_CONFIDENCE) continue;

      let wSum = 0, dxSum = 0, dySum = 0;
      for (const other of usable) {
        const distance = Math.hypot(other.x - node.x, other.y - node.y) || 1;
        const weight = other.confidence / (distance * distance);
        wSum += weight;
        dxSum += other.dx * weight;
        dySum += other.dy * weight;
      }
      node.dx = wSum > 0 ? dxSum / wSum : 0;
      node.dy = wSum > 0 ? dySum / wSum : 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Applying a transform
// ---------------------------------------------------------------------------

/**
 * Resample `src` into a `outW`×`outH` RGBA buffer using `transform`, so the
 * result lives in the reference's pixel grid. Areas with no source pixel stay
 * transparent rather than black — they must not read as ink later on.
 */
export function resampleImage(
  src: ImageLike,
  outW: number,
  outH: number,
  transform: SimilarityTransform
): { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number } {
  // Explicitly ArrayBuffer-backed so the result can go straight into an
  // ImageData, which does not accept a possibly shared buffer.
  const out = new Uint8ClampedArray(outW * outH * 4);

  const cos = Math.cos(transform.rotation);
  const sin = Math.sin(transform.rotation);
  const inv = 1 / transform.scale;
  const a = cos * inv;
  const b = sin * inv;

  for (let y = 0; y < outH; y++) {
    const dy = y - transform.ty;
    for (let x = 0; x < outW; x++) {
      const dx = x - transform.tx;
      const sx = a * dx + b * dy;
      const sy = -b * dx + a * dy;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= src.width || y0 + 1 >= src.height) continue;

      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * src.width + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + src.width * 4;
      const i11 = i01 + 4;
      const target = (y * outW + x) * 4;

      for (let channel = 0; channel < 4; channel++) {
        const top = src.data[i00 + channel] * (1 - fx) + src.data[i10 + channel] * fx;
        const bottom = src.data[i01 + channel] * (1 - fx) + src.data[i11 + channel] * fx;
        out[target + channel] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return { data: out, width: outW, height: outH };
}
