import { expect, it } from 'vitest';
import { createLayer, DEFAULT_PROPS, starterProject } from '../src/defaults';
import { hexColor, toProject } from '../src/projectShape';

it('rejects files that are not layouts', () => {
  for (const x of [null, 42, 'x', [], { name: 'x' }, { layers: 'nope' }]) expect(toProject(x)).toBeNull();
});

it('passes a real project through unchanged in substance', () => {
  const p = starterProject();
  expect(toProject(JSON.parse(JSON.stringify(p)))).toEqual(p);
});

it('fills missing rects, props and fields and drops unknown layer types', () => {
  const p = toProject({ name: 3, layers: [
    { id: 'a', type: 'text', rects: { landscape: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }, props: { text: 'hi' } },
    { id: 'b', type: 'hologram' },
    null,
  ] })!;
  expect(p.name).toBe('Untitled');
  expect(p.audioAssetId).toBeNull();
  expect(p.layers).toHaveLength(1);
  const [l] = p.layers;
  expect(l.rects.landscape).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
  expect(l.rects.portrait).toMatchObject({ x: expect.any(Number), w: expect.any(Number) });
  expect(l.type === 'text' && l.props.text).toBe('hi');
  expect(l.type === 'text' && typeof l.props.weight).toBe('number');
  expect(l.opacity).toBe(1);
});

const propsOf = (type: string, props: object) => toProject({ layers: [{ id: 'a', type, props }] })!.layers[0].props;

it('replaces layer settings of the wrong type with their defaults', () => {
  expect(propsOf('image', { shadow: null, radius: 'big', circle: 1, assetId: 7, fit: 'contain', spin: NaN })).toEqual({ ...DEFAULT_PROPS.image, fit: 'contain' });
  expect(propsOf('text', { font: 12, color: null, text: ['x'], weight: 900 })).toEqual({ ...DEFAULT_PROPS.text, weight: 900 });
  expect(propsOf('spectrum', { color: '#', color2: '#ABC' })).toEqual({ ...DEFAULT_PROPS.spectrum, color2: '#AABBCC' });
  expect(propsOf('milkdrop', { favourites: ['a', 3, null] })).toMatchObject({ favourites: ['a'] });
});

it('drops social links the editor cannot show', () => {
  const threads = { platform: 'threads', handle: '@me' };
  expect(propsOf('socials', { items: [threads, { platform: 'myspace', handle: '@me' }, { platform: 'x' }, null, { platform: 'toString', handle: '' }] })).toMatchObject({ items: [threads] });
  expect(propsOf('socials', { items: 'none' })).toEqual(DEFAULT_PROPS.socials);
});

it('keeps optional settings, files and see-through colours', () => {
  const layer = createLayer('waveform', { source: 'drums', color: '#ffffff66' });
  expect(propsOf('waveform', layer.props)).toEqual(layer.props);
  expect(propsOf('image', { assetId: 'art' })).toMatchObject({ assetId: 'art' });
});

it('accepts only colours the editor can use', () => {
  expect(['#ff00aa', '#FF00AA80', ' #fff ', '#ff00zz', '#', 'red', '#ff00a', 5].map(hexColor)).toEqual(['#ff00aa', '#FF00AA80', '#ffffff', null, null, null, null, null]);
});
