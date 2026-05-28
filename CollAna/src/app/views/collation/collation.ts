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

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url
).toString();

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
}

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

  isLoading = false;
  items: CanvasItem[] = [];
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
  private readonly LAYER_SCALE = 8;

  private readonly TINT_COLORS = [
    '#000000', // schwarz (Standard)
    '#e63946',
    '#5d73e5',
    '#457b9d',
    '#e9c46a',
    '#2a9d8f',
  ];

  private readonly MAX_CANVAS_PIXELS = 16_000_000; // ~64MB pro RGBA-Bitmap
  private readonly MAX_CANVAS_DIM = 8192;          // Browser-/GPU-freundlich

  constructor(private cdr: ChangeDetectorRef, private ngZone: NgZone) {}

  ngAfterViewInit(): void {
    this.resizeObserver = new ResizeObserver(() => {
      this.ngZone.run(() => this.cdr.detectChanges());
    });
    this.resizeObserver.observe(this.captureEl.nativeElement);
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.items.forEach(item => {
      if (item.src?.startsWith('blob:')) URL.revokeObjectURL(item.src);
    });
  }

  private fitImageSize(nw: number, nh: number, targetW: number): { w: number; h: number } {
    let w = Math.max(1, Math.floor(targetW));
    let h = Math.max(1, Math.round(nh * (w / nw)));

    // Einzelne Dimensionen begrenzen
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

    // Gesamtpixel begrenzen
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

  // ══════════════════════════════════════════════════════
  //  GRAYSCALE
  // ══════════════════════════════════════════════════════

  private toGrayscale(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      data[i] = data[i + 1] = data[i + 2] = lum;
    }
    ctx.putImageData(imageData, 0, 0);
  }

  // ══════════════════════════════════════════════════════
  //  EFFECTS (Threshold + Tint + Opacity)
  // ══════════════════════════════════════════════════════

  applyEffects(item: CanvasItem): void {
    item.effectsApplied = true;

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    if (!item.originalImageData) {
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    }

    const src = item.originalImageData;
    const w = src.width;
    const h = src.height;

    const offscreen = document.createElement('canvas');
    offscreen.width = w;
    offscreen.height = h;
    const offCtx = offscreen.getContext('2d')!;
    offCtx.putImageData(src, 0, 0);
    const imageData = offCtx.getImageData(0, 0, w, h);
    const data = imageData.data;

    const tr = parseInt(item.tintColor.slice(1, 3), 16);
    const tg = parseInt(item.tintColor.slice(3, 5), 16);
    const tb = parseInt(item.tintColor.slice(5, 7), 16);
    const intensity = item.tintStrength / 100;

    const cutoff = 255 - item.whiteThreshold;
    const edge = 20;
    const maxAlpha = item.pixelOpacity;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      // ── Alpha ──
      if (item.whiteThreshold === 0) {
        data[i + 3] = maxAlpha;
      } else if (lum >= cutoff + edge) {
        data[i + 3] = 0;
        continue;
      } else if (lum > cutoff - edge) {
        data[i + 3] = Math.round(((cutoff + edge - lum) / (2 * edge)) * maxAlpha);
      } else {
        data[i + 3] = maxAlpha;
      }

      // ── Einfärben ──
      const effectiveT = cutoff > 0 ? cutoff : 255;
      const ratio = Math.min(1, Math.max(0, lum / effectiveT));

      const baseR = tr + (255 - tr) * ratio;
      const baseG = tg + (255 - tg) * ratio;
      const baseB = tb + (255 - tb) * ratio;

      data[i]     = Math.round(baseR - (baseR - tr) * intensity);
      data[i + 1] = Math.round(baseG - (baseG - tg) * intensity);
      data[i + 2] = Math.round(baseB - (baseB - tb) * intensity);
    }

    offCtx.putImageData(imageData, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(offscreen, 0, 0);
  }

  onThresholdChange(item: CanvasItem, value: string): void {
    item.whiteThreshold = Number(value);
    item.effectsApplied = true;
    this.applyEffectsAndRefresh(item);
  }

  onTintColorChange(item: CanvasItem, color: string): void {
    item.tintColor = color;
    item.effectsApplied = true;
    this.applyEffectsAndRefresh(item);
  }

  onTintStrengthChange(item: CanvasItem, value: string): void {
    item.tintStrength = Number(value);
    item.effectsApplied = true;
    this.applyEffectsAndRefresh(item);
  }

  onPixelOpacityChange(item: CanvasItem, value: string): void {
    item.pixelOpacity = Number(value);
    item.effectsApplied = true;
    this.applyEffectsAndRefresh(item);
  }

  private async applyEffectsAndRefresh(item: CanvasItem): Promise<void> {
    // Aktuelle Seite sofort anwenden
    this.applyEffects(item);

    if (item.type !== 'pdf' || item.totalPages <= 1) return;

    // Alle anderen Seiten im Hintergrund vorrendern
    const currentPage = item.currentPage;
    for (let p = 1; p <= item.totalPages; p++) {
      if (p === currentPage) continue;
      item.currentPage = p;
      await this.renderPDFPage(item);
    }
    // Zurück zur aktuellen Seite
    item.currentPage = currentPage;
    await this.renderPDFPage(item);
  }

  resetTransparency(item: CanvasItem): void {
    item.whiteThreshold = 0;
    item.tintStrength = 0;
    item.pixelOpacity = 200;
    item.effectsApplied = false;
    if (!item.originalImageData) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.putImageData(new ImageData(
      new Uint8ClampedArray(item.originalImageData.data),
      item.originalImageData.width,
      item.originalImageData.height
    ), 0, 0);
    this.cdr.detectChanges();
  }

  // ══════════════════════════════════════════════════════
  //  DRAG
  // ══════════════════════════════════════════════════════

  onDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    this.draggingItem = item;
    this.bringToFront(item);
    const capture = this.captureEl.nativeElement;
    const rect = capture.getBoundingClientRect();
    this.dragOffsetX = event.clientX - rect.left - item.posX + capture.scrollLeft;
    this.dragOffsetY = event.clientY - rect.top  - item.posY + capture.scrollTop;
  }

  onLayerDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.layerDraggingItem = item;
    this.layerDragStartX = event.clientX;
    this.layerDragStartY = event.clientY;
    this.layerItemStartPosX = item.posX;
    this.layerItemStartPosY = item.posY;
    this.bringToFront(item);
  }

  bringToFront(item: CanvasItem): void {
    const idx = this.items.indexOf(item);
    if (idx !== -1 && idx !== this.items.length - 1) {
      this.items.splice(idx, 1);
      this.items.push(item);
      this.cdr.detectChanges();
    }
  }

  @HostListener('document:mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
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
        this.resizingItem!.width = Math.max(MIN_WIDTH, this.resizeStartW + dx);
        this.applyWidth(this.resizingItem!);
      });
    }
  }

  @HostListener('document:mouseup')
  onMouseUp(): void {
    if (this.layerDraggingItem) {
      this.cdr.detectChanges();
      this.layerDraggingItem = null;
      return;
    }
    if (this.draggingItem) {
      this.cdr.detectChanges();
      this.draggingItem = null;
      return;
    }
    if (this.resizingItem) {
      if (this.resizingItem.type === 'pdf') {
        this.rerenderPDFToFit(this.resizingItem);
      } else {
        this.rerenderImageToFit(this.resizingItem);
      }
      this.resizingItem = null;
    }
  }

  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizingItem = item;
    this.resizeStartX = event.clientX;
    this.resizeStartW = item.width ?? 600;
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
    if (el) el.style.width = item.width + 'px';
  }

  // ══════════════════════════════════════════════════════
  //  RERENDER NACH RESIZE
  // ══════════════════════════════════════════════════════

  private async rerenderPDFToFit(item: CanvasItem): Promise<void> {
    item.originalImageData = undefined;
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale = targetWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width  = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width = Math.ceil(viewport.width);
    item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (item.effectsApplied) {
      if (item.whiteThreshold > 0 || item.tintStrength > 0) {
        this.toGrayscale(ctx, canvas.width, canvas.height);
        item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      this.applyEffects(item);
    }
    this.cdr.detectChanges();
  }

  private rerenderImageToFit(item: CanvasItem): void {
    item.originalImageData = undefined;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas || !item.src) return;

    const img = new Image();
    img.onload = () => {
      const targetW = item.width ?? Math.floor(window.innerWidth * 0.90);
      const { w, h } = this.fitImageSize(img.naturalWidth, img.naturalHeight, targetW);

      canvas.width = w;
      canvas.height = h;

      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      item.width = w;

      if (this.canReadImageData(w, h)) {
        item.originalImageData = ctx.getImageData(0, 0, w, h);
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

      this.cdr.detectChanges();
    };

    img.src = item.src;
  }

  // ══════════════════════════════════════════════════════
  //  TINT HELPER
  // ══════════════════════════════════════════════════════

  private getNextTintColor(): string {
    return this.TINT_COLORS[this.itemCounter % this.TINT_COLORS.length];
  }

  // ══════════════════════════════════════════════════════
  //  IMPORT
  // ══════════════════════════════════════════════════════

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
    };

    this.items.push(item);
    this.cdr.detectChanges();

    const img = new Image();
    img.onload = () => {
      const targetW = Math.floor(window.innerWidth * 0.90);
      const { w, h } = this.fitImageSize(img.naturalWidth, img.naturalHeight, targetW);
      item.width = w;

      setTimeout(() => {
        const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
        if (!canvas) { this.setLoading(false); return; }

        canvas.width = w;
        canvas.height = h;

        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        if (this.canReadImageData(w, h)) {
          item.originalImageData = ctx.getImageData(0, 0, w, h);
        } else {
          item.originalImageData = undefined;
          console.warn('ImageData übersprungen (zu groß):', w, h);
        }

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
        };
        this.items.push(item);
        this.setLoading(false);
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

  async renderPDFPage(item: CanvasItem): Promise<void> {
    item.originalImageData = undefined;
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const maxWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale = maxWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) { console.warn('Canvas nicht gefunden:', item.canvasId); return; }
    canvas.width  = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width = Math.ceil(viewport.width);
    item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    // Effekte nur anwenden wenn User sie bereits gesetzt hat
    if (item.effectsApplied) {
      if (item.whiteThreshold > 0 || item.tintStrength > 0) {
        this.toGrayscale(ctx, canvas.width, canvas.height);
        item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      this.applyEffects(item);
    }

    this.cdr.detectChanges();
  }

  async goToPage(item: CanvasItem, page: number | string): Promise<void> {
    const p = Number(page);
    if (p >= 1 && p <= item.totalPages && p !== item.currentPage) {
      item.currentPage = p;
      await this.renderPDFPage(item);
    }
  }

  async prevPage(item: CanvasItem): Promise<void> {
    if (item.currentPage > 1) { item.currentPage--; await this.renderPDFPage(item); }
  }

  async nextPage(item: CanvasItem): Promise<void> {
    if (item.currentPage < item.totalPages) { item.currentPage++; await this.renderPDFPage(item); }
  }

  removeItem(item: CanvasItem): void {
    if (item.src?.startsWith('blob:')) URL.revokeObjectURL(item.src);
    this.items = this.items.filter(i => i.id !== item.id);
  }

  // ══════════════════════════════════════════════════════
  //  EXPORT (Platzhalter)
  // ══════════════════════════════════════════════════════

  exportAsImageProject(): void {}
  exportAsPDF(): void {}
  exportAsSingleImage(): void {}
}
