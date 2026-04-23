import {ChangeDetectorRef, Component, HostListener, NgZone, ElementRef, ViewChild, AfterViewInit} from '@angular/core';
import { NgbDropdownModule, NgbNavModule } from '@ng-bootstrap/ng-bootstrap';
import * as pdfjsLib from 'pdfjs-dist';
import { CdkDrag, CdkDragEnd,  CdkDragHandle } from '@angular/cdk/drag-drop';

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
  height?: number;
  width?: number;
}

@Component({
  selector: 'app-collation',
  standalone: true,
  imports: [NgbDropdownModule, NgbNavModule, CdkDrag, CdkDragHandle],
  templateUrl: './collation.html',
  styleUrl: './collation.css',
})
export class Collation {

  contextMenuVisible = false;
  contextMenuX = 0;
  contextMenuY = 0;
  contextMenuFaksimile: any = null;
  isLoading = false;

  items: CanvasItem[] = [];
  private itemCounter = 0;

  private resizingItem: CanvasItem | null = null;
  private resizeStartX = 0;
  private resizeStartY = 0;
  private resizeStartW = 0;
  private resizeStartH = 0;

  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizingItem = item;
    this.resizeStartX = event.clientX;
    this.resizeStartY = event.clientY;
    this.resizeStartW = item.width || 600;
    this.resizeStartH = item.height || 400;
  }

  @HostListener('document:mousemove', ['$event'])
  onResizeMove(event: MouseEvent): void {
    if (!this.resizingItem) return;
    // Außerhalb der Zone für bessere Performance
    this.ngZone.runOutsideAngular(() => {
      const dx = event.clientX - this.resizeStartX;
      const dy = event.clientY - this.resizeStartY;
      const newW = Math.max(200, this.resizeStartW + dx);
      const newH = Math.max(100, this.resizeStartH + dy);
      this.ngZone.run(() => {
        this.resizingItem!.width = newW;
        this.resizingItem!.height = newH;
        this.cdr.detectChanges();
      });
    });
  }

  @HostListener('document:mouseup')
  onResizeEnd(): void {
    if (this.resizingItem) {
      if (this.resizingItem.type === 'pdf') {
        this.rerenderPDFToFit(this.resizingItem);
      } else if (this.resizingItem.type === 'image') {
        this.recalcImageHeight(this.resizingItem);
      }
    }
    this.resizingItem = null;
  }

  private recalcImageHeight(item: CanvasItem): void {
    const img = new Image();
    img.onload = () => {
      const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
      const h = Math.floor(img.naturalHeight * (targetWidth / img.naturalWidth));
      item.height = h + 36; // +36 toolbar
      this.cdr.detectChanges();
    };
    img.src = item.src!;
  }

  private async rerenderPDFToFit(item: CanvasItem): Promise<void> {
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });

    // Skaliere auf die neue Wrapper-Breite
    const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale = targetWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width = viewport.width;
    canvas.height = viewport.height;

    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;

    // Höhe exakt an neuen Canvas anpassen — kein schwarzer Leerraum
    item.height = viewport.height + 36;
    this.cdr.detectChanges();
  }

  constructor(private cdr: ChangeDetectorRef, private ngZone: NgZone) {}

  @HostListener('document:click')
  closeContextMenu(): void {
    this.contextMenuVisible = false;
  }

  onContextMenu(event: MouseEvent, faksimile: any): void {
    event.preventDefault();
    this.contextMenuX = event.clientX;
    this.contextMenuY = event.clientY;
    this.contextMenuFaksimile = faksimile;
    this.contextMenuVisible = true;
  }

  onDragEnded(event: CdkDragEnd, item: CanvasItem): void {
    const pos = event.source.getFreeDragPosition();
    item.posX = pos.x;
    item.posY = pos.y;
    event.source.reset();
  }

  onContextAction(action: string, faksimile: any | null): void {
    this.contextMenuVisible = false;
    switch (action) {
      case 'import-project': this.triggerImport(); break;
      case 'export-image-project': break;
      case 'export-pdf': break;
      case 'export-single-image': break;
    }
  }

  triggerImport(): void {
    document.getElementById('import-file-input')?.click();
  }

  private setLoading(state: boolean): void {
    this.isLoading = state;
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
      id,
      type: 'image',
      fileName: file.name,
      src: URL.createObjectURL(file),
      currentPage: 1,
      totalPages: 1,
      canvasId: 'canvas-' + id,
      posX: 0,
      posY
    };
    this.items.push(item);

    const img = new Image();
    img.onload = () => {
      item.height = img.naturalHeight * (800 / img.naturalWidth);
      this.cdr.detectChanges();
    };
    img.src = item.src!;
    this.setLoading(false);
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
          id,
          type: 'pdf',
          fileName: file.name,
          pdfDoc,
          currentPage: 1,
          totalPages: pdfDoc.numPages,
          canvasId: 'canvas-' + id,
          posX: 0,
          posY,
          height: 600
        };
        this.items.push(item);
        this.setLoading(false);
        this.cdr.detectChanges();

        setTimeout(async () => {
          const canvas = document.getElementById(item.canvasId);
          if (canvas) {
            await this.renderPDFPage(item);
            item.height = (canvas as HTMLCanvasElement).height;
            this.cdr.detectChanges();
          }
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
    const targetWidth = Math.floor(window.innerWidth * 0.90);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = targetWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });

    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width = viewport.width;
    canvas.height = viewport.height;

    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;

    // Wrapper exakt an PDF-Größe anpassen — kein schwarzer Leerraum
    item.width = viewport.width;
    item.height = viewport.height + 36; // nur toolbar-höhe dazu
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
}
