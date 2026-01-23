import { Routes } from '@angular/router';
import {Overview} from './views/overview/overview';
import { Collation } from './views/collation/collation';
import { Publishing } from './views/publishing/publishing';
//import { Help } from './views/overview/help';

export const routes: Routes = [
  { path: '', redirectTo: 'overview', pathMatch: 'full' },
  { path: 'collation', component: Collation },
  { path: 'overview', component: Overview },
  { path: 'publishing', component: Publishing },
  { path: '**', redirectTo: 'overview' }
];

