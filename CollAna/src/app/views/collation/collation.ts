import {
  ChangeDetectorRef,
  Component,
  HostListener,
  NgZone,
  ElementRef,
  ViewChild,
  AfterViewInit,
  OnDestroy,
} from '@angular/core';
import { NgbDropdownModule, NgbNavModule } from '@ng-bootstrap/ng-bootstrap';
import {
  buildInkMask,
  estimateAlignment,
  estimateLocalField,
  estimateStaffMetrics,
  resampleImage,
  type CommittedAlignment,
  type SimilarityTransform,
} from './alignment';
import {
  buildControlPoints,
  createWarpField,
  displacementAt,
  invertField,
  polylineLength,
  resamplePolyline,
  type Point2D,
  type WarpField,
} from './warp-field';

export type { Point2D };

/**
 * pdf.js and jsPDF are both large; neither is needed until the user actually
 * opens a PDF source or exports one. Loading them on demand keeps them out of
 * the initial bundle. Each loader caches its promise, so the chunk is fetched
 * at most once per session.
 */
let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null;

function loadPdfjs(): Promise<typeof import('pdfjs-dist')> {
  pdfjsPromise ??= import('pdfjs-dist').then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.mjs',
      import.meta.url
    ).toString();
    return lib;
  });
  return pdfjsPromise;
}

let jsPdfPromise: Promise<typeof import('jspdf')['jsPDF']> | null = null;

function loadJsPdf(): Promise<typeof import('jspdf')['jsPDF']> {
  jsPdfPromise ??= import('jspdf').then((mod) => mod.jsPDF);
  return jsPdfPromise;
}

export interface PerspectiveCorners {
  tl: { x: number; y: number };
  tr: { x: number; y: number };
  br: { x: number; y: number };
  bl: { x: number; y: number };
}

/** One grid point: its original place (src) and its current, dragged place (dst). */
export interface WarpPoint {
  srcX: number; srcY: number;
  dstX: number; dstY: number;
  /**
   * What dragging this node by hand contributed, kept apart from its place.
   * The free control points below move the grid too, and their contribution
   * is recomputed whenever they change — without this, doing so would wipe
   * out every node the user had already dragged.
   */
  manualDX?: number;
  manualDY?: number;
}

/**
 * A control point placed by hand, independent of the raster.
 *
 * Three positions rather than two. `home` is where it was put down and is
 * what "has it been moved" and "reset it" refer to; `src` is the content it
 * picked up, which is only the same thing while no other free point has
 * moved that spot yet.
 */
export interface FreePoint {
  id: string;
  srcX: number; srcY: number;
  homeX: number; homeY: number;
  dstX: number; dstY: number;
}

/** A line the user drew: a chain of control points along the stroke. */
export interface FreeLine {
  id: string;
  points: FreePoint[];
}

/** Which kind of handle a press in the viewport creates. */
export type LocalTransformTool = 'grid' | 'point' | 'line';

export interface LocalTransform {
  /** Closed lasso polygon, in image pixels. */
  lasso: Point2D[];
  /** Tight bounding box of the lasso — the grid is spanned across it. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Lasso box plus feather margin, clipped to the image. Mask and warp loop run over this. */
  region: { x: number; y: number; w: number; h: number };
  rows: number;
  cols: number;
  points: WarpPoint[][];
  /** Single control points placed by hand. */
  freePoints: FreePoint[];
  /** Lines drawn by hand, each a chain of control points. */
  freeLines: FreeLine[];
  /** Width of the soft falloff towards the lasso edge, in image pixels. */
  feather: number;
  /** Cached mask values (0..1) for `region`; depends only on lasso and feather. */
  mask?: Float32Array;
  /** Cached interpolation of the free control points; dropped when they change. */
  freeField?: WarpField;
}

/**
 * A committed warp together with the canvas size its coordinates refer to.
 * Re-applied after every re-render.
 */
export interface CommittedLocalTransform {
  transform: LocalTransform;
  canvasWidth: number;
  canvasHeight: number;
}

export interface CanvasItem {
  id: string;
  type: 'image' | 'pdf';
  fileName: string;
  src?: string;
  pdfDoc?: any;
  currentPage: number;
  totalPages: number;
  canvasId: string;
  posX: number;
  posY: number;
  width?: number;
  zIndex?: number;
  whiteThreshold: number;
  originalImageData?: ImageData;
  tintColor: string;
  tintStrength: number;
  pixelOpacity: number;
  effectsApplied: boolean;
  effectsSupported: boolean;
  previewWidth?: number;
  previewHeight?: number;
  previewDataUrl?: string;
  zoom?: number;
  height?: number;
  panX?: number;
  panY?: number;
  isActive?: boolean;
  effectMode?: 'classic' | 'scanRobust';
  perspectiveCorners?: PerspectiveCorners;
  perspectiveMode?: boolean;
  wrapperWidth?: number;
  /** Width was set by hand at the resize handle — stop tracking the available space. */
  userResized?: boolean;
  /**
   * The width the user dragged this source to, if they did.
   *
   * Set by hand only. What a source was last *rendered* at is no use here:
   * opening the side panel renders it smaller, and a width taken from that
   * render would make the smaller size the new wish — which is exactly how
   * the page used to stay small after the panel was closed again.
   */
  preferredWidth?: number;
  committedPerspectiveCorners?: PerspectiveCorners;
  committedPerspectiveByPage?: Map<number, PerspectiveCorners>;
  positionByPage?: Map<number, {posX: number, posY: number}>;
  localTransformMode?: boolean;
  localTransform?: LocalTransform;
  /** Undistorted state from when the mode was entered — basis for preview and cancel. */
  _localTransformSrc?: ImageData;
  /** Warps committed on an image, in the order they were applied. */
  committedLocalTransforms?: CommittedLocalTransform[];
  /** Same per PDF page — a page keeps its warps while paging back and forth. */
  committedLocalTransformsByPage?: Map<number, CommittedLocalTransform[]>;
  /** Automatic alignment onto the reference, applied before the warps. */
  committedAlignment?: CommittedAlignment;
  committedAlignmentByPage?: Map<number, CommittedAlignment>;
  /** Pixel width of the imported file — the alignment may measure up to it. */
  sourceWidth?: number;
}

/**
 * A source read for measuring, with how much larger it is than the canvas it
 * is displayed on — see `readAlignmentSourceForMeasuring`.
 */
interface AlignmentSource {
  image: ImageData;
  factor: number;
  /** The file could not be read again; this is the canvas, effects and all. */
  fellBack?: boolean;
}

/** What the automatic alignment did to one source, for the panel to show. */
export interface AlignmentReport {
  itemId: string;
  fileName: string;
  /** Which of the two steps wrote this line — they report different numbers. */
  kind: 'global' | 'local';
  applied: boolean;
  /** Applied, but the agreement was thin enough to deserve a second look. */
  uncertain?: boolean;
  /**
   * What was measured, kept whether or not it was applied: a measurement the
   * tool does not trust is still the only one there is, and re-measuring it
   * costs seconds.
   */
  transform?: SimilarityTransform;
  /** Ink overlap after alignment, 0..1. */
  score: number;
  scalePercent: number;
  /**
   * How much the width had to be corrected beyond the overall scale, in per
   * cent — measured on the bar lines. Zero when the bars could not say.
   */
  widthPercent?: number;
  /**
   * Sideways lean taken out, in per cent — a page that lay askew on the
   * glass, not one that was turned. Zero when there was none.
   */
  leanPercent?: number;
  /**
   * Pixel width the two sources were measured at.
   *
   * Worth showing, because it decides whether the result can be right at
   * all: at the width a page is displayed at, a staff is four pixels tall
   * and the alignment settles a whole staff out — see
   * ALIGN_TARGET_STAFF_PX. If this reads about the same as the canvas, the
   * enlargement did not happen and the number beside it cannot be trusted.
   */
  measuredWidth?: number;
  /** The same for the reference — the two have to match to be comparable. */
  measuredReferenceWidth?: number;
  /** Grid points the paper-drift step could measure, and how many there are. */
  measuredNodes?: number;
  totalNodes?: number;
  rotationDeg: number;
  shiftX: number;
  shiftY: number;
  note: string;
}

type ViewportPanState = {
  item: CanvasItem;
  viewport: HTMLElement;
  startX: number;
  startY: number;
  startPanX: number;
  startPanY: number;
};

const ALLOWED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'pdf']);
const MIN_WIDTH = 200;

/**
 * Collation workspace: stacks scanned prints of the same piece of music on top
 * of each other so differences between editions become visible.
 *
 * Each import becomes a `CanvasItem` drawn onto its own `<canvas>`. Items are
 * painted in `items` order — the last one ends up on top — and can be moved,
 * scaled, tinted and made partly transparent, so lower layers show through.
 *
 * Three groups of operations work on the pixels and build on each other:
 *   - Effects (threshold / tint / opacity), recomputed from `originalImageData`
 *   - Perspective transform, a CSS homography over the whole item
 *   - Local transformation, a lasso-bounded warp baked into the canvas
 *
 * Change detection is explicit (`cdr.detectChanges()`): the app runs zoneless,
 * so nothing refreshes by itself after a DOM event or an async callback.
 */
@Component({
  selector: 'app-collation',
  standalone: true,
  imports: [NgbDropdownModule, NgbNavModule],
  templateUrl: './collation.html',
  styleUrl: './collation.css',
})
export class Collation implements AfterViewInit, OnDestroy {

  @ViewChild('captureEl') captureEl!: ElementRef<HTMLDivElement>;
  @ViewChild('workspaceEl') workspaceEl!: ElementRef<HTMLDivElement>;
  @ViewChild('scrollWrapper') scrollWrapper!: ElementRef<HTMLDivElement>;

  readonly MIN_ZOOM = 0.25;
  readonly MAX_ZOOM = 4;
  readonly ZOOM_BUTTON_STEP = 0.01;
  readonly ZOOM_WHEEL_STEP = 0.02;
  readonly ZOOM_SPIN_STEP = 0.01;
  readonly ZOOM_SLIDER_STEP = 1;
  readonly PURE_WHITE_THRESHOLD = 245;
  readonly SATURATION_BOOST = 1.25;
  readonly GAMMA_EXPONENT = 0.75;
  readonly CONTRAST_LIFT = 0.15;
  readonly SHARPEN_KERNEL = [
    0, -1,  0,
    -1,  5, -1,
    0, -1,  0,
  ];

  readonly SCAN_ROBUST_SHARPEN_KERNEL = [
    0,   -1.5,  0,
    -1.5,  7,  -1.5,
    0,   -1.5,  0,
  ];

  viewportPanState: ViewportPanState | null = null;

  isLoading = false;
  items: CanvasItem[] = [];
  activeItemId: string | null = null;
  private itemCounter = 0;
  private resizeObserver?: ResizeObserver;

  private draggingItem: CanvasItem | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;

  private resizingItem: CanvasItem | null = null;
  private resizeStartX = 0;
  private resizeStartW = 0;

  private layerDraggingItem: CanvasItem | null = null;
  private layerDragStartX = 0;
  private layerDragStartY = 0;
  private layerItemStartPosX = 0;
  private layerItemStartPosY = 0;

  perspHandleDrag: {
    item: CanvasItem;
    corner: keyof PerspectiveCorners;
    viewport: HTMLElement;
  } | null = null;

  /** Active while the user is outlining the area (step 1). */
  lassoDraw: {
    item: CanvasItem;
    viewport: HTMLElement;
    points: Point2D[];
  } | null = null;

  /** Active while a grid point is being dragged (step 2). */
  warpHandleDrag: {
    item: CanvasItem;
    row: number;
    col: number;
    startMouseX: number;
    startMouseY: number;
    startDstX: number;
    startDstY: number;
  } | null = null;

  /** Active while a hand-placed control point is being dragged. */
  freeHandleDrag: {
    item: CanvasItem;
    point: FreePoint;
    startMouseX: number;
    startMouseY: number;
    startDstX: number;
    startDstY: number;
  } | null = null;

  /** Active while a line is being drawn with the line tool. */
  freeLineDraw: {
    item: CanvasItem;
    viewport: HTMLElement;
    points: Point2D[];
  } | null = null;

  /**
   * A press with the point tool: whether it becomes a control point or a pan
   * of the view is only decided on release, by how far the mouse travelled.
   * The image position is taken at press time — by release the view may have
   * shifted by the few pixels that still count as a click.
   */
  private freePointPress: {
    item: CanvasItem;
    point: Point2D;
    clientX: number;
    clientY: number;
  } | null = null;

  readonly LAYER_SCALE = 8;

  layerStageWidth = 480;
  layerStageHeight = 320;
  stackDragItem: CanvasItem | null = null;
  stackDropPreviewId: string | null = null;
  stackDropBefore = true;
  private layerStageUpdateScheduled = false;
  isUtilityPanelCollapsed = true;
  syncPagesEnabled = false;

  private readonly TINT_COLORS = [
    '#000000',
    '#e63946',
    '#5d73e5',
    '#457b9d',
    '#e9c46a',
    '#2a9d8f',
  ];

  private readonly MAX_CANVAS_PIXELS = 16_000_000;
  private readonly MAX_CANVAS_DIM = 8192;
  private readonly CANVAS_SIDE_PADDING = 32;
  private readonly VIEWPORT_MARGIN = 80;

  // ----- Local transformation -----
  /** Selectable grid densities (n×n). */
  readonly LT_DENSITIES = [3, 4, 5, 6];
  private readonly LT_DEFAULT_DENSITY = 4;
  /** Smaller outlines are discarded (guards against stray clicks). */
  private readonly LT_MIN_LASSO_PX = 12;
  /** Minimum distance between two lasso vertices, in image pixels. */
  private readonly LT_LASSO_MIN_STEP = 2.5;
  /** Above this area size the drag preview renders at a coarser step. */
  private readonly LT_FAST_PREVIEW_PIXELS = 1_400_000;
  private localTransformPreviewScheduled = false;

  /** Which tool a press in the viewport acts with, once the grid is up. */
  ltTool: LocalTransformTool = 'grid';
  /** Spacing of the control points a drawn line is reduced to, in image pixels. */
  private readonly LT_LINE_SPACING = 45;
  private readonly LT_LINE_MIN_POINTS = 3;
  private readonly LT_LINE_MAX_POINTS = 14;
  /** Below this travel a press counts as a click, not as a drag. */
  private readonly LT_CLICK_SLOP_PX = 3;
  private ltHandleSeq = 0;

  private readonly EFFECTS_DEBOUNCE_MS = 80;
  private readonly effectsDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly REFIT_DEBOUNCE_MS = 200;
  private refitTimer?: ReturnType<typeof setTimeout>;

  constructor(private cdr: ChangeDetectorRef, private ngZone: NgZone) {}

  private setActiveItem(item: CanvasItem | null): void {
    this.activeItemId = item?.id ?? null;
    this.items.forEach(current => {
      current.isActive = current.id === this.activeItemId;
    });
  }

  private syncActiveFlags(): void {
    this.items.forEach(current => {
      current.isActive = current.id === this.activeItemId;
    });
  }

  ngAfterViewInit(): void {
    this.resizeObserver = new ResizeObserver(() => {
      this.ngZone.run(() => {
        this.updateLayerStageSize();
        this.scheduleRefit();
        this.cdr.detectChanges();
      });
    });
    this.resizeObserver.observe(this.captureEl.nativeElement);
    this.scheduleLayerStageUpdate();
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.refitTimer) clearTimeout(this.refitTimer);
    this.effectsDebounceTimers.forEach(timer => clearTimeout(timer));
    this.effectsDebounceTimers.clear();
    this.items.forEach(item => {
      if (item.src?.startsWith('blob:')) URL.revokeObjectURL(item.src);
    });
  }

  /**
   * Width an item may occupy: limited both by the scroll container and by the
   * window, so a wide item never forces the whole workspace to scroll.
   */
  private getAvailableCanvasWidth(): number {
    const wrapperWidth =
      this.scrollWrapper?.nativeElement?.clientWidth ??
      this.captureEl?.nativeElement?.clientWidth ??
      window.innerWidth;

    const wrapperLimit = Math.max(MIN_WIDTH, Math.floor(wrapperWidth - this.CANVAS_SIDE_PADDING));
    const viewportLimit = Math.max(MIN_WIDTH, Math.floor(window.innerWidth - this.VIEWPORT_MARGIN));

    return Math.max(MIN_WIDTH, Math.min(wrapperLimit, viewportLimit));
  }

  /**
   * Scale nw×nh to `targetW` while keeping the aspect ratio, then shrink
   * further until it fits the browser's canvas limits (max edge length and
   * total pixel count). Oversized canvases silently fail to render.
   */
  private fitImageSize(nw: number, nh: number, targetW: number): { w: number; h: number } {
    let w = Math.max(1, Math.floor(targetW));
    let h = Math.max(1, Math.round(nh * (w / nw)));

    if (w > this.MAX_CANVAS_DIM) {
      const f = this.MAX_CANVAS_DIM / w;
      w = Math.max(1, Math.floor(w * f));
      h = Math.max(1, Math.floor(h * f));
    }
    if (h > this.MAX_CANVAS_DIM) {
      const f = this.MAX_CANVAS_DIM / h;
      w = Math.max(1, Math.floor(w * f));
      h = Math.max(1, Math.floor(h * f));
    }

    const pixels = w * h;
    if (pixels > this.MAX_CANVAS_PIXELS) {
      const f = Math.sqrt(this.MAX_CANVAS_PIXELS / pixels);
      w = Math.max(1, Math.floor(w * f));
      h = Math.max(1, Math.floor(h * f));
    }

    return { w, h };
  }

  /** Whether getImageData() on this size is still affordable — effects need it. */
  private canReadImageData(w: number, h: number): boolean {
    return w > 0 && h > 0 && w * h <= this.MAX_CANVAS_PIXELS;
  }

  /**
   * Pick a default effect mode from how even the paper is: a scan with a
   * strong brightness gradient needs the background-estimating 'scanRobust'
   * path, a clean one is served well enough by the cheaper 'classic' path.
   */
  private detectRecommendedEffectMode(imageData: ImageData): 'classic' | 'scanRobust' {
    const data = imageData.data;
    const total = data.length / 4;
    if (total === 0) return 'classic';

    let bright = 0;
    let dark = 0;
    let lowSaturation = 0;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = max === 0 ? 0 : (max - min) / max;

      if (lum >= 225) bright++;
      if (lum <= 95) dark++;
      if (sat < 0.18) lowSaturation++;
    }

    const brightRatio = bright / total;
    const darkRatio = dark / total;
    const lowSatRatio = lowSaturation / total;

    const looksLikeOldScan =
      brightRatio > 0.45 &&
      darkRatio > 0.04 &&
      lowSatRatio > 0.55;

    return looksLikeOldScan ? 'scanRobust' : 'classic';
  }

  /** Otsu's method: the luminance that best separates ink from paper. */
  private computeOtsuThreshold(imageData: ImageData): number {
    const data = imageData.data;
    const n = data.length / 4;
    const hist = new Float64Array(256);

    for (let i = 0; i < data.length; i += 4) {
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      hist[lum]++;
    }

    for (let i = 0; i < 256; i++) hist[i] /= n;

    let sumTotal = 0;
    for (let i = 0; i < 256; i++) sumTotal += i * hist[i];

    let w0 = 0, sum0 = 0, maxVar = 0, otsuLum = 128;
    for (let t = 0; t < 256; t++) {
      w0 += hist[t];
      if (w0 <= 0 || w0 >= 1) continue;
      sum0 += t * hist[t];
      const mean0 = sum0 / w0;
      const mean1 = (sumTotal - sum0) / (1 - w0);
      const betweenVar = w0 * (1 - w0) * (mean0 - mean1) * (mean0 - mean1);
      if (betweenVar > maxVar) {
        maxVar = betweenVar;
        otsuLum = t;
      }
    }

    // otsuLum separates ink (below) from paper (above)
    // whiteThreshold = 255 - otsuLum, clamped to valid slider range
    return Math.min(85, Math.max(15, 255 - otsuLum - 10));
  }

  /** Flatten the canvas to grayscale in place — the basis for tinting. */
  private toGrayscale(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      data[i] = data[i + 1] = data[i + 2] = lum;
    }
    ctx.putImageData(imageData, 0, 0);
  }

  /**
   * Rebuild the visible canvas from `originalImageData`: make the paper
   * transparent, tint what remains and apply the opacity. Always recomputed
   * from the untouched base so the sliders stay reversible.
   */
  applyEffects(item: CanvasItem): void {
    if (item.effectsSupported === false) {
      console.warn('Effekte für dieses Element sind deaktiviert (zu große Dimensionen).');
      return;
    }

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    if (!item.originalImageData) {
      if (!this.canReadImageData(canvas.width, canvas.height)) {
        item.effectsSupported = false;
        console.warn('Effekte deaktiviert, Canvas überschreitet Limits:', canvas.width, canvas.height);
        return;
      }
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    }

    const src = item.originalImageData;
    if (!src) return;

    const w = src.width;
    const h = src.height;

    // Threshold=0: show original image unchanged
    if (item.whiteThreshold === 0) {
      ctx.clearRect(0, 0, w, h);
      ctx.putImageData(new ImageData(new Uint8ClampedArray(src.data), w, h), 0, 0);
      this.refreshLayerPreview(item);
      return;
    }

    const working = new ImageData(new Uint8ClampedArray(src.data), w, h);
    const data = working.data;

    const tr = parseInt(item.tintColor.slice(1, 3), 16);
    const tg = parseInt(item.tintColor.slice(3, 5), 16);
    const tb = parseInt(item.tintColor.slice(5, 7), 16);

    const cutoff = 255 - item.whiteThreshold;
    const maxAlpha = item.pixelOpacity;

    // Grayscale: transparent pixels count as white for background estimation
    const gray = new Float32Array(w * h);
    for (let i = 0; i < data.length; i += 4) {
      gray[i >> 2] = src.data[i + 3] === 0
        ? 255
        : 0.299 * src.data[i] + 0.587 * src.data[i + 1] + 0.114 * src.data[i + 2];
    }

    const bgRadius = Math.min(100, Math.max(30, Math.round(Math.min(w, h) * 0.04)));

    // Two-pass background estimation:
    // Pass 1 – rough estimate (box blur of raw gray)
    const roughBg = this.applyBoxBlurGray(gray, w, h, bgRadius);
    // Pass 2 – clip dark pixels to 90 % of the rough estimate before re-blurring.
    //   Ink pixels (gray << roughBg) are replaced by a near-paper value, so they
    //   no longer pull the background down in dense notation areas.
    const clipped = new Float32Array(gray.length);
    for (let j = 0; j < gray.length; j++) {
      clipped[j] = Math.max(gray[j], roughBg[j] * 0.9);
    }
    const background = this.applyBoxBlurGray(clipped, w, h, bgRadius);

    // Three-zone alpha on normalized luminance (normLum = gray / background * 255):
    //
    //   Zone 1 – ink:        normLum ≤ inkZone            → alpha = maxAlpha (full opacity)
    //   Zone 2 – transition: inkZone < normLum < cutoff   → smoothstep S-curve → 0
    //   Zone 3 – paper:      normLum ≥ cutoff             → alpha = 0
    //
    // S-curve t²(3−2t) has zero derivative at both zone boundaries so there are no
    // visible hard edges.  Dark ink always reaches maxAlpha regardless of cutoff.
    const inkZone  = cutoff * 0.35;
    const fadeSpan = cutoff - inkZone;

    for (let i = 0; i < data.length; i += 4) {
      if (src.data[i + 3] === 0) {
        data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 0;
        continue;
      }

      const normLum = gray[i >> 2] / Math.max(background[i >> 2], 1) * 255;

      if (normLum >= cutoff) { data[i + 3] = 0; continue; }

      let alpha: number;
      if (normLum <= inkZone) {
        alpha = maxAlpha;
      } else {
        const t = (cutoff - normLum) / fadeSpan;   // 1 at inkZone, 0 at cutoff
        alpha = Math.round(t * t * (3 - 2 * t) * maxAlpha);
      }

      if (alpha === 0) { data[i + 3] = 0; continue; }

      data[i]     = tr;
      data[i + 1] = tg;
      data[i + 2] = tb;
      data[i + 3] = alpha;
    }

    ctx.clearRect(0, 0, w, h);
    ctx.putImageData(working, 0, 0);
    this.refreshLayerPreview(item);
  }

  onThresholdChange(item: CanvasItem, value: string): void {
    item.whiteThreshold = Number(value);
    item.effectsApplied = true;
    this.scheduleEffectsAndRefresh(item);
  }

  onTintColorChange(item: CanvasItem, color: string): void {
    item.tintColor = color;
    item.effectsApplied = true;
    this.scheduleEffectsAndRefresh(item);
  }

  onTintStrengthChange(item: CanvasItem, value: string): void {
    item.tintStrength = Number(value);
    item.effectsApplied = true;
    this.scheduleEffectsAndRefresh(item);
  }

  onPixelOpacityChange(item: CanvasItem, value: string): void {
    item.pixelOpacity = Number(value);
    item.effectsApplied = true;
    this.scheduleEffectsAndRefresh(item);
  }

  setEffectMode(item: CanvasItem, mode: string): void {
    const normalized: 'classic' | 'scanRobust' = mode === 'classic' ? 'classic' : 'scanRobust';
    item.effectMode = normalized;
    item.effectsApplied = true;
    this.scheduleEffectsAndRefresh(item, true);
  }

  /** Debounce the effect pipeline — sliders fire far faster than it can run. */
  private scheduleEffectsAndRefresh(item: CanvasItem, immediate = false): void {
    const existing = this.effectsDebounceTimers.get(item.id);
    if (existing) {
      clearTimeout(existing);
      this.effectsDebounceTimers.delete(item.id);
    }

    if (immediate) {
      void this.applyEffectsAndRefresh(item);
      return;
    }

    const timer = setTimeout(() => {
      this.effectsDebounceTimers.delete(item.id);
      void this.applyEffectsAndRefresh(item);
    }, this.EFFECTS_DEBOUNCE_MS);

    this.effectsDebounceTimers.set(item.id, timer);
  }

  private async applyEffectsAndRefresh(item: CanvasItem): Promise<void> {
    if (item.effectsSupported === false) {
      console.warn('Effekte sind für dieses Element nicht verfügbar.');
      return;
    }

    if (!item.originalImageData && item.type === 'pdf') {
      await this.renderPDFPage(item, false);
    }

    this.applyEffects(item);
  }

  /** Back to the untouched image: no threshold, no tint, full opacity. */
  resetTransparency(item: CanvasItem): void {
    item.whiteThreshold = 0;
    item.tintStrength = 0;
    item.pixelOpacity = 255;
    item.effectsApplied = false;
    if (!item.originalImageData || item.effectsSupported === false) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.putImageData(new ImageData(
      new Uint8ClampedArray(item.originalImageData.data),
      item.originalImageData.width,
      item.originalImageData.height
    ), 0, 0);
    this.refreshLayerPreview(item);
    this.cdr.detectChanges();
  }

  onDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    this.setActiveItem(item);
    this.beginItemDrag(event, item);
  }

  /**
   * Entry point for every drag inside an item. What a drag means depends on
   * the active mode: draw the lasso, or pan the content within the viewport.
   */
  onViewportMouseDown(event: MouseEvent, item: CanvasItem): void {
    if (event.button !== 0) return;
    if (item.perspectiveMode) return;
    const viewport = event.currentTarget as HTMLElement;
    if (!viewport) return;

    // While the area has not been outlined yet, dragging draws the lasso.
    // Once the grid is up, what a drag means depends on the chosen tool:
    // with the grid tool it pans the view, as it always did.
    if (item.localTransformMode && !item.localTransform) {
      this.beginLassoDraw(event, item, viewport);
      return;
    }

    if (item.localTransformMode && item.localTransform) {
      if (this.ltTool === 'line') {
        this.beginFreeLineDraw(event, item, viewport);
        return;
      }
      // The point tool still has to allow panning, so the press is left open
      // and resolved on release — see onMouseUp.
      if (this.ltTool === 'point') {
        this.freePointPress = {
          item,
          point: this.clampToImage(
            item,
            this.viewportPointToImage(item, viewport, event.clientX, event.clientY)
          ),
          clientX: event.clientX,
          clientY: event.clientY,
        };
      }
    }

    event.preventDefault();
    event.stopPropagation();
    this.setActiveItem(item);

    this.viewportPanState = {
      item,
      viewport,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: item.panX ?? 0,
      startPanY: item.panY ?? 0,
    };
  }

  onContentDragStart(event: MouseEvent, item: CanvasItem): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const viewport = this.getViewportEl(item);
    this.viewportPanState = {
      item,
      viewport: viewport ?? (event.currentTarget as HTMLElement),
      startX: event.clientX,
      startY: event.clientY,
      startPanX: item.panX ?? 0,
      startPanY: item.panY ?? 0,
    };
  }

  onLayerDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.setActiveItem(item);
    this.layerDraggingItem = item;
    this.layerDragStartX = event.clientX;
    this.layerDragStartY = event.clientY;
    this.layerItemStartPosX = item.posX;
    this.layerItemStartPosY = item.posY;
    this.bringToFront(item);
  }

  /** Move the item to the end of `items` — that is what paints it on top. */
  bringToFront(item: CanvasItem): void {
    this.setActiveItem(item);
    const idx = this.items.indexOf(item);
    if (idx !== -1 && idx !== this.items.length - 1) {
      this.items.splice(idx, 1);
      this.items.push(item);
      this.syncActiveFlags();
      this.cdr.detectChanges();
      this.scheduleLayerStageUpdate();
    }
  }

  @HostListener('document:mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    if (this.lassoDraw) {
      this.appendLassoPoint(event);
      return;
    }
    if (this.freeLineDraw) {
      this.appendFreeLinePoint(event);
      return;
    }
    if (this.freeHandleDrag) {
      event.preventDefault();
      const { item, point, startMouseX, startMouseY, startDstX, startDstY } = this.freeHandleDrag;
      const zoom = this.getZoomScale(item);
      point.dstX = startDstX + (event.clientX - startMouseX) / zoom;
      point.dstY = startDstY + (event.clientY - startMouseY) / zoom;
      this.applyFreeControlPoints(item);
      this.scheduleLocalTransformPreview(item, true);
      return;
    }
    if (this.warpHandleDrag) {
      event.preventDefault();
      const { item, row, col, startMouseX, startMouseY, startDstX, startDstY } = this.warpHandleDrag;
      const transform = item.localTransform;
      if (transform) {
        const zoom = this.getZoomScale(item);
        const point = transform.points[row][col];
        point.dstX = startDstX + (event.clientX - startMouseX) / zoom;
        point.dstY = startDstY + (event.clientY - startMouseY) / zoom;
        this.recordManualOffset(transform, point);
        this.scheduleLocalTransformPreview(item, true);
      }
      return;
    }
    if (this.perspHandleDrag) {
      event.preventDefault();
      const { item, corner, viewport } = this.perspHandleDrag;
      if (item.perspectiveCorners) {
        const rect = viewport.getBoundingClientRect();
        const zoom = this.getZoomScale(item);
        const panX = item.panX ?? 0;
        const panY = item.panY ?? 0;
        item.perspectiveCorners[corner] = {
          x: (event.clientX - rect.left - panX) / zoom,
          y: (event.clientY - rect.top  - panY) / zoom,
        };
        this.cdr.detectChanges();
      }
      return;
    }
    if (this.viewportPanState) {
      event.preventDefault();
      const { viewport, item, startX, startY, startPanX, startPanY } = this.viewportPanState;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      this.setItemPan(item, startPanX + dx, startPanY + dy, viewport);
      return;
    }
    if (this.layerDraggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = (event.clientX - this.layerDragStartX) * this.LAYER_SCALE;
        const dy = (event.clientY - this.layerDragStartY) * this.LAYER_SCALE;
        this.layerDraggingItem!.posX = Math.max(0, this.layerItemStartPosX + dx);
        this.layerDraggingItem!.posY = Math.max(0, this.layerItemStartPosY + dy);
        this.applyPosition(this.layerDraggingItem!);
      });
      return;
    }
    if (this.draggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const capture = this.captureEl.nativeElement;
        const rect = capture.getBoundingClientRect();
        const x = event.clientX - rect.left - this.dragOffsetX + capture.scrollLeft;
        const y = event.clientY - rect.top  - this.dragOffsetY + capture.scrollTop;
        this.draggingItem!.posX = Math.max(0, x);
        this.draggingItem!.posY = Math.max(0, y);
        this.applyPosition(this.draggingItem!);
      });
      return;
    }
    if (this.resizingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = event.clientX - this.resizeStartX;
        const maxWidth = this.getAvailableCanvasWidth();
        const next = Math.max(MIN_WIDTH, Math.min(maxWidth, this.resizeStartW + dx));
        if (next !== this.resizingItem!.wrapperWidth) {
          this.resizingItem!.userResized = true;
          // What the user asked for, so the panel can give it back after
          // taking the space away — see `fitWithoutRerender`.
          this.resizingItem!.preferredWidth = next;
        }
        this.resizingItem!.wrapperWidth = next;
        this.applyWidth(this.resizingItem!);
      });
    }
  }

  @HostListener('document:mouseup', ['$event'])
  onMouseUp(event?: MouseEvent): void {
    if (this.lassoDraw) {
      this.finishLassoDraw();
    }
    if (this.freeLineDraw) {
      this.finishFreeLineDraw();
    }
    if (this.freePointPress) {
      const press = this.freePointPress;
      this.freePointPress = null;
      const travelled = event
        ? Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY)
        : Infinity;
      if (travelled <= this.LT_CLICK_SLOP_PX) {
        this.addFreePoint(press.item, press.point);
      }
    }
    if (this.freeHandleDrag) {
      const item = this.freeHandleDrag.item;
      this.freeHandleDrag = null;
      this.renderLocalTransform(item, false);
      this.cdr.detectChanges();
    }
    if (this.warpHandleDrag) {
      const item = this.warpHandleDrag.item;
      this.warpHandleDrag = null;
      // After releasing, always redraw at full resolution
      this.renderLocalTransform(item, false);
      this.cdr.detectChanges();
    }
    if (this.perspHandleDrag) {
      this.perspHandleDrag = null;
      this.cdr.detectChanges();
    }
    if (this.viewportPanState) {
      this.viewportPanState = null;
    }
    let updated = false;
    if (this.layerDraggingItem) {
      this.cdr.detectChanges();
      this.layerDraggingItem = null;
      updated = true;
    }
    if (this.draggingItem) {
      this.cdr.detectChanges();
      this.draggingItem = null;
      updated = true;
    }
    if (this.resizingItem) {
      const item = this.resizingItem;
      const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
      const displayW = item.wrapperWidth ?? item.width ?? 0;
      if (canvas && canvas.width > 0 && displayW > 0) {
        item.zoom = Math.max(this.MIN_ZOOM, Math.min(this.MAX_ZOOM, displayW / canvas.width));
        item.panX = 0;
        item.panY = 0;
        this.cdr.detectChanges();
      }
      this.resizingItem = null;
      updated = true;
    }
    if (updated) {
      this.scheduleLayerStageUpdate();
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    // Discard an in-progress stroke first, otherwise leave the whole mode
    if (this.lassoDraw) {
      this.lassoDraw = null;
      this.cdr.detectChanges();
      return;
    }
    if (this.freeLineDraw) {
      this.freeLineDraw = null;
      this.cdr.detectChanges();
      return;
    }
    const item = this.items.find(i => i.localTransformMode);
    if (item) this.cancelLocalTransform(item);
  }

  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizingItem = item;
    this.resizeStartX = event.clientX;
    this.resizeStartW = item.wrapperWidth ?? item.width ?? 600;
  }

  /** Write position straight to the DOM — dragging must not wait for change detection. */
  private applyPosition(item: CanvasItem): void {
    const el = document.getElementById('wrapper-' + item.id);
    if (el) {
      el.style.left = item.posX + 'px';
      el.style.top  = item.posY + 'px';
    }
  }

  /** Same as applyPosition, for the width while the resize handle is dragged. */
  private applyWidth(item: CanvasItem): void {
    const el = document.getElementById('wrapper-' + item.id);
    if (el) el.style.width = (item.wrapperWidth ?? item.width) + 'px';
  }

  private beginItemDrag(event: MouseEvent, item: CanvasItem): void {
    this.draggingItem = item;
    this.bringToFront(item);
    const capture = this.captureEl.nativeElement;
    const rect = capture.getBoundingClientRect();
    this.dragOffsetX = event.clientX - rect.left - item.posX + capture.scrollLeft;
    this.dragOffsetY = event.clientY - rect.top  - item.posY + capture.scrollTop;
  }

  private async rerenderPDFToFit(item: CanvasItem): Promise<void> {
    await this.renderPDFPage(item);
  }

  /**
   * Match item widths to the available space — after the side panel is
   * collapsed or expanded, or when the container width changes. Items are
   * re-rendered at the new resolution so they stay sharp instead of merely
   * being scaled up.
   *
   * Hand-picked widths are kept; they are only capped when the space is no
   * longer sufficient.
   */
  private async refitItemsToAvailableWidth(): Promise<void> {
    if (!this.items.length) return;
    // Never render into an ongoing interaction: the handle is being dragged,
    // and a re-render would invalidate the snapshot the edit modes rely on.
    if (this.resizingItem || this.draggingItem) return;
    if (this.items.some(i => i.localTransformMode || i.perspectiveMode)) return;

    const available = this.getAvailableCanvasWidth();
    if (available <= 0) return;

    let changed = false;

    // An applied alignment used to stop the re-render: re-drawing one source
    // on its own would indeed break the grid the two share. But this runs
    // over every source at once, and a committed alignment is laid on again
    // after each re-render, scaled to whatever size the canvas now has — so
    // both pages land in the same grid again, at the new size. Stretching
    // them by zoom instead is what left the page small and soft after the
    // side panel had been open once.
    for (const item of this.items) {
      // A hand-picked width is the user's decision and stays; it only gets
      // trimmed when the space no longer holds it, and given back when it
      // does. No re-render — that would resample the image down for good.
      if (item.userResized) {
        changed = this.fitWithoutRerender(item, available) || changed;
        continue;
      }

      const target = Math.max(MIN_WIDTH, available);
      // Below one pixel of difference a re-render is not worth it — and it
      // keeps the ResizeObserver from retriggering itself over and over.
      if (item.width && Math.abs(item.width - target) < 1) continue;

      item.width = target;
      changed = true;

      if (item.type === 'pdf') {
        await this.renderPDFPage(item);
        this.syncWrapperToCanvasWidth(item);
      } else {
        // Sets wrapperWidth itself once the image has been redrawn
        this.rerenderImageToFit(item);
      }
    }

    if (changed) {
      this.cdr.detectChanges();
      this.scheduleLayerStageUpdate();
    }
  }

  /**
   * Fit the display width to the space available without touching the canvas
   * — and in both directions.
   *
   * Only shrinking was the old behaviour, and it left the page small for
   * good: open the side panel once and the space it took never came back.
   * Growing is bounded by what the source would like to be shown at, so a
   * width the user dragged to is restored but not exceeded, and a rendered
   * page is never blown up past its own pixels into blur.
   */
  private fitWithoutRerender(item: CanvasItem, available: number): boolean {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const base = canvas?.width || item.width;
    if (!base) return false;

    // A hand-picked width is a wish; otherwise the source may have all the
    // room there is, up to what the file actually holds. A PDF holds as much
    // as you ask of it.
    const wanted = item.preferredWidth
      ?? (item.type === 'pdf' ? Infinity : (item.sourceWidth ?? base));
    const target = Math.max(MIN_WIDTH, Math.min(available, wanted));
    // The zoom has limits; the frame must not promise what the zoom cannot
    // deliver, or the page ends partway across a frame of empty white.
    const zoom = Math.max(this.MIN_ZOOM, Math.min(this.MAX_ZOOM, target / base));
    const width = base * zoom;
    const current = item.wrapperWidth ?? width;
    if (Math.abs(current - width) < 1) return false;

    item.wrapperWidth = width;
    item.zoom = zoom;
    this.resetItemPan(item);
    this.applyWidth(item);
    return true;
  }

  /** Pull wrapper width and zoom onto the canvas width that was actually rendered. */
  private syncWrapperToCanvasWidth(item: CanvasItem): void {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const base = canvas?.width || item.width;
    if (!base) return;

    item.wrapperWidth = base;
    item.zoom = 1;
    this.resetItemPan(item);
    this.applyWidth(item);
  }

  private rerenderImageToFit(item: CanvasItem): Promise<void> {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas || !item.src) return Promise.resolve();

    return new Promise<void>(resolve => {
    const img = new Image();
    img.onerror = () => resolve();
    img.onload = () => {
      const availableWidth = this.getAvailableCanvasWidth();
      const targetWidth = Math.min(availableWidth, item.width ?? availableWidth);
      const { w, h } = this.fitImageSize(img.naturalWidth, img.naturalHeight, targetWidth);

      canvas.width = w;
      canvas.height = h;

      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      item.width = w;
      item.height = h;
      item.effectsSupported = this.canReadImageData(w, h);

      // See renderPDFPage: redrawing resets the canvas to raw pixels.
      this.reapplyCommittedAlignment(item, canvas);
      this.reapplyCommittedLocalTransforms(item, canvas);

      // Only now: laying the alignment on again resizes the canvas into the
      // reference's grid, and the frame has to follow that size, not the one
      // the image happened to be drawn at. Reading it too early left the
      // moving page displayed at a slightly different scale than the
      // reference — a page that is aligned to the pixel and looks a pixel or
      // two out.
      item.width = canvas.width;
      item.height = canvas.height;
      this.syncWrapperToCanvasWidth(item);

      if (item.effectsSupported) {
        item.originalImageData = ctx.getImageData(0, 0, w, h);
        if (!item.effectsApplied) {
          item.effectMode = this.detectRecommendedEffectMode(item.originalImageData);
        }
      } else {
        item.originalImageData = undefined;
        console.warn('ImageData übersprungen (zu groß):', w, h);
      }

      if (item.effectsApplied && item.originalImageData) {
        if (item.whiteThreshold > 0 || item.tintStrength > 0) {
          this.toGrayscale(ctx, w, h);
          if (this.canReadImageData(w, h)) {
            item.originalImageData = ctx.getImageData(0, 0, w, h);
          }
        }
        this.applyEffects(item);
      }

      this.updateLayerPreviewFromCanvas(item, canvas);
      this.scheduleLayerStageUpdate();
      this.cdr.detectChanges();
      resolve();
    };

    img.src = item.src!;
    });
  }

  private getNextTintColor(): string {
    return this.TINT_COLORS[this.itemCounter % this.TINT_COLORS.length];
  }

  triggerImport(): void {
    document.getElementById('import-file-input')?.click();
  }

  private setLoading(state: boolean): void {
    this.isLoading = state;
    this.cdr.detectChanges();
  }

  /** Park a newly imported item below everything else instead of on top of it. */
  private getNextYPosition(): number {
    if (this.items.length === 0) return 0;
    return this.items.reduce((maxY, item) => {
      const el = document.getElementById('wrapper-' + item.id);
      const h = el ? el.getBoundingClientRect().height : 400;
      return Math.max(maxY, (item.posY || 0) + h);
    }, 0) + 10;
  }

  /** Import entry point for the file dialog; PNG, JPG and PDF are accepted. */
  onFileSelected(files: FileList | null): void {
    if (!files || files.length === 0) return;
    const file = files[0];
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      alert('Nur PNG, JPG und PDF werden unterstützt.');
      return;
    }
    if (ext === 'pdf') this.loadPDF(file);
    else this.loadImage(file);
    (document.getElementById('import-file-input') as HTMLInputElement).value = '';
  }

  /** Read an image file, fit it to the available width and draw it. */
  private loadImage(file: File): void {
    this.setLoading(true);
    const id = 'item-' + (++this.itemCounter);
    const posY = this.getNextYPosition();

    const item: CanvasItem = {
      id, type: 'image', fileName: file.name,
      src: URL.createObjectURL(file),
      currentPage: 1, totalPages: 1,
      canvasId: 'canvas-' + id,
      posX: 0, posY,
      whiteThreshold: 0,
      tintColor: this.getNextTintColor(),
      tintStrength: 0,
      pixelOpacity: 255,
      effectsApplied: false,
      effectsSupported: true,
      zoom: 1,
      panX: 0,
      panY: 0,
      isActive: false,
      effectMode: 'scanRobust',
    };

    this.items.push(item);
    this.setActiveItem(item);
    this.cdr.detectChanges();
    this.scheduleLayerStageUpdate();

    const img = new Image();
    img.onload = () => {
      const availableWidth = this.getAvailableCanvasWidth();
      const { w, h } = this.fitImageSize(img.naturalWidth, img.naturalHeight, availableWidth);
      item.width = w;
      // What the file actually holds. The canvas shows far less of it, and
      // the alignment is allowed to go back to this — see
      // `readAlignmentSourceForMeasuring`.
      item.sourceWidth = img.naturalWidth;

      setTimeout(() => {
        const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
        if (!canvas) { this.setLoading(false); return; }

        canvas.width = w;
        canvas.height = h;
        item.width = w;
        item.height = h;
        item.wrapperWidth = w;
        this.resetItemPan(item);

        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        item.effectsSupported = this.canReadImageData(w, h);

        if (item.effectsSupported) {
          item.originalImageData = ctx.getImageData(0, 0, w, h);
          item.effectMode = this.detectRecommendedEffectMode(item.originalImageData);
          // Threshold/tint are no longer applied automatically on import so
          // that e.g. historical sources stay visible unchanged. The user can
          // switch the effect on via the sliders when needed.
        } else {
          item.originalImageData = undefined;
          console.warn('ImageData übersprungen (zu groß):', w, h);
        }

        this.updateLayerPreviewFromCanvas(item, canvas);
        this.scheduleLayerStageUpdate();
        this.setLoading(false);
      }, 50);
    };

    img.onerror = () => {
      console.error('Bild konnte nicht geladen werden:', file.name);
      this.setLoading(false);
    };

    img.src = item.src!;
  }

  /** Open a PDF via pdf.js; only the current page is ever rendered. */
  private loadPDF(file: File): void {
    this.setLoading(true);
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const typedArray = new Uint8Array(e.target!.result as ArrayBuffer);
        const pdfjsLib = await loadPdfjs();
        const pdfDoc = await pdfjsLib.getDocument({ data: typedArray }).promise;
        const id = 'item-' + (++this.itemCounter);
        const posY = this.getNextYPosition();
        const positionByPage = new Map<number, {posX: number, posY: number}>();
        for (let p = 1; p <= pdfDoc.numPages; p++) {
          positionByPage.set(p, { posX: 0, posY });
        }
        const item: CanvasItem = {
          id, type: 'pdf', fileName: file.name,
          pdfDoc, currentPage: 1, totalPages: pdfDoc.numPages,
          canvasId: 'canvas-' + id,
          posX: 0, posY,
          whiteThreshold: 0,
          tintColor: this.getNextTintColor(),
          tintStrength: 0,
          pixelOpacity: 255,
          effectsApplied: false,
          effectsSupported: true,
          zoom: 1,
          panX: 0,
          panY: 0,
          isActive: false,
          effectMode: 'scanRobust',
          positionByPage,
        };
        this.items.push(item);
        this.setActiveItem(item);
        this.setLoading(false);
        this.scheduleLayerStageUpdate();
        this.cdr.detectChanges();
        setTimeout(() => this.renderPDFPage(item), 50);
      } catch (err) {
        console.error('PDF konnte nicht geladen werden:', err);
        this.setLoading(false);
      }
    };
    reader.onerror = () => {
      console.error('FileReader-Fehler:', file.name);
      this.setLoading(false);
    };
    reader.readAsArrayBuffer(file);
  }

  /**
   * Render the current page onto the item's canvas. Everything the page
   * carries has to be restored here, because the render starts from raw
   * pixels: committed perspective, committed warps and the active effects.
   */
  async renderPDFPage(item: CanvasItem, applyExistingEffects = true): Promise<void> {
    const isFirstRender = item.panX === undefined;
    const page = await item.pdfDoc.getPage(item.currentPage);

    // Guarantee: rendering never changes posX/posY
    const fixedPosX = item.posX;
    const fixedPosY = item.posY;

    const baseViewport = page.getViewport({ scale: 1 });
    const availableWidth = this.getAvailableCanvasWidth();
    const desiredWidth = Math.min(
      availableWidth,
      Math.max(MIN_WIDTH, item.width ?? availableWidth)
    );
    const rawScale = desiredWidth / baseViewport.width;
    const rawWidth = baseViewport.width * rawScale;
    const { w: safeWidth } = this.fitImageSize(baseViewport.width, baseViewport.height, rawWidth);
    const safeScale = safeWidth / baseViewport.width;
    const viewport = page.getViewport({ scale: safeScale });

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) { console.warn('Canvas nicht gefunden:', item.canvasId); return; }

    const outputWidth = Math.ceil(viewport.width);
    const outputHeight = Math.ceil(viewport.height);

    canvas.width  = outputWidth;
    canvas.height = outputHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;

    item.width = outputWidth;
    item.height = outputHeight;

    if (item.committedPerspectiveByPage?.has(item.currentPage)) {
      item.committedPerspectiveCorners = this.clonePerspectiveCorners(
        item.committedPerspectiveByPage.get(item.currentPage)!
      );
    } else {
      item.committedPerspectiveCorners = undefined;
    }

    if (isFirstRender) {
      item.wrapperWidth = outputWidth;
      this.resetItemPan(item);
    }
    this.restorePdfPagePosition(item);
    item.posX = fixedPosX;
    item.posY = fixedPosY;
    this.applyPosition(item);
    item.effectsSupported = this.canReadImageData(canvas.width, canvas.height);

    // Everything the page carries is re-applied here, in the order it was
    // originally applied: first the alignment into the reference's grid,
    // then the warps on top of it, and only then is the effect base read.
    this.reapplyCommittedAlignment(item, canvas);
    this.reapplyCommittedLocalTransforms(item, canvas);

    if (item.effectsSupported) {
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (!item.effectsApplied) {
        item.effectMode = this.detectRecommendedEffectMode(item.originalImageData);
        // Threshold/tint are no longer applied automatically on import so
        // that e.g. historical sources stay visible unchanged. The user can
        // switch the effect on via the sliders when needed.
      }
    } else {
      item.originalImageData = undefined;
      console.warn('PDF-Seite zu groß für Effekte:', canvas.width, canvas.height);
    }

    this.updateLayerPreviewFromCanvas(item, canvas);

    if (applyExistingEffects && item.effectsApplied && item.effectsSupported) {
      this.applyEffects(item);
    }

    this.refreshLayerPreview(item);
    this.cdr.detectChanges();
    this.scheduleLayerStageUpdate();
  }

  /** Kept as a hook; see the note below for why it does nothing. */
  private savePdfPagePosition(item: CanvasItem): void {
    // Deliberately no longer stored per page, so the position stays stable
    // across sync/confirm.
  }

  private restorePdfPagePosition(item: CanvasItem): void {
    // No automatic per-page position restore. The position the user set
    // always stays as it is.
  }

  private async setPdfPageAndRender(item: CanvasItem, targetPage: number): Promise<void> {
    if (item.type !== 'pdf') return;
    const clamped = Math.max(1, Math.min(item.totalPages, Math.trunc(targetPage)));
    if (clamped === item.currentPage) return;

    // The snapshot belongs to the old page — leave the mode before re-rendering
    if (item.localTransformMode) this.endLocalTransform(item);

    item.currentPage = clamped;
    await this.renderPDFPage(item);
  }

  async prevPage(item: CanvasItem): Promise<void> {
    if (item.type !== 'pdf' || item.currentPage <= 1) return;
    const target = item.currentPage - 1;

    if (this.syncPagesEnabled) {
      const pdfItems = this.items.filter(it => it.type === 'pdf');
      await Promise.all(pdfItems.map(it => this.setPdfPageAndRender(it, target)));
      this.cdr.detectChanges();
      return;
    }

    await this.setPdfPageAndRender(item, target);
    this.cdr.detectChanges();
  }

  async nextPage(item: CanvasItem): Promise<void> {
    if (item.type !== 'pdf' || item.currentPage >= item.totalPages) return;
    const target = item.currentPage + 1;

    if (this.syncPagesEnabled) {
      const pdfItems = this.items.filter(it => it.type === 'pdf');
      await Promise.all(pdfItems.map(it => this.setPdfPageAndRender(it, target)));
      this.cdr.detectChanges();
      return;
    }

    await this.setPdfPageAndRender(item, target);
    this.cdr.detectChanges();
  }

  async goToPage(item: CanvasItem, rawValue: string | number): Promise<void> {
    if (item.type !== 'pdf') return;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return;
    const target = Math.trunc(parsed);

    if (this.syncPagesEnabled) {
      const pdfItems = this.items.filter(it => it.type === 'pdf');
      await Promise.all(pdfItems.map(it => this.setPdfPageAndRender(it, target)));
      this.cdr.detectChanges();
      return;
    }

    await this.setPdfPageAndRender(item, target);
    this.cdr.detectChanges();
  }

  /** Drop the item and everything hanging off it (timers, drags, blob URL). */
  removeItem(item: CanvasItem): void {
    const timer = this.effectsDebounceTimers.get(item.id);
    if (timer) {
      clearTimeout(timer);
      this.effectsDebounceTimers.delete(item.id);
    }
    this.clearLocalTransformInteractions(item);
    this.alignmentReports = this.alignmentReports.filter(r => r.itemId !== item.id);
    if (this.alignmentReferenceId === item.id) this.alignmentReferenceId = null;
    if (item.src?.startsWith('blob:')) URL.revokeObjectURL(item.src);
    this.items = this.items.filter(i => i.id !== item.id);
    if (this.activeItemId === item.id) {
      const fallback = this.items.length > 0 ? this.items[this.items.length - 1] : null;
      this.setActiveItem(fallback ?? null);
    } else {
      this.syncActiveFlags();
    }
    this.scheduleLayerStageUpdate();
  }

  // ----- Layer list: reordering by drag and drop -----

  /** Start of a drag in the layer list — remember what is being moved. */
  onStackDragStart(event: DragEvent, item: CanvasItem): void {
    if (!event.dataTransfer) return;
    event.stopPropagation();
    this.setActiveItem(item);
    this.stackDragItem = item;
    this.stackDropPreviewId = null;
    this.stackDropBefore = true;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', item.id);
  }

  /**
   * Decide from the pointer position whether the item would land above or
   * below the hovered row, and preview that with the drop indicator line.
   */
  onStackDragOver(event: DragEvent, target: CanvasItem): void {
    if (!this.stackDragItem) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.stackDragItem === target) {
      this.stackDropPreviewId = null;
      return;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const before = event.clientY < rect.top + rect.height / 2;
    this.stackDropPreviewId = target.id;
    this.stackDropBefore = before;
  }

  /** Drop onto a row reorders relative to it; onto empty space goes to the back. */
  onStackDrop(event: DragEvent, target: CanvasItem | null): void {
    if (!this.stackDragItem) return;
    event.preventDefault();
    event.stopPropagation();
    if (target) {
      this.reorderRelativeToTarget(this.stackDragItem, target, this.stackDropBefore);
    } else {
      // Empty space sits below the list, i.e. behind every layer
      this.moveToStackEdge(this.stackDragItem, 'back');
    }
    this.clearStackDragState();
    this.cdr.detectChanges();
  }

  onStackContainerDragOver(event: DragEvent): void {
    event.preventDefault();
    this.stackDropPreviewId = null;
  }

  onStackContainerDrop(event: DragEvent): void {
    this.onStackDrop(event, null);
  }

  onStackDragEnd(): void {
    this.clearStackDragState();
  }

  /**
   * Layer list for the panel: front-most layer first. Painting happens in
   * `items` order (the last element is on top), so the list shows exactly the
   * reverse order.
   */
  get layerStackItems(): CanvasItem[] {
    return [...this.items].reverse();
  }

  /**
   * Reorder in list order — `before` means "visually above the target", i.e.
   * further to the front. Only at the end is it flipped back into painting
   * order; computing on `items` directly would mirror every drop.
   */
  private reorderRelativeToTarget(item: CanvasItem, target: CanvasItem, before: boolean): void {
    const order = this.layerStackItems;
    const dragIndex = order.indexOf(item);
    const targetIndex = order.indexOf(target);
    if (dragIndex === -1 || targetIndex === -1) return;

    const [element] = order.splice(dragIndex, 1);
    if (!element) return;

    let newIndex = targetIndex;
    if (dragIndex < targetIndex) {
      newIndex -= 1;
    }
    if (!before) {
      newIndex += 1;
    }
    newIndex = Math.max(0, Math.min(newIndex, order.length));

    order.splice(newIndex, 0, element);
    this.items = order.reverse();
    this.syncActiveFlags();
    this.scheduleLayerStageUpdate();
  }

  /** Drop into the empty area of the list: all the way to the front or back. */
  private moveToStackEdge(item: CanvasItem, edge: 'front' | 'back'): void {
    const currentIndex = this.items.indexOf(item);
    if (currentIndex === -1) return;

    const [element] = this.items.splice(currentIndex, 1);
    if (!element) return;

    if (edge === 'front') this.items.push(element);
    else this.items.unshift(element);

    this.items = [...this.items];
    this.syncActiveFlags();
    this.scheduleLayerStageUpdate();
  }

  /** Reset drag source and drop preview once the gesture is over. */
  private clearStackDragState(): void {
    this.stackDragItem = null;
    this.stackDropPreviewId = null;
    this.stackDropBefore = true;
  }

  get pdfCount(): number {
    return this.items.filter(i => i.type === 'pdf').length;
  }

  /** Page sync: paging one PDF pages every other PDF along with it. */
  toggleSyncPages(): void {
    this.syncPagesEnabled = !this.syncPagesEnabled;
  }

  private async syncAllPdfPagesByDelta(delta: number): Promise<void> {
    const pdfItems = this.items.filter(i => i.type === 'pdf');
    pdfItems.forEach(i => this.savePdfPagePosition(i));
    await Promise.all(
      pdfItems.map(i => {
        i.currentPage = Math.min(i.totalPages, Math.max(1, i.currentPage + delta));
        return this.renderPDFPage(i);
      })
    );
  }

  toggleUtilityPanel(): void {
    this.isUtilityPanelCollapsed = !this.isUtilityPanelCollapsed;
    // Measure only after the expand animation (0.25s), otherwise the layout
    // still reports the old width.
    setTimeout(() => {
      this.scheduleLayerStageUpdate();
      this.refitItemsToAvailableWidth();
    }, 300);
  }

  /**
   * While the window edge is dragged the ResizeObserver fires every frame —
   * only kick off the re-render once the size has settled for a moment.
   */
  private scheduleRefit(): void {
    if (this.refitTimer) clearTimeout(this.refitTimer);
    this.refitTimer = setTimeout(() => {
      this.refitTimer = undefined;
      this.refitItemsToAvailableWidth();
    }, this.REFIT_DEBOUNCE_MS);
  }

  private scheduleLayerStageUpdate(): void {
    if (this.layerStageUpdateScheduled) return;
    this.layerStageUpdateScheduled = true;
    setTimeout(() => {
      this.layerStageUpdateScheduled = false;
      this.updateLayerStageSize();
    }, 60);
  }

  /** Keep the mini map proportional to the workspace it represents. */
  private updateLayerStageSize(): void {
    if (!this.captureEl) return;
    const capture = this.captureEl.nativeElement;
    const captureWidth = capture.scrollWidth || capture.clientWidth;
    const captureHeight = capture.scrollHeight || capture.clientHeight;
    const workspaceHeight = this.workspaceEl?.nativeElement?.clientHeight ?? captureHeight;

    this.layerStageWidth = Math.max(240, Math.round(captureWidth / this.LAYER_SCALE));
    this.layerStageHeight = Math.max(240, Math.round(Math.max(captureHeight, workspaceHeight) / this.LAYER_SCALE));
  }

  /** Downscale the canvas into the thumbnail shown in the mini map. */
  private updateLayerPreviewFromCanvas(item: CanvasItem, source: HTMLCanvasElement): void {
    if (!source.width || !source.height || typeof document === 'undefined') return;
    const previewWidth = Math.max(24, Math.round(source.width / this.LAYER_SCALE));
    const previewHeight = Math.max(24, Math.round(source.height / this.LAYER_SCALE));
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = previewWidth;
    previewCanvas.height = previewHeight;
    const ctx = previewCanvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, previewWidth, previewHeight);
    item.previewWidth = previewWidth;
    item.previewHeight = previewHeight;
    item.previewDataUrl = previewCanvas.toDataURL('image/png');
  }

  private refreshLayerPreview(item: CanvasItem): void {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    if (canvas) {
      this.updateLayerPreviewFromCanvas(item, canvas);
    }
  }

  // ----- Zoom and pan inside an item -----

  /** Keep the zoom factor inside the supported range. */
  private clampZoom(value: number): number {
    const numeric = Number.isFinite(value) ? value : 1;
    return numeric <= 0 ? 0.01 : numeric;
  }

  getZoomScale(item: CanvasItem): number {
    if (typeof item.zoom !== 'number' || Number.isNaN(item.zoom)) {
      item.zoom = 1;
    }
    return item.zoom;
  }

  private setZoom(item: CanvasItem, zoom: number): void {
    const next = Number(this.clampZoom(zoom).toFixed(2));
    if (item.zoom === next) {
      this.clampPanToBounds(item);
      return;
    }

    item.zoom = next;

    // Keep the position exactly (no re-anchoring to the viewport centre)
    item.panX = item.panX ?? 0;
    item.panY = item.panY ?? 0;

    this.clampPanToBounds(item);
  }

  /**
   * CSS transform of the canvas: pan plus zoom, and on top of that the
   * committed perspective matrix when the item carries one.
   */
  getZoomTransform(item: CanvasItem): string {
    const scale = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;

    const activeCorners =
      (item.perspectiveMode && item.perspectiveCorners)
        ? item.perspectiveCorners
        : item.committedPerspectiveCorners;

    if (activeCorners && item.width && item.height) {
      const { tl, tr, br, bl } = activeCorners;
      const w = item.width;
      const h = item.height;
      const H = this.computeHomography(
        [[0, 0], [w, 0], [w, h], [0, h]],
        [[tl.x, tl.y], [tr.x, tr.y], [br.x, br.y], [bl.x, bl.y]]
      );
      return `translate(${panX}px, ${panY}px) scale(${scale}) ${this.perspectiveToCSS(H)}`;
    }

    return `translate(${panX}px, ${panY}px) scale(${scale})`;
  }

  getZoomSliderValue(item: CanvasItem): number {
    return Math.round(this.getZoomScale(item) * 100);
  }

  getZoomLabel(item: CanvasItem): string {
    return `${this.getZoomSliderValue(item)}%`;
  }

  getZoomInputValue(item: CanvasItem): number {
    return this.getZoomSliderValue(item);
  }

  onZoomInputChange(item: CanvasItem, value: string): void {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return;
    this.setZoom(item, numeric / 100);
  }

  onZoomSliderChange(item: CanvasItem, value: string): void {
    this.setZoom(item, Number(value) / 100);
  }

  stepZoom(item: CanvasItem, direction: 'in' | 'out'): void {
    const delta = direction === 'in' ? this.ZOOM_BUTTON_STEP : -this.ZOOM_BUTTON_STEP;
    this.setZoom(item, this.getZoomScale(item) + delta);
  }

  onZoomWheel(event: WheelEvent, item: CanvasItem): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? this.ZOOM_WHEEL_STEP : -this.ZOOM_WHEEL_STEP;
    this.setZoom(item, this.getZoomScale(item) + delta);
  }

  private getViewportEl(item: CanvasItem): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    return document.getElementById('viewport-' + item.id) as HTMLElement | null;
  }

  /** Only pan when the scaled content actually exceeds the viewport. */
  private canPanWithinViewport(item: CanvasItem, viewport: HTMLElement): boolean {
    const zoom = this.getZoomScale(item);
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    if (!canvas || !canvas.width || !canvas.height) {
      return zoom > 1;
    }
    const scaledWidth = canvas.width * zoom;
    const scaledHeight = canvas.height * zoom;
    return scaledWidth > viewport.clientWidth + 0.5 || scaledHeight > viewport.clientHeight + 0.5;
  }

  private setItemPan(item: CanvasItem, panX: number, panY: number, viewport?: HTMLElement): void {
    const { x, y } = this.constrainPan(item, panX, panY, viewport);
    item.panX = x;
    item.panY = y;
  }

  private clampPanToBounds(item: CanvasItem, viewport?: HTMLElement): void {
    // intentionally unbounded
    item.panX = item.panX ?? 0;
    item.panY = item.panY ?? 0;
  }

  /**
   * Hold the content inside the viewport: centred while it is smaller, and
   * clamped to the edges once it is larger.
   */
  private constrainPan(
    item: CanvasItem,
    panX: number,
    panY: number,
    viewport?: HTMLElement
  ): { x: number; y: number } {
    return { x: panX, y: panY };
  }

  /** Re-centre the content, e.g. after the item has been re-rendered. */
  private resetItemPan(item: CanvasItem): void {
    const viewport = this.getViewportEl(item);
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;

    if (!viewport || !canvas) {
      item.panX = 0;
      item.panY = 0;
      return;
    }

    const zoom = this.getZoomScale(item);
    const scaledWidth = (canvas.width || item.width || viewport.clientWidth) * zoom;
    const scaledHeight = (canvas.height || item.height || viewport.clientHeight) * zoom;

    // Centre the content initially (when smaller than the viewport), else keep 0
    item.panX = scaledWidth < viewport.clientWidth
      ? Math.round((viewport.clientWidth - scaledWidth) / 2)
      : 0;
    item.panY = scaledHeight < viewport.clientHeight
      ? Math.round((viewport.clientHeight - scaledHeight) / 2)
      : 0;

    this.clampPanToBounds(item, viewport);
  }

  // ===== PERSPECTIVE TRANSFORM =====

  /** Start the handles at the four image corners, i.e. with no distortion. */
  private initPerspectiveCorners(item: CanvasItem): PerspectiveCorners {
    const w = item.width ?? 0;
    const h = item.height ?? 0;
    return {
      tl: { x: 0, y: 0 },
      tr: { x: w, y: 0 },
      br: { x: w, y: h },
      bl: { x: 0, y: h },
    };
  }

  private clonePerspectiveCorners(corners: PerspectiveCorners): PerspectiveCorners {
    return {
      tl: { x: corners.tl.x, y: corners.tl.y },
      tr: { x: corners.tr.x, y: corners.tr.y },
      br: { x: corners.br.x, y: corners.br.y },
      bl: { x: corners.bl.x, y: corners.bl.y },
    };
  }

  /** Enter or leave perspective mode; discards an uncommitted distortion. */
  togglePerspective(item: CanvasItem): void {
    // The two distortion tools are mutually exclusive
    if (!item.perspectiveMode && item.localTransformMode) {
      this.cancelLocalTransform(item);
    }
    if (!item.perspectiveMode) {
      item.perspectiveCorners = item.committedPerspectiveCorners
        ? this.clonePerspectiveCorners(item.committedPerspectiveCorners)
        : this.initPerspectiveCorners(item);
      item.perspectiveMode = true;
    } else {
      item.perspectiveMode = false;
    }
    this.cdr.detectChanges();
  }

  /** Drop the committed perspective of this item (and of this page for PDFs). */
  resetPerspective(item: CanvasItem): void {
    item.perspectiveCorners = undefined;
    item.committedPerspectiveCorners = undefined;
    if (item.type === 'pdf' && item.committedPerspectiveByPage) {
      item.committedPerspectiveByPage.delete(item.currentPage);
    }
    item.perspectiveMode = false;
    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  /**
   * Commit the corner positions. The distortion stays a CSS transform — the
   * pixels are untouched — and is stored per page for PDFs so paging keeps it.
   */
  async confirmPerspective(item: CanvasItem): Promise<void> {
    if (!item.perspectiveCorners || !item.width || !item.height) return;

    const committed = this.clonePerspectiveCorners(item.perspectiveCorners);
    item.committedPerspectiveCorners = committed;

    if (item.type === 'pdf') {
      if (!item.committedPerspectiveByPage) {
        item.committedPerspectiveByPage = new Map<number, PerspectiveCorners>();
      }
      item.committedPerspectiveByPage.set(
        item.currentPage,
        this.clonePerspectiveCorners(committed)
      );
    }

    item.perspectiveMode = false;
    item.perspectiveCorners = this.initPerspectiveCorners(item);

    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  getCornerHandles(item: CanvasItem): { key: keyof PerspectiveCorners; x: number; y: number }[] {
    if (!item.perspectiveCorners) return [];
    const z = this.getZoomScale(item);
    const px = item.panX ?? 0;
    const py = item.panY ?? 0;
    const c = item.perspectiveCorners;
    return [
      { key: 'tl' as keyof PerspectiveCorners, x: px + c.tl.x * z, y: py + c.tl.y * z },
      { key: 'tr' as keyof PerspectiveCorners, x: px + c.tr.x * z, y: py + c.tr.y * z },
      { key: 'br' as keyof PerspectiveCorners, x: px + c.br.x * z, y: py + c.br.y * z },
      { key: 'bl' as keyof PerspectiveCorners, x: px + c.bl.x * z, y: py + c.bl.y * z },
    ];
  }

  getPerspectivePolygon(item: CanvasItem): string {
    return this.getCornerHandles(item).map(h => `${h.x},${h.y}`).join(' ');
  }

  onPerspectiveHandleDown(
    event: MouseEvent,
    item: CanvasItem,
    corner: keyof PerspectiveCorners
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const viewport = this.getViewportEl(item);
    if (!viewport) return;
    this.perspHandleDrag = { item, corner, viewport };
  }

  /**
   * 3×3 homography mapping the four src corners onto the dst corners. Solved
   * with Gauss-Jordan over the 8×9 system; h33 is fixed to 1.
   */
  private computeHomography(src: [number, number][], dst: [number, number][]): number[] {
    // Build augmented 8×9 matrix for Gauss-Jordan (h33 fixed to 1)
    const M: number[][] = [];
    for (let i = 0; i < 4; i++) {
      const [sx, sy] = src[i];
      const [dx, dy] = dst[i];
      M.push([sx, sy, 1, 0,  0,  0, -dx * sx, -dx * sy, dx]);
      M.push([0,  0,  0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
    }
    const n = 8;
    for (let col = 0; col < n; col++) {
      let maxRow = col;
      for (let row = col + 1; row < n; row++) {
        if (Math.abs(M[row][col]) > Math.abs(M[maxRow][col])) maxRow = row;
      }
      [M[col], M[maxRow]] = [M[maxRow], M[col]];
      const pivot = M[col][col];
      if (Math.abs(pivot) < 1e-10) continue;
      for (let k = col; k <= n; k++) M[col][k] /= pivot;
      for (let row = 0; row < n; row++) {
        if (row === col) continue;
        const f = M[row][col];
        for (let k = col; k <= n; k++) M[row][k] -= f * M[col][k];
      }
    }
    return [...M.map(row => row[n]), 1];
  }

  // Embed 3×3 homography into CSS matrix3d (column-major 4×4)
  private perspectiveToCSS(h: number[]): string {
    return (
      `matrix3d(` +
      `${h[0]},${h[3]},0,${h[6]},` +
      `${h[1]},${h[4]},0,${h[7]},` +
      `0,0,1,0,` +
      `${h[2]},${h[5]},0,${h[8]})`
    );
  }

  // ===== LOCAL TRANSFORMATION (lasso + warp grid) =====
  //
  // Flow: freely outline an area → the grid appears → drag points → apply.
  //
  // The warp comes from a displacement field that is interpolated piecewise-
  // affinely per grid cell (two triangles per cell). That field is multiplied
  // by a mask derived from the lasso: 1 in the core, falling softly to 0
  // towards the edge. This guarantees that everything outside the lasso stays
  // untouched and that no visible seam appears at the transition.

  // ----- Entering / leaving the mode -----

  /**
   * Enter the mode and take the snapshot that preview and cancel work from.
   * Leaving it again discards everything that was not committed.
   */
  toggleLocalTransform(item: CanvasItem): void {
    if (item.localTransformMode) {
      this.cancelLocalTransform(item);
      return;
    }

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || !this.canReadImageData(canvas.width, canvas.height)) {
      console.warn('Local transformation is not available for this item.');
      return;
    }

    // Only ever edit one item at a time — keeps Esc unambiguous
    this.items.forEach(other => {
      if (other !== item && other.localTransformMode) this.cancelLocalTransform(other);
    });

    item._localTransformSrc = ctx.getImageData(0, 0, canvas.width, canvas.height);
    item.localTransform = undefined;
    item.localTransformMode = true;
    item.perspectiveMode = false;
    this.setActiveItem(item);
    this.cdr.detectChanges();
  }

  /** Discards the warp and restores the state from when the mode was entered. */
  cancelLocalTransform(item: CanvasItem): void {
    this.restoreLocalTransformSnapshot(item);
    this.endLocalTransform(item);
  }

  private endLocalTransform(item: CanvasItem): void {
    item.localTransformMode = false;
    item.localTransform = undefined;
    item._localTransformSrc = undefined;
    this.clearLocalTransformInteractions(item);
    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  /** Put the snapshot back on the canvas, undoing the live preview. */
  private restoreLocalTransformSnapshot(item: CanvasItem): void {
    const snapshot = item._localTransformSrc;
    if (!snapshot) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    if (canvas.width !== snapshot.width || canvas.height !== snapshot.height) return;
    ctx.putImageData(snapshot, 0, 0);
  }

  // ----- Step 1: outline the area -----

  private beginLassoDraw(event: MouseEvent, item: CanvasItem, viewport: HTMLElement): void {
    event.preventDefault();
    event.stopPropagation();
    this.setActiveItem(item);
    const start = this.clampToImage(
      item,
      this.viewportPointToImage(item, viewport, event.clientX, event.clientY)
    );
    this.lassoDraw = { item, viewport, points: [start] };
    this.cdr.detectChanges();
  }

  /** Collect outline vertices, thinned out by a minimum step distance. */
  private appendLassoPoint(event: MouseEvent): void {
    const draw = this.lassoDraw;
    if (!draw) return;
    event.preventDefault();

    const point = this.clampToImage(
      draw.item,
      this.viewportPointToImage(draw.item, draw.viewport, event.clientX, event.clientY)
    );
    const last = draw.points[draw.points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) < this.LT_LASSO_MIN_STEP) return;

    draw.points.push(point);
    this.cdr.detectChanges();
  }

  private finishLassoDraw(): void {
    const draw = this.lassoDraw;
    this.lassoDraw = null;
    if (!draw) return;

    // Silently discard outlines that are too small or degenerate — the user
    // stays in step 1 and simply draws again.
    const transform = this.buildLocalTransform(draw.item, draw.points);
    if (transform) draw.item.localTransform = transform;
    this.cdr.detectChanges();
  }

  /** Back to step 1 without leaving the mode. */
  redrawLocalTransformLasso(item: CanvasItem): void {
    this.restoreLocalTransformSnapshot(item);
    item.localTransform = undefined;
    this.cdr.detectChanges();
  }

  // ----- Step 2: build and operate the grid -----

  /**
   * Turn a finished outline into a warp: bounding box, grid across it, and a
   * feather width derived from the size of the area. Null when degenerate.
   */
  private buildLocalTransform(item: CanvasItem, lasso: Point2D[]): LocalTransform | null {
    if (lasso.length < 3) return null;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of lasso) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    if (maxX - minX < this.LT_MIN_LASSO_PX || maxY - minY < this.LT_MIN_LASSO_PX) return null;

    const bounds = { minX, minY, maxX, maxY };
    const shortSide = Math.min(maxX - minX, maxY - minY);
    const transform: LocalTransform = {
      lasso,
      bounds,
      region: { x: 0, y: 0, w: 0, h: 0 },
      rows: this.LT_DEFAULT_DENSITY,
      cols: this.LT_DEFAULT_DENSITY,
      points: [],
      freePoints: [],
      freeLines: [],
      feather: Math.max(4, Math.round(shortSide * 0.15)),
    };

    this.resetWarpGrid(transform);
    this.updateLocalTransformRegion(item, transform);
    return transform;
  }

  /** Lay the grid evenly over the lasso box, with zero displacement. */
  private resetWarpGrid(transform: LocalTransform): void {
    const { minX, minY, maxX, maxY } = transform.bounds;
    const points: WarpPoint[][] = [];

    for (let r = 0; r < transform.rows; r++) {
      const ty = transform.rows > 1 ? r / (transform.rows - 1) : 0;
      const row: WarpPoint[] = [];
      for (let c = 0; c < transform.cols; c++) {
        const tx = transform.cols > 1 ? c / (transform.cols - 1) : 0;
        const x = minX + tx * (maxX - minX);
        const y = minY + ty * (maxY - minY);
        row.push({ srcX: x, srcY: y, dstX: x, dstY: y });
      }
      points.push(row);
    }

    transform.points = points;
  }

  /**
   * Working region = lasso box plus feather margin, clipped to the image. The
   * margin is needed so that blurring the mask at the polygon edge does not
   * run into the array boundary. Invalidates the cached mask.
   */
  private updateLocalTransformRegion(item: CanvasItem, transform: LocalTransform): void {
    const { w: imgW, h: imgH } = this.getImagePixelSize(item);

    // Never let the feather exceed a third of the shorter side: otherwise the
    // mask never reaches 1 in the core and the warp would be damped everywhere.
    const shortSide = Math.min(
      transform.bounds.maxX - transform.bounds.minX,
      transform.bounds.maxY - transform.bounds.minY
    );
    transform.feather = Math.max(1, Math.min(transform.feather, Math.floor(shortSide / 3)));

    const pad = Math.ceil(transform.feather) + 2;
    const x = Math.max(0, Math.floor(transform.bounds.minX) - pad);
    const y = Math.max(0, Math.floor(transform.bounds.minY) - pad);
    const right = Math.min(imgW, Math.ceil(transform.bounds.maxX) + pad);
    const bottom = Math.min(imgH, Math.ceil(transform.bounds.maxY) + pad);

    transform.region = { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
    transform.mask = undefined;
  }

  /** Begin dragging a grid point; the preview follows in onMouseMove. */
  onWarpHandleDown(event: MouseEvent, item: CanvasItem, row: number, col: number): void {
    event.preventDefault();
    event.stopPropagation();
    const point = item.localTransform?.points[row][col];
    if (!point) return;

    this.warpHandleDrag = {
      item, row, col,
      startMouseX: event.clientX,
      startMouseY: event.clientY,
      startDstX: point.dstX,
      startDstY: point.dstY,
    };
  }

  /** Double-click resets exactly this point to its original place. */
  onWarpHandleDblClick(event: MouseEvent, item: CanvasItem, row: number, col: number): void {
    event.preventDefault();
    event.stopPropagation();
    const point = item.localTransform?.points[row][col];
    if (!point) return;

    point.manualDX = 0;
    point.manualDY = 0;
    this.placeGridNode(item.localTransform!, point);
    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  /**
   * Put everything that was dragged back, keeping the outline and the
   * hand-placed points and lines where they are — those took work to place,
   * and wanting to undo a drag is not wanting to draw them again.
   */
  resetLocalTransformGrid(item: CanvasItem): void {
    const transform = item.localTransform;
    if (!transform) return;

    for (const point of this.collectFreeControlPoints(transform)) {
      point.dstX = point.homeX;
      point.dstY = point.homeY;
    }
    this.resetWarpGrid(transform);
    this.applyFreeControlPoints(item);
    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  /** Switch the grid to n×n points — a finer grid warps more locally. */
  setLocalTransformDensity(item: CanvasItem, value: string): void {
    const transform = item.localTransform;
    const density = Number(value);
    if (!transform || !Number.isFinite(density) || density === transform.rows) return;

    // Carry the existing warp over to the new grid so that changing the
    // density does not throw away the work done so far.
    const previousPoints = transform.points;
    const previousBounds = transform.bounds;

    transform.rows = density;
    transform.cols = density;
    this.resetWarpGrid(transform);

    for (const row of transform.points) {
      for (const point of row) {
        const shift = this.sampleGridDisplacement(previousPoints, previousBounds, point.srcX, point.srcY);
        point.manualDX = shift.dx;
        point.manualDY = shift.dy;
      }
    }
    // Only the dragged share is carried over; the free control points are
    // laid on again afterwards, or they would count twice.
    this.applyFreeControlPoints(item);

    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  /** Width of the soft transition at the edge of the area. */
  setLocalTransformFeather(item: CanvasItem, value: string): void {
    const transform = item.localTransform;
    const feather = Number(value);
    if (!transform || !Number.isFinite(feather)) return;

    transform.feather = feather;
    this.updateLocalTransformRegion(item, transform);
    this.scheduleLocalTransformPreview(item, true);
  }

  /** Upper bound for the slider, see updateLocalTransformRegion. */
  getLocalTransformMaxFeather(item: CanvasItem): number {
    const transform = item.localTransform;
    if (!transform) return 2;
    const shortSide = Math.min(
      transform.bounds.maxX - transform.bounds.minX,
      transform.bounds.maxY - transform.bounds.minY
    );
    return Math.max(2, Math.floor(shortSide / 3));
  }

  /**
   * The dragged share of the field at an arbitrary image position (regular
   * src grid). What the free control points contribute is deliberately left
   * out: it is recomputed from them directly and would otherwise be counted
   * a second time.
   */
  private sampleGridDisplacement(
    points: WarpPoint[][],
    bounds: LocalTransform['bounds'],
    x: number,
    y: number
  ): { dx: number; dy: number } {
    const rows = points.length;
    const cols = points[0]?.length ?? 0;
    if (rows === 0 || cols === 0) return { dx: 0, dy: 0 };

    const spanX = bounds.maxX - bounds.minX || 1;
    const spanY = bounds.maxY - bounds.minY || 1;
    const gx = Math.max(0, Math.min(cols - 1, ((x - bounds.minX) / spanX) * (cols - 1)));
    const gy = Math.max(0, Math.min(rows - 1, ((y - bounds.minY) / spanY) * (rows - 1)));

    const c0 = Math.floor(gx), r0 = Math.floor(gy);
    const c1 = Math.min(cols - 1, c0 + 1), r1 = Math.min(rows - 1, r0 + 1);
    const fx = gx - c0, fy = gy - r0;
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

    const dx00 = points[r0][c0].manualDX ?? 0;
    const dx10 = points[r0][c1].manualDX ?? 0;
    const dx01 = points[r1][c0].manualDX ?? 0;
    const dx11 = points[r1][c1].manualDX ?? 0;

    const dy00 = points[r0][c0].manualDY ?? 0;
    const dy10 = points[r0][c1].manualDY ?? 0;
    const dy01 = points[r1][c0].manualDY ?? 0;
    const dy11 = points[r1][c1].manualDY ?? 0;

    return {
      dx: lerp(lerp(dx00, dx10, fx), lerp(dx01, dx11, fx), fy),
      dy: lerp(lerp(dy00, dy10, fx), lerp(dy01, dy11, fx), fy),
    };
  }

  // ----- Points and lines placed by hand -----
  //
  // The grid above is a raster: its nodes sit where the spacing puts them,
  // which is practically never on the crease that has to come out. These are
  // the other half — control points the user places wherever the damage
  // actually is, and lines drawn along a feature that should be straight.
  //
  // They do not replace the grid, they feed it. Whatever they ask for is
  // interpolated across the area and added to every grid node, on top of
  // whatever that node was dragged to by hand. The pixel pass below never
  // learns that any of this happened: it still reads one regular grid.

  /** Which tool the next press in the viewport acts with. */
  setLocalTransformTool(tool: LocalTransformTool): void {
    this.ltTool = tool;
    this.freeLineDraw = null;
    this.cdr.detectChanges();
  }

  /** Drop anything half-finished that still points at this item. */
  private clearLocalTransformInteractions(item: CanvasItem): void {
    if (this.lassoDraw?.item === item) this.lassoDraw = null;
    if (this.warpHandleDrag?.item === item) this.warpHandleDrag = null;
    if (this.freeLineDraw?.item === item) this.freeLineDraw = null;
    if (this.freeHandleDrag?.item === item) this.freeHandleDrag = null;
    if (this.freePointPress?.item === item) this.freePointPress = null;
  }

  // ----- Placing them -----

  private beginFreeLineDraw(event: MouseEvent, item: CanvasItem, viewport: HTMLElement): void {
    event.preventDefault();
    event.stopPropagation();
    this.setActiveItem(item);

    const start = this.clampToImage(
      item,
      this.viewportPointToImage(item, viewport, event.clientX, event.clientY)
    );
    this.freeLineDraw = { item, viewport, points: [start] };
    this.cdr.detectChanges();
  }

  private appendFreeLinePoint(event: MouseEvent): void {
    const draw = this.freeLineDraw;
    if (!draw) return;
    event.preventDefault();

    const point = this.clampToImage(
      draw.item,
      this.viewportPointToImage(draw.item, draw.viewport, event.clientX, event.clientY)
    );
    const last = draw.points[draw.points.length - 1];
    if (Math.hypot(point.x - last.x, point.y - last.y) < this.LT_LASSO_MIN_STEP) return;

    draw.points.push(point);
    this.cdr.detectChanges();
  }

  /**
   * Turn the stroke into a chain of control points.
   *
   * Resampled rather than kept as drawn: a freehand stroke arrives with
   * whatever density the mouse produced, and one control point per sample
   * would both bury the image under handles and weight the line towards
   * wherever the hand happened to be slow.
   */
  private finishFreeLineDraw(): void {
    const draw = this.freeLineDraw;
    this.freeLineDraw = null;
    if (!draw) return;

    const transform = draw.item.localTransform;
    const length = polylineLength(draw.points);

    // Too short to be a line — a stray click should not leave a handle
    // behind that has to be found and deleted again.
    if (!transform || draw.points.length < 2 || length < this.LT_MIN_LASSO_PX) {
      this.cdr.detectChanges();
      return;
    }

    const count = Math.max(
      this.LT_LINE_MIN_POINTS,
      Math.min(this.LT_LINE_MAX_POINTS, Math.round(length / this.LT_LINE_SPACING) + 1)
    );
    const samples = resamplePolyline(draw.points, count);

    transform.freeLines = [
      ...transform.freeLines,
      {
        id: `l${++this.ltHandleSeq}`,
        points: samples.map(p => this.makeFreePoint(transform, p)),
      },
    ];

    this.applyFreeControlPoints(draw.item);
    this.scheduleLocalTransformPreview(draw.item, false);
  }

  /** A point starts where it was placed; dragging it is what gives it a target. */
  private addFreePoint(item: CanvasItem, point: Point2D): void {
    const transform = item.localTransform;
    if (!transform) return;

    transform.freePoints = [...transform.freePoints, this.makeFreePoint(transform, point)];
    this.applyFreeControlPoints(item);
    this.cdr.detectChanges();
  }

  /**
   * A control point at a position the user pointed at.
   *
   * `src` is that position run back through the field, because the preview
   * the user is pointing at has already been moved by whatever was placed
   * before. Taking the pointer position as a source coordinate would make
   * the new point pick up content that has since moved elsewhere — an error
   * the size of the correction itself, not a rounding detail.
   */
  private makeFreePoint(transform: LocalTransform, at: Point2D): FreePoint {
    const source = this.collectFreeControlPoints(transform).length
      ? invertField(this.getFreeField(transform), at)
      : at;

    return {
      id: `p${++this.ltHandleSeq}`,
      srcX: source.x,
      srcY: source.y,
      homeX: at.x,
      homeY: at.y,
      dstX: at.x,
      dstY: at.y,
    };
  }

  // ----- Operating them -----

  onFreeHandleDown(event: MouseEvent, item: CanvasItem, point: FreePoint): void {
    event.preventDefault();
    event.stopPropagation();
    this.setActiveItem(item);

    this.freeHandleDrag = {
      item,
      point,
      startMouseX: event.clientX,
      startMouseY: event.clientY,
      startDstX: point.dstX,
      startDstY: point.dstY,
    };
  }

  /** Double-click puts exactly this point back where it was placed. */
  onFreeHandleDblClick(event: MouseEvent, item: CanvasItem, point: FreePoint): void {
    event.preventDefault();
    event.stopPropagation();

    point.dstX = point.homeX;
    point.dstY = point.homeY;
    this.applyFreeControlPoints(item);
    this.scheduleLocalTransformPreview(item, false);
  }

  /** Right-click removes it — a line drawn in the wrong place is not worth keeping. */
  removeFreeHandle(event: MouseEvent, item: CanvasItem, point: FreePoint, line?: FreeLine): void {
    event.preventDefault();
    event.stopPropagation();

    const transform = item.localTransform;
    if (!transform) return;

    if (line) {
      transform.freeLines = transform.freeLines.filter(l => l !== line);
    } else {
      transform.freePoints = transform.freePoints.filter(p => p !== point);
    }
    if (this.freeHandleDrag?.point === point) this.freeHandleDrag = null;

    this.applyFreeControlPoints(item);
    this.scheduleLocalTransformPreview(item, false);
  }

  /** Drop every hand-placed point and line, keeping the grid as it is. */
  clearFreeControlPoints(item: CanvasItem): void {
    const transform = item.localTransform;
    if (!transform) return;

    transform.freePoints = [];
    transform.freeLines = [];
    this.freeHandleDrag = null;
    this.applyFreeControlPoints(item);
    this.scheduleLocalTransformPreview(item, false);
  }

  // ----- Feeding them into the grid -----

  /** Every hand-placed control point, loose ones and those on lines. */
  private collectFreeControlPoints(transform: LocalTransform): FreePoint[] {
    return [...transform.freePoints, ...transform.freeLines.flatMap(line => line.points)];
  }

  /**
   * The interpolation of the hand-placed points, cached.
   *
   * Rebuilding it costs little, but it is asked for once per grid node on
   * every frame of a drag, and building it there would mean building it a
   * few hundred times per frame.
   */
  private getFreeField(transform: LocalTransform): WarpField {
    if (transform.freeField) return transform.freeField;

    const control = buildControlPoints(this.collectFreeControlPoints(transform), transform.bounds);
    transform.freeField = createWarpField(control);
    return transform.freeField;
  }

  /**
   * Lay the hand-placed points over the grid again.
   *
   * Every node ends up at its own place, plus what the free points ask for
   * there, plus whatever the node itself was dragged by. Keeping the last
   * term separate is what lets this run after every change without undoing
   * the drags.
   */
  private applyFreeControlPoints(item: CanvasItem): void {
    const transform = item.localTransform;
    if (!transform) return;

    transform.freeField = undefined;
    for (const row of transform.points) {
      for (const point of row) this.placeGridNode(transform, point);
    }
  }

  private placeGridNode(transform: LocalTransform, point: WarpPoint): void {
    const shift = this.freeShiftAt(transform, point.srcX, point.srcY);
    point.dstX = point.srcX + shift.x + (point.manualDX ?? 0);
    point.dstY = point.srcY + shift.y + (point.manualDY ?? 0);
  }

  /** What the hand-placed points ask for at a position; zero without any. */
  private freeShiftAt(transform: LocalTransform, x: number, y: number): Point2D {
    if (!this.collectFreeControlPoints(transform).length) return { x: 0, y: 0 };

    const out: Point2D = { x: 0, y: 0 };
    displacementAt(this.getFreeField(transform), x, y, out);
    return out;
  }

  /** Split a node's position back into the share that came from dragging it. */
  private recordManualOffset(transform: LocalTransform, point: WarpPoint): void {
    const shift = this.freeShiftAt(transform, point.srcX, point.srcY);
    point.manualDX = point.dstX - point.srcX - shift.x;
    point.manualDY = point.dstY - point.srcY - shift.y;
  }

  // ----- Mask derived from the lasso -----

  /**
   * 1 in the core of the lasso, falling softly to 0 at the edge. The polygon
   * area is rasterised, blurred and then remapped so the gradient lies
   * entirely INSIDE the lasso (edge → 0). It depends only on lasso and
   * feather and is therefore cached — per frame only the warp loop remains.
   */
  private getLocalTransformMask(transform: LocalTransform): Float32Array | null {
    if (transform.mask) return transform.mask;

    const { x, y, w, h } = transform.region;
    if (w <= 0 || h <= 0) return null;

    const offscreen = document.createElement('canvas');
    offscreen.width = w;
    offscreen.height = h;
    const ctx = offscreen.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(transform.lasso[0].x - x, transform.lasso[0].y - y);
    for (let i = 1; i < transform.lasso.length; i++) {
      ctx.lineTo(transform.lasso[i].x - x, transform.lasso[i].y - y);
    }
    ctx.closePath();
    ctx.fill();

    const alpha = ctx.getImageData(0, 0, w, h).data;
    const coverage = new Float32Array(w * h);
    for (let i = 0; i < coverage.length; i++) coverage[i] = alpha[i * 4 + 3] / 255;

    const blurred = this.applyBoxBlurGray(coverage, w, h, Math.max(1, Math.round(transform.feather)));

    const mask = new Float32Array(coverage.length);
    for (let i = 0; i < mask.length; i++) {
      // After the blur the polygon edge sits at ~0.5 — push it to 0, stretch the core to 1
      const v = Math.max(0, Math.min(1, (blurred[i] - 0.5) * 2));
      mask[i] = v * v * (3 - 2 * v);   // Smoothstep: Ableitung 0 an beiden Enden, keine Kante
    }

    transform.mask = mask;
    return mask;
  }

  // ----- Pixel warping -----

  /**
   * Maps `src` through the grid into `dst`. For every target pixel the source
   * position is derived piecewise-affinely from the surrounding cell and then
   * blended against the unchanged position via the mask. `step` > 1 renders in
   * blocks (keeps dragging smooth).
   */
  private warpThroughGrid(src: ImageData, dst: ImageData, transform: LocalTransform, step: number): void {
    const mask = this.getLocalTransformMask(transform);
    if (!mask) return;

    const imgWidth = src.width;
    const region = transform.region;
    const lastX = region.x + region.w - 1;
    const lastY = region.y + region.h - 1;
    const bary = new Float64Array(3);
    const rgba = new Float64Array(4);

    for (let r = 0; r < transform.rows - 1; r++) {
      for (let c = 0; c < transform.cols - 1; c++) {
        const tl = transform.points[r][c];
        const tr = transform.points[r][c + 1];
        const br = transform.points[r + 1][c + 1];
        const bl = transform.points[r + 1][c];

        const minX = Math.max(region.x, Math.floor(Math.min(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
        const maxX = Math.min(lastX, Math.ceil(Math.max(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
        const minY = Math.max(region.y, Math.floor(Math.min(tl.dstY, tr.dstY, br.dstY, bl.dstY)));
        const maxY = Math.min(lastY, Math.ceil(Math.max(tl.dstY, tr.dstY, br.dstY, bl.dstY)));

        for (let oy = minY; oy <= maxY; oy += step) {
          for (let ox = minX; ox <= maxX; ox += step) {
            const weight = mask[(oy - region.y) * region.w + (ox - region.x)];
            if (weight <= 0.0001) continue;

            let sx: number;
            let sy: number;
            if (this.barycentric(ox, oy, tl.dstX, tl.dstY, tr.dstX, tr.dstY, br.dstX, br.dstY, bary)) {
              sx = bary[0] * tl.srcX + bary[1] * tr.srcX + bary[2] * br.srcX;
              sy = bary[0] * tl.srcY + bary[1] * tr.srcY + bary[2] * br.srcY;
            } else if (this.barycentric(ox, oy, tl.dstX, tl.dstY, br.dstX, br.dstY, bl.dstX, bl.dstY, bary)) {
              sx = bary[0] * tl.srcX + bary[1] * br.srcX + bary[2] * bl.srcX;
              sy = bary[0] * tl.srcY + bary[1] * br.srcY + bary[2] * bl.srcY;
            } else {
              continue;
            }

            // The mask blends between unchanged (0) and fully warped (1)
            this.sampleBilinear(src, ox + (sx - ox) * weight, oy + (sy - oy) * weight, rgba);

            for (let by = 0; by < step && oy + by <= maxY; by++) {
              for (let bx = 0; bx < step && ox + bx <= maxX; bx++) {
                const idx = ((oy + by) * imgWidth + (ox + bx)) * 4;
                dst.data[idx]     = rgba[0];
                dst.data[idx + 1] = rgba[1];
                dst.data[idx + 2] = rgba[2];
                dst.data[idx + 3] = rgba[3];
              }
            }
          }
        }
      }
    }
  }

  /** Barycentric coordinates of (px,py) in triangle a-b-c; false when outside. */
  private barycentric(
    px: number, py: number,
    ax: number, ay: number,
    bx: number, by: number,
    cx: number, cy: number,
    out: Float64Array
  ): boolean {
    const dX = px - cx, dY = py - cy;
    const dX21 = cx - bx, dY12 = by - cy;
    const det = dY12 * (ax - cx) + dX21 * (ay - cy);
    if (Math.abs(det) < 1e-10) return false;

    const l1 = (dY12 * dX + dX21 * dY) / det;
    const l2 = ((cy - ay) * dX + (ax - cx) * dY) / det;
    const l3 = 1 - l1 - l2;
    if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) return false;

    out[0] = l1; out[1] = l2; out[2] = l3;
    return true;
  }

  /** Bilinear sample at a fractional position — keeps warped edges smooth. */
  private sampleBilinear(src: ImageData, sx: number, sy: number, out: Float64Array): void {
    const w = src.width;
    const h = src.height;
    const x = Math.max(0, Math.min(w - 1, sx));
    const y = Math.max(0, Math.min(h - 1, sy));

    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;

    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    const d = src.data;

    for (let ch = 0; ch < 4; ch++) {
      const top    = d[i00 + ch] + (d[i10 + ch] - d[i00 + ch]) * fx;
      const bottom = d[i01 + ch] + (d[i11 + ch] - d[i01 + ch]) * fx;
      out[ch] = Math.round(top + (bottom - top) * fy);
    }
  }

  // ----- Preview -----

  /** At most one preview render per frame while a point is being dragged. */
  private scheduleLocalTransformPreview(item: CanvasItem, fast: boolean): void {
    this.cdr.detectChanges();
    if (this.localTransformPreviewScheduled) return;
    this.localTransformPreviewScheduled = true;
    requestAnimationFrame(() => {
      this.localTransformPreviewScheduled = false;
      this.renderLocalTransform(item, fast);
    });
  }

  /** Warps the snapshot and writes the result straight into the visible canvas. */
  private renderLocalTransform(item: CanvasItem, fast: boolean): void {
    const src = item._localTransformSrc;
    const transform = item.localTransform;
    if (!src || !transform) return;

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    if (canvas.width !== src.width || canvas.height !== src.height) return;

    const out = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
    const area = transform.region.w * transform.region.h;
    this.warpThroughGrid(src, out, transform, fast && area > this.LT_FAST_PREVIEW_PIXELS ? 2 : 1);
    ctx.putImageData(out, 0, 0);
  }

  // ----- Applying -----

  /**
   * Bake the warp into the canvas. Unlike the perspective transform this
   * really does change the pixels, so the effect base is warped along with it
   * and the warp is recorded for later re-renders.
   */
  async confirmLocalTransform(item: CanvasItem): Promise<void> {
    const src = item._localTransformSrc;
    const transform = item.localTransform;

    if (!src || !transform || !this.hasLocalTransformEdits(transform)) {
      this.cancelLocalTransform(item);
      return;
    }

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) {
      this.cancelLocalTransform(item);
      return;
    }

    this.setLoading(true);
    // Wait a tick so the spinner becomes visible before the heavy work starts
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    try {
      const warped = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
      this.warpThroughGrid(src, warped, transform, 1);
      ctx.putImageData(warped, 0, 0);

      // Warp the effect base along with it so threshold/tint keep computing
      // from the correct source image afterwards.
      const base = item.originalImageData;
      if (base && base.width === src.width && base.height === src.height) {
        const warpedBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height);
        this.warpThroughGrid(base, warpedBase, transform, 1);
        item.originalImageData = warpedBase;
      } else {
        item.originalImageData = new ImageData(
          new Uint8ClampedArray(warped.data), warped.width, warped.height
        );
      }

      // Remember it so the warp survives a re-render (page change, resize) —
      // living on the canvas alone it would be discarded.
      this.rememberLocalTransform(item, transform, canvas.width, canvas.height);
    } finally {
      this.setLoading(false);
    }

    this.endLocalTransform(item);
  }

  /** Has anything actually been moved? */
  private hasLocalTransformEdits(transform: LocalTransform): boolean {
    return transform.points.some(row =>
      row.some(p => p.dstX !== p.srcX || p.dstY !== p.srcY)
    );
  }

  // ===== AUTOMATIC ALIGNMENT =====
  //
  // Puts every other source into the reference's pixel grid, so that from
  // here on "same position" means the same thing in both images. That shared
  // grid is what any later difference detection depends on.
  //
  // Two steps, deliberately kept apart: the global one corrects scanning
  // (scale, rotation, offset), the local one corrects paper that did not stay
  // flat. The local one is optional because it is also the one that can do
  // damage — see `refineAlignment`.

  // Two marks on the same scale, because "do I trust this" and "is this
  // usable at all" are different questions. Measured against scans of one
  // print, a correct estimate lands between 0.8 and 1.0; two unrelated images
  // land near 0.1. In between lies everything that is right but hard —
  // foxing, bleed-through, a page that was photographed rather than scanned.
  // Refusing that band outright is what made the button look dead, so it is
  // applied and flagged instead, and the user decides by looking.

  /** Below this the estimate did not lock on; it is offered, not applied. */
  readonly ALIGN_MIN_SCORE = 0.3;
  /** Below this it is applied but marked as needing a look. */
  readonly ALIGN_TRUST_SCORE = 0.6;

  /**
   * Staff height the measurement wants, in pixels.
   *
   * The scale between two sources is read off the staff height, so that
   * height is the ruler the whole alignment is built on. Displayed, a page
   * sits at whatever width the window gives it — around 900 px, where a staff
   * is under five pixels tall and the ruler has about four marks on it. Two
   * scans then differ by less than one mark, and the search settles on a
   * scale that lays each staff line on its neighbour: the page looks aligned
   * and is one line out. Measured against these scans the answer becomes
   * stable from roughly six pixels upwards, so nine leaves room.
   */
  readonly ALIGN_TARGET_STAFF_PX = 9;
  /** Ceiling for one measurement, so a 50-megapixel scan cannot stall it. */
  readonly ALIGN_MAX_MEASURE_PIXELS = 4_000_000;
  /** Nodes of the refinement grid. Coarse on purpose, see `refineAlignment`. */
  readonly ALIGN_FIELD_ROWS = 5;
  readonly ALIGN_FIELD_COLS = 4;

  alignmentReferenceId: string | null = null;
  alignmentReports: AlignmentReport[] = [];
  isAligning = false;

  /** Source everything else is aligned onto; the back-most layer by default. */
  get alignmentReference(): CanvasItem | null {
    return this.items.find(i => i.id === this.alignmentReferenceId) ?? this.items[0] ?? null;
  }

  setAlignmentReference(id: string): void {
    this.alignmentReferenceId = id;
    this.alignmentReports = [];
    this.cdr.detectChanges();
  }

  /**
   * Only the sources that need the user's attention.
   *
   * A line per source after every run was noise: the ordinary case is that
   * it worked, and that is visible on the page itself — far better than any
   * number, since the score means little on a page of empty staves. What is
   * not visible is a source that was left where it was, so those keep their
   * line, and with it the button that applies the measurement anyway.
   */
  get unappliedReports(): AlignmentReport[] {
    return this.alignmentReports.filter(report => !report.applied);
  }

  get canAutoAlign(): boolean {
    return this.items.length >= 2 && !this.isAligning && !!this.alignmentReference;
  }

  /**
   * Measure and apply the global alignment of every other source onto the
   * reference. Sources whose estimate does not convince are reported with
   * their score and left untouched — a wrong alignment is worse than none,
   * because it quietly invents differences and hides real ones.
   */
  async autoAlignAll(): Promise<void> {
    const reference = this.alignmentReference;
    if (!reference || !this.canAutoAlign) return;

    this.isAligning = true;
    this.alignmentReports = [];
    this.setLoading(true);
    // Let the spinner paint before the measurement blocks the thread.
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    try {
      // Everything is measured against the scan as it was imported, so that
      // is what has to be on the canvas when the result is applied.
      await this.undoAppliedAlignment(reference);

      for (const item of this.items) {
        if (item === reference) continue;
        await this.undoAppliedAlignment(item);
        // Both sides are read together, because what one of them can manage
        // decides what the other should be read at — see `readAlignmentPair`.
        const pair = await this.readAlignmentPair(reference, item);
        this.alignmentReports.push(
          this.alignItemToReference(item, reference, pair.reference, pair.moving)
        );
      }
    } finally {
      this.isAligning = false;
      this.setLoading(false);
    }

    this.refreshLayerPreview(reference);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  private alignItemToReference(
    item: CanvasItem,
    reference: CanvasItem,
    referenceSource: AlignmentSource | null,
    movingSource: AlignmentSource | null
  ): AlignmentReport {
    const report: AlignmentReport = {
      itemId: item.id,
      fileName: item.fileName,
      kind: 'global',
      applied: false,
      score: 0,
      scalePercent: 0,
      rotationDeg: 0,
      shiftX: 0,
      shiftY: 0,
      note: '',
    };

    const movingImage = this.readAlignmentSource(item);
    if (!referenceSource || !movingSource || !movingImage) {
      report.note = 'Image data not readable';
      return report;
    }

    // One source that cannot be measured must not take the whole run down
    // with it — the others still deserve their alignment, and the reason has
    // to reach the panel instead of only the console.
    let result: ReturnType<typeof estimateAlignment>;
    try {
      result = estimateAlignment(referenceSource.image, movingSource.image);
    } catch (error) {
      console.error('Alignment failed:', item.fileName, error);
      report.note = 'Measurement failed';
      return report;
    }
    const t = this.toCanvasTransform(result.transform, referenceSource, movingSource);

    report.score = result.score;
    report.scalePercent = (t.scale - 1) * 100;
    report.widthPercent = ((t.aspect ?? 1) - 1) * 100;
    report.leanPercent = (t.shear ?? 0) * 100;
    report.measuredWidth = movingSource.image.width;
    report.measuredReferenceWidth = referenceSource.image.width;
    if (referenceSource.fellBack || movingSource.fellBack) {
      report.note = 'Measured on the canvas — the file could not be read again';
    }
    report.rotationDeg = (t.rotation * 180) / Math.PI;
    report.shiftX = Math.round(t.tx);
    report.shiftY = Math.round(t.ty);
    // Kept so the panel can offer the measurement that was not trusted
    // instead of throwing it away — see `applyReportedAlignment`.
    report.transform = t;

    // An anchored estimate was placed by pairing the staves, which a page of
    // empty staves does not reward with much ink overlap — see `anchored`.
    // Judging it by the overlap alone would throw away the one result that
    // page can have.
    if (result.score < this.ALIGN_MIN_SCORE && !result.anchored) {
      report.note = 'Did not lock on — apply it anyway only if the preview looks right';
      return report;
    }
    if (result.score < this.ALIGN_TRUST_SCORE) {
      report.uncertain = true;
      report.note = result.anchored
        ? 'Placed by the staff layout — little ink in common, please check'
        : 'Little agreement — applied, please check';
    } else if (result.warnings.includes('staff-metrics-unavailable')) {
      report.note = 'No staves found, scale guessed from the page';
    }

    report.applied = this.applyAlignment(item, reference, t, movingImage);
    if (!report.applied) report.note = 'Canvas not ready — nothing applied';
    return report;
  }

  /**
   * Apply an estimate the automatic run did not trust.
   *
   * The score says how much ink ended up on top of ink, and there is material
   * it is simply pessimistic about: heavy foxing, show-through from the back,
   * a page photographed at an angle. The measurement can still be right, and
   * the one thing better than the score at judging it is the user looking at
   * the two layers. So the number stays as it is, and the decision moves to
   * where it can actually be made.
   */
  applyReportedAlignment(report: AlignmentReport): void {
    const reference = this.alignmentReference;
    const item = this.items.find(i => i.id === report.itemId);
    if (!reference || !item || !report.transform || report.applied) return;

    const movingImage = this.readAlignmentSource(item);
    if (!movingImage) {
      report.note = 'Image data not readable';
      this.cdr.detectChanges();
      return;
    }

    report.applied = this.applyAlignment(item, reference, report.transform, movingImage);
    report.uncertain = report.applied;
    report.note = report.applied
      ? 'Applied by hand — compare the staff lines'
      : 'Canvas not ready — nothing applied';

    this.refreshLayerPreview(reference);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  /**
   * Read a source at a resolution the measurement can work with, rather than
   * at the one it happens to be displayed at.
   *
   * A scan arrives with four thousand pixels across and is drawn at nine
   * hundred. Everything the alignment needs is in the difference: at display
   * size a staff is four pixels tall, and the staff height is what the scale
   * between two sources is read from. So the page is rendered again, large
   * enough for that ruler to have marks on it — see ALIGN_TARGET_STAFF_PX —
   * and `factor` records how much larger, so the result can be carried back
   * into the coordinates the canvases actually use.
   */
  private async readAlignmentSourceForMeasuring(
    item: CanvasItem,
    targetStaffHeight: number
  ): Promise<AlignmentSource | null> {
    const displayed = this.readAlignmentSource(item);
    if (!displayed) return null;

    const staff = estimateStaffMetrics(buildInkMask(displayed))?.staffHeight ?? 0;
    const factor = staff > 0
      ? Math.max(1, Math.min(targetStaffHeight / staff, this.measuringHeadroom(item, displayed)))
      : 1;

    // Read again from the file even when nothing is gained in size. What is
    // on the canvas carries whatever threshold and tint the user set on it,
    // and a threshold set for reading can thin the staff lines away — the
    // alignment has to measure the scan, not the view of it.
    const measured = await this.renderSourceAtWidth(item, Math.round(displayed.width * factor));
    if (!measured) return { image: displayed, factor: 1, fellBack: true };
    return { image: measured, factor: measured.width / displayed.width, fellBack: false };
  }

  /** How much larger than displayed a source may be read: file and budget. */
  private measuringHeadroom(item: CanvasItem, displayed: ImageData): number {
    const budget = Math.sqrt(
      this.ALIGN_MAX_MEASURE_PIXELS / (displayed.width * displayed.height)
    );
    // A PDF can be rendered at any size; a photograph cannot be enlarged
    // beyond what was photographed without inventing the extra pixels.
    const native = item.type === 'pdf'
      ? Infinity
      : (item.sourceWidth ?? displayed.width) / displayed.width;
    return Math.max(1, Math.min(budget, native));
  }

  /**
   * Put a source back the way it was imported, if an alignment has been laid
   * on it.
   *
   * Aligning twice must mean the same as aligning once. It did not: the
   * measurement reads the file, while the result is applied to what is on
   * the canvas — and after a first run that canvas already carries the
   * alignment. The second run then laid the same correction on top of the
   * first, the third on top of that, and each click moved the page further
   * from where it belonged.
   *
   * The warps go with it. They were drawn in the grid the old alignment
   * made; in a new one they would land somewhere else entirely. Threshold
   * and tint are left alone — they are the user's reading of the page, not
   * part of its geometry.
   */
  private async undoAppliedAlignment(item: CanvasItem): Promise<void> {
    if (!this.getCommittedAlignment(item)) return;

    this.clearCommittedAlignment(item);
    this.clearCommittedLocalTransforms(item);

    if (item.type === 'pdf') {
      await this.renderPDFPage(item);
      return;
    }
    await this.rerenderImageToFit(item);
  }

  /**
   * Read both sides of a comparison at one and the same staff height.
   *
   * Not merely each as large as it can manage: the two have to be read at
   * the same *scale of detail*. One page read at nine pixels a staff against
   * the other at four is the worst of both — the small one's staves are
   * measured coarsely, and everything the match is built on comes from that
   * coarse measurement. So whichever side can manage less sets the height
   * for both, and the comparison stays like for like.
   */
  private async readAlignmentPair(
    reference: CanvasItem,
    moving: CanvasItem
  ): Promise<{ reference: AlignmentSource | null; moving: AlignmentSource | null }> {
    const displayedReference = this.readAlignmentSource(reference);
    const displayedMoving = this.readAlignmentSource(moving);
    if (!displayedReference || !displayedMoving) return { reference: null, moving: null };

    const referenceStaff =
      estimateStaffMetrics(buildInkMask(displayedReference))?.staffHeight ?? 0;
    const movingStaff = estimateStaffMetrics(buildInkMask(displayedMoving))?.staffHeight ?? 0;

    let target = this.ALIGN_TARGET_STAFF_PX;
    if (referenceStaff > 0) {
      target = Math.min(
        target, referenceStaff * this.measuringHeadroom(reference, displayedReference)
      );
    }
    if (movingStaff > 0) {
      target = Math.min(target, movingStaff * this.measuringHeadroom(moving, displayedMoving));
    }

    return {
      reference: await this.readAlignmentSourceForMeasuring(reference, target),
      moving: await this.readAlignmentSourceForMeasuring(moving, target),
    };
  }

  /**
   * Carry a transform measured between two enlarged sources back into the
   * coordinates of the canvases it will be applied to.
   *
   * Both sides were enlarged, and not necessarily by the same amount: the
   * shift shrinks by the reference's factor, while the scale also has to
   * account for the moving source having been enlarged differently.
   */
  private toCanvasTransform(
    transform: SimilarityTransform,
    reference: AlignmentSource,
    moving: AlignmentSource
  ): SimilarityTransform {
    return {
      scale: (transform.scale * moving.factor) / reference.factor,
      // A ratio between the two axes, and both sides were enlarged the same
      // way in each direction — it carries over untouched.
      aspect: transform.aspect,
      // Pixels of x per pixel of y — a ratio, and the two sides were
      // enlarged alike, so it carries over untouched as well.
      shear: transform.shear,
      rotation: transform.rotation,
      tx: transform.tx / reference.factor,
      ty: transform.ty / reference.factor,
    };
  }

  /**
   * Draw a source into an offscreen canvas at the given width. Offscreen on
   * purpose: the visible canvas keeps the resolution it is displayed at, and
   * nothing the user sees moves because something is being measured.
   */
  private async renderSourceAtWidth(item: CanvasItem, width: number): Promise<ImageData | null> {
    try {
      if (item.type === 'pdf') {
        const page = await item.pdfDoc.getPage(item.currentPage);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: width / base.width });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      }

      if (!item.src) return null;
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error('Image reload failed'));
        element.src = item.src!;
      });

      const height = Math.round((image.naturalHeight / image.naturalWidth) * width);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(image, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height);
    } catch (error) {
      console.warn('Measuring render failed, using the displayed size:', item.fileName, error);
      return null;
    }
  }

  /**
   * The effect base is preferred over the visible canvas: threshold and tint
   * may be set differently per source, and the alignment should be measured
   * on the scan itself, not on how it is currently displayed.
   */
  private readAlignmentSource(item: CanvasItem): ImageData | null {
    if (item.originalImageData) return item.originalImageData;

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || !this.canReadImageData(canvas.width, canvas.height)) return null;
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }

  /**
   * Resample the item into the reference's grid and put its frame exactly on
   * the reference's. Afterwards both canvases hold the same page at the same
   * pixel coordinates.
   */
  private applyAlignment(
    item: CanvasItem,
    reference: CanvasItem,
    transform: SimilarityTransform,
    movingImage: ImageData
  ): boolean {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    const referenceCanvas = document.getElementById(reference.canvasId) as HTMLCanvasElement | null;
    if (!canvas || !ctx || !referenceCanvas) return false;

    const targetWidth = referenceCanvas.width;
    const targetHeight = referenceCanvas.height;

    const sourceWidth = movingImage.width;
    const sourceHeight = movingImage.height;

    const resampled = resampleImage(movingImage, targetWidth, targetHeight, transform);
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.putImageData(new ImageData(resampled.data, targetWidth, targetHeight), 0, 0);

    // The effect base has to make the same move, otherwise threshold and tint
    // would keep recomputing from the unaligned scan.
    item.originalImageData = new ImageData(
      new Uint8ClampedArray(resampled.data), targetWidth, targetHeight
    );

    item.width = targetWidth;
    item.height = targetHeight;
    item.wrapperWidth = reference.wrapperWidth ?? targetWidth;
    item.zoom = reference.zoom ?? 1;
    item.panX = reference.panX ?? 0;
    item.panY = reference.panY ?? 0;
    item.posX = reference.posX;
    item.posY = reference.posY;

    this.applyPosition(item);
    this.applyWidth(item);
    this.rememberAlignment(item, {
      transform, sourceWidth, sourceHeight, targetWidth, targetHeight,
    });

    if (item.effectsApplied) this.applyEffects(item);
    this.updateLayerPreviewFromCanvas(item, canvas);
    return true;
  }

  /**
   * Correct the residual, uneven offset left by the global step — the drift
   * of paper that has shrunk or buckled.
   *
   * The grid is deliberately coarse and the search radius deliberately small.
   * A dense field with a generous radius would align individual symbols, and
   * then a note that really was changed would be pulled on top of the one it
   * replaced: the tool would erase exactly what it exists to find.
   */
  async refineAlignment(): Promise<void> {
    const reference = this.alignmentReference;
    if (!reference || !this.canAutoAlign) return;

    this.isAligning = true;
    this.setLoading(true);
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    // Every source gets a line, including the ones nothing could be done for:
    // a step that silently does nothing is indistinguishable from a broken
    // button.
    const reports: AlignmentReport[] = [];

    try {
      const referenceImage = this.readAlignmentSource(reference);
      if (!referenceImage) {
        reports.push(this.makeRefinementReport(reference, 'Image data not readable'));
        return;
      }

      for (const item of this.items) {
        if (item === reference) continue;

        const movingImage = this.readAlignmentSource(item);
        if (!movingImage) {
          reports.push(this.makeRefinementReport(item, 'Image data not readable'));
          continue;
        }
        if (movingImage.width !== referenceImage.width ||
            movingImage.height !== referenceImage.height) {
          reports.push(this.makeRefinementReport(
            item, 'Not in the reference grid — run “Align to reference” first'
          ));
          continue;
        }

        const radius = this.localFieldSearchRadius(referenceImage);
        const field = estimateLocalField(
          referenceImage, movingImage,
          { scale: 1, rotation: 0, tx: 0, ty: 0 },
          this.ALIGN_FIELD_ROWS, this.ALIGN_FIELD_COLS, radius
        );

        const nodes = field.flat();
        const measured = nodes.filter(node => node.confidence > 0).length;
        const report = this.makeRefinementReport(item, '');
        report.score = nodes.length
          ? nodes.reduce((sum, n) => sum + n.confidence, 0) / nodes.length
          : 0;
        report.shiftX = Math.round(Math.max(...nodes.map(n => Math.abs(n.dx)), 0) * 10) / 10;
        report.shiftY = Math.round(Math.max(...nodes.map(n => Math.abs(n.dy)), 0) * 10) / 10;
        report.measuredNodes = measured;
        report.totalNodes = nodes.length;

        // A node over an empty staff cannot be measured and is filled in from
        // its neighbours. A few of those are fine; a page where most of the
        // grid is guessed would be warped on the strength of guesses, which
        // is the one thing this step must not do — the differences it would
        // invent are exactly what the tool exists to find.
        if (measured < nodes.length * 0.6) {
          report.note = `Only ${measured} of ${nodes.length} points could be measured — too little to warp by`;
          reports.push(report);
          continue;
        }

        report.applied = this.applyDisplacementField(item, field);
        if (!report.applied) report.note = 'No paper drift left to correct';
        reports.push(report);
      }
    } finally {
      this.alignmentReports = reports;
      this.isAligning = false;
      this.setLoading(false);
    }

    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  /** Skeleton of a refinement line; scale and rotation stay at zero — this
   *  step moves paper locally, it does not rescale or turn the page. */
  private makeRefinementReport(item: CanvasItem, note: string): AlignmentReport {
    return {
      itemId: item.id,
      fileName: item.fileName,
      kind: 'local',
      applied: false,
      score: 0,
      scalePercent: 0,
      rotationDeg: 0,
      shiftX: 0,
      shiftY: 0,
      note,
    };
  }

  /**
   * How far a grid node may pull, in pixels.
   *
   * Under one staff height, and for a hard reason: at exactly one staff
   * height a line lands on its neighbour, and the page looks beautifully
   * aligned while every note is read a step too high. Below that, the worst
   * a node can do is blur.
   *
   * The second reason is newer. Since the global step takes out scale,
   * width, lean and rotation, what reaches this one is a pixel or three —
   * measured over three page pairs: at most 2.9 px, median 1.2. A search
   * window far wider than the error it corrects is an invitation to lock
   * onto the wrong thing.
   */
  private localFieldSearchRadius(reference: ImageData): number {
    const staff = estimateStaffMetrics(buildInkMask(reference))?.staffHeight ?? 0;
    if (staff <= 0) return 3;
    return Math.max(2, Math.round(staff * 0.8));
  }

  /**
   * Turn a displacement field into a warp over the whole page and commit it
   * through the existing local-transformation machinery, so it is stored and
   * re-applied like any other warp.
   */
  private applyDisplacementField(
    item: CanvasItem,
    field: { x: number; y: number; dx: number; dy: number; confidence: number }[][]
  ): boolean {
    // The field is measured to a fraction of a pixel, so "did it move" cannot
    // be a test against zero any more — a twentieth of a pixel is noise, not
    // drift, and warping the page for it would only cost sharpness.
    const moved = field.flat().some(n => Math.abs(n.dx) >= 0.05 || Math.abs(n.dy) >= 0.05);
    if (!moved) return false;

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || !this.canReadImageData(canvas.width, canvas.height)) return false;

    const rows = field.length;
    const cols = field[0].length;
    const width = canvas.width;
    const height = canvas.height;

    // The lasso covers the whole page: this warp is not a local repair but a
    // correction of the entire sheet.
    const lasso: Point2D[] = [
      { x: 0, y: 0 }, { x: width - 1, y: 0 },
      { x: width - 1, y: height - 1 }, { x: 0, y: height - 1 },
    ];

    // Grid nodes pinned to the page edges, so the warp has no untreated
    // border where content would jump.
    const points: WarpPoint[][] = [];
    for (let r = 0; r < rows; r++) {
      const row: WarpPoint[] = [];
      for (let c = 0; c < cols; c++) {
        const node = field[r][c];
        const dstX = (c * (width - 1)) / (cols - 1);
        const dstY = (r * (height - 1)) / (rows - 1);
        // Content currently sitting at dst - d belongs at dst.
        row.push({ srcX: dstX - node.dx, srcY: dstY - node.dy, dstX, dstY });
      }
      points.push(row);
    }

    const transform: LocalTransform = {
      lasso,
      freePoints: [],
      freeLines: [],
      bounds: { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 },
      region: { x: 0, y: 0, w: width, h: height },
      rows,
      cols,
      points,
      feather: 2,
    };
    this.updateLocalTransformRegion(item, transform);

    const source = ctx.getImageData(0, 0, width, height);
    const warped = new ImageData(new Uint8ClampedArray(source.data), width, height);
    this.warpThroughGrid(source, warped, transform, 1);
    ctx.putImageData(warped, 0, 0);

    const base = item.originalImageData;
    if (base && base.width === width && base.height === height) {
      const warpedBase = new ImageData(new Uint8ClampedArray(base.data), width, height);
      this.warpThroughGrid(base, warpedBase, transform, 1);
      item.originalImageData = warpedBase;
    }

    this.rememberLocalTransform(item, transform, width, height);
    if (item.effectsApplied) this.applyEffects(item);
    this.refreshLayerPreview(item);
    return true;
  }

  // ----- Storing and re-applying the alignment -----

  private getCommittedAlignment(item: CanvasItem): CommittedAlignment | null {
    if (item.type === 'pdf') {
      return item.committedAlignmentByPage?.get(item.currentPage) ?? null;
    }
    return item.committedAlignment ?? null;
  }

  private rememberAlignment(item: CanvasItem, committed: CommittedAlignment): void {
    if (item.type === 'pdf') {
      if (!item.committedAlignmentByPage) {
        item.committedAlignmentByPage = new Map<number, CommittedAlignment>();
      }
      item.committedAlignmentByPage.set(item.currentPage, committed);
      return;
    }
    item.committedAlignment = committed;
  }

  private clearCommittedAlignment(item: CanvasItem): void {
    if (item.type === 'pdf') {
      item.committedAlignmentByPage?.delete(item.currentPage);
      return;
    }
    item.committedAlignment = undefined;
  }

  /**
   * Lay the alignment back onto a freshly rendered canvas, before the warps.
   * Runs at whatever resolution the canvas now has, so a page rendered at a
   * different size keeps its alignment.
   */
  private reapplyCommittedAlignment(item: CanvasItem, canvas: HTMLCanvasElement): void {
    const committed = this.getCommittedAlignment(item);
    if (!committed || committed.sourceWidth <= 0) return;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || !this.canReadImageData(canvas.width, canvas.height)) return;

    const k = canvas.width / committed.sourceWidth;
    const targetWidth = Math.max(1, Math.round(committed.targetWidth * k));
    const targetHeight = Math.max(1, Math.round(committed.targetHeight * k));
    // Every part of the transform has to come along, not just the parts that
    // existed when this was written. Width and lean are ratios and carry over
    // untouched; only the shift is in pixels and scales with the canvas.
    // Leaving the width out cost 0.9 % — a page that sat exactly right while
    // it was small and slid apart as soon as it grew.
    const scaled: SimilarityTransform = {
      scale: committed.transform.scale,
      aspect: committed.transform.aspect,
      shear: committed.transform.shear,
      rotation: committed.transform.rotation,
      tx: committed.transform.tx * k,
      ty: committed.transform.ty * k,
    };

    const source = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const resampled = resampleImage(source, targetWidth, targetHeight, scaled);

    canvas.width = targetWidth;
    canvas.height = targetHeight;
    ctx.clearRect(0, 0, targetWidth, targetHeight);
    ctx.putImageData(new ImageData(resampled.data, targetWidth, targetHeight), 0, 0);

    item.width = targetWidth;
    item.height = targetHeight;
  }

  // ----- Keeping committed warps and re-applying them -----

  /** Warps for the current state: per page for a PDF, per item for an image. */
  private getCommittedLocalTransforms(item: CanvasItem): CommittedLocalTransform[] {
    if (item.type === 'pdf') {
      return item.committedLocalTransformsByPage?.get(item.currentPage) ?? [];
    }
    return item.committedLocalTransforms ?? [];
  }

  /** Store a committed warp — per page for PDFs, per item for images. */
  private rememberLocalTransform(
    item: CanvasItem,
    transform: LocalTransform,
    canvasWidth: number,
    canvasHeight: number
  ): void {
    const entry: CommittedLocalTransform = {
      transform: this.cloneLocalTransform(transform),
      canvasWidth,
      canvasHeight,
    };

    if (item.type === 'pdf') {
      if (!item.committedLocalTransformsByPage) {
        item.committedLocalTransformsByPage = new Map<number, CommittedLocalTransform[]>();
      }
      const list = item.committedLocalTransformsByPage.get(item.currentPage) ?? [];
      list.push(entry);
      item.committedLocalTransformsByPage.set(item.currentPage, list);
      return;
    }

    item.committedLocalTransforms = [...(item.committedLocalTransforms ?? []), entry];
  }

  /** Forget the warps of the current state, e.g. on 'restore original'. */
  private clearCommittedLocalTransforms(item: CanvasItem): void {
    if (item.type === 'pdf') {
      item.committedLocalTransformsByPage?.delete(item.currentPage);
      return;
    }
    item.committedLocalTransforms = undefined;
  }

  /**
   * Deep copy without the mask — the mask is recomputed on demand. The
   * hand-placed points and lines are left behind on purpose: what they do is
   * already baked into the grid, and a committed warp is only ever replayed,
   * never edited again.
   */
  private cloneLocalTransform(transform: LocalTransform): LocalTransform {
    return {
      lasso: transform.lasso.map(p => ({ x: p.x, y: p.y })),
      bounds: { ...transform.bounds },
      region: { ...transform.region },
      rows: transform.rows,
      cols: transform.cols,
      points: transform.points.map(row => row.map(p => ({ ...p }))),
      freePoints: [],
      freeLines: [],
      feather: transform.feather,
    };
  }

  /**
   * Rescale a committed warp to the current canvas size. After a resize or a
   * page change a page may be rendered at a different resolution than when
   * the warp was applied, while its coordinates are in the pixels of back then.
   */
  private scaleCommittedLocalTransform(
    item: CanvasItem,
    committed: CommittedLocalTransform,
    width: number,
    height: number
  ): LocalTransform | null {
    if (committed.canvasWidth <= 0 || committed.canvasHeight <= 0) return null;

    const sx = width / committed.canvasWidth;
    const sy = height / committed.canvasHeight;
    const transform = this.cloneLocalTransform(committed.transform);

    if (sx !== 1 || sy !== 1) {
      transform.lasso = transform.lasso.map(p => ({ x: p.x * sx, y: p.y * sy }));
      transform.bounds = {
        minX: transform.bounds.minX * sx,
        maxX: transform.bounds.maxX * sx,
        minY: transform.bounds.minY * sy,
        maxY: transform.bounds.maxY * sy,
      };
      transform.points = transform.points.map(row => row.map(p => ({
        srcX: p.srcX * sx, srcY: p.srcY * sy,
        dstX: p.dstX * sx, dstY: p.dstY * sy,
      })));
      transform.feather = Math.max(1, transform.feather * Math.min(sx, sy));
    }

    this.updateLocalTransformRegion(item, transform);
    return transform.region.w > 0 && transform.region.h > 0 ? transform : null;
  }

  /**
   * After a re-render the canvas holds the raw pixels again. This lays the
   * committed warps back on top, in the order they were applied, before
   * anyone reads the effect base.
   */
  private reapplyCommittedLocalTransforms(item: CanvasItem, canvas: HTMLCanvasElement): void {
    const committedList = this.getCommittedLocalTransforms(item);
    if (!committedList.length) return;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || !this.canReadImageData(canvas.width, canvas.height)) return;

    let current = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let applied = false;

    for (const committed of committedList) {
      const transform = this.scaleCommittedLocalTransform(
        item, committed, canvas.width, canvas.height
      );
      if (!transform) continue;
      const warped = new ImageData(
        new Uint8ClampedArray(current.data), current.width, current.height
      );
      this.warpThroughGrid(current, warped, transform, 1);
      current = warped;
      applied = true;
    }

    if (applied) ctx.putImageData(current, 0, 0);
  }

  // ----- Geometry for the template -----

  /** Size of the canvas bitmap — the coordinate space every warp lives in. */
  private getImagePixelSize(item: CanvasItem): { w: number; h: number } {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    return {
      w: canvas?.width || item.width || 0,
      h: canvas?.height || item.height || 0,
    };
  }

  /** Screen coordinates → image pixels, undoing pan and zoom. */
  private viewportPointToImage(
    item: CanvasItem,
    viewport: HTMLElement,
    clientX: number,
    clientY: number
  ): Point2D {
    const rect = viewport.getBoundingClientRect();
    const zoom = this.getZoomScale(item);
    return {
      x: (clientX - rect.left - (item.panX ?? 0)) / zoom,
      y: (clientY - rect.top - (item.panY ?? 0)) / zoom,
    };
  }

  /** Keep a point inside the image so the outline cannot leave it. */
  private clampToImage(item: CanvasItem, p: Point2D): Point2D {
    const { w, h } = this.getImagePixelSize(item);
    return { x: Math.max(0, Math.min(w, p.x)), y: Math.max(0, Math.min(h, p.y)) };
  }

  /** Lasso — finished or in progress — as an SVG point list in screen coordinates. */
  getLassoPoints(item: CanvasItem): string {
    const points = this.lassoDraw?.item === item
      ? this.lassoDraw.points
      : item.localTransform?.lasso;
    if (!points?.length) return '';

    const zoom = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;
    return points.map(p => `${panX + p.x * zoom},${panY + p.y * zoom}`).join(' ');
  }

  /** Grid as SVG polylines in screen coordinates, for the overlay. */
  getWarpGridLines(item: CanvasItem): string[] {
    const transform = item.localTransform;
    if (!transform) return [];

    const zoom = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;
    const toScreen = (p: WarpPoint) => `${panX + p.dstX * zoom},${panY + p.dstY * zoom}`;

    const lines: string[] = [];
    for (let r = 0; r < transform.rows; r++) {
      lines.push(transform.points[r].map(toScreen).join(' '));
    }
    for (let c = 0; c < transform.cols; c++) {
      lines.push(transform.points.map(row => toScreen(row[c])).join(' '));
    }
    return lines;
  }

  /** Draggable grid points in screen coordinates; `moved` styles the used ones. */
  getWarpHandles(item: CanvasItem): { row: number; col: number; x: number; y: number; moved: boolean }[] {
    const transform = item.localTransform;
    if (!transform) return [];

    const zoom = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;
    const handles: { row: number; col: number; x: number; y: number; moved: boolean }[] = [];

    for (let r = 0; r < transform.rows; r++) {
      for (let c = 0; c < transform.cols; c++) {
        const p = transform.points[r][c];
        handles.push({
          row: r,
          col: c,
          x: panX + p.dstX * zoom,
          y: panY + p.dstY * zoom,
          moved: p.dstX !== p.srcX || p.dstY !== p.srcY,
        });
      }
    }
    return handles;
  }

  /** Stroke in progress with the line tool, in screen coordinates. */
  getFreeLineDrawPoints(item: CanvasItem): string {
    if (this.freeLineDraw?.item !== item) return '';
    return this.toScreenPoints(item, this.freeLineDraw.points);
  }

  /** Each hand-drawn line as it stands now, in screen coordinates. */
  getFreeLinePaths(item: CanvasItem): { id: string; points: string }[] {
    const transform = item.localTransform;
    if (!transform) return [];

    return transform.freeLines.map(line => ({
      id: line.id,
      points: this.toScreenPoints(
        item,
        line.points.map(p => ({ x: p.dstX, y: p.dstY }))
      ),
    }));
  }

  /**
   * Every hand-placed control point in screen coordinates. `line` comes
   * along so a right-click can take the whole line with it — removing a
   * drawn line one point at a time would be busywork.
   */
  getFreeHandles(item: CanvasItem): {
    id: string;
    point: FreePoint;
    line?: FreeLine;
    x: number;
    y: number;
    moved: boolean;
  }[] {
    const transform = item.localTransform;
    if (!transform) return [];

    const zoom = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;
    const toHandle = (point: FreePoint, line?: FreeLine) => ({
      id: point.id,
      point,
      line,
      x: panX + point.dstX * zoom,
      y: panY + point.dstY * zoom,
      moved: point.dstX !== point.homeX || point.dstY !== point.homeY,
    });

    return [
      ...transform.freePoints.map(point => toHandle(point)),
      ...transform.freeLines.flatMap(line => line.points.map(point => toHandle(point, line))),
    ];
  }

  hasFreeControlPoints(item: CanvasItem): boolean {
    const transform = item.localTransform;
    if (!transform) return false;
    return transform.freePoints.length > 0 || transform.freeLines.length > 0;
  }

  private toScreenPoints(item: CanvasItem, points: Point2D[]): string {
    const zoom = this.getZoomScale(item);
    const panX = item.panX ?? 0;
    const panY = item.panY ?? 0;
    return points.map(p => `${panX + p.x * zoom},${panY + p.y * zoom}`).join(' ');
  }

  /** Instruction text of the mode bar, depending on the step and the tool. */
  getLocalTransformHint(item: CanvasItem): string {
    if (!item.localTransform) {
      return 'Draw a line around the area you want to straighten.';
    }
    if (this.ltTool === 'point') {
      return 'Click to set a point of your own, then drag it. A point left in place holds its surroundings.';
    }
    if (this.ltTool === 'line') {
      return 'Draw a line along a feature that should be straight, then drag the part that is off.';
    }
    return 'Drag points to warp · double-click a point to reset it · drag empty space to pan the view.';
  }

  /**
   * Back to the imported state: drop perspective and committed warps, reload
   * the source and redetermine the effect defaults from it.
   */
  async restoreOriginalImage(item: CanvasItem): Promise<void> {
    if (item.localTransformMode) this.endLocalTransform(item);
    item.perspectiveMode = false;
    item.perspectiveCorners = undefined;
    item.committedPerspectiveCorners = undefined;
    // Clear before redrawing, otherwise they would be laid on again right away.
    this.clearCommittedLocalTransforms(item);
    this.clearCommittedAlignment(item);
    this.alignmentReports = this.alignmentReports.filter(r => r.itemId !== item.id);

    if (item.type === 'pdf') {
      item.committedPerspectiveByPage?.delete(item.currentPage);

      // Reload the page (raw), then re-detect and apply the effects
      await this.renderPDFPage(item, false);

      const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
      const ctx = canvas?.getContext('2d', { willReadFrequently: true });
      if (canvas && ctx && this.canReadImageData(canvas.width, canvas.height)) {
        const fresh = ctx.getImageData(0, 0, canvas.width, canvas.height);
        item.originalImageData = fresh;
        item.effectMode = this.detectRecommendedEffectMode(fresh);
        item.whiteThreshold = this.computeOtsuThreshold(fresh);
        item.tintStrength = 0;
        item.pixelOpacity = 255;
        item.effectsApplied = true;
        this.applyEffects(item);
      }
    } else {
      const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
      const ctx = canvas?.getContext('2d', { willReadFrequently: true });
      if (canvas && ctx && item.src) {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('Image reload failed'));
          img.src = item.src!;
        });

        const w = item.width ?? img.naturalWidth;
        const h = item.height ?? img.naturalHeight;
        canvas.width = w;
        canvas.height = h;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        if (this.canReadImageData(w, h)) {
          const fresh = ctx.getImageData(0, 0, w, h);
          item.originalImageData = fresh;
          item.effectMode = this.detectRecommendedEffectMode(fresh);
          item.whiteThreshold = this.computeOtsuThreshold(fresh);
          item.tintStrength = 0;
          item.pixelOpacity = 255;
          item.effectsApplied = true;
          this.applyEffects(item);
        }
      }
    }

    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  // ----- Export -----

  /** Not implemented yet — the sidebar entry is already wired up to it. */
  exportAsImageProject(): void {}

  /**
   * Export the workspace as a PDF, one output page per PDF page. Every item
   * is paged along, rendered and composited, and the page that was open
   * before is restored at the end.
   */
  async exportAsPDF(): Promise<void> {
    if (!this.items.length) {
      alert('Es gibt keine Elemente zum Exportieren.');
      return;
    }

    const pdfItems = this.items.filter(item => item.type === 'pdf');
    const originalPages = new Map<string, number>(
      pdfItems.map(item => [item.id, item.currentPage])
    );

    this.setLoading(true);

    try {
      const buildStageCanvas = (): HTMLCanvasElement => {
        const sortedItems = [...this.items];

        const stageWidth = Math.max(
          1,
          ...sortedItems.map(item => {
            const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
            const zoom = this.getZoomScale(item);
            const panX = item.panX ?? 0;
            return Math.max(0, item.posX + panX + (canvas?.width ?? item.width ?? 0) * zoom);
          })
        );

        const stageHeight = Math.max(
          1,
          ...sortedItems.map(item => {
            const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
            const zoom = this.getZoomScale(item);
            const panY = item.panY ?? 0;
            return Math.max(0, item.posY + panY + (canvas?.height ?? item.height ?? 0) * zoom);
          })
        );

        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = Math.ceil(stageWidth);
        exportCanvas.height = Math.ceil(stageHeight);

        const exportCtx = exportCanvas.getContext('2d');
        if (!exportCtx) {
          throw new Error('PDF-Export konnte nicht gestartet werden (kein Canvas-Kontext).');
        }

        exportCtx.clearRect(0, 0, exportCanvas.width, exportCanvas.height);

        for (const item of sortedItems) {
          const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
          if (!canvas) continue;

          const zoom = this.getZoomScale(item);
          const panX = item.panX ?? 0;
          const panY = item.panY ?? 0;

          exportCtx.drawImage(
            canvas,
            Math.round(item.posX + panX),
            Math.round(item.posY + panY),
            Math.round(canvas.width * zoom),
            Math.round(canvas.height * zoom)
          );
        }

        return exportCanvas;
      };

      // Determine how many pages to export:
      // - if PDFs are present: the maximum page count across all PDFs
      // - otherwise: a single page (images only)
      const totalExportPages = pdfItems.length
        ? Math.max(...pdfItems.map(item => item.totalPages))
        : 1;

      // Prepare the first page (determines the orientation)
      if (pdfItems.length) {
        for (const item of pdfItems) {
          item.currentPage = Math.min(1, item.totalPages);
        }
        await Promise.all(pdfItems.map(item => this.renderPDFPage(item)));
      }

      const firstCanvas = buildStageCanvas();
      const firstOrientation: 'portrait' | 'landscape' =
        firstCanvas.width >= firstCanvas.height ? 'landscape' : 'portrait';

      const jsPDF = await loadJsPdf();
      const pdf = new jsPDF({
        orientation: firstOrientation,
        unit: 'mm',
        format: 'a4',
        compress: true,
      });

      const marginMm = 10;

      const addCanvasToPdfPage = (canvas: HTMLCanvasElement, isFirstPage: boolean): void => {
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();

        const availableWidth = pageWidth - marginMm * 2;
        const availableHeight = pageHeight - marginMm * 2;

        const widthScale = availableWidth / canvas.width;
        const heightScale = availableHeight / canvas.height;
        const scale = Math.min(widthScale, heightScale);

        const renderWidth = canvas.width * scale;
        const renderHeight = canvas.height * scale;

        const offsetX = (pageWidth - renderWidth) / 2;
        const offsetY = (pageHeight - renderHeight) / 2;

        if (!isFirstPage) {
          pdf.addPage();
        }

        const imageDataUrl = canvas.toDataURL('image/png');
        pdf.addImage(imageDataUrl, 'PNG', offsetX, offsetY, renderWidth, renderHeight);
      };

      for (let page = 1; page <= totalExportPages; page++) {
        if (pdfItems.length) {
          for (const item of pdfItems) {
            item.currentPage = Math.min(page, item.totalPages);
          }
          await Promise.all(pdfItems.map(item => this.renderPDFPage(item)));
        }

        const pageCanvas = buildStageCanvas();

        if (page > 1) {
          const orientation: 'portrait' | 'landscape' =
            pageCanvas.width >= pageCanvas.height ? 'landscape' : 'portrait';
          pdf.addPage('a4', orientation);
          const currentPage = pdf.getNumberOfPages();
          pdf.setPage(currentPage);

          const pageWidth = pdf.internal.pageSize.getWidth();
          const pageHeight = pdf.internal.pageSize.getHeight();
          const availableWidth = pageWidth - marginMm * 2;
          const availableHeight = pageHeight - marginMm * 2;
          const widthScale = availableWidth / pageCanvas.width;
          const heightScale = availableHeight / pageCanvas.height;
          const scale = Math.min(widthScale, heightScale);
          const renderWidth = pageCanvas.width * scale;
          const renderHeight = pageCanvas.height * scale;
          const offsetX = (pageWidth - renderWidth) / 2;
          const offsetY = (pageHeight - renderHeight) / 2;
          const imageDataUrl = pageCanvas.toDataURL('image/png');
          pdf.addImage(imageDataUrl, 'PNG', offsetX, offsetY, renderWidth, renderHeight);
        } else {
          addCanvasToPdfPage(pageCanvas, true);
        }
      }

      pdf.save(`collation-a4-${new Date().toISOString().replace(/[:.]/g, '-')}.pdf`);
    } catch (err) {
      console.error(err);
      alert('PDF-Export fehlgeschlagen.');
    } finally {
      // Restore the page that was open before the export
      await Promise.all(
        pdfItems.map(async item => {
          const originalPage = originalPages.get(item.id);
          if (!originalPage) return;
          item.currentPage = originalPage;
          await this.renderPDFPage(item);
        })
      );

      this.setLoading(false);
      this.cdr.detectChanges();
    }
  }

  /** Not implemented yet — the sidebar entry is already wired up to it. */
  exportAsSingleImage(): void {}

  // ----- Low-level pixel helpers -----

  /** Convolution with a 3×3 sharpening kernel. */
  private applySharpen(source: Uint8ClampedArray, width: number, height: number, kernelOverride?: number[]): Uint8ClampedArray {
    const result = new Uint8ClampedArray(source);
    const kernel = kernelOverride ?? this.SHARPEN_KERNEL;
    const stride = width * 4;

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * stride + x * 4;
        for (let channel = 0; channel < 3; channel++) {
          let acc = 0;
          let ki = 0;
          for (let ky = -1; ky <= 1; ky++) {
            for (let kx = -1; kx <= 1; kx++) {
              const neighborIdx = idx + ky * stride + kx * 4 + channel;
              acc += source[neighborIdx] * kernel[ki++];
            }
          }
          result[idx + channel] = Math.max(0, Math.min(255, acc));
        }
        result[idx + 3] = source[idx + 3];
      }
    }

    return result;
  }

  /** 3×3 box blur over RGBA — used to soften the alpha edges. */
  private applyBoxBlur(source: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
    const result = new Uint8ClampedArray(source);
    const stride = width * 4;

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * stride + x * 4;
        for (let channel = 0; channel < 3; channel++) {
          let sum = 0;
          for (let ky = -1; ky <= 1; ky++) {
            for (let kx = -1; kx <= 1; kx++) {
              sum += source[idx + ky * stride + kx * 4 + channel];
            }
          }
          result[idx + channel] = Math.round(sum / 9);
        }
        result[idx + 3] = source[idx + 3];
      }
    }

    return result;
  }

  /** Gaussian blur on a grayscale plane. */
  private applyGaussianBlurGray(gray: Float32Array, width: number, height: number): Float32Array {
    const result = new Float32Array(gray.length);
    // Gaussian 3×3 kernel (σ≈1): [1,2,1; 2,4,2; 1,2,1] / 16
    const K = [1, 2, 1, 2, 4, 2, 1, 2, 1];

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (y === 0 || y === height - 1 || x === 0 || x === width - 1) {
          result[idx] = gray[idx];
          continue;
        }
        let acc = 0;
        for (let ky = -1; ky <= 1; ky++) {
          for (let kx = -1; kx <= 1; kx++) {
            acc += gray[(y + ky) * width + (x + kx)] * K[(ky + 1) * 3 + (kx + 1)];
          }
        }
        result[idx] = acc / 16;
      }
    }
    return result;
  }

  // Separable box blur on a grayscale Float32Array — O(N) regardless of radius.
  // Used to estimate the slowly-varying local background (paper) color.
  private applyBoxBlurGray(gray: Float32Array, width: number, height: number, radius: number): Float32Array {
    const temp = new Float32Array(gray.length);
    const result = new Float32Array(gray.length);

    // Horizontal pass
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      let sum = 0;
      let count = 0;
      for (let x0 = 0; x0 <= Math.min(radius, width - 1); x0++) {
        sum += gray[rowOff + x0];
        count++;
      }
      for (let x = 0; x < width; x++) {
        temp[rowOff + x] = sum / count;
        if (x + radius + 1 < width) { sum += gray[rowOff + x + radius + 1]; count++; }
        if (x - radius >= 0) { sum -= gray[rowOff + x - radius]; count--; }
      }
    }

    // Vertical pass
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let y0 = 0; y0 <= Math.min(radius, height - 1); y0++) {
        sum += temp[y0 * width + x];
        count++;
      }
      for (let y = 0; y < height; y++) {
        result[y * width + x] = sum / count;
        if (y + radius + 1 < height) { sum += temp[(y + radius + 1) * width + x]; count++; }
        if (y - radius >= 0) { sum -= temp[(y - radius) * width + x]; count--; }
      }
    }

    return result;
  }

  /** Raise saturation in HSL space while keeping hue and lightness. */
  private boostSaturation(r: number, g: number, b: number, factor: number): [number, number, number] {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;

    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    let h = 0;
    let s = 0;
    const l = (max + min) / 2;

    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case rn:
          h = (gn - bn) / d + (gn < bn ? 6 : 0);
          break;
        case gn:
          h = (bn - rn) / d + 2;
          break;
        default:
          h = (rn - gn) / d + 4;
          break;
      }
      h /= 6;
    }

    s = Math.min(1, s * factor);

    let rOut: number;
    let gOut: number;
    let bOut: number;

    if (s === 0) {
      rOut = gOut = bOut = l;
    } else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      rOut = this.hue2rgb(p, q, h + 1 / 3);
      gOut = this.hue2rgb(p, q, h);
      bOut = this.hue2rgb(p, q, h - 1 / 3);
    }

    return [
      Math.round(rOut * 255),
      Math.round(gOut * 255),
      Math.round(bOut * 255),
    ];
  }

  private hue2rgb(p: number, q: number, t: number): number {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  /** Contrast curve around mid gray (128). */
  private applyContrast(value: number, contrast: number): number {
    const normalized = value / 255 - 0.5;
    return Math.max(0, Math.min(255, Math.round((normalized * contrast + 0.5) * 255)));
  }
}
