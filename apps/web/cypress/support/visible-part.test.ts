// visibleCentre (Task G2): where the tabThrough walk hit-tests a control, whole or part way off the screen.
import { describe, expect, it } from 'vitest';
import { visibleCentre } from './visible-part.ts';

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

describe('visibleCentre', () => {
  it('is the middle of a box wholly on screen', () => {
    expect(visibleCentre(box(25, 100, 335, 152), 375, 812)).toEqual({ x: 180, y: 126 });
  });

  it('is the middle of the visible part of a box part way off the bottom (the half-visible textarea)', () => {
    // 788..840 on an 812 px viewport: 24 px show, so the middle of those, not 814.
    expect(visibleCentre(box(25, 788, 335, 840), 375, 812)).toEqual({ x: 180, y: 800 });
  });

  it('clips every side', () => {
    expect(visibleCentre(box(-50, -20, 100, 30), 375, 812)).toEqual({ x: 50, y: 15 });
    expect(visibleCentre(box(300, 800, 500, 900), 375, 812)).toEqual({ x: 337.5, y: 806 });
  });

  it('is undefined for a box wholly off screen', () => {
    expect(visibleCentre(box(25, 812, 335, 864), 375, 812)).toBeUndefined();
    expect(visibleCentre(box(25, -60, 335, -8), 375, 812)).toBeUndefined();
    expect(visibleCentre(box(400, 100, 500, 152), 375, 812)).toBeUndefined();
  });

  it('is undefined for a sliver under 2 px', () => {
    expect(visibleCentre(box(25, 811, 335, 863), 375, 812)).toBeUndefined();
    expect(visibleCentre(box(374, 100, 400, 152), 375, 812)).toBeUndefined();
  });

  it('takes a part of exactly 2 px', () => {
    expect(visibleCentre(box(25, 810, 335, 863), 375, 812)).toEqual({ x: 180, y: 811 });
  });
});
