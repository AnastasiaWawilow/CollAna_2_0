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

  // ══════════════════════════════════════════════════════
  //  GRAYSCALE + THRESHOLD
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

  onThresholdChange(item: CanvasItem, value: string): void {
    item.whiteThreshold = Number(value);
    this.applyWhiteTransparency(item);
  }

  resetTransparency(item: CanvasItem): void {
    item.whiteThreshold = 0;
    if (!item.originalImageData) return;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.putImageData(new ImageData(
      new Uint8ClampedArray(item.originalImageData.data),
      item.originalImageData.width,
      item.originalImageData.height
    ), 0, 0);
    this.cdr.detectChanges();
  }

  applyWhiteTransparency(item: CanvasItem): void {
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    if (!item.originalImageData) {
      this.toGrayscale(ctx, canvas.width, canvas.height);
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    }

    const src = item.originalImageData;
    const result = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height);
    const data = result.data;
    const t = item.whiteThreshold;

    if (t > 0) {
      for (let i = 0; i < data.length; i += 4) {
        const lum = data[i]; // r=g=b nach Graustufen
        if (lum >= t) {
          data[i + 3] = Math.max(0, Math.round((1 - (lum - t) / (255 - t)) * 255));
        }
      }
    }

    ctx.putImageData(result, 0, 0);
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
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width = Math.ceil(viewport.width);
    if (item.whiteThreshold > 0) {
      this.toGrayscale(ctx, canvas.width, canvas.height);
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      this.applyWhiteTransparency(item);
    }
    this.cdr.detectChanges();
  }

  private rerenderImageToFit(item: CanvasItem): void {
    item.originalImageData = undefined;
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas || !item.src) return;
    const img = new Image();
    img.onload = () => {
      const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
      const scale = targetWidth / img.naturalWidth;
      canvas.width  = targetWidth;
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      item.width = canvas.width;
      if (item.whiteThreshold > 0) {
        this.toGrayscale(ctx, canvas.width, canvas.height);
        item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        this.applyWhiteTransparency(item);
      }
      this.cdr.detectChanges();
    };
    img.src = item.src;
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
    const id   = 'item-' + (++this.itemCounter);
    const posY = this.getNextYPosition();
    const item: CanvasItem = {
      id, type: 'image', fileName: file.name,
      src: URL.createObjectURL(file),
      currentPage: 1, totalPages: 1,
      canvasId: 'canvas-' + id,
      posX: 0, posY,
      whiteThreshold: 0,
    };
    this.items.push(item);
    this.cdr.detectChanges();

    const img = new Image();
    img.onload = () => {
      const w = Math.floor(window.innerWidth * 0.90);
      const h = Math.round(img.naturalHeight * (w / img.naturalWidth));
      item.width = w;

      // Auf Canvas zeichnen
      setTimeout(() => {
        const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
        if (!canvas) { this.setLoading(false); return; }
        canvas.width  = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0, w, h);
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
        const id   = 'item-' + (++this.itemCounter);
        const posY = this.getNextYPosition();
        const item: CanvasItem = {
          id, type: 'pdf', fileName: file.name,
          pdfDoc, currentPage: 1, totalPages: pdfDoc.numPages,
          canvasId: 'canvas-' + id,
          posX: 0, posY,
          whiteThreshold: 0,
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
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width = Math.ceil(viewport.width);
    if (item.whiteThreshold > 0) {
      this.toGrayscale(ctx, canvas.width, canvas.height);
      item.originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      this.applyWhiteTransparency(item);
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
