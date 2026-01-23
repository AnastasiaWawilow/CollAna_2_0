import { ComponentFixture, TestBed } from '@angular/core/testing';

import { Collation } from './collation';

describe('Collation', () => {
  let component: Collation;
  let fixture: ComponentFixture<Collation>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Collation]
    })
    .compileComponents();

    fixture = TestBed.createComponent(Collation);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
