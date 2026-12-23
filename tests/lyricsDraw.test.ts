import { expect, it } from 'vitest';
import type { LyricCue } from '../src/audio/lyrics';
import { drawLyrics, type DrawCtx } from '../src/render/layers';
import type { LyricsProps } from '../src/types';

const PROPS: LyricsProps = {
  assetId: 'a', offset: 0, mode: 'karaoke', highlight: '#ff0', dimColor: '#888', fade: 0.2,
  font: 'Inter', weight: 700, color: '#fff', align: 'left', shadow: 0, uppercase: false, letterSpacing: 0,
};

/** Draws one frame on a canvas where every letter is 10 wide; returns each text draw's opacity and the width of the sung part. */
function draw(t: number, cues: LyricCue[], props: Partial<LyricsProps> = {}) {
  const alphas: number[] = [], clips: number[] = [];
  const ctx = {
    globalAlpha: 1, measureText: (s: string) => ({ width: s.length * 10 }), fillText: () => alphas.push(ctx.globalAlpha),
    rect: (_x: number, _y: number, w: number) => clips.push(w), save() {}, restore() {}, beginPath() {}, clip() {},
  };
  drawLyrics({ ctx: ctx as unknown as CanvasRenderingContext2D, t, u: 1 } as DrawCtx, { x: 0, y: 0, w: 1e4, h: 12 }, { ...PROPS, ...props }, cues);
  // The sung part's clip starts one font size (10) left of the text.
  return { alpha: alphas[0], sung: clips.length ? clips[0] - 10 : 0 };
}

it('brightens a line that was already up dimmed, instead of blinking it out as it starts', () => {
  const cues = [{ start: 5, end: 8, text: 'one' }, { start: 8, end: 9, text: 'two' }];
  expect(draw(4.99, cues).alpha).toBeCloseTo(0.6);
  expect(draw(5, cues).alpha).toBeCloseTo(0.6, 1);
  expect(draw(5.2, cues).alpha).toBeCloseTo(1);
  // Not shown before it starts: straight after another line, or in one-line mode.
  expect(draw(8, cues).alpha).toBeLessThan(0.05);
  expect(draw(5, cues, { mode: 'line' }).alpha).toBeLessThan(0.05);
});

it('counts a space only between words, not between syllables of one word', () => {
  const cue = { start: 1, end: 5, text: 'Halo you', words: [{ t: 1, text: 'Ha' }, { t: 2, text: 'lo ' }, { t: 3, text: 'you' }] };
  expect(draw(2, [cue]).sung).toBeCloseTo(20);
  expect(draw(3, [cue]).sung).toBeCloseTo(50);
});
