import butterchurnModule from 'butterchurn';
import type { AudioFrame } from '../audio/analysis';
import { watchContext } from './glContext';
import { cycleSegment, pickPreset, presetPool } from './presetPool';
import type { MilkdropProps, Tempo } from '../types';

type PresetMap = Record<string, object>;
let presets: PresetMap | null = null;
let presetNames: string[] = [];
let loading: Promise<PresetMap> | null = null;

export const NO_WEBGL2 = 'Milkdrop needs WebGL2, which this browser or graphics card doesn’t offer.';

/** Why Milkdrop can't run here, or null. */
export function milkdropProblem(): string | null {
  const gl = document.createElement('canvas').getContext('webgl2');
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
  return gl ? null : NO_WEBGL2;
}

/** The preset packs are several MB, so they load on first use. A failed download is tried again on the next call. */
export function loadPresets(): Promise<PresetMap> {
  loading ??= Promise.all([
    import('butterchurn-presets'),
    import('butterchurn-presets/lib/butterchurnPresetsExtra.min.js'),
    import('butterchurn-presets/lib/butterchurnPresetsExtra2.min.js'),
    import('butterchurn-presets/lib/butterchurnPresetsMD1.min.js'),
  ]).then((mods) => {
    const all: PresetMap = {};
    for (const m of mods) {
      const pack = (m as { default?: { getPresets(): PresetMap } }).default ?? (m as unknown as { getPresets(): PresetMap });
      Object.assign(all, pack.getPresets());
    }
    presets = all;
    // The seeded preset cycle picks by position, so the order must not depend on the browser's language.
    presetNames = Object.keys(all).sort(new Intl.Collator('en').compare);
    return all;
  }).catch((e) => { loading = null; throw e; });
  return loading;
}
export const getPresetNames = () => presetNames;

let sharedAudioCtx: AudioContext | null = null;

// The UMD bundle can arrive wrapped in one or two `default` layers depending on the bundler.
type BC = typeof butterchurnModule;
const unwrap = (m: unknown): BC => {
  let x = m as { default?: unknown; createVisualizer?: unknown };
  while (x && !x.createVisualizer && x.default) x = x.default as typeof x;
  return x as BC;
};
const butterchurn = unwrap(butterchurnModule);

interface Visualizer {
  setRendererSize(w: number, h: number): void;
  loadPreset(p: object, blend: number): void;
  render(opts: { elapsedTime: number; audioLevels: { timeByteArray: Uint8Array; timeByteArrayL: Uint8Array; timeByteArrayR: Uint8Array } }): void;
}

export class MilkInstance {
  readonly canvas = document.createElement('canvas');
  readonly context = watchContext(this.canvas);
  private viz: Visualizer;
  private loadedKey = '';
  private poolFor: { key: string; pool: readonly string[] } = { key: '', pool: [] };
  private bytes = [new Uint8Array(1024), new Uint8Array(1024), new Uint8Array(1024)];

  constructor(w: number, h: number) {
    sharedAudioCtx ??= new AudioContext();
    this.canvas.width = w;
    this.canvas.height = h;
    this.viz = butterchurn.createVisualizer(sharedAudioCtx, this.canvas, { width: w, height: h, pixelRatio: 1, textureRatio: 1 });
  }

  private get gl() { return this.canvas.getContext('webgl2') as WebGL2RenderingContext | null; }
  get lost() { return this.gl?.isContextLost() ?? true; }

  resize(w: number, h: number) {
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.viz.setRendererSize(w, h);
  }

  render(p: MilkdropProps, t: number, dt: number, frame: AudioFrame, tempo: Tempo | null = null) {
    if (!presets || !presetNames.length) return false;
    const k = cycleSegment(p, t, tempo);
    const pool = p.cycle > 0 ? this.pool(p) : presetNames;
    // With a favourites pool, the chosen preset opens the cycle only if it is one of them.
    const opens = !!presets[p.preset] && (pool === presetNames || pool.includes(p.preset));
    const name = k === 0 && opens ? p.preset : pickPreset(p.seed, k, pool);
    const key = `${name}|${k}`;
    if (key !== this.loadedKey) {
      // Blend on scheduled changes; switch instantly on the first load or a manual pick.
      const scheduled = this.loadedKey.split('|')[1] !== String(k) && this.loadedKey !== '';
      this.viz.loadPreset(presets[name], scheduled ? p.blendTime : 0);
      this.loadedKey = key;
    }
    const src = [frame.mono, frame.left, frame.right];
    for (let c = 0; c < 3; c++) {
      const s = src[c], b = this.bytes[c], off = s.length - 1024;
      for (let i = 0; i < 1024; i++) b[i] = Math.max(0, Math.min(255, Math.round(128 + s[off + i] * p.gain * 128)));
    }
    this.viz.render({
      elapsedTime: dt,
      audioLevels: { timeByteArray: this.bytes[0], timeByteArrayL: this.bytes[1], timeByteArrayR: this.bytes[2] },
    });
    return true;
  }

  private pool(p: MilkdropProps) {
    const key = p.pool === 'favourites' ? `${presetNames.length}|${p.favourites.join('\n')}` : '';
    if (!key) return presetNames;
    if (this.poolFor.key !== key) this.poolFor = { key, pool: presetPool(p, presetNames) };
    return this.poolFor.pool;
  }

  currentPreset() { return this.loadedKey.split('|')[0]; }

  dispose() {
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
