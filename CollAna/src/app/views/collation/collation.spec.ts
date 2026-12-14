import { ComponentFixture, TestBed } from '@angular/core/testing';

import { Collation } from './collation';

describe('Collation', () => {
  let component: Collation;
  let fixture: ComponentFixture<Collation>;
  let originalResizeObserver: unknown;

  beforeEach(async () => {
    // jsdom ships no ResizeObserver, but ngAfterViewInit installs one to track
    // the stage size. A no-op stub is enough to let the component come up.
    originalResizeObserver = (globalThis as any).ResizeObserver;
    (globalThis as any).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };

    await TestBed.configureTestingModule({
      imports: [Collation]
    })
    .compileComponents();

    fixture = TestBed.createComponent(Collation);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  afterEach(() => {
    (globalThis as any).ResizeObserver = originalResizeObserver;
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
