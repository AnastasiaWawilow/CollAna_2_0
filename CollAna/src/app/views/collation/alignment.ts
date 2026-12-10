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
 *   p_ref = diag(scale · aspect, scale) · R(rotation) · p_mov + (tx, ty)
 */
export interface SimilarityTransform {
  scale: number;
  /**
   * The horizontal scale, as a factor on `scale`. 1 for a plain similarity,
   * which is what everything outside the global estimate builds, so it may
   * be left out.
   *
   * Two scans of one print need not agree on the ratio of their axes: a
   * scanner's resolution across the carriage is not always exactly its
   * resolution along it, and paper gives way more across the grain than
   * along it. Measured on three pairs of Freischütz pages, the horizontal
   * scale came out between 0.9 % and 3.5 % off the vertical — tens of pixels
   * across a page, which reads as a variant where there is none.
   *
   * It is only ever set from counted bar lines, never from ink overlap; see
   * `fitBarSequence` for why that distinction matters.
   */
  aspect?: number;
  /**
   * Sideways lean, as pixels of x per pixel of y. 0 for a plain similarity.
   *
   * A page that did not lie square on the glass comes out sheared, not
   * turned: its horizontal lines stay horizontal while its vertical ones
   * lean. Rotation cannot absorb that — it would tilt the staff lines too.
   * Measured on three Freischütz pairs, two leaned by about half a per cent
   * against each other and one not at all; half a per cent is four pixels
   * across a page.
   */
  shear?: number;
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
  /**
   * The vertical placement was decided by pairing the staves, not by ink
   * overlap — see `fitStaffSequence`.
   *
   * It matters to whoever reads `score`. A page of mostly empty staves has
   * little ink to overlap and scores low even when it is placed exactly
   * right; the pairing, meanwhile, either recognised the layout or did not.
   * An anchored estimate is therefore worth applying at a score that would
   * otherwise be too thin to trust.
   */
  anchored: boolean;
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
export function suppressStaffLines(
  density: DensityMap,
  staff: StaffMetrics
): StaffLineRemoval {
  const { width, height } = density;
  const minRun = Math.max(8, Math.round(staff.staffHeight * 4));
  // A staff line is long AND thin. The dark edge of a scan, or the shadow in
  // the gutter of a bound volume, is just as long and would otherwise be
  // taken for one — and since those edges differ between two scans of the
  // same page, mistaking them is worse than leaving them.
  const maxThickness = Math.max(2, staff.lineThickness * 2.5);
  const data = Float32Array.from(density.data);

  // The runs are also the most reliable outline of the music there is:
  // whatever lies outside them is margin, book edge or the facing page, and
  // none of that belongs in a measurement. Collected rather than merged on
  // the spot, because a single dark band at the edge of a scan is a long run
  // too and would stretch the outline over the whole page — the typical run
  // is a staff line, so the outline is taken from where most of them start
  // and end.
  const starts: number[] = [];
  const ends: number[] = [];
  const rows: number[] = [];
  // How much line was taken out of each row — the staves seen edge-on, which
  // is what `staffCentres` reads the layout of the page off.
  const profile = new Float32Array(height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const inked = x < width && density.data[row + x] > 0.35;
      if (inked && start < 0) start = x;
      if (!inked && start >= 0) {
        if (x - start >= minRun && isThin(density, start, x, y, maxThickness)) {
          data.fill(0, row + start, row + x);
          profile[y] += x - start;
          starts.push(start);
          ends.push(x);
          rows.push(y);
        }
        start = -1;
      }
    }
  }

  return {
    density: { data, width, height },
    extent: outlineOf(starts, ends, rows),
    profile,
  };
}

/** What `suppressStaffLines` found, besides the map without the lines. */
export interface StaffLineRemoval {
  density: DensityMap;
  /** Where the staff lines live — the music, without margins or book edge. */
  extent: Rect | null;
  /** Line pixels removed per row. */
  profile: Float32Array;
}

/**
 * The vertical centre of each staff, top to bottom.
 *
 * Five lines close together are one staff; the gap to the next one is several
 * times larger. Reading the page this way turns it from a field of pixels
 * into a list of positions — and a list can be matched as a sequence, which
 * is the one way to tell the right staff from the one above it. See
 * `fitStaffSequence`.
 */
export function staffCentres(profile: Float32Array, staff: StaffMetrics): number[] {
  const height = profile.length;
  if (height === 0) return [];

  // A comb with five teeth, spaced as the staff is, slid down the page. It
  // answers loudest where all five lines are at once, which is the middle of
  // a staff. Looking for the lines one by one instead fails exactly where it
  // matters most: on a densely engraved page, notation breaks the lines into
  // fragments, and a staff that only shows three of its five goes unnoticed.
  // Measured on two pages of the Freischütz score, counting lines found ten
  // staves of sixteen; the comb finds all sixteen on both.
  const response = new Float32Array(height);
  let loudest = 0;
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let tooth = -2; tooth <= 2; tooth++) {
      const row = Math.round(y + tooth * staff.staffHeight);
      if (row >= 0 && row < height) sum += profile[row];
    }
    response[y] = sum;
    if (sum > loudest) loudest = sum;
  }
  if (loudest <= 0) return [];

  // One answer per staff: the separation is a whole staff, so the five teeth
  // cannot report the same staff twice from slightly different rows.
  const threshold = loudest * 0.35;
  const separation = Math.max(2, Math.round(staff.staffHeight * 5));
  const centres: number[] = [];

  for (let y = 0; y < height; y++) {
    if (response[y] < threshold) continue;
    let isPeak = true;
    for (let offset = -separation; offset <= separation && isPeak; offset++) {
      const row = y + offset;
      if (row >= 0 && row < height && response[row] > response[y]) isPeak = false;
    }
    if (isPeak && (!centres.length || y - centres[centres.length - 1] > separation)) {
      centres.push(y);
    }
  }
  return centres;
}

/**
 * Where the bar lines stand, left to right.
 *
 * The horizontal counterpart of `staffCentres`, and needed for the same
 * reason: ink overlap barely moves when a page slides sideways, because the
 * staff lines go on lying on each other. Bar lines are the one upright thing
 * on the page that repeats at known places and, unlike note stems, stands in
 * every staff of a system at the same spot. Counting them turns the
 * horizontal question into the same kind of question the staves answered
 * vertically.
 *
 * A bar line is looked for where it has to be: inside a staff, filling it
 * from top line to bottom line. Searching the whole page height instead
 * finds the edge of the book and the shadow in the gutter; demanding an
 * unbroken run finds nothing at all on a print of this age.
 */
export function barLinePositions(
  density: DensityMap,
  staff: StaffMetrics,
  centres: number[],
  skew: number,
  extent: Rect | null
): number[] {
  const { width, height, data } = density;
  if (!centres.length) return [];

  // Just over half a staff either way: the line has to cross all five lines,
  // and a little room is left for the staff not sitting dead centre.
  const half = staff.staffHeight * 2.1;
  const tilt = Math.tan(skew);
  const filled = new Float32Array(width);

  for (const centre of centres) {
    for (let x = 0; x < width; x++) {
      // The staff runs downhill if the page was scanned askew; the band has
      // to follow it, or it leaves the staff halfway across the page.
      const middle = centre + tilt * (x - width / 2);
      const top = Math.max(0, Math.round(middle - half));
      const bottom = Math.min(height, Math.round(middle + half));
      if (bottom - top < 6) continue;

      let ink = 0;
      for (let y = top; y < bottom; y++) if (data[y * width + x] > 0.35) ink++;

      // Most of the staff height, not all of it: old print breaks up, and a
      // line that is whole in fourteen staves and broken in two is still a
      // bar line.
      const fraction = ink / (bottom - top);
      if (fraction > 0.7) filled[x] += fraction;
    }
  }

  // A bar line stands in several staves at once; a note stem stands in one.
  const minimum = 0.15 * centres.length;
  const separation = Math.max(2, Math.round(staff.staffHeight * 2.5));
  const positions: number[] = [];

  for (let x = 0; x < width; x++) {
    if (filled[x] < minimum) continue;
    // Outside the staves lies the margin, where the system bracket and the
    // edge of the book look exactly like bar lines.
    if (extent && (x < extent.x0 - staff.staffHeight || x > extent.x1 + staff.staffHeight)) {
      continue;
    }
    let isPeak = true;
    for (let offset = -separation; offset <= separation && isPeak; offset++) {
      const column = x + offset;
      if (column >= 0 && column < width && filled[column] > filled[x]) isPeak = false;
    }
    if (isPeak && (!positions.length || x - positions[positions.length - 1] > separation)) {
      positions.push(x);
    }
  }
  return positions;
}

/** A vertical mapping read off the staff layout of the two pages. */
export interface StaffSequenceFit {
  /** Vertical scale: y_ref = scale · y_mov + offset. */
  scale: number;
  offset: number;
  /** Staves that were paired, and how well they line up afterwards. */
  pairs: number;
  residual: number;
  /**
   * Distance from the first paired item to the last, in reference pixels.
   * With the residual it says how precise the scale is: a given spread of
   * leftovers over a long page pins the scale down far better than the same
   * spread over a short one.
   */
  span: number;
}

/**
 * Match the two pages staff by staff, as a sequence.
 *
 * This is the answer to the failure that no amount of pixel matching can
 * rule out. A score is a stack of near-identical staves, and lying one staff
 * too high fits almost as well as lying right — on a page of mostly empty
 * staves it fits better. The reader then compares the oboes against the
 * clarinets and every difference found is fiction.
 *
 * Counting from the top settles it: the third staff is the third staff. The
 * pairing is tried at a few offsets, in case one scan cut off a staff the
 * other has, and the one that pairs the most staves with the least left over
 * wins.
 */
export function fitStaffSequence(
  reference: number[],
  moving: number[]
): StaffSequenceFit | null {
  if (reference.length < 4 || moving.length < 4) return null;

  let best: StaffSequenceFit | null = null;

  for (let shift = -2; shift <= 2; shift++) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < reference.length; i++) {
      const j = i + shift;
      if (j >= 0 && j < moving.length) {
        xs.push(moving[j]);
        ys.push(reference[i]);
      }
    }
    if (xs.length < 4) continue;

    const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
    const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      num += (xs[i] - meanX) * (ys[i] - meanY);
      den += (xs[i] - meanX) ** 2;
    }
    if (den <= 0) continue;

    const scale = num / den;
    const offset = meanY - scale * meanX;
    let error = 0;
    for (let i = 0; i < xs.length; i++) error += (ys[i] - (scale * xs[i] + offset)) ** 2;
    const residual = Math.sqrt(error / xs.length);

    // Pairing every staff is worth more than a slightly tighter fit over
    // fewer of them — dropping a staff is how the off-by-one answer looks.
    const candidate = {
      scale, offset, pairs: xs.length, residual,
      span: Math.abs(ys[ys.length - 1] - ys[0]),
    };
    if (!best || candidate.pairs - candidate.residual / 4 > best.pairs - best.residual / 4) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Match the bar lines of the two pages and read the horizontal mapping off
 * them.
 *
 * Unlike the staves, bar lines cannot simply be counted off against each
 * other: a page holds a dozen of them, print breaks some, and the detector
 * picks up the odd thick stem besides. So every pair of bar lines on one
 * page proposes a mapping to every pair on the other, and the proposal that
 * puts the most of the remaining bar lines on top of one another wins. Bars
 * are not evenly spaced — their rhythm is the music's — and that irregular
 * spacing is what makes the winner unambiguous.
 *
 * `expectedScale` is the vertical scale, already known from the staves. Only
 * mappings within `maxAnisotropy` of it are considered: the two axes of a
 * scan may disagree by a per cent or three, not by a third.
 */
export function fitBarSequence(
  reference: number[],
  moving: number[],
  expectedScale: number,
  tolerance: number,
  maxAnisotropy = 0.08
): StaffSequenceFit | null {
  if (reference.length < 4 || moving.length < 4) return null;

  const nearest = (value: number) => {
    let best = Infinity;
    for (const candidate of reference) {
      const distance = Math.abs(candidate - value);
      if (distance < best) best = distance;
    }
    return best;
  };

  let bestScale = expectedScale;
  let bestOffset = 0;
  let bestScore = -1;
  // The best proposal that disagrees with the winner about the scale. If one
  // like that does nearly as well, the bar lines are too evenly spaced to be
  // counted off against each other — shifting the whole page by one bar fits
  // just as well, and taking the winner would be guessing. See the margin
  // test below.
  const rivals: Array<{ placement: number; score: number }> = [];
  // Where a proposal puts the middle of the page. Two proposals that differ
  // only in scale describe the same placement; one that puts the middle a
  // bar's width further along is the rival that matters.
  const middle = moving.reduce((sum, bar) => sum + bar, 0) / moving.length;
  // Two bar lines far enough apart to pin a scale down; neighbours would
  // turn a pixel of detection noise into a per cent of scale.
  const minimumSpan = 50;

  for (let i = 0; i < moving.length; i++) {
    for (let k = i + 1; k < moving.length; k++) {
      const movingSpan = moving[k] - moving[i];
      if (movingSpan < minimumSpan) continue;

      for (let j = 0; j < reference.length; j++) {
        for (let l = j + 1; l < reference.length; l++) {
          const referenceSpan = reference[l] - reference[j];
          if (referenceSpan < minimumSpan) continue;

          const scale = referenceSpan / movingSpan;
          if (Math.abs(scale / expectedScale - 1) > maxAnisotropy) continue;
          const offset = reference[j] - scale * moving[i];

          let hits = 0;
          let error = 0;
          for (const bar of moving) {
            const distance = nearest(scale * bar + offset);
            if (distance <= tolerance) {
              hits++;
              error += distance * distance;
            }
          }
          // Hits decide; the spread only separates proposals that tie.
          const score = hits - Math.sqrt(error / Math.max(1, hits)) / tolerance;
          rivals.push({ placement: scale * middle + offset, score });
          if (score > bestScore) {
            bestScore = score;
            bestScale = scale;
            bestOffset = offset;
          }
        }
      }
    }
  }
  if (bestScore < 0) return null;

  // A page of evenly spaced bars — or a detector that found note stems
  // rather than bars, which on music engraved in regular columns comes to
  // the same thing — offers several proposals that fit equally well. One of
  // them is the page shifted by a whole bar, and nothing here can tell it
  // from the right one, so the whole measurement is dropped.
  const winnerPlacement = bestScale * middle + bestOffset;
  let rival = -1;
  for (const candidate of rivals) {
    if (Math.abs(candidate.placement - winnerPlacement) > 3 * tolerance && candidate.score > rival) {
      rival = candidate.score;
    }
  }
  if (bestScore - rival < 1) return null;

  // Least squares over everything the winner caught, twice, so a bar that
  // only just missed the tolerance can still join in.
  let scale = bestScale;
  let offset = bestOffset;
  let pairs: Array<[number, number]> = [];

  for (let pass = 0; pass < 3; pass++) {
    pairs = [];
    for (const bar of moving) {
      const predicted = scale * bar + offset;
      let match = 0;
      let best = Infinity;
      for (const candidate of reference) {
        const distance = Math.abs(candidate - predicted);
        if (distance < best) {
          best = distance;
          match = candidate;
        }
      }
      if (best <= tolerance) pairs.push([bar, match]);
    }
    if (pairs.length < 4) return null;

    const meanX = pairs.reduce((sum, p) => sum + p[0], 0) / pairs.length;
    const meanY = pairs.reduce((sum, p) => sum + p[1], 0) / pairs.length;
    let num = 0;
    let den = 0;
    for (const [x, y] of pairs) {
      num += (x - meanX) * (y - meanY);
      den += (x - meanX) ** 2;
    }
    if (den <= 0) return null;
    scale = num / den;
    offset = meanY - scale * meanX;
  }

  let error = 0;
  for (const [x, y] of pairs) error += (y - (scale * x + offset)) ** 2;
  return {
    scale,
    offset,
    pairs: pairs.length,
    residual: Math.sqrt(error / pairs.length),
    span: Math.abs(pairs[pairs.length - 1][1] - pairs[0][1]),
  };
}

/**
 * Is the ink along this run thin enough to be a staff line?
 *
 * Sampled at a few places and judged by the middle one: where a note head or
 * a beam sits on the line the ink is thick, but that is the exception along
 * a line that crosses the whole system.
 */
function isThin(
  density: DensityMap,
  from: number,
  to: number,
  y: number,
  maxThickness: number
): boolean {
  const limit = Math.ceil(maxThickness) + 2;
  const thicknesses: number[] = [];

  for (let s = 1; s <= 5; s++) {
    const x = from + Math.round(((to - from) * s) / 6);
    let thickness = 1;
    for (let yy = y - 1; yy >= 0 && y - yy <= limit; yy--) {
      if (density.data[yy * density.width + x] <= 0.35) break;
      thickness++;
    }
    for (let yy = y + 1; yy < density.height && yy - y <= limit; yy++) {
      if (density.data[yy * density.width + x] <= 0.35) break;
      thickness++;
    }
    thicknesses.push(thickness);
  }

  thicknesses.sort((a, b) => a - b);
  return thicknesses[2] <= maxThickness;
}

/**
 * Keep a vertical shift within reach of the staff the sequence paired it
 * with. The pixel search may polish the position; it may not pick a
 * different staff, which it otherwise does whenever the music is sparse
 * enough for one staff to look like the next — see `fitStaffSequence`.
 */
function holdToAnchor(ty: number, anchor: VerticalAnchor | null): number {
  if (!anchor) return ty;
  return Math.max(anchor.ty - anchor.tolerance, Math.min(anchor.ty + anchor.tolerance, ty));
}

/**
 * The same for the scale.
 *
 * Measured across every staff on the page, the scale is known to a fraction
 * of a per cent. The pixel refinement that follows is working on ink the
 * staff lines dominate, and it will happily trade a per cent of scale for a
 * slightly better overlap — which then drags the page half a staff out of
 * place, because the shift has to follow the scale. Observed on exactly that
 * pair: the staves said 0.934, the refinement left with 0.953.
 */
function holdScale(scale: number, anchor: ScaleAnchor | null): number {
  if (!anchor) return scale;
  const low = anchor.scale * (1 - anchor.tolerance);
  const high = anchor.scale * (1 + anchor.tolerance);
  return Math.max(low, Math.min(high, scale));
}

interface VerticalAnchor {
  ty: number;
  tolerance: number;
}

interface ScaleAnchor {
  scale: number;
  /** Relative, e.g. 0.004 for ±0.4 %. */
  tolerance: number;
}

/** Typical distance between neighbours in an ascending list. */
function medianGap(values: number[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < values.length; i++) gaps.push(values[i] - values[i - 1]);
  gaps.sort((a, b) => a - b);
  return gaps.length ? gaps[gaps.length >> 1] : 0;
}

/** Percentile of a list, which is sorted in place. */
function percentile(values: number[], fraction: number): number {
  values.sort((a, b) => a - b);
  return values[Math.min(values.length - 1, Math.max(0, Math.round(fraction * (values.length - 1))))];
}

/** The rectangle most of the staff runs live in, ignoring the odd stray one. */
function outlineOf(starts: number[], ends: number[], rows: number[]): Rect | null {
  if (starts.length < 8) return null;
  const sorted = [...rows];
  const rect = {
    x0: percentile(starts, 0.1),
    x1: percentile(ends, 0.9),
    y0: percentile(sorted, 0.0),
    y1: percentile([...rows], 1.0) + 1,
  };
  return rect.x1 - rect.x0 > 16 && rect.y1 - rect.y0 > 16 ? rect : null;
}

/** A rectangle in image coordinates; x1/y1 are exclusive. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Cut a rectangle out of a map, keeping its coverage flags if it has any. */
function cropMap<T extends DensityMap>(map: T, rect: Rect): T {
  const width = rect.x1 - rect.x0;
  const height = rect.y1 - rect.y0;
  const data = new Float32Array(width * height);
  const valid = (map as DensityMap & { valid?: Uint8Array }).valid
    ? new Uint8Array(width * height)
    : undefined;

  for (let y = 0; y < height; y++) {
    const from = (y + rect.y0) * map.width + rect.x0;
    const to = y * width;
    data.set(map.data.subarray(from, from + width), to);
    if (valid) valid.set((map as any).valid.subarray(from, from + width), to);
  }
  return (valid ? { data, valid, width, height } : { data, width, height }) as T;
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
  // Inverse of p_ref = S·R·p_mov + t  →  p_mov = R(-θ)·S⁻¹·(p_ref - t),
  // with S = [[scale·aspect, scale·shear], [0, scale]].
  const invX = 1 / (t.scale * (t.aspect ?? 1));
  const invY = 1 / t.scale;
  const lean = t.shear ?? 0;

  for (let y = 0; y < outH; y++) {
    const rise = y - t.ty;
    const dy = rise * invY;
    for (let x = 0; x < outW; x++) {
      const dx = (x - t.tx - lean * rise) * invX;
      const sx = cos * dx + sin * dy;
      const sy = -sin * dx + cos * dy;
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

/**
 * Search the horizontal shift alone, over a wide range and one row at a time.
 *
 * Meant for the staff-free maps — see `suppressStaffLines`. The vertical fit
 * is settled by then and must not be touched: it rests on the staff lines,
 * which this map no longer has. A two-dimensional search of the same reach
 * would also cost the square of the work for a question that is a line.
 */
function searchHorizontally(
  ref: DensityMap,
  mov: WarpedDensity,
  centreX: number,
  dy: number,
  radius: number,
  minOverlapFraction: number
): { dx: number; score: number } {
  const minOverlap = ref.width * ref.height * minOverlapFraction;
  const scores = new Map<number, number>();
  let best = { dx: centreX, score: -1 };

  for (let dx = centreX - radius; dx <= centreX + radius; dx++) {
    const { score, overlap } = correlate(ref, mov, dx, dy);
    if (overlap < minOverlap) continue;
    scores.set(dx, score);
    if (score > best.score) best = { dx, score };
  }

  const left = scores.get(best.dx - 1);
  const right = scores.get(best.dx + 1);
  if (left !== undefined && right !== undefined) {
    best.dx += parabolaPeak(left, best.score, right);
  }
  return best;
}

/**
 * Measure how much the page leans — the sideways offset that grows from the
 * top of the music to the bottom.
 *
 * A sheet that lay a little askew on the glass is sheared, not turned: its
 * staff lines come out horizontal, its bar lines leaning. The rotation
 * already in hand cannot take that up, because turning the page would tilt
 * the staves with it.
 *
 * Reading it off the bar lines themselves looks obvious and does not work:
 * in a score the bar lines break between instrument groups, so the same
 * line measured in sixteen staves is often three different lines, and the
 * slopes scatter by two per cent — ten times what is being looked for. What
 * does work is asking the question the alignment asks anyway, once per
 * horizontal band: where does this strip of the page want to sit sideways?
 * A page that leans answers with a straight line.
 */
function estimateShear(
  ref: DensityMap,
  mov: WarpedDensity,
  tx: number,
  ty: number,
  radius: number,
  minOverlapFraction: number
): { shear: number; bands: number; uncertainty: number } | null {
  const BANDS = 8;
  const bandHeight = Math.floor(ref.height / BANDS);
  if (bandHeight < 16) return null;

  const ys: number[] = [];
  const offsets: number[] = [];

  for (let band = 0; band < BANDS; band++) {
    const rect: Rect = {
      x0: 0,
      x1: ref.width,
      y0: band * bandHeight,
      y1: (band + 1) * bandHeight,
    };
    const bandRef = cropMap(ref, rect);
    const bandMov = cropMap(mov, rect);
    const found = searchHorizontally(
      bandRef, bandMov, Math.round(tx), Math.round(ty), radius, minOverlapFraction
    );
    // A band of empty staves has nothing to say about the horizontal.
    if (found.score < 0.1) continue;
    ys.push(rect.y0 + bandHeight / 2);
    offsets.push(found.dx);
  }

  if (ys.length < 5) return null;

  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  const meanX = offsets.reduce((a, b) => a + b, 0) / offsets.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < ys.length; i++) {
    num += (ys[i] - meanY) * (offsets[i] - meanX);
    den += (ys[i] - meanY) ** 2;
  }
  if (den <= 0) return null;

  const shear = num / den;
  let error = 0;
  for (let i = 0; i < ys.length; i++) {
    error += (offsets[i] - (shear * ys[i] + (meanX - shear * meanY))) ** 2;
  }
  const spread = Math.sqrt(error / Math.max(1, ys.length - 2));
  return { shear, bands: ys.length, uncertainty: spread / Math.sqrt(den) };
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

  // --- read both pages as a list of staves ---------------------------------
  //
  // This is the one measurement that can tell the right staff from the one
  // above it, and it is needed: on a page of mostly empty staves the overlap
  // is *higher* a staff out than it is in the right place. Measured on two
  // prints of the Freischütz score, lying one staff too low scored 47.5 %
  // against 44 % for the truth — the pixels cannot settle this, and anything
  // built on them inherits the error.
  //
  // Counting staves from the top can settle it, because the third staff is
  // the third staff. What comes out is both a scale, measured across every
  // staff on the page instead of from two line thicknesses, and a vertical
  // position the pixel search is then kept near — see `verticalAnchor`.
  const refStaffLines = refStaff ? suppressStaffLines(refPyramid[0], refStaff) : null;
  const movStaffLines = movStaff ? suppressStaffLines(movPyramid[0], movStaff) : null;
  let staffFit: StaffSequenceFit | null = null;
  let verticalAnchor: VerticalAnchor | null = null;
  let scaleAnchor: ScaleAnchor | null = null;
  let staffScaleRange = 0;
  // Kept for the bar lines, which are looked for inside the staves.
  let refCentres: number[] = [];
  let movCentres: number[] = [];

  if (refStaff && movStaff && refStaffLines && movStaffLines) {
    refCentres = staffCentres(refStaffLines.profile, refStaff);
    movCentres = staffCentres(movStaffLines.profile, movStaff);
    const fit = fitStaffSequence(refCentres, movCentres);
    const span = refCentres.length > 1 ? refCentres[refCentres.length - 1] - refCentres[0] : 0;

    // A fit that leaves staves further apart than they are tall did not
    // recognise the layout, and is not worth anchoring to.
    if (fit && refCentres.length >= 4 && span > 0 && fit.residual <= refStaff.staffHeight * 1.5) {
      staffFit = fit;
      scale = fit.scale;
      // How far the refinement may move the page off what the staves say.
      //
      // Half a staff was the first answer, on the grounds that anything more
      // is the wrong staff. It is a bad answer: given that much room the
      // refinement takes it, because the ink gets marginally happier the
      // further the lines slide into the gaps — and the page comes to rest
      // exactly between two staves, which is the worst place it could be.
      //
      // The staves themselves say where the page sits, to within the spread
      // they leave around their own fit. Three times that spread is room to
      // polish, and no room to wander.
      const spacing = medianGap(refCentres);
      verticalAnchor = {
        ty: fit.offset,
        tolerance: Math.min(spacing * 0.45, Math.max(refStaff.staffHeight, 3 * fit.residual)),
      };
      // Measured over the whole page, the scale is good to about the
      // residual spread it over the span — far tighter than the staff
      // heights alone can say, so the search need not open as wide.
      staffScaleRange = Math.max(opts.scaleRefineRange / 2, (3 * fit.residual) / span);
      // The refinement may look inside that range; it may not leave it.
      scaleAnchor = { scale: fit.scale, tolerance: Math.max(0.002, (0.5 * fit.residual) / span) };
    }
  }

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
  let candidates = topTranslations(
    coarseRef, coarseWarped, coarseRadius, opts.minOverlapFraction,
    opts.coarseCandidates, 2
  );
  const coarseScore = candidates.length ? candidates[0].score : 0;
  let appliedScaleRange = 0;

  // Hypotheses that sit a whole staff out are struck off here — the pixels
  // cannot tell them from the right one, the staff sequence can. See the
  // anchor above.
  if (verticalAnchor) {
    const near = candidates.filter(
      candidate =>
        Math.abs(candidate.dy / coarseScaleFactor - verticalAnchor!.ty) <= verticalAnchor!.tolerance
    );
    if (near.length) candidates = near;
  }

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
    ty = holdToAnchor(best.ty, verticalAnchor);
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
    if (staffScaleRange > 0) {
      scaleRange = staffScaleRange;
    } else if (refStaff && movStaff) {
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

      scale = holdScale(bestCombo.scale, scaleAnchor);
      rotation = bestCombo.rotation;
      tx = bestCombo.tx;
      ty = holdToAnchor(bestCombo.ty, verticalAnchor);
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

    scale = holdScale(estimate.scale, scaleAnchor);
    rotation = estimate.rotation;
    tx = estimate.tx;
    ty = holdToAnchor(estimate.ty, verticalAnchor);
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

  // --- measure the horizontal scale on the bar lines -----------------------
  //
  // The staves gave the vertical scale; they cannot give the horizontal one,
  // and the two are not the same number. Bar lines can: they are counted and
  // paired exactly as the staves were — see `fitBarSequence` — and what comes
  // out is a width measured across the whole page rather than guessed from
  // the height.
  //
  // Only the ratio of the two scales is taken from it. Where the page then
  // sits sideways is left to the step below, which answers it in the same
  // coordinates everything else is measured in.
  let aspect = 1;
  let shear = 0;
  let barFit: StaffSequenceFit | null = null;

  if (refStaff && movStaff && refStaffLines && movStaffLines && refCentres.length) {
    const refBars = barLinePositions(
      refPyramid[0], refStaff, refCentres, refSkew, refStaffLines.extent
    );
    const movBars = barLinePositions(
      movPyramid[0], movStaff, movCentres, movSkew, movStaffLines.extent
    );
    // A bar line is a line, not a region: a pixel or so of slack is all the
    // detection needs, and more would let a wrong pairing look convincing.
    const tolerance = Math.max(4, refStaff.staffHeight * 1.2);
    const fit = fitBarSequence(refBars, movBars, scale, tolerance);

    // How precisely the bars pin the width down: the leftover spread, taken
    // over the distance they cover.
    const uncertainty = fit && fit.span > 0 ? fit.residual / fit.span : Infinity;
    const difference = fit ? Math.abs(fit.scale / scale - 1) : 0;

    // Three times its own uncertainty before the difference is believed. A
    // page engraved in even columns offers the detector note stems instead
    // of bar lines, and those are measured too coarsely to say anything
    // about a tenth of a per cent — there, stretching the page on their word
    // would be adding error, not removing it.
    if (fit && fit.pairs >= 5 && fit.residual <= refStaff.staffHeight * 0.5 &&
        difference > 3 * uncertainty) {
      barFit = fit;
      aspect = fit.scale / scale;
      // The bars also say where the page sits sideways, and they say it from
      // counted structure rather than from ink that hardly moves the score.
      // The turn of the page is taken off: the bars were read along each
      // page's own staves, the transform works in the reference's frame.
      tx = fit.offset + fit.scale * Math.sin(rotation) * (movPyramid[0].height / 2);
    }
  }

  // --- settle the horizontal fit where it can actually be decided ----------
  //
  // Everything up to here was judged on ink the staff lines dominate, and
  // they say nothing about the horizontal position — see
  // `suppressStaffLines`. So the sideways question is asked once more, of
  // the ink that can answer it: bar lines, stems and note heads. The
  // vertical fit stays as it is; it was decided by the lines and is right.
  if (refStaffLines && movStaffLines && refStaff) {
    const refClear = refStaffLines;
    const movClear = movStaffLines;
    const warped = warpDensity(
      movClear.density, refPyramid[0].width, refPyramid[0].height,
      { scale, aspect, rotation, tx: 0, ty: 0 }
    );

    // Outside the staves the two scans have nothing in common: one was shot
    // with the facing page in frame, the other with a dark edge down the
    // side. Those edges are upright and heavy, exactly what this search is
    // looking for, and they would drag it off the music.
    const region = refClear.extent;
    const refArea = region ? cropMap(refClear.density, region) : refClear.density;
    const movArea = region ? cropMap(warped, region) : warped;

    // Far enough to cover what the soft horizontal fit can have left behind
    // — which on two prints of one plate is tens of pixels, not a handful —
    // and still far short of the distance to the next bar line. Where the
    // bars have already placed the page, there is nothing left to travel and
    // the search only polishes.
    const radius = barFit
      ? Math.max(4, Math.round(refStaff.staffHeight * 1.5))
      : Math.max(12, Math.round(refStaff.staffHeight * 8));
    const settled = searchHorizontally(
      refArea, movArea, Math.round(tx), Math.round(ty), radius, opts.minOverlapFraction
    );
    if (settled.score > 0) tx = settled.dx;

    // --- take out the lean -------------------------------------------------
    //
    // With the page sitting where it belongs, what is left is asked band by
    // band: a page that leans wants to sit a little further right at the
    // bottom than at the top, and says so in a straight line. Believed only
    // when it is three times its own uncertainty and small enough to be a
    // scan rather than a different engraving.
    const lean = estimateShear(
      refArea, movArea, tx, ty,
      Math.max(4, Math.round(refStaff.staffHeight * 2)), opts.minOverlapFraction
    );
    if (lean && Math.abs(lean.shear) <= 0.015 &&
        Math.abs(lean.shear) > 3 * lean.uncertainty) {
      shear = lean.shear;
      // The lean was measured around the middle of the page; putting it into
      // the transform moves everything above and below, so the sideways
      // position has to be asked once more.
      const straightened = warpDensity(
        movClear.density, refPyramid[0].width, refPyramid[0].height,
        { scale, aspect, shear, rotation, tx: 0, ty: 0 }
      );
      const straightArea = region ? cropMap(straightened, region) : straightened;
      const resettled = searchHorizontally(
        refArea, straightArea, Math.round(tx), Math.round(ty),
        Math.max(4, Math.round(refStaff.staffHeight * 2)), opts.minOverlapFraction
      );
      if (resettled.score > 0) tx = resettled.dx;
    }

    // The score keeps its meaning: it is measured on the whole ink, as
    // every other score in this module is.
    const full = warpDensity(
      movPyramid[0], refPyramid[0].width, refPyramid[0].height,
      { scale, aspect, shear, rotation, tx: 0, ty: 0 }
    );
    score = correlate(refPyramid[0], full, Math.round(tx), Math.round(ty)).score;
  }

  if (score < 0.3) warnings.push('low-confidence');

  return {
    transform: { scale, aspect, shear, rotation, tx, ty },
    score,
    referenceStaff: refStaff,
    movingStaff: movStaff,
    warnings,
    anchored: staffFit !== null,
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
  const invX = 1 / (transform.scale * (transform.aspect ?? 1));
  const invY = 1 / transform.scale;
  const lean = transform.shear ?? 0;

  for (let y = 0; y < outH; y++) {
    const rise = y - transform.ty;
    const dy = rise * invY;
    for (let x = 0; x < outW; x++) {
      const dx = (x - transform.tx - lean * rise) * invX;
      const sx = cos * dx + sin * dy;
      const sy = -sin * dx + cos * dy;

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
