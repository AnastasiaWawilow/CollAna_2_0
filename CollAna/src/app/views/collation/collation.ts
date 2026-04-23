import {
  ChangeDetectorRef, Component, HostListener,
  NgZone, ElementRef, ViewChild, AfterViewInit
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
  height?: number;
}

@Component({
  selector: 'app-collation',
  standalone: true,
  imports: [NgbDropdownModule, NgbNavModule],
  templateUrl: './collation.html',
  styleUrl: './collation.css',
})
export class Collation implements AfterViewInit {

  @ViewChild('captureEl') captureEl!: ElementRef<HTMLDivElement>;

  isLoading = false;
  items: CanvasItem[] = [];
  private itemCounter = 0;

  // Canvas Drag state
  private draggingItem: CanvasItem | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;

  // Resize state
  private resizingItem: CanvasItem | null = null;
  private resizeStartX = 0;
  private resizeStartY = 0;
  private resizeStartW = 0;
  private resizeStartH = 0;

  // Layer Panel Drag state
  private layerDraggingItem: CanvasItem | null = null;
  private layerDragStartX = 0;
  private layerDragStartY = 0;
  private layerItemStartPosX = 0;
  private layerItemStartPosY = 0;
  private readonly LAYER_SCALE = 8;

  canvasWidth = Math.floor(window.innerWidth * 0.90);
  canvasHeight = Math.max(600, window.innerHeight - 120);

  constructor(private cdr: ChangeDetectorRef, private ngZone: NgZone) {}

  ngAfterViewInit(): void {
    this.ngZone.runOutsideAngular(() => {
      window.addEventListener('resize', () => {
        this.ngZone.run(() => {
          this.canvasWidth = Math.floor(window.innerWidth * 0.90);
          this.canvasHeight = Math.max(600, window.innerHeight - 120);
        });
      });
    });
  }

  // ── Canvas Drag ───────────────────────────────────────
  onDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    this.draggingItem = item;
    this.bringToFront(item);
    const capture = this.captureEl.nativeElement;
    const rect = capture.getBoundingClientRect();
    this.dragOffsetX = event.clientX - rect.left - item.posX + capture.scrollLeft;
    this.dragOffsetY = event.clientY - rect.top - item.posY + capture.scrollTop;
  }

  // ── Layer Panel Drag ──────────────────────────────────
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
    this.items = [...this.items.filter(i => i.id !== item.id), item];
    this.cdr.detectChanges();
  }

  // ── Mouse Move (Canvas Drag + Resize + Layer Drag) ────
  @HostListener('document:mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {

    if (this.layerDraggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = (event.clientX - this.layerDragStartX) * this.LAYER_SCALE;
        const dy = (event.clientY - this.layerDragStartY) * this.LAYER_SCALE;
        const newX = Math.max(0, this.layerItemStartPosX + dx);
        const newY = Math.max(0, this.layerItemStartPosY + dy);
        this.layerDraggingItem!.posX = newX;
        this.layerDraggingItem!.posY = newY;
        const el = document.getElementById('wrapper-' + this.layerDraggingItem!.id);
        if (el) {
          el.style.left = newX + 'px';
          el.style.top = newY + 'px';
        }
      });
      return;
    }

    if (this.draggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const capture = this.captureEl.nativeElement;
        const rect = capture.getBoundingClientRect();
        const x = event.clientX - rect.left - this.dragOffsetX + capture.scrollLeft;
        const y = event.clientY - rect.top - this.dragOffsetY + capture.scrollTop;
        this.draggingItem!.posX = Math.max(0, x);
        this.draggingItem!.posY = Math.max(0, y);
        const el = document.getElementById('wrapper-' + this.draggingItem!.id);
        if (el) {
          el.style.left = this.draggingItem!.posX + 'px';
          el.style.top = this.draggingItem!.posY + 'px';
        }
      });
      return;
    }

    if (this.resizingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = event.clientX - this.resizeStartX;
        const dy = event.clientY - this.resizeStartY;
        const newW = Math.max(200, this.resizeStartW + dx);
        const newH = Math.max(100, this.resizeStartH + dy);
        this.resizingItem!.width = newW;
        this.resizingItem!.height = newH;
        const el = document.getElementById('wrapper-' + this.resizingItem!.id);
        if (el) {
          el.style.width = newW + 'px';
          el.style.height = newH + 'px';
        }
      });
    }
  }

  // ── Mouse Up ──────────────────────────────────────────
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
      } else if (this.resizingItem.type === 'image') {
        this.recalcImageHeight(this.resizingItem);
      }
      this.resizingItem = null;
    }
  }

  // ── Resize ────────────────────────────────────────────
  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizingItem = item;
    this.resizeStartX = event.clientX;
    this.resizeStartY = event.clientY;
    this.resizeStartW = item.width || 600;
    this.resizeStartH = item.height || 400;
  }

  private async rerenderPDFToFit(item: CanvasItem): Promise<void> {
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale = targetWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.height = Math.ceil(viewport.height) + 36;
    this.cdr.detectChanges();
  }

  private recalcImageHeight(item: CanvasItem): void {
    const img = new Image();
    img.onload = () => {
      const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
      item.height = Math.floor(img.naturalHeight * (targetWidth / img.naturalWidth)) + 36;
      this.cdr.detectChanges();
    };
    img.src = item.src!;
  }

  // ── Import ────────────────────────────────────────────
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
      return Math.max(maxY, (item.posY || 0) + (item.height || 400));
    }, 0) + 10;
  }

  onFileSelected(files: FileList): void {
    if (!files || files.length === 0) return;
    const file = files[0];
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (ext === 'pdf') {
      this.loadPDF(file);
    } else if (ext === 'png' || ext === 'jpg' || ext === 'jpeg') {
      this.loadImage(file);
    } else {
      alert('Nur PNG, JPG und PDF werden unterstützt.');
    }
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
      canvasId: 'canvas-' + id, posX: 0, posY
    };
    this.items.push(item);
    const img = new Image();
    img.onload = () => {
      const w = Math.floor(window.innerWidth * 0.90);
      item.width = w;
      item.height = Math.floor(img.naturalHeight * (w / img.naturalWidth)) + 36;
      this.setLoading(false);
      this.cdr.detectChanges();
    };
    img.onerror = () => this.setLoading(false);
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
          canvasId: 'canvas-' + id, posX: 0, posY, height: 600
        };
        this.items.push(item);
        this.setLoading(false);
        this.cdr.detectChanges();
        setTimeout(async () => {
          const canvas = document.getElementById(item.canvasId);
          if (canvas) await this.renderPDFPage(item);
        }, 50);
      } catch (err) {
        console.error('PDF Fehler:', err);
        this.setLoading(false);
      }
    };
    reader.readAsArrayBuffer(file);
  }

  async renderPDFPage(item: CanvasItem): Promise<void> {
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const maxWidth = Math.floor(window.innerWidth * 0.90);
    const scale = maxWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width = Math.ceil(viewport.width);
    item.height = Math.ceil(viewport.height) + 36;
    this.cdr.detectChanges();
  }

  async goToPage(item: CanvasItem, page: number): Promise<void> {
    const p = Number(page);
    if (p >= 1 && p <= item.totalPages) {
      item.currentPage = p;
      await this.renderPDFPage(item);
    }
  }

  async prevPage(item: CanvasItem): Promise<void> {
    if (item.currentPage > 1) {
      item.currentPage--;
      await this.renderPDFPage(item);
    }
  }

  async nextPage(item: CanvasItem): Promise<void> {
    if (item.currentPage < item.totalPages) {
      item.currentPage++;
      await this.renderPDFPage(item);
    }
  }

  removeItem(item: CanvasItem): void {
    this.items = this.items.filter(i => i.id !== item.id);
  }

  // ── Export ────────────────────────────────────────────
  exportAsImageProject(): void {}
  exportAsPDF(): void {}
  exportAsSingleImage(): void {}
}
