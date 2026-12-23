import { afterEach, expect, it, vi } from 'vitest';
import { drawVu, type DrawCtx } from '../src/render/layers';
import { drawParticles } from '../src/render/particles';
import type { ParticlesProps, VuProps } from '../src/types';

afterEach(() => vi.unstubAllGlobals());

const BOX = { x: 0, y: 0, w: 1920, h: 1080 };
const none = () => {};

it('keeps particles moving smoothly when the bass hits late in a song', () => {
  const g = { createRadialGradient: () => ({ addColorStop: none }), fillRect: none };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => g }) });
  const props: ParticlesProps = { style: 'snow', count: 60, speed: 1, size: 1, direction: 90, color: '#fff', color2: '#fff', react: 0.6, seed: 1 };
  const state = {};
  const frame = (t: number, bass: number) => {
    const y: number[] = [];
    const ctx = { globalAlpha: 1, save: none, restore: none, beginPath: none, rect: none, clip: none, drawImage: (_: unknown, _x: number, top: number, _w: number, h: number) => y.push(top + h / 2) };
    drawParticles({ ctx, t, dt: 1 / 60, u: 1, frame: { bass } } as unknown as DrawCtx, BOX, props, state);
    return y;
  };
  const before = frame(300, 0), after = frame(300 + 1 / 60, 1);
  const moved = before.map((y, i) => after[i] - y).sort((a, b) => a - b);
  // Snow falls: a frame moves it a few pixels down, never back up the screen.
  expect(moved[30]).toBeGreaterThan(0);
  expect(moved[30]).toBeLessThan(5);
});

it('fades every VU meter style with the layer', () => {
  const props: VuProps = { style: 'led', orientation: 'horizontal', segments: 10, low: '#0f0', mid: '#ff0', high: '#f00', sensitivity: 1, peakHold: true };
  const drawn: number[] = [];
  const ctx = { globalAlpha: 0.2, fillRect: () => drawn.push(ctx.globalAlpha) };
  drawVu({ ctx, t: 0, dt: 1 / 60, u: 1, frame: { rmsL: 1, rmsR: 1 } } as unknown as DrawCtx, BOX, props, {});
  expect(Math.max(...drawn)).toBeCloseTo(0.2);
  expect(Math.min(...drawn)).toBeCloseTo(0.2 * 0.12);
  expect(ctx.globalAlpha).toBeCloseTo(0.2);
});
