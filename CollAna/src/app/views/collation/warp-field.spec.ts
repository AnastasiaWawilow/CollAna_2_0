import {
  buildControlPoints,
  createWarpField,
  displacementAt,
  invertField,
  polylineLength,
  resamplePolyline,
  type Displacement,
  type Point2D,
} from './warp-field';

/**
 * The field is judged by what it does to geometry, not by how it looks. Each
 * test states a property it has to hold — a placed point is reproduced
 * exactly, untouched areas stay untouched, the border of the working area
 * does not move — so that "the warp is right" is a question with an answer.
 */

function at(srcX: number, srcY: number, dstX = srcX, dstY = srcY): Displacement {
  return { srcX, srcY, dstX, dstY };
}

function fieldOf(points: Displacement[], bounds = { minX: 0, minY: 0, maxX: 400, maxY: 400 }) {
  return createWarpField(buildControlPoints(points, bounds));
}

function mapped(field: ReturnType<typeof fieldOf>, x: number, y: number): Point2D {
  const out: Point2D = { x: 0, y: 0 };
  field.map(x, y, out);
  return out;
}

describe('polyline resampling', () => {
  it('keeps both ends and spaces the rest evenly', () => {
    const source = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ];
    const out = resamplePolyline(source, 5);

    expect(out.length).toBe(5);
    expect(out[0]).toEqual({ x: 0, y: 0 });
    expect(out[4].x).toBeCloseTo(10, 6);
    expect(out[4].y).toBeCloseTo(10, 6);

    const step = polylineLength(source) / 4;
    for (let i = 1; i < out.length; i++) {
      expect(Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y)).toBeCloseTo(step, 6);
    }
  });

  it('survives a stroke that never moved', () => {
    const out = resamplePolyline([{ x: 4, y: 4 }, { x: 4, y: 4 }], 8);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every(p => p.x === 4 && p.y === 4)).toBe(true);
  });
});

describe('displacement field', () => {
  it('leaves the image alone when nothing was moved', () => {
    const out = mapped(fieldOf([at(200, 200)]), 240, 260);

    expect(out.x).toBeCloseTo(240, 6);
    expect(out.y).toBeCloseTo(260, 6);
  });

  it('reproduces a control point exactly at its own position', () => {
    const out = mapped(fieldOf([at(200, 200, 212, 193)]), 200, 200);

    expect(out.x).toBeCloseTo(212, 6);
    expect(out.y).toBeCloseTo(193, 6);
  });

  it('reproduces a translation that every control point agrees on', () => {
    const points = [
      at(100, 100, 105, 97),
      at(300, 100, 305, 97),
      at(300, 300, 305, 297),
      at(100, 300, 105, 297),
    ];
    // Without the border anchors the field is the pure translation.
    const out = mapped(createWarpField(buildControlPoints(points, null)), 200, 200);

    expect(out.x).toBeCloseTo(205, 4);
    expect(out.y).toBeCloseTo(197, 4);
  });

  /**
   * The anchors exist so a repair does not bleed outwards. Far from every
   * control point the field has to come back to the identity on its own,
   * before the lasso mask has to paper over anything.
   */
  it('decays towards the border of the working area', () => {
    const bounds = { minX: 0, minY: 0, maxX: 400, maxY: 400 };
    const out = mapped(fieldOf([at(200, 200, 200, 180)], bounds), bounds.minX, bounds.minY);

    expect(Math.hypot(out.x - bounds.minX, out.y - bounds.minY)).toBeLessThan(0.001);
  });

  /**
   * A line drawn along a crease is a row of control points. Dragging part of
   * it has to leave the rest where it is — that is what makes the untouched
   * stretch of a staff line hold while the folded stretch is pulled back.
   */
  it('holds the points of a line that were not dragged', () => {
    const points = [
      at(100, 200), at(150, 200), at(200, 200),
      at(250, 210, 250, 200), at(300, 210, 300, 200), at(350, 210, 350, 200),
    ];
    const field = fieldOf(points);

    expect(mapped(field, 100, 200).y).toBeCloseTo(200, 1);
    expect(mapped(field, 150, 200).y).toBeCloseTo(200, 1);
    expect(mapped(field, 300, 210).y).toBeCloseTo(200, 1);
  });

  it('stays finite when every control point sits on one line', () => {
    const points: Displacement[] = [];
    for (let x = 100; x <= 350; x += 25) points.push(at(x, 200, x, 188));
    const field = fieldOf(points);

    for (let y = 150; y <= 250; y += 10) {
      for (let x = 120; x <= 340; x += 40) {
        const out = mapped(field, x, y);
        expect(Number.isFinite(out.x)).toBe(true);
        expect(Number.isFinite(out.y)).toBe(true);
      }
    }
  });
});

describe('placing a point on the live preview', () => {
  it('finds where displayed content came from', () => {
    const field = fieldOf([at(200, 200, 200, 186)]);
    const probe = { x: 210, y: 195 };

    const source = invertField(field, probe);
    const forward = mapped(field, source.x, source.y);

    expect(Math.hypot(forward.x - probe.x, forward.y - probe.y)).toBeLessThan(0.01);
  });

  it('barely moves a point far from everything that was dragged', () => {
    const far = invertField(fieldOf([at(200, 200, 200, 186)]), { x: 20, y: 20 });

    expect(Math.hypot(far.x - 20, far.y - 20)).toBeLessThan(1);
  });
});

describe('displacement readout', () => {
  it('reports the offset rather than the position', () => {
    const out: Point2D = { x: 0, y: 0 };
    displacementAt(fieldOf([at(200, 200, 206, 194)]), 200, 200, out);

    expect(out.x).toBeCloseTo(6, 6);
    expect(out.y).toBeCloseTo(-6, 6);
  });
});
