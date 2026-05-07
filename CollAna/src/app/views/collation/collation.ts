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
// Worker-URL für pdfjs — muss vor dem ersten getDocument()-Aufruf gesetzt werden
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url
).toString();
/** Repräsentiert ein einzelnes Element auf der Zeichenfläche (Bild oder PDF) */
export interface CanvasItem {
  id: string;
  type: 'image' | 'pdf';
  fileName: string;
  src?: string;          // Object-URL für Bilder
  pdfDoc?: any;          // pdfjsLib.PDFDocumentProxy
  currentPage: number;
  totalPages: number;
  canvasId: string;      // DOM-ID des <canvas>-Elements für PDF-Rendering
  posX: number;
  posY: number;
  width?: number;
  height?: number;
  zIndex?: number;       // Stapelreihenfolge
}
/** Erlaubte Dateitypen */
const ALLOWED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'pdf']);
/** Mindestgröße beim Resize in Pixeln */
const MIN_WIDTH = 200;
const MIN_HEIGHT = 100;
@Component({
  selector: 'app-collation',
  standalone: true,
  imports: [NgbDropdownModule, NgbNavModule],
  templateUrl: './collation.html',
  styleUrl: './collation.css',
})
export class Collation implements AfterViewInit, OnDestroy {
  // Referenz auf das äußere #capture-Element (Zeichenfläche)
  @ViewChild('captureEl') captureEl!: ElementRef<HTMLDivElement>;
  isLoading = false;
  items: CanvasItem[] = [];
  private itemCounter = 0;
  private resizeObserver?: ResizeObserver;
  // ── Drag-State (Canvas) ───────────────────────────────
  private draggingItem: CanvasItem | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  // ── Resize-State ──────────────────────────────────────
  private resizingItem: CanvasItem | null = null;
  private resizeStartX = 0;
  private resizeStartY = 0;
  private resizeStartW = 0;
  private resizeStartH = 0;
  // ── Drag-State (Layer-Panel, skaliert mit LAYER_SCALE) ─
  private layerDraggingItem: CanvasItem | null = null;
  private layerDragStartX = 0;
  private layerDragStartY = 0;
  private layerItemStartPosX = 0;
  private layerItemStartPosY = 0;
  /**
   * Multiplikator für Layer-Panel-Drag:
   * Kleine Mausbewegung → große Positionsänderung auf der Fläche.
   */
  private readonly LAYER_SCALE = 8;
  constructor(private cdr: ChangeDetectorRef, private ngZone: NgZone) {}
  ngAfterViewInit(): void {
    // ResizeObserver statt window-resize — reagiert auch auf Layout-Änderungen
    this.resizeObserver = new ResizeObserver(() => {
      this.ngZone.run(() => this.cdr.detectChanges());
    });
    this.resizeObserver.observe(this.captureEl.nativeElement);
  }
  ngOnDestroy(): void {
    // Observer aufräumen um Memory-Leaks zu vermeiden
    this.resizeObserver?.disconnect();
    // Object-URLs freigeben, die für Bilder erstellt wurden
    this.items.forEach(item => {
      if (item.src?.startsWith('blob:')) {
        URL.revokeObjectURL(item.src);
      }
    });
  }
  // ══════════════════════════════════════════════════════
  //  DRAG – Canvas-Elemente verschieben
  // ══════════════════════════════════════════════════════
  /**
   * Startet das Dragging eines Canvas-Items.
   * Der Offset zwischen Mausposition und Item-Ursprung wird gespeichert,
   * damit das Element nicht zur Maus „springt".
   */
  onDragStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    this.draggingItem = item;
    this.bringToFront(item);
    const capture = this.captureEl.nativeElement;
    const rect = capture.getBoundingClientRect();
    // Offset = Mausposition relativ zum Capture-Container minus aktuelle Item-Position
    this.dragOffsetX = event.clientX - rect.left - item.posX + capture.scrollLeft;
    this.dragOffsetY = event.clientY - rect.top  - item.posY + capture.scrollTop;
  }
  // ══════════════════════════════════════════════════════
  //  DRAG – Layer-Panel (Miniaturansicht)
  // ══════════════════════════════════════════════════════
  /**
   * Startet das Dragging über das Layer-Panel.
   * Bewegt das Item auf der Hauptfläche mit skaliertem Faktor.
   */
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
  /**
   * Verschiebt das Item an den Anfang des Arrays → höchster z-index (letztes = oben).
   * Löst keine vollständige Change-Detection aus — nur direktes DOM-Update.
   */
  bringToFront(item: CanvasItem): void {
    const idx = this.items.indexOf(item);
    if (idx !== -1 && idx !== this.items.length - 1) {
      this.items.splice(idx, 1);
      this.items.push(item);
      this.cdr.detectChanges();
    }
  }
  // ══════════════════════════════════════════════════════
  //  MOUSE MOVE – verarbeitet alle Drag/Resize-Zustände
  // ══════════════════════════════════════════════════════
  @HostListener('document:mousemove', ['$event'])
  onMouseMove(event: MouseEvent): void {
    // Layer-Panel-Drag hat höchste Priorität
    if (this.layerDraggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = (event.clientX - this.layerDragStartX) * this.LAYER_SCALE;
        const dy = (event.clientY - this.layerDragStartY) * this.LAYER_SCALE;
        const newX = Math.max(0, this.layerItemStartPosX + dx);
        const newY = Math.max(0, this.layerItemStartPosY + dy);
        this.layerDraggingItem!.posX = newX;
        this.layerDraggingItem!.posY = newY;
        this.applyPosition(this.layerDraggingItem!);
      });
      return;
    }
    // Canvas-Drag
    if (this.draggingItem) {
      this.ngZone.runOutsideAngular(() => {
        const capture = this.captureEl.nativeElement;
        const rect = capture.getBoundingClientRect();
        // Neue Position = Maus relativ zum Container minus gespeicherter Offset
        const x = event.clientX - rect.left  - this.dragOffsetX + capture.scrollLeft;
        const y = event.clientY - rect.top   - this.dragOffsetY + capture.scrollTop;
        this.draggingItem!.posX = Math.max(0, x);
        this.draggingItem!.posY = Math.max(0, y);
        this.applyPosition(this.draggingItem!);
      });
      return;
    }
    // Resize
    if (this.resizingItem) {
      this.ngZone.runOutsideAngular(() => {
        const dx = event.clientX - this.resizeStartX;
        const dy = event.clientY - this.resizeStartY;
        const newW = Math.max(MIN_WIDTH,  this.resizeStartW + dx);
        const newH = Math.max(MIN_HEIGHT, this.resizeStartH + dy);
        this.resizingItem!.width  = newW;
        this.resizingItem!.height = newH;
        this.applySize(this.resizingItem!);
      });
    }
  }
  // ══════════════════════════════════════════════════════
  //  MOUSE UP – beendet Drag/Resize
  // ══════════════════════════════════════════════════════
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
      // Nach Resize: PDF/Bild neu rendern damit Auflösung zur neuen Größe passt
      if (this.resizingItem.type === 'pdf') {
        this.rerenderPDFToFit(this.resizingItem);
      } else {
        this.recalcImageHeight(this.resizingItem);
      }
      this.resizingItem = null;
    }
  }
  // ══════════════════════════════════════════════════════
  //  RESIZE starten
  // ══════════════════════════════════════════════════════
  onResizeStart(event: MouseEvent, item: CanvasItem): void {
    event.preventDefault();
    event.stopPropagation(); // verhindert, dass gleichzeitig Drag startet
    this.resizingItem = item;
    this.resizeStartX = event.clientX;
    this.resizeStartY = event.clientY;
    this.resizeStartW = item.width  ?? 600;
    this.resizeStartH = item.height ?? 400;
  }
  // ══════════════════════════════════════════════════════
  //  DOM-HELPER: direkte Style-Updates ohne Change Detection
  // ══════════════════════════════════════════════════════
  /** Setzt left/top des Wrapper-Elements direkt (performanter als Angular-Binding während Drag) */
  private applyPosition(item: CanvasItem): void {
    const el = document.getElementById('wrapper-' + item.id);
    if (el) {
      el.style.left = item.posX + 'px';
      el.style.top  = item.posY + 'px';
    }
  }
  /** Setzt width/height des Wrapper-Elements direkt */
  private applySize(item: CanvasItem): void {
    const el = document.getElementById('wrapper-' + item.id);
    if (el) {
      el.style.width  = item.width  + 'px';
      el.style.height = item.height + 'px';
    }
  }
  // ══════════════════════════════════════════════════════
  //  PDF neu rendern nach Resize
  // ══════════════════════════════════════════════════════
  private async rerenderPDFToFit(item: CanvasItem): Promise<void> {
    const page = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    // Skalierung so, dass die PDF-Seite die neue Wrapper-Breite ausfüllt
    const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale = targetWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) return;
    canvas.width  = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;
    // Höhe = gerenderter Canvas + Toolbar (36px)
    item.height = Math.ceil(viewport.height) + 36;
    this.cdr.detectChanges();
  }
  // ══════════════════════════════════════════════════════
  //  Bild-Höhe nach Resize neu berechnen (Seitenverhältnis wahren)
  // ══════════════════════════════════════════════════════
  private recalcImageHeight(item: CanvasItem): void {
    const img = new Image();
    img.onload = () => {
      const targetWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
      item.height = Math.floor(img.naturalHeight * (targetWidth / img.naturalWidth)) + 36;
      this.cdr.detectChanges();
    };
    img.src = item.src!;
  }
  // ══════════════════════════════════════════════════════
  //  IMPORT
  // ══════════════════════════════════════════════════════
  /** Öffnet den versteckten File-Input */
  triggerImport(): void {
    document.getElementById('import-file-input')?.click();
  }
  private setLoading(state: boolean): void {
    this.isLoading = state;
    this.cdr.detectChanges();
  }
  /**
   * Berechnet die Y-Position für ein neues Item:
   * direkt unterhalb des untersten vorhandenen Items + Abstand.
   */
  private getNextYPosition(): number {
    if (this.items.length === 0) return 0;
    return this.items.reduce((maxY, item) => {
      return Math.max(maxY, (item.posY || 0) + (item.height || 400));
    }, 0) + 10;
  }
  /** Wird durch (change) des File-Inputs ausgelöst */
  onFileSelected(files: FileList | null): void {
    if (!files || files.length === 0) return;
    const file = files[0];
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      alert('Nur PNG, JPG und PDF werden unterstützt.');
      return;
    }
    if (ext === 'pdf') {
      this.loadPDF(file);
    } else {
      this.loadImage(file);
    }
    // Input zurücksetzen, damit dieselbe Datei erneut gewählt werden kann
    (document.getElementById('import-file-input') as HTMLInputElement).value = '';
  }
  // ── Bild laden ────────────────────────────────────────
  private loadImage(file: File): void {
    this.setLoading(true);
    const id   = 'item-' + (++this.itemCounter);
    const posY = this.getNextYPosition();
    const item: CanvasItem = {
      id,
      type: 'image',
      fileName: file.name,
      src: URL.createObjectURL(file), // temporäre Blob-URL
      currentPage: 1,
      totalPages: 1,
      canvasId: 'canvas-' + id,
      posX: 0,
      posY,
    };
    this.items.push(item);
    // Natürliche Bildmaße auslesen um korrektes Seitenverhältnis zu berechnen
    const img = new Image();
    img.onload = () => {
      const w = Math.floor(window.innerWidth * 0.90);
      item.width  = w;
      item.height = Math.floor(img.naturalHeight * (w / img.naturalWidth)) + 36;
      this.setLoading(false);
    };
    img.onerror = () => {
      console.error('Bild konnte nicht geladen werden:', file.name);
      this.setLoading(false);
    };
    img.src = item.src!;
  }
  // ── PDF laden ─────────────────────────────────────────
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
          id,
          type: 'pdf',
          fileName: file.name,
          pdfDoc,
          currentPage: 1,
          totalPages: pdfDoc.numPages,
          canvasId: 'canvas-' + id,
          posX: 0,
          posY,
          height: 600, // Platzhalter bis der Canvas gerendert wurde
        };
        this.items.push(item);
        this.setLoading(false);
        this.cdr.detectChanges();
        // Kurz warten bis Angular das <canvas>-Element ins DOM geschrieben hat
        setTimeout(() => this.renderPDFPage(item), 50);
      } catch (err) {
        console.error('PDF konnte nicht geladen werden:', err);
        this.setLoading(false);
      }
    };
    reader.onerror = () => {
      console.error('FileReader-Fehler beim Lesen von:', file.name);
      this.setLoading(false);
    };
    reader.readAsArrayBuffer(file);
  }
  // ── PDF-Seite rendern ─────────────────────────────────
  async renderPDFPage(item: CanvasItem): Promise<void> {
    const page         = await item.pdfDoc.getPage(item.currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    // Skalierung auf verfügbare Breite
    const maxWidth = item.width ?? Math.floor(window.innerWidth * 0.90);
    const scale    = maxWidth / baseViewport.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.getElementById(item.canvasId) as HTMLCanvasElement;
    if (!canvas) {
      console.warn('Canvas-Element nicht gefunden:', item.canvasId);
      return;
    }
    canvas.width  = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
    await page.render({ canvasContext: ctx, viewport }).promise;
    item.width  = Math.ceil(viewport.width);
    item.height = Math.ceil(viewport.height) + 36; // +36 für Toolbar
    this.cdr.detectChanges();
  }
  // ── PDF-Navigation ────────────────────────────────────
  async goToPage(item: CanvasItem, page: number | string): Promise<void> {
    const p = Number(page);
    if (p >= 1 && p <= item.totalPages && p !== item.currentPage) {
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
  // ── Item entfernen ────────────────────────────────────
  removeItem(item: CanvasItem): void {
    // Blob-URL freigeben um Speicher zu sparen
    if (item.src?.startsWith('blob:')) {
      URL.revokeObjectURL(item.src);
    }
    this.items = this.items.filter(i => i.id !== item.id);
  }
  // ══════════════════════════════════════════════════════
  //  EXPORT (Platzhalter)
  // ══════════════════════════════════════════════════════
  exportAsImageProject(): void {
    // TODO: Projekt-JSON serialisieren und als Datei herunterladen
  }
  exportAsPDF(): void {
    // TODO: html2canvas + jsPDF oder serverseitige Lösung
  }
  exportAsSingleImage(): void {
    // TODO: html2canvas snapshot des #capture-Elements
  }
}
