import { createLayer } from './defaults';
import { normalizeEffects } from './effects';
import { SOCIAL_ICONS } from './render/icons';
import { ASPECT_IDS, type Layer, type LayerType, type Project, type Rect, type Tempo } from './types';

const LAYER_TYPES: readonly LayerType[] = ['solid', 'video', 'particles', 'milkdrop', 'image', 'text', 'lyrics', 'socials', 'waveform', 'spectrum', 'vu'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRect = (v: unknown): v is Rect => isObj(v) && isNum(v.x) && isNum(v.y) && isNum(v.w) && isNum(v.h);

/** A colour as #rrggbb or #rrggbbaa (#rgb is expanded), or null: the canvas and the colour fields can't use anything else. */
export function hexColor(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join('')}`;
  return /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) ? s : null;
}

/** A layer setting if it has the same type as its default, otherwise the default. */
function toProp(v: unknown, def: unknown): unknown {
  // Files are the only settings that start empty.
  if (def === null) return typeof v === 'string' ? v : null;
  if (Array.isArray(def)) {
    if (!Array.isArray(v)) return def;
    // Lists hold either names (favourite presets) or social links.
    return v.filter((x) => (typeof def[0] === 'object'
      ? isObj(x) && typeof x.platform === 'string' && Object.hasOwn(SOCIAL_ICONS, x.platform) && typeof x.handle === 'string'
      : typeof x === 'string'));
  }
  if (hexColor(def)) return hexColor(v) ?? def;
  return typeof v === typeof def && (typeof v !== 'number' || isNum(v)) ? v : def;
}

/** Settings without a default (newer or optional ones, such as the stem source) are kept as they are. */
const toProps = (props: Obj, def: Obj): Obj =>
  ({ ...def, ...Object.fromEntries(Object.entries(props).map(([k, v]) => [k, k in def ? toProp(v, def[k]) : v])) });

/**
 * Checks a layout read from a file, the working copy or the library before the
 * editor renders it. Missing or unusable layer fields take their defaults, layers of a type
 * this version doesn't know are left out, and anything without a layer list is
 * rejected (null), so a bad file can't crash the stage on every reload.
 */
export function toProject(x: unknown): Project | null {
  if (!isObj(x) || !Array.isArray(x.layers)) return null;
  const layers: Layer[] = [];
  for (const l of x.layers) {
    if (!isObj(l) || !LAYER_TYPES.includes(l.type as LayerType)) continue;
    const def = createLayer(l.type as LayerType);
    const rects = isObj(l.rects) ? l.rects : {};
    layers.push({
      ...def,
      id: typeof l.id === 'string' && l.id ? l.id : def.id,
      name: typeof l.name === 'string' ? l.name : def.name,
      visible: typeof l.visible === 'boolean' ? l.visible : def.visible,
      opacity: isNum(l.opacity) ? l.opacity : def.opacity,
      blend: typeof l.blend === 'string' ? l.blend : def.blend,
      rects: Object.fromEntries(ASPECT_IDS.map((a) => [a, isRect(rects[a]) ? rects[a] : def.rects[a]])),
      props: toProps(isObj(l.props) ? l.props : {}, def.props as unknown as Obj),
    } as unknown as Layer);
  }
  const { effects, tempo, ...rest } = x;
  const t = toTempo(tempo);
  return {
    ...rest,
    ...(effects === undefined ? {} : { effects: normalizeEffects(effects) }),
    ...(t ? { tempo: t } : {}),
    version: 1,
    name: typeof x.name === 'string' ? x.name : 'Untitled',
    audioAssetId: typeof x.audioAssetId === 'string' ? x.audioAssetId : null,
    layers,
  } as Project;
}

/** A saved tempo, or undefined when it is missing or unusable (detection then runs again). */
function toTempo(v: unknown): Tempo | undefined {
  if (!isObj(v) || !isNum(v.bpm) || v.bpm < 20 || v.bpm > 400 || !isNum(v.offset) || typeof v.audioAssetId !== 'string') return undefined;
  return {
    bpm: v.bpm,
    offset: Math.max(0, v.offset),
    audioAssetId: v.audioAssetId,
    manual: v.manual === true,
    ...(isNum(v.confidence) ? { confidence: v.confidence } : {}),
  };
}
