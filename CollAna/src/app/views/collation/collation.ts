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
import * as pdfjsLib from 'pdfjs-dist';
import { jsPDF } from 'jspdf';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url
).toString();

export interface PerspectiveCorners {
  tl: { x: number; y: number };
  tr: { x: number; y: number };
  br: { x: number; y: number };
  bl: { x: number; y: number };
}

export interface Point2D {
  x: number;
  y: number;
}

/** Ein Gitterpunkt: Ausgangslage (src) und aktuelle, gezogene Lage (dst). */
export interface WarpPoint {
  srcX: number; srcY: number;
  dstX: number; dstY: number;
}

export interface LocalTransform {
  /** Geschlossenes Lasso-Polygon in Bildpixeln. */
  lasso: Point2D[];
  /** Enge Bounding-Box des Lassos — darüber wird das Gitter aufgespannt. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** Lasso-Box + Feather-Rand, auf das Bild geclippt. Maske und Warp-Schleife laufen hierüber. */
  region: { x: number; y: number; w: number; h: number };
  rows: number;
  cols: number;
  points: WarpPoint[][];
  /** Breite des weichen Auslaufs zum Lasso-Rand hin, in Bildpixeln. */
  feather: number;
  /** Cache der Maskenwerte (0..1) für `region`; hängt nur an Lasso und Feather. */
  mask?: Float32Array;
}

/**
 * Eine übernommene Verformung samt der Canvasgröße, auf die sich ihre
 * Koordinaten beziehen. Wird nach jedem Neu-Rendern erneut angewendet.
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
  /** Breite wurde am Griff von Hand gesetzt — dann nicht mehr automatisch mitwachsen. */
  userResized?: boolean;
  committedPerspectiveCorners?: PerspectiveCorners;
  committedPerspectiveByPage?: Map<number, PerspectiveCorners>;
  positionByPage?: Map<number, {posX: number, posY: number}>;
  localTransformMode?: boolean;
  localTransform?: LocalTransform;
  /** Unverformter Stand beim Betreten des Modus — Basis für Vorschau und Abbruch. */
  _localTransformSrc?: ImageData;
  /** Übernommene Verformungen eines Bildes, in Übernahme-Reihenfolge. */
  committedLocalTransforms?: CommittedLocalTransform[];
  /** Dasselbe je PDF-Seite — eine Seite behält ihre Verformungen beim Blättern. */
  committedLocalTransformsByPage?: Map<number, CommittedLocalTransform[]>;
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

  /** Läuft, solange der Nutzer den Bereich umrandet (Schritt 1). */
  lassoDraw: {
    item: CanvasItem;
    viewport: HTMLElement;
    points: Point2D[];
  } | null = null;

  /** Läuft, solange ein Gitterpunkt gezogen wird (Schritt 2). */
  warpHandleDrag: {
    item: CanvasItem;
    row: number;
    col: number;
    startMouseX: number;
    startMouseY: number;
    startDstX: number;
    startDstY: number;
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

  // ----- Lokale Transformation -----
  /** Wählbare Gitterdichten (n×n). */
  readonly LT_DENSITIES = [3, 4, 5, 6];
  private readonly LT_DEFAULT_DENSITY = 4;
  /** Kleinere Umrandungen werden verworfen (Fehlklick-Schutz). */
  private readonly LT_MIN_LASSO_PX = 12;
  /** Mindestabstand zweier Lasso-Stützpunkte in Bildpixeln. */
  private readonly LT_LASSO_MIN_STEP = 2.5;
  /** Ab dieser Bereichsgröße wird während des Ziehens gröber gerendert. */
  private readonly LT_FAST_PREVIEW_PIXELS = 1_400_000;
  private localTransformPreviewScheduled = false;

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

  private getAvailableCanvasWidth(): number {
    const wrapperWidth =
      this.scrollWrapper?.nativeElement?.clientWidth ??
      this.captureEl?.nativeElement?.clientWidth ??
      window.innerWidth;

    const wrapperLimit = Math.max(MIN_WIDTH, Math.floor(wrapperWidth - this.CANVAS_SIDE_PADDING));
    const viewportLimit = Math.max(MIN_WIDTH, Math.floor(window.innerWidth - this.VIEWPORT_MARGIN));

    return Math.max(MIN_WIDTH, Math.min(wrapperLimit, viewportLimit));
  }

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

  private canReadImageData(w: number, h: number): boolean {
    return w > 0 && h > 0 && w * h <= this.MAX_CANVAS_PIXELS;
  }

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

  private toGrayscale(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      data[i] = data[i + 1] = data[i + 2] = lum;
    }
    ctx.putImageData(imageData, 0, 0);
  }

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

  onViewportMouseDown(event: MouseEvent, item: CanvasItem): void {
    if (event.button !== 0) return;
    if (item.perspectiveMode) return;
    const viewport = event.currentTarget as HTMLElement;
    if (!viewport) return;

    // Solange der Bereich noch nicht umrandet ist, zeichnet Ziehen das Lasso.
    // Sobald das Gitter steht, verschiebt Ziehen wieder ganz normal die Ansicht.
    if (item.localTransformMode && !item.localTransform) {
      this.beginLassoDraw(event, item, viewport);
      return;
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
    if (this.warpHandleDrag) {
      event.preventDefault();
      const { item, row, col, startMouseX, startMouseY, startDstX, startDstY } = this.warpHandleDrag;
      const transform = item.localTransform;
      if (transform) {
        const zoom = this.getZoomScale(item);
        const point = transform.points[row][col];
        point.dstX = startDstX + (event.clientX - startMouseX) / zoom;
        point.dstY = startDstY + (event.clientY - startMouseY) / zoom;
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
        }
        this.resizingItem!.wrapperWidth = next;
        this.applyWidth(this.resizingItem!);
      });
    }
  }

  @HostListener('document:mouseup')
  onMouseUp(): void {
    if (this.lassoDraw) {
      this.finishLassoDraw();
    }
    if (this.warpHandleDrag) {
      const item = this.warpHandleDrag.item;
      this.warpHandleDrag = null;
      // Nach dem Loslassen immer in voller Auflösung nachziehen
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
    // Erst die laufende Umrandung verwerfen, sonst den ganzen Modus verlassen
    if (this.lassoDraw) {
      this.lassoDraw = null;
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

  private applyPosition(item: CanvasItem): void {
    const el = document.getElementById('wrapper-' + item.id);
    if (el) {
      el.style.left = item.posX + 'px';
      el.style.top  = item.posY + 'px';
    }
  }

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
   * Breiten an den verfügbaren Platz angleichen — nach dem Ein-/Ausklappen des
   * Seitenpanels oder wenn sich die Containerbreite ändert. Neu gerendert wird
   * in der neuen Auflösung, damit die Darstellung scharf bleibt statt nur
   * hochskaliert zu werden.
   *
   * Von Hand eingestellte Breiten bleiben erhalten; sie werden nur gekappt,
   * wenn der Platz dafür nicht mehr reicht.
   */
  private async refitItemsToAvailableWidth(): Promise<void> {
    if (!this.items.length) return;
    // Nicht in laufende Interaktionen hineinrendern: der Griff zieht gerade,
    // und ein Neu-Rendern würde den Schnappschuss der Bearbeitungsmodi kippen.
    if (this.resizingItem || this.draggingItem) return;
    if (this.items.some(i => i.localTransformMode || i.perspectiveMode)) return;

    const available = this.getAvailableCanvasWidth();
    if (available <= 0) return;

    let changed = false;

    for (const item of this.items) {
      // Von Hand gesetzte Breite bleibt stehen; nur kappen, wenn sie nicht
      // mehr in den Container passt. Hier wird bewusst nicht neu gerendert —
      // das Bild würde sonst dauerhaft auf die kleinere Breite heruntergerechnet.
      if (item.userResized) {
        const current = item.wrapperWidth ?? available;
        if (current <= available) continue;
        changed = this.clampItemWidth(item, available) || changed;
        continue;
      }

      const target = Math.max(MIN_WIDTH, available);
      // Unter einem Pixel Unterschied lohnt das Neu-Rendern nicht — und es
      // verhindert, dass der ResizeObserver sich selbst immer wieder auslöst.
      if (item.width && Math.abs(item.width - target) < 1) continue;

      item.width = target;
      changed = true;

      if (item.type === 'pdf') {
        await this.renderPDFPage(item);
        this.syncWrapperToCanvasWidth(item);
      } else {
        // Setzt wrapperWidth selbst, sobald das Bild neu gezeichnet ist
        this.rerenderImageToFit(item);
      }
    }

    if (changed) {
      this.cdr.detectChanges();
      this.scheduleLayerStageUpdate();
    }
  }

  /** Nur die Anzeigebreite stutzen, die Canvas-Auflösung bleibt unberührt. */
  private clampItemWidth(item: CanvasItem, available: number): boolean {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const base = canvas?.width || item.width;
    if (!base) return false;

    item.wrapperWidth = Math.max(MIN_WIDTH, available);
    item.zoom = Math.max(this.MIN_ZOOM, Math.min(this.MAX_ZOOM, item.wrapperWidth / base));
    this.resetItemPan(item);
    this.applyWidth(item);
    return true;
  }

  /** Wrapperbreite und Zoom auf die tatsächlich gerenderte Canvasbreite ziehen. */
  private syncWrapperToCanvasWidth(item: CanvasItem): void {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const base = canvas?.width || item.width;
    if (!base) return;

    item.wrapperWidth = base;
    item.zoom = 1;
    this.resetItemPan(item);
    this.applyWidth(item);
  }

  private rerenderImageToFit(item: CanvasItem): void {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas || !item.src) return;

    const img = new Image();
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
      this.syncWrapperToCanvasWidth(item);

      // Siehe renderPDFPage: das Neuzeichnen setzt die Rohpixel zurück.
      this.reapplyCommittedLocalTransforms(item, canvas);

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
    };

    img.src = item.src;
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

  private getNextYPosition(): number {
    if (this.items.length === 0) return 0;
    return this.items.reduce((maxY, item) => {
      const el = document.getElementById('wrapper-' + item.id);
      const h = el ? el.getBoundingClientRect().height : 400;
      return Math.max(maxY, (item.posY || 0) + h);
    }, 0) + 10;
  }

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
          // Threshold/Tint werden beim Import nicht mehr automatisch angewendet,
          // damit z.B. historische Vorlagen unverändert sichtbar bleiben. Der Nutzer
          // kann den Effekt bei Bedarf manuell über die Regler aktivieren.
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

  private loadPDF(file: File): void {
    this.setLoading(true);
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const typedArray = new Uint8Array(e.target!.result as ArrayBuffer);
        const pdfDoc = await pdfjsLib.getDocument(typedArray).promise;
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

  async renderPDFPage(item: CanvasItem, applyExistingEffects = true): Promise<void> {
    const isFirstRender = item.panX === undefined;
    const page = await item.pdfDoc.getPage(item.currentPage);

    // Stelle sicher: rendern verändert posX/posY nie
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
    await page.render({ canvasContext: ctx, viewport }).promise;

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

    // Übernommene Verformungen gehören zum Seiteninhalt: vor dem Lesen der
    // Effekt-Basis erneut anwenden, sonst sind sie nach dem Blättern verloren.
    this.reapplyCommittedLocalTransforms(item, canvas);

    if (item.effectsSupported) {
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (!item.effectsApplied) {
        item.effectMode = this.detectRecommendedEffectMode(item.originalImageData);
        // Threshold/Tint werden beim Import nicht mehr automatisch angewendet,
        // damit z.B. historische Vorlagen unverändert sichtbar bleiben. Der Nutzer
        // kann den Effekt bei Bedarf manuell über die Regler aktivieren.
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

  private savePdfPagePosition(item: CanvasItem): void {
    // Position NICHT mehr seitenabhängig speichern,
    // damit sie bei Sync/Confirm stabil bleibt.
  }

  private restorePdfPagePosition(item: CanvasItem): void {
    // Keine automatische Positionswiederherstellung pro Seite.
    // User-Position bleibt immer wie gesetzt.
  }

  private async setPdfPageAndRender(item: CanvasItem, targetPage: number): Promise<void> {
    if (item.type !== 'pdf') return;
    const clamped = Math.max(1, Math.min(item.totalPages, Math.trunc(targetPage)));
    if (clamped === item.currentPage) return;

    // Der Schnappschuss gehört zur alten Seite — Modus vor dem Neurendern beenden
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

  removeItem(item: CanvasItem): void {
    const timer = this.effectsDebounceTimers.get(item.id);
    if (timer) {
      clearTimeout(timer);
      this.effectsDebounceTimers.delete(item.id);
    }
    if (this.lassoDraw?.item === item) this.lassoDraw = null;
    if (this.warpHandleDrag?.item === item) this.warpHandleDrag = null;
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

  onStackDrop(event: DragEvent, target: CanvasItem | null): void {
    if (!this.stackDragItem) return;
    event.preventDefault();
    event.stopPropagation();
    if (target) {
      this.reorderRelativeToTarget(this.stackDragItem, target, this.stackDropBefore);
    } else {
      // Freifläche liegt unterhalb der Liste, also hinter allen Ebenen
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
   * Ebenenliste für das Panel: vorderste Ebene zuerst. Gezeichnet wird in
   * `items`-Reihenfolge (das letzte Element liegt oben), die Liste zeigt also
   * genau die umgekehrte Reihenfolge.
   */
  get layerStackItems(): CanvasItem[] {
    return [...this.items].reverse();
  }

  /**
   * Umsortieren in Listenreihenfolge — `before` meint „optisch oberhalb des
   * Ziels", also weiter vorne. Erst am Ende wird zurück in die Zeichenreihen-
   * folge gedreht; in `items` direkt zu rechnen würde jeden Drop spiegeln.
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

  /** Abwurf in die Leerfläche der Liste: ganz nach vorn bzw. ganz nach hinten. */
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

  private clearStackDragState(): void {
    this.stackDragItem = null;
    this.stackDropPreviewId = null;
    this.stackDropBefore = true;
  }

  get pdfCount(): number {
    return this.items.filter(i => i.type === 'pdf').length;
  }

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
    // Erst nach der Aufklapp-Animation (0.25s) messen, sonst steht noch die
    // alte Breite im Layout.
    setTimeout(() => {
      this.scheduleLayerStageUpdate();
      this.refitItemsToAvailableWidth();
    }, 300);
  }

  /**
   * Beim Ziehen des Fensterrands feuert der ResizeObserver pro Frame — das
   * Neu-Rendern erst anstoßen, wenn die Größe einen Moment stillsteht.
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

  private updateLayerStageSize(): void {
    if (!this.captureEl) return;
    const capture = this.captureEl.nativeElement;
    const captureWidth = capture.scrollWidth || capture.clientWidth;
    const captureHeight = capture.scrollHeight || capture.clientHeight;
    const workspaceHeight = this.workspaceEl?.nativeElement?.clientHeight ?? captureHeight;

    this.layerStageWidth = Math.max(240, Math.round(captureWidth / this.LAYER_SCALE));
    this.layerStageHeight = Math.max(240, Math.round(Math.max(captureHeight, workspaceHeight) / this.LAYER_SCALE));
  }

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

    // Position exakt beibehalten (kein Re-Ankern auf Viewport-Mitte)
    item.panX = item.panX ?? 0;
    item.panY = item.panY ?? 0;

    this.clampPanToBounds(item);
  }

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
    // absichtlich ohne Begrenzung
    item.panX = item.panX ?? 0;
    item.panY = item.panY ?? 0;
  }

  private constrainPan(
    item: CanvasItem,
    panX: number,
    panY: number,
    viewport?: HTMLElement
  ): { x: number; y: number } {
    return { x: panX, y: panY };
  }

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

    // Inhalt bei Start zentrieren (wenn kleiner als Viewport), sonst bei 0 lassen
    item.panX = scaledWidth < viewport.clientWidth
      ? Math.round((viewport.clientWidth - scaledWidth) / 2)
      : 0;
    item.panY = scaledHeight < viewport.clientHeight
      ? Math.round((viewport.clientHeight - scaledHeight) / 2)
      : 0;

    this.clampPanToBounds(item, viewport);
  }

  // ===== PERSPECTIVE TRANSFORM =====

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

  togglePerspective(item: CanvasItem): void {
    // Die beiden Verzerrungs-Werkzeuge schließen sich gegenseitig aus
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

  // ===== LOKALE TRANSFORMATION (Lasso + Verformungsgitter) =====
  //
  // Ablauf: Bereich frei umranden → Gitter erscheint → Punkte ziehen → übernehmen.
  //
  // Die Verformung entsteht aus einem Verschiebungsfeld, das pro Gitterzelle
  // stückweise-affin interpoliert wird (zwei Dreiecke je Zelle). Dieses Feld wird
  // mit einer aus dem Lasso gewonnenen Maske multipliziert: 1 im Kern, weich auf 0
  // zum Rand hin. Dadurch bleibt außerhalb des Lassos garantiert alles unverändert
  // und am Übergang entsteht keine sichtbare Kante.

  // ----- Modus betreten / verlassen -----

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

    // Immer nur ein Element gleichzeitig bearbeiten — hält Esc eindeutig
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

  /** Verwirft die Verformung und stellt den Stand beim Betreten wieder her. */
  cancelLocalTransform(item: CanvasItem): void {
    this.restoreLocalTransformSnapshot(item);
    this.endLocalTransform(item);
  }

  private endLocalTransform(item: CanvasItem): void {
    item.localTransformMode = false;
    item.localTransform = undefined;
    item._localTransformSrc = undefined;
    if (this.lassoDraw?.item === item) this.lassoDraw = null;
    if (this.warpHandleDrag?.item === item) this.warpHandleDrag = null;
    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  private restoreLocalTransformSnapshot(item: CanvasItem): void {
    const snapshot = item._localTransformSrc;
    if (!snapshot) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx) return;
    if (canvas.width !== snapshot.width || canvas.height !== snapshot.height) return;
    ctx.putImageData(snapshot, 0, 0);
  }

  // ----- Schritt 1: Bereich umranden -----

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

    // Zu kleine oder entartete Umrandungen still verwerfen — der Nutzer
    // bleibt in Schritt 1 und zeichnet einfach neu.
    const transform = this.buildLocalTransform(draw.item, draw.points);
    if (transform) draw.item.localTransform = transform;
    this.cdr.detectChanges();
  }

  /** Zurück zu Schritt 1, ohne den Modus zu verlassen. */
  redrawLocalTransformLasso(item: CanvasItem): void {
    this.restoreLocalTransformSnapshot(item);
    item.localTransform = undefined;
    this.cdr.detectChanges();
  }

  // ----- Schritt 2: Gitter aufbauen und bedienen -----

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
      feather: Math.max(4, Math.round(shortSide * 0.15)),
    };

    this.resetWarpGrid(transform);
    this.updateLocalTransformRegion(item, transform);
    return transform;
  }

  /** Gitter gleichmäßig über die Lasso-Box legen, Verschiebung auf null. */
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
   * Arbeitsbereich = Lasso-Box zuzüglich Feather-Rand, auf das Bild geclippt.
   * Der Rand ist nötig, damit die Weichzeichnung der Maske am Polygonrand nicht
   * gegen die Array-Kante läuft. Invalidiert die zwischengespeicherte Maske.
   */
  private updateLocalTransformRegion(item: CanvasItem, transform: LocalTransform): void {
    const { w: imgW, h: imgH } = this.getImagePixelSize(item);

    // Feather nie breiter als ein Drittel der kürzeren Seite: sonst erreicht die
    // Maske im Kern nie 1 und die Verformung wäre überall gedämpft.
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

  /** Doppelklick setzt genau diesen Punkt in seine Ausgangslage zurück. */
  onWarpHandleDblClick(event: MouseEvent, item: CanvasItem, row: number, col: number): void {
    event.preventDefault();
    event.stopPropagation();
    const point = item.localTransform?.points[row][col];
    if (!point) return;

    point.dstX = point.srcX;
    point.dstY = point.srcY;
    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  resetLocalTransformGrid(item: CanvasItem): void {
    const transform = item.localTransform;
    if (!transform) return;
    this.resetWarpGrid(transform);
    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  setLocalTransformDensity(item: CanvasItem, value: string): void {
    const transform = item.localTransform;
    const density = Number(value);
    if (!transform || !Number.isFinite(density) || density === transform.rows) return;

    // Vorhandene Verformung auf das neue Gitter übertragen, damit ein
    // Dichtewechsel die bisherige Arbeit nicht verwirft.
    const previousPoints = transform.points;
    const previousBounds = transform.bounds;

    transform.rows = density;
    transform.cols = density;
    this.resetWarpGrid(transform);

    for (const row of transform.points) {
      for (const point of row) {
        const shift = this.sampleGridDisplacement(previousPoints, previousBounds, point.srcX, point.srcY);
        point.dstX = point.srcX + shift.dx;
        point.dstY = point.srcY + shift.dy;
      }
    }

    this.renderLocalTransform(item, false);
    this.cdr.detectChanges();
  }

  setLocalTransformFeather(item: CanvasItem, value: string): void {
    const transform = item.localTransform;
    const feather = Number(value);
    if (!transform || !Number.isFinite(feather)) return;

    transform.feather = feather;
    this.updateLocalTransformRegion(item, transform);
    this.scheduleLocalTransformPreview(item, true);
  }

  getLocalTransformMaxFeather(item: CanvasItem): number {
    const transform = item.localTransform;
    if (!transform) return 2;
    const shortSide = Math.min(
      transform.bounds.maxX - transform.bounds.minX,
      transform.bounds.maxY - transform.bounds.minY
    );
    return Math.max(2, Math.floor(shortSide / 3));
  }

  /** Verschiebung des Feldes an einer beliebigen Bildposition (reguläres src-Gitter). */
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

    const dx00 = points[r0][c0].dstX - points[r0][c0].srcX;
    const dx10 = points[r0][c1].dstX - points[r0][c1].srcX;
    const dx01 = points[r1][c0].dstX - points[r1][c0].srcX;
    const dx11 = points[r1][c1].dstX - points[r1][c1].srcX;

    const dy00 = points[r0][c0].dstY - points[r0][c0].srcY;
    const dy10 = points[r0][c1].dstY - points[r0][c1].srcY;
    const dy01 = points[r1][c0].dstY - points[r1][c0].srcY;
    const dy11 = points[r1][c1].dstY - points[r1][c1].srcY;

    return {
      dx: lerp(lerp(dx00, dx10, fx), lerp(dx01, dx11, fx), fy),
      dy: lerp(lerp(dy00, dy10, fx), lerp(dy01, dy11, fx), fy),
    };
  }

  // ----- Maske aus dem Lasso -----

  /**
   * 1 im Kern des Lassos, weich auf 0 zum Rand. Die Polygonfläche wird gerastert,
   * weichgezeichnet und anschließend so remappt, dass der Verlauf vollständig
   * INNERHALB des Lassos liegt (Rand → 0). Hängt nur an Lasso und Feather und wird
   * deshalb zwischengespeichert — pro Frame läuft nur noch die Warp-Schleife.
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
      // Der Polygonrand liegt nach dem Blur bei ~0.5 — auf 0 schieben, Kern auf 1 strecken
      const v = Math.max(0, Math.min(1, (blurred[i] - 0.5) * 2));
      mask[i] = v * v * (3 - 2 * v);   // Smoothstep: Ableitung 0 an beiden Enden, keine Kante
    }

    transform.mask = mask;
    return mask;
  }

  // ----- Pixel-Verformung -----

  /**
   * Bildet `src` über das Gitter nach `dst` ab. Je Zielpixel wird die Quellposition
   * stückweise-affin aus der umgebenden Zelle bestimmt und dann per Maske gegen die
   * unveränderte Position geblendet. `step` > 1 rendert in Blöcken (flüssiges Ziehen).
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

            // Maske blendet zwischen unverändert (0) und voll verformt (1)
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

  /** Baryzentrische Koordinaten von (px,py) im Dreieck a-b-c; false wenn außerhalb. */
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

  // ----- Vorschau -----

  private scheduleLocalTransformPreview(item: CanvasItem, fast: boolean): void {
    this.cdr.detectChanges();
    if (this.localTransformPreviewScheduled) return;
    this.localTransformPreviewScheduled = true;
    requestAnimationFrame(() => {
      this.localTransformPreviewScheduled = false;
      this.renderLocalTransform(item, fast);
    });
  }

  /** Verformt den Schnappschuss und schreibt das Ergebnis direkt ins sichtbare Canvas. */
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

  // ----- Übernehmen -----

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
    // Einen Tick warten, damit der Spinner vor der Rechenlast sichtbar wird
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    try {
      const warped = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
      this.warpThroughGrid(src, warped, transform, 1);
      ctx.putImageData(warped, 0, 0);

      // Effekt-Basis mitverformen, damit Schwellwert/Farbe danach weiterhin
      // vom richtigen Ausgangsbild aus rechnen.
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

      // Merken, damit die Verformung ein Neu-Rendern (Seitenwechsel, Resize)
      // übersteht — auf dem Canvas allein würde sie dabei verworfen.
      this.rememberLocalTransform(item, transform, canvas.width, canvas.height);
    } finally {
      this.setLoading(false);
    }

    this.endLocalTransform(item);
  }

  private hasLocalTransformEdits(transform: LocalTransform): boolean {
    return transform.points.some(row =>
      row.some(p => p.dstX !== p.srcX || p.dstY !== p.srcY)
    );
  }

  // ----- Übernommene Verformungen aufbewahren und erneut anwenden -----

  /** Verformungen des aktuellen Stands: beim PDF seitenweise, beim Bild pro Element. */
  private getCommittedLocalTransforms(item: CanvasItem): CommittedLocalTransform[] {
    if (item.type === 'pdf') {
      return item.committedLocalTransformsByPage?.get(item.currentPage) ?? [];
    }
    return item.committedLocalTransforms ?? [];
  }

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

  private clearCommittedLocalTransforms(item: CanvasItem): void {
    if (item.type === 'pdf') {
      item.committedLocalTransformsByPage?.delete(item.currentPage);
      return;
    }
    item.committedLocalTransforms = undefined;
  }

  /** Tiefe Kopie ohne Maske — die Maske wird bei Bedarf neu berechnet. */
  private cloneLocalTransform(transform: LocalTransform): LocalTransform {
    return {
      lasso: transform.lasso.map(p => ({ x: p.x, y: p.y })),
      bounds: { ...transform.bounds },
      region: { ...transform.region },
      rows: transform.rows,
      cols: transform.cols,
      points: transform.points.map(row => row.map(p => ({ ...p }))),
      feather: transform.feather,
    };
  }

  /**
   * Übernommene Verformung auf die aktuelle Canvasgröße umrechnen. Eine Seite
   * kann nach Resize oder Blättern in einer anderen Auflösung gerendert werden
   * als beim Übernehmen; die Koordinaten liegen aber in Pixeln von damals.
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
   * Nach einem Neu-Rendern stehen auf dem Canvas wieder die Rohpixel. Hier
   * werden die übernommenen Verformungen in Übernahme-Reihenfolge erneut
   * darübergelegt, bevor irgendjemand die Effekt-Basis liest.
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

  // ----- Geometrie für das Template -----

  private getImagePixelSize(item: CanvasItem): { w: number; h: number } {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    return {
      w: canvas?.width || item.width || 0,
      h: canvas?.height || item.height || 0,
    };
  }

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

  private clampToImage(item: CanvasItem, p: Point2D): Point2D {
    const { w, h } = this.getImagePixelSize(item);
    return { x: Math.max(0, Math.min(w, p.x)), y: Math.max(0, Math.min(h, p.y)) };
  }

  /** Lasso — fertig oder gerade in Arbeit — als SVG-Punkteliste in Bildschirmkoordinaten. */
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

  getLocalTransformHint(item: CanvasItem): string {
    if (!item.localTransform) {
      return 'Draw a line around the area you want to straighten.';
    }
    return 'Drag points to warp · double-click a point to reset it · drag empty space to pan the view.';
  }

  async restoreOriginalImage(item: CanvasItem): Promise<void> {
    if (item.localTransformMode) this.endLocalTransform(item);
    item.perspectiveMode = false;
    item.perspectiveCorners = undefined;
    item.committedPerspectiveCorners = undefined;
    // Vor dem Neuzeichnen leeren, sonst würden sie gleich wieder aufgetragen.
    this.clearCommittedLocalTransforms(item);

    if (item.type === 'pdf') {
      item.committedPerspectiveByPage?.delete(item.currentPage);

      // Seite neu laden (roh), danach Effekte neu bestimmen und anwenden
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

  exportAsImageProject(): void {}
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

      // Bestimme Anzahl der zu exportierenden Seiten:
      // - wenn PDFs vorhanden: max Seitenzahl aller PDFs
      // - sonst: 1 Seite (nur Bilder)
      const totalExportPages = pdfItems.length
        ? Math.max(...pdfItems.map(item => item.totalPages))
        : 1;

      // Erste Seite vorbereiten (für Orientierung)
      if (pdfItems.length) {
        for (const item of pdfItems) {
          item.currentPage = Math.min(1, item.totalPages);
        }
        await Promise.all(pdfItems.map(item => this.renderPDFPage(item)));
      }

      const firstCanvas = buildStageCanvas();
      const firstOrientation: 'portrait' | 'landscape' =
        firstCanvas.width >= firstCanvas.height ? 'landscape' : 'portrait';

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
      // Ursprüngliche Seite wiederherstellen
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
  exportAsSingleImage(): void {}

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

  private applyContrast(value: number, contrast: number): number {
    const normalized = value / 255 - 0.5;
    return Math.max(0, Math.min(255, Math.round((normalized * contrast + 0.5) * 255)));
  }
}
