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

export interface MeshPoint {
  srcX: number; srcY: number;
  dstX: number; dstY: number;
}
export interface MeshGrid {
  rows: number; cols: number;
  points: MeshPoint[][];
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
  pdfPageData?: Map<number, ImageData>;
  committedPerspectiveCorners?: PerspectiveCorners;
  committedPerspectiveByPage?: Map<number, PerspectiveCorners>;
  positionByPage?: Map<number, {posX: number, posY: number}>;
  meshWarpMode?: boolean;
  meshWarpGrid?: MeshGrid;
  committedMeshWarpGrid?: MeshGrid;
  meshWarpByPage?: Map<number, MeshGrid>;
  _meshWarpSrcData?: ImageData;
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

  meshHandleDrag: {
    item: CanvasItem;
    row: number;
    col: number;
    viewport: HTMLElement;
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
  private readonly MESH_ROWS = 5;
  private readonly MESH_COLS = 5;
  private readonly MESH_PREVIEW_SCALE = 1;
  private readonly MESH_PREVIEW_FINAL_SCALE = 1;
  private readonly MESH_CELL_FEATHER_PX = 1.5;
  private meshPreviewScheduled = false;
  private readonly EFFECTS_DEBOUNCE_MS = 80;
  private readonly effectsDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
        this.cdr.detectChanges();
      });
    });
    this.resizeObserver.observe(this.captureEl.nativeElement);
    this.scheduleLayerStageUpdate();
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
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
    const intensity = item.tintStrength / 100;

    const cutoff = 255 - item.whiteThreshold;
    const edge = 20;
    const maxAlpha = item.pixelOpacity;
    const mode: 'classic' | 'scanRobust' = item.effectMode ?? 'scanRobust';

    if (mode === 'scanRobust') {
      const sharpened = this.applySharpen(data, w, h, this.SCAN_ROBUST_SHARPEN_KERNEL);
      data.set(sharpened);

      for (let i = 0; i < data.length; i += 4) {
        const boosted = this.boostSaturation(data[i], data[i + 1], data[i + 2], this.SATURATION_BOOST);
        const rGamma = Math.pow(boosted[0] / 255, this.GAMMA_EXPONENT) * 255;
        const gGamma = Math.pow(boosted[1] / 255, this.GAMMA_EXPONENT) * 255;
        const bGamma = Math.pow(boosted[2] / 255, this.GAMMA_EXPONENT) * 255;

        const contrast = 1 + this.CONTRAST_LIFT;
        data[i] = this.applyContrast(rGamma, contrast);
        data[i + 1] = this.applyContrast(gGamma, contrast);
        data[i + 2] = this.applyContrast(bGamma, contrast);
      }
    }

    for (let i = 0; i < data.length; i += 4) {
      // Preserve pixels that were already transparent (e.g. outside perspective warp region)
      if (src.data[i + 3] === 0) {
        data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 0;
        continue;
      }

      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      const isWhiteLike =
        r >= this.PURE_WHITE_THRESHOLD &&
        g >= this.PURE_WHITE_THRESHOLD &&
        b >= this.PURE_WHITE_THRESHOLD;

      if (isWhiteLike) {
        data[i + 3] = 0;
        continue;
      }

      if (mode === 'scanRobust') {
        const robustEdge = 4;
        const paperLift = 10;
        const robustCutoff = Math.max(0, cutoff - paperLift);

        if (lum >= robustCutoff + robustEdge) {
          data[i + 3] = 0;
          continue;
        } else if (lum > robustCutoff - robustEdge) {
          const alpha = ((robustCutoff + robustEdge - lum) / (2 * robustEdge)) * maxAlpha;
          data[i + 3] = Math.max(0, Math.round(alpha));
        } else {
          data[i + 3] = maxAlpha;
        }
      } else {
        if (lum >= cutoff + edge) {
          data[i + 3] = 0;
          continue;
        } else if (lum > cutoff - edge) {
          data[i + 3] = Math.round(((cutoff + edge - lum) / (2 * edge)) * maxAlpha);
        } else {
          data[i + 3] = maxAlpha;
        }
      }

      const effectiveT = cutoff > 0 ? cutoff : 255;

      // Pure tint color — no white mixing, no washed-out appearance
      // Quadratic alpha falloff: dark ink ~93% opaque, bright bleed-through ~19% opaque
      const lumRatio = Math.min(1, lum / effectiveT);
      const inkAlphaFactor = Math.max(0, 1 - lumRatio * lumRatio);
      data[i] = tr;
      data[i + 1] = tg;
      data[i + 2] = tb;
      data[i + 3] = Math.round(data[i + 3] * inkAlphaFactor);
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
    item.pixelOpacity = 200;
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
    if (item.meshWarpMode) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    this.setActiveItem(item);
    this.beginItemDrag(event, item);
  }

  onViewportMouseDown(event: MouseEvent, item: CanvasItem): void {
    if (item.meshWarpMode) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.button !== 0) return;
    if (item.perspectiveMode) return;
    const viewport = event.currentTarget as HTMLElement;
    if (!viewport) return;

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
    if (this.meshHandleDrag) {
      event.preventDefault();
      const { item, row, col, viewport, startMouseX, startMouseY, startDstX, startDstY } = this.meshHandleDrag;
      if (item.meshWarpGrid) {
        const zoom = this.getZoomScale(item);
        item.meshWarpGrid.points[row][col].dstX = startDstX + (event.clientX - startMouseX) / zoom;
        item.meshWarpGrid.points[row][col].dstY = startDstY + (event.clientY - startMouseY) / zoom;
        this.scheduleMeshPreview(item);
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
        this.resizingItem!.wrapperWidth = Math.max(
          MIN_WIDTH,
          Math.min(maxWidth, this.resizeStartW + dx)
        );
        this.applyWidth(this.resizingItem!);
      });
    }
  }

  @HostListener('document:mouseup')
  onMouseUp(): void {
    if (this.meshHandleDrag) {
      const item = this.meshHandleDrag.item;
      this.meshHandleDrag = null;
      this.renderMeshPreview(item, this.MESH_PREVIEW_FINAL_SCALE);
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

  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    if (item.meshWarpMode) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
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
      item.effectsSupported = this.canReadImageData(w, h);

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
      pixelOpacity: 200,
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
          item.whiteThreshold = this.computeOtsuThreshold(item.originalImageData);
          item.effectsApplied = true;
          this.applyEffects(item);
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
          pixelOpacity: 200,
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

    // Restore confirmed perspective warp for this page if available
    if (item.pdfPageData?.has(item.currentPage)) {
      const stored = item.pdfPageData.get(item.currentPage)!;
      canvas.width  = stored.width;
      canvas.height = stored.height;
      const sctx = canvas.getContext('2d', { willReadFrequently: true })!;
      sctx.clearRect(0, 0, stored.width, stored.height);
      sctx.putImageData(stored, 0, 0);
      item.width  = stored.width;
      item.height = stored.height;
      if (isFirstRender) {
        item.wrapperWidth = stored.width;
        this.resetItemPan(item);
      }

      // Wichtig: gespeicherte Seite ist bereits "final" (inkl. Warp/Effekte),
      // daher hier KEIN erneutes applyEffects(), sonst wird es heller.
      item.originalImageData = new ImageData(new Uint8ClampedArray(stored.data), stored.width, stored.height);
      item.effectsSupported  = this.canReadImageData(stored.width, stored.height);

      this.restorePdfPagePosition(item);
      item.posX = fixedPosX;
      item.posY = fixedPosY;
      this.applyPosition(item);
      this.updateLayerPreviewFromCanvas(item, canvas);
      this.refreshLayerPreview(item);
      this.cdr.detectChanges();
      this.scheduleLayerStageUpdate();
      return;
    }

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

    if (item.effectsSupported) {
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (!item.effectsApplied) {
        item.effectMode = this.detectRecommendedEffectMode(item.originalImageData);
        item.whiteThreshold = this.computeOtsuThreshold(item.originalImageData);
        item.effectsApplied = true;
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

    item.currentPage = clamped;
    await this.renderPDFPage(item);
    this.refreshMeshPreviewForCurrentPdfPage(item);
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
      this.insertItemAt(this.stackDragItem, this.items.length);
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

  private reorderRelativeToTarget(item: CanvasItem, target: CanvasItem, before: boolean): void {
    const dragIndex = this.items.indexOf(item);
    const targetIndex = this.items.indexOf(target);
    if (dragIndex === -1 || targetIndex === -1) return;

    const [element] = this.items.splice(dragIndex, 1);
    if (!element) return;

    let newIndex = targetIndex;
    if (dragIndex < targetIndex) {
      newIndex -= 1;
    }
    if (!before) {
      newIndex += 1;
    }
    newIndex = Math.max(0, Math.min(newIndex, this.items.length));

    this.items.splice(newIndex, 0, element);
    this.scheduleLayerStageUpdate();
  }

  private insertItemAt(item: CanvasItem, targetIndex: number): void {
    const currentIndex = this.items.indexOf(item);
    if (currentIndex === -1) return;

    const [element] = this.items.splice(currentIndex, 1);
    if (!element) return;

    let newIndex = Math.min(Math.max(targetIndex, 0), this.items.length);
    if (currentIndex < targetIndex && targetIndex <= this.items.length) {
      newIndex = Math.max(0, newIndex - 1);
    }

    this.items.splice(newIndex, 0, element);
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
    if (!this.isUtilityPanelCollapsed) {
      setTimeout(() => this.scheduleLayerStageUpdate(), 150);
    }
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

  // ===== MESH WARP =====

  private initMeshGrid(item: CanvasItem): MeshGrid {
    const W = item.width ?? 600;
    const H = item.height ?? 800;
    const rows = this.MESH_ROWS;
    const cols = this.MESH_COLS;
    const points: MeshPoint[][] = [];
    for (let r = 0; r < rows; r++) {
      const row: MeshPoint[] = [];
      for (let c = 0; c < cols; c++) {
        const x = c * (W / (cols - 1));
        const y = r * (H / (rows - 1));
        row.push({ srcX: x, srcY: y, dstX: x, dstY: y });
      }
      points.push(row);
    }
    return { rows, cols, points };
  }

  private fitMeshGridToImage(item: CanvasItem): void {
    if (!item.meshWarpGrid) return;
    const W = item.width ?? 0;
    const H = item.height ?? 0;
    if (W <= 0 || H <= 0) return;

    const rows = item.meshWarpGrid.rows;
    const cols = item.meshWarpGrid.cols;
    const g = item.meshWarpGrid;

    for (let r = 0; r < rows; r++) {
      const ty = rows > 1 ? r / (rows - 1) : 0;
      for (let c = 0; c < cols; c++) {
        const tx = cols > 1 ? c / (cols - 1) : 0;
        const p = g.points[r][c];
        p.srcX = tx * W;
        p.srcY = ty * H;

        // dst proportional mitziehen, damit bestehende Verformung erhalten bleibt
        // falls dst noch "init-like" ist, entspricht das exakt src.
        if (!Number.isFinite(p.dstX) || !Number.isFinite(p.dstY)) {
          p.dstX = p.srcX;
          p.dstY = p.srcY;
        }
      }
    }
  }

  private cloneMeshGrid(g: MeshGrid): MeshGrid {
    return {
      rows: g.rows, cols: g.cols,
      points: g.points.map(row => row.map(p => ({ ...p }))),
    };
  }

  toggleMeshWarp(item: CanvasItem): void {
    if (!item.meshWarpMode) {
      if (!item.meshWarpGrid) {
        const committed = item.type === 'pdf'
          ? item.meshWarpByPage?.get(item.currentPage)
          : item.committedMeshWarpGrid;
        item.meshWarpGrid = committed
          ? this.cloneMeshGrid(committed)
          : this.initMeshGrid(item);
      }

      this.fitMeshGridToImage(item);

      // WICHTIG: Preview aus aktuellem sichtbaren Zustand (inkl. Färbung/Effekte)
      const srcCanvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
      const srcCtx = srcCanvas?.getContext('2d', { willReadFrequently: true });
      if (srcCtx && srcCanvas) {
        item._meshWarpSrcData = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
      }

      item.meshWarpMode = true;
      this.scheduleMeshPreview(item);
    } else {
      item.meshWarpMode = false;
      item._meshWarpSrcData = undefined;
    }
    this.cdr.detectChanges();
  }

  resetMeshWarp(item: CanvasItem): void {
    item.meshWarpGrid = this.initMeshGrid(item);
    this.fitMeshGridToImage(item);
    item.committedMeshWarpGrid = undefined;
    item._meshWarpSrcData = undefined;
    if (item.type === 'pdf' && item.meshWarpByPage) {
      item.meshWarpByPage.delete(item.currentPage);
    }
    item.meshWarpMode = false;
    this.cdr.detectChanges();
  }

  async confirmMeshWarp(item: CanvasItem): Promise<void> {
    if (!item.meshWarpGrid) return;

    // Warp wieder wirklich anwenden
    await this.applyMeshWarpPixels(item);

    item._meshWarpSrcData = undefined;
    item.committedMeshWarpGrid = this.cloneMeshGrid(item.meshWarpGrid);

    if (item.type === 'pdf') {
      if (!item.meshWarpByPage) item.meshWarpByPage = new Map();
      item.meshWarpByPage.set(item.currentPage, this.cloneMeshGrid(item.meshWarpGrid));

      const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
      const ctx = canvas?.getContext('2d', { willReadFrequently: true });
      if (canvas && ctx) {
        if (!item.pdfPageData) item.pdfPageData = new Map<number, ImageData>();
        const saved = ctx.getImageData(0, 0, canvas.width, canvas.height);
        item.pdfPageData.set(
          item.currentPage,
          new ImageData(new Uint8ClampedArray(saved.data), saved.width, saved.height)
        );
      }
    }

    item.meshWarpGrid = this.initMeshGrid(item);
    item.meshWarpMode = false;
    this.refreshLayerPreview(item);
    this.scheduleLayerStageUpdate();
    this.cdr.detectChanges();
  }

  getMeshHandles(item: CanvasItem): { row: number; col: number; x: number; y: number }[] {
    if (!item.meshWarpGrid) return [];
    const zoom = this.getZoomScale(item);
    const px = item.panX ?? 0;
    const py = item.panY ?? 0;
    const handles: { row: number; col: number; x: number; y: number }[] = [];
    for (let r = 0; r < item.meshWarpGrid.rows; r++) {
      for (let c = 0; c < item.meshWarpGrid.cols; c++) {
        const p = item.meshWarpGrid.points[r][c];
        handles.push({ row: r, col: c, x: px + p.dstX * zoom, y: py + p.dstY * zoom });
      }
    }
    return handles;
  }

  getMeshGridLines(item: CanvasItem): string[] {
    if (!item.meshWarpGrid) return [];
    const zoom = this.getZoomScale(item);
    const px = item.panX ?? 0;
    const py = item.panY ?? 0;
    const lines: string[] = [];
    const g = item.meshWarpGrid;
    for (let r = 0; r < g.rows; r++) {
      const pts = g.points[r].map(p => `${px + p.dstX * zoom},${py + p.dstY * zoom}`).join(' ');
      lines.push(pts);
    }
    for (let c = 0; c < g.cols; c++) {
      const pts = g.points.map(row => `${px + row[c].dstX * zoom},${py + row[c].dstY * zoom}`).join(' ');
      lines.push(pts);
    }
    return lines;
  }

  onMeshHandleDown(event: MouseEvent, item: CanvasItem, row: number, col: number): void {
    event.preventDefault();
    event.stopPropagation();
    const viewport = this.getViewportEl(item);
    if (!viewport || !item.meshWarpGrid) return;
    const p = item.meshWarpGrid.points[row][col];
    this.meshHandleDrag = {
      item, row, col, viewport,
      startMouseX: event.clientX,
      startMouseY: event.clientY,
      startDstX: p.dstX,
      startDstY: p.dstY,
    };
  }

  private scheduleMeshPreview(item: CanvasItem): void {
    this.cdr.detectChanges();
    if (this.meshPreviewScheduled) return;
    this.meshPreviewScheduled = true;
    requestAnimationFrame(() => {
      this.meshPreviewScheduled = false;
      this.renderMeshPreview(item, this.MESH_PREVIEW_SCALE);
    });
  }

  private refreshMeshPreviewForCurrentPdfPage(item: CanvasItem): void {
    if (!item || item.type !== 'pdf' || !item.meshWarpMode) return;

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!canvas || !ctx || canvas.width <= 0 || canvas.height <= 0) return;

    item._meshWarpSrcData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    const savedGrid = item.meshWarpByPage?.get(item.currentPage);
    item.meshWarpGrid = savedGrid ? this.cloneMeshGrid(savedGrid) : this.initMeshGrid(item);
    this.fitMeshGridToImage(item);

    this.scheduleMeshPreview(item);
  }

  private renderMeshPreview(item: CanvasItem, _scaleOverride?: number): void {
    if (!item.meshWarpGrid || !item._meshWarpSrcData) return;

    const preview = document.getElementById('mesh-preview-' + item.id) as HTMLCanvasElement | null;
    if (!preview) return;

    const src = item._meshWarpSrcData;
    const W = src.width;
    const H = src.height;

    if (preview.width !== W) preview.width = W;
    if (preview.height !== H) preview.height = H;

    const ctx = preview.getContext('2d', { willReadFrequently: false, alpha: true });
    if (!ctx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, W, H);

    preview.style.opacity = '1';
    preview.style.mixBlendMode = 'normal';
    preview.style.filter = 'none';

    const dst = ctx.createImageData(W, H);
    const g = item.meshWarpGrid;

    const bary = (
      px: number, py: number,
      ax: number, ay: number,
      bx: number, by: number,
      cx: number, cy: number
    ): [number, number, number] | null => {
      const dX = px - cx, dY = py - cy;
      const dX21 = cx - bx, dY12 = by - cy;
      const D = dY12 * (ax - cx) + dX21 * (ay - cy);
      if (Math.abs(D) < 1e-10) return null;
      const s = dY12 * dX + dX21 * dY;
      const t = (cy - ay) * dX + (ax - cx) * dY;
      const l1 = s / D, l2 = t / D, l3 = 1 - l1 - l2;
      if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) return null;
      return [l1, l2, l3];
    };

    const sample = (sx: number, sy: number): [number, number, number, number] => {
      const x = Math.max(0, Math.min(W - 1, sx));
      const y = Math.max(0, Math.min(H - 1, sy));
      const x0 = Math.floor(x), y0 = Math.floor(y);
      const x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1);
      const fx = x - x0, fy = y - y0;

      const i00 = (y0 * W + x0) * 4;
      const i10 = (y0 * W + x1) * 4;
      const i01 = (y1 * W + x0) * 4;
      const i11 = (y1 * W + x1) * 4;

      const d = src.data;
      const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

      return [
        Math.round(lerp(lerp(d[i00], d[i10], fx), lerp(d[i01], d[i11], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 1], d[i10 + 1], fx), lerp(d[i01 + 1], d[i11 + 1], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 2], d[i10 + 2], fx), lerp(d[i01 + 2], d[i11 + 2], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 3], d[i10 + 3], fx), lerp(d[i01 + 3], d[i11 + 3], fx), fy)),
      ];
    };

    const min4 = (a: number, b: number, c: number, d: number) => Math.min(a, b, c, d);
    const max4 = (a: number, b: number, c: number, d: number) => Math.max(a, b, c, d);

    // Basis 1:1 kopieren, nur Mesh-Bereich überschreiben
    dst.data.set(src.data);

    for (let r = 0; r < g.rows - 1; r++) {
      for (let c = 0; c < g.cols - 1; c++) {
        const tl = g.points[r][c];
        const tr = g.points[r][c + 1];
        const br = g.points[r + 1][c + 1];
        const bl = g.points[r + 1][c];

        const minX = Math.max(0, Math.floor(min4(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
        const maxX = Math.min(W - 1, Math.ceil(max4(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
        const minY = Math.max(0, Math.floor(min4(tl.dstY, tr.dstY, br.dstY, bl.dstY)));
        const maxY = Math.min(H - 1, Math.ceil(max4(tl.dstY, tr.dstY, br.dstY, bl.dstY)));

        for (let oy = minY; oy <= maxY; oy++) {
          for (let ox = minX; ox <= maxX; ox++) {
            let b = bary(ox, oy, tl.dstX, tl.dstY, tr.dstX, tr.dstY, br.dstX, br.dstY);
            if (b) {
              const sx = b[0] * tl.srcX + b[1] * tr.srcX + b[2] * br.srcX;
              const sy = b[0] * tl.srcY + b[1] * tr.srcY + b[2] * br.srcY;
              const [rv, gv, bv, av] = sample(sx, sy);
              const idx = (oy * W + ox) * 4;
              dst.data[idx] = rv; dst.data[idx + 1] = gv; dst.data[idx + 2] = bv; dst.data[idx + 3] = av;
              continue;
            }

            b = bary(ox, oy, tl.dstX, tl.dstY, br.dstX, br.dstY, bl.dstX, bl.dstY);
            if (b) {
              const sx = b[0] * tl.srcX + b[1] * br.srcX + b[2] * bl.srcX;
              const sy = b[0] * tl.srcY + b[1] * br.srcY + b[2] * bl.srcY;
              const [rv, gv, bv, av] = sample(sx, sy);
              const idx = (oy * W + ox) * 4;
              dst.data[idx] = rv; dst.data[idx + 1] = gv; dst.data[idx + 2] = bv; dst.data[idx + 3] = av;
            }
          }
        }
      }
    }

    ctx.putImageData(dst, 0, 0);
  }

  private async applyMeshWarpPixels(item: CanvasItem): Promise<void> {
    if (!item.meshWarpGrid) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement | null;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const W = canvas.width;
    const H = canvas.height;
    const src = ctx.getImageData(0, 0, W, H);
    const dst = ctx.createImageData(W, H);
    const g = item.meshWarpGrid;

    // Unveränderte Bereiche 1:1 erhalten
    dst.data.set(src.data);

    const bary = (
      px: number, py: number,
      ax: number, ay: number,
      bx: number, by: number,
      cx: number, cy: number
    ): [number, number, number] | null => {
      const dX = px - cx, dY = py - cy;
      const dX21 = cx - bx, dY12 = by - cy;
      const D = dY12 * (ax - cx) + dX21 * (ay - cy);
      if (Math.abs(D) < 1e-10) return null;
      const s = dY12 * dX + dX21 * dY;
      const t = (cy - ay) * dX + (ax - cx) * dY;
      const l1 = s / D, l2 = t / D, l3 = 1 - l1 - l2;
      if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) return null;
      return [l1, l2, l3];
    };

    const sample = (sx: number, sy: number): [number, number, number, number] => {
      const x = Math.max(0, Math.min(W - 1, sx));
      const y = Math.max(0, Math.min(H - 1, sy));

      const x0 = Math.floor(x), y0 = Math.floor(y);
      const x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1);
      const fx = x - x0, fy = y - y0;

      const i00 = (y0 * W + x0) * 4;
      const i10 = (y0 * W + x1) * 4;
      const i01 = (y1 * W + x0) * 4;
      const i11 = (y1 * W + x1) * 4;

      const d = src.data;
      const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

      return [
        Math.round(lerp(lerp(d[i00], d[i10], fx), lerp(d[i01], d[i11], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 1], d[i10 + 1], fx), lerp(d[i01 + 1], d[i11 + 1], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 2], d[i10 + 2], fx), lerp(d[i01 + 2], d[i11 + 2], fx), fy)),
        Math.round(lerp(lerp(d[i00 + 3], d[i10 + 3], fx), lerp(d[i01 + 3], d[i11 + 3], fx), fy)),
      ];
    };

    const min4 = (a: number, b: number, c: number, d: number) => Math.min(a, b, c, d);
    const max4 = (a: number, b: number, c: number, d: number) => Math.max(a, b, c, d);

    await new Promise<void>(resolve => setTimeout(() => {
      for (let r = 0; r < g.rows - 1; r++) {
        for (let c = 0; c < g.cols - 1; c++) {
          const tl = g.points[r][c];
          const tr = g.points[r][c + 1];
          const br = g.points[r + 1][c + 1];
          const bl = g.points[r + 1][c];

          const minX = Math.max(0, Math.floor(min4(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
          const maxX = Math.min(W - 1, Math.ceil(max4(tl.dstX, tr.dstX, br.dstX, bl.dstX)));
          const minY = Math.max(0, Math.floor(min4(tl.dstY, tr.dstY, br.dstY, bl.dstY)));
          const maxY = Math.min(H - 1, Math.ceil(max4(tl.dstY, tr.dstY, br.dstY, bl.dstY)));

          for (let oy = minY; oy <= maxY; oy++) {
            for (let ox = minX; ox <= maxX; ox++) {
              let b = bary(ox, oy, tl.dstX, tl.dstY, tr.dstX, tr.dstY, br.dstX, br.dstY);
              if (b) {
                const sx = b[0] * tl.srcX + b[1] * tr.srcX + b[2] * br.srcX;
                const sy = b[0] * tl.srcY + b[1] * tr.srcY + b[2] * br.srcY;
                const [rv, gv, bv, av] = sample(sx, sy);
                const idx = (oy * W + ox) * 4;
                dst.data[idx] = rv;
                dst.data[idx + 1] = gv;
                dst.data[idx + 2] = bv;
                dst.data[idx + 3] = av;
                continue;
              }

              b = bary(ox, oy, tl.dstX, tl.dstY, br.dstX, br.dstY, bl.dstX, bl.dstY);
              if (b) {
                const sx = b[0] * tl.srcX + b[1] * br.srcX + b[2] * bl.srcX;
                const sy = b[0] * tl.srcY + b[1] * br.srcY + b[2] * bl.srcY;
                const [rv, gv, bv, av] = sample(sx, sy);
                const idx = (oy * W + ox) * 4;
                dst.data[idx] = rv;
                dst.data[idx + 1] = gv;
                dst.data[idx + 2] = bv;
                dst.data[idx + 3] = av;
              }
            }
          }
        }
      }

      ctx.putImageData(dst, 0, 0);

      // Wichtig: als neuer Basiszustand speichern, aber Effekte NICHT nochmal anwenden
      item.originalImageData = new ImageData(new Uint8ClampedArray(dst.data), W, H);

      resolve();
    }, 0));
  }

  async restoreOriginalImage(item: CanvasItem): Promise<void> {
    item.perspectiveMode = false;
    item.meshWarpMode = false;
    item.perspectiveCorners = undefined;
    item.committedPerspectiveCorners = undefined;
    item._meshWarpSrcData = undefined;
    item.meshWarpGrid = this.initMeshGrid(item);

    if (item.type === 'pdf') {
      item.committedPerspectiveByPage?.delete(item.currentPage);
      item.meshWarpByPage?.delete(item.currentPage);
      item.pdfPageData?.delete(item.currentPage);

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
        item.pixelOpacity = 200;
        item.effectsApplied = true;
        this.applyEffects(item);
      }
    } else {
      item.committedMeshWarpGrid = undefined;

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
          item.pixelOpacity = 200;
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
