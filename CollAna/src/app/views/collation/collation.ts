import { Component, HostListener } from '@angular/core';
import { NgbDropdownModule, NgbNavModule } from '@ng-bootstrap/ng-bootstrap';

@Component({
  selector: 'app-collation',
  standalone: true,
  imports: [NgbDropdownModule, NgbNavModule],
  templateUrl: './collation.html',
  styleUrl: './collation.css',
})
export class Collation {

  contextMenuVisible = false;
  contextMenuX = 0;
  contextMenuY = 0;
  contextMenuFaksimile: any = null;

  inc_index = 100;
  mini_old_boundingClientRect: any;
  maxi_old_boundingClientRect: any;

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

  onContextAction(action: string, faksimile: any | null): void {
    this.contextMenuVisible = false;

    switch (action) {
      case 'import-project':       this.triggerImport();        break;
      case 'export-image-project': /* this.export(); */         break;
      case 'export-pdf':           /* this.exportAsPDF(); */    break;
      case 'export-single-image':  /* this.exportAsSingleImage(); */ break;
    }
  }

  triggerImport(): void {
    document.getElementById('import-file-input')?.click();
  }
  isLoading = false;

  private setLoading(state: boolean): void {
    this.isLoading = state;
  }

  importJson(files: FileList): void {
    this.setLoading(true);
    const reader = new FileReader();
    reader.onload = (e) => this.addToCanvas(e.target!.result as string);
    reader.readAsText(files[0]);
  }

  addToCanvas = (data: string): void => {
    const jsonData: { name: string; image: string }[] = JSON.parse(data);
    let i = 0;
    const interval = setInterval(() => {
      // this.fileComponent.importJsonImage(jsonData[i].name, jsonData[i].image);
      if (++i === jsonData.length) {
        clearInterval(interval);
        this.setLoading(false);
      }
    }, 1000);
  };

  /*
  generateMap() { ... }
  import(): void { ... }
  exportAsPDF() { ... }
  exportAsSingleImage() { ... }
  export() { ... }
  drag_maxi_block_Moved(...) { ... }
  drag_maxi_block_Started(...) { ... }
  drag_mini_block_Started(...) { ... }
  drag_mini_block_Moved(...) { ... }
  drag_mini_block_Ended(...) { ... }
  getPosition(el) { ... }
  */
}
