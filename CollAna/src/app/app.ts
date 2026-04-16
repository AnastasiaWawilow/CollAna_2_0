import { Component, signal } from '@angular/core';
import { RouterOutlet, RouterLink, RouterLinkActive } from '@angular/router';


@Component({
  selector: 'app-root',
  standalone: true,                               // <-- wichtig
  imports: [RouterOutlet, RouterLink, RouterLinkActive], // <-- wichtig
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  protected readonly title = signal('CollAna');
}
