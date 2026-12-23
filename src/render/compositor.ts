import { silentFrame, type AudioFrame, type AudioTrack } from '../audio/analysis';
import { layerSource, pickTrack, type StemSource } from '../audio/stems';
import type { RuntimeAsset } from '../assets';
import { anyEffectOn } from '../effects';
import type { AspectId, Layer, Project, VideoLayer } from '../types';
import {
  clipTime, drawImage, drawLyrics, drawSocials, drawSolid, drawSpectrum, drawText, drawVideo, drawVu, drawWaveform, placeholder, type Box, type DrawCtx,
} from './layers';
import { GraphicsLost } from './glContext';
import { MilkInstance, NO_WEBGL2 } from './milkdrop';
import { activeTempo } from './presetPool';
import { drawParticles } from './particles';
import { PostFx } from './postfx';

export type DecodedFrame = HTMLCanvasElement | OffscreenCanvas;

/** A preview clip, with a small copy of its last frame to show while it seeks. */
interface PreviewVideo { el: HTMLVideoElement; held: HTMLCanvasElement | null }
const HELD_WIDTH = 640;

export interface RenderInput {
  project: Project;
  aspect: AspectId;
  t: number;
  dt: number;
  track: AudioTrack | null;
  assets: Record<string, RuntimeAsset>;
  /** Shows placeholders for empty layers; off for exports. */
  preview: boolean;
  /** Milkdrop resolution relative to the output, to keep previews smooth. */
  milkScale?: number;
  /** Preview only: whether playback is running, so video layers play rather than seek. */
  playing?: boolean;
  /**
   * Export only: leave the effects result on the effects canvas instead of copying it back into the 2D canvas.
   * `render` then returns that canvas, which must be read before the current task ends.
   */
  keepEffectsCanvas?: boolean;
  /** Export only: exact decoded frames for video layers, by layer id. Preview plays <video> elements instead. */
  videoFrames?: Map<string, DecodedFrame | null>;
}

/**
 * Draws a project frame by frame. Holds per-layer state (meter ballistics,
 * spectrum smoothing, Milkdrop instances), so use one instance per timeline.
 */
export class Compositor {
  private milk = new Map<string, MilkInstance>();
  /** Set when a Milkdrop layer couldn't start, so it is tried only once rather than on every frame. */
  private milkOff = false;
  private videos = new Map<string, PreviewVideo>();
  private drawn = new Set<string>();
  private state = new Map<string, Record<string, unknown>>();
  private lastT = -1;
  /** Created on the first frame with an effect on; null after a failed attempt, so it is tried only once. */
  private fx: PostFx | null | undefined;

  constructor(readonly ctx: CanvasRenderingContext2D) {}

  /** Draws the frame and returns the canvas holding it: the 2D canvas, or the effects canvas with `keepEffectsCanvas`. */
  render(r: RenderInput): HTMLCanvasElement {
    const { ctx } = this;
    const W = ctx.canvas.width, H = ctx.canvas.height;
    // A seek or loop makes smoothed values meaningless; start them fresh.
    if (r.t < this.lastT - 0.05 || r.t - this.lastT > 1) this.state.clear();
    this.lastT = r.t;

    const d: DrawCtx = {
      ctx, t: r.t, dt: r.dt, u: Math.min(W, H) / 1080,
      frame: r.track ? r.track.frame(r.t) : silentFrame(r.t),
      track: r.track, preview: r.preview,
    };

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();

    // Layers set to a stem read that stem's analysis; one frame per stem, computed when first needed.
    const stems = r.project.audioAssetId ? r.assets[r.project.audioAssetId]?.stems : undefined;
    const frames = new Map<StemSource, AudioFrame>();
    const sourced = (layer: Layer): DrawCtx => {
      const { track, stem } = pickTrack(layerSource(layer), r.track, stems);
      if (!stem || !track) return d;
      let frame = frames.get(stem);
      if (!frame) frames.set(stem, (frame = track.frame(r.t)));
      return { ...d, frame, track };
    };

    const live = new Set<string>();
    this.drawn.clear();
    for (const layer of r.project.layers) {
      live.add(layer.id);
      if (!layer.visible || layer.opacity <= 0) continue;
      const rect = layer.rects[r.aspect];
      const box: Box = { x: rect.x * W, y: rect.y * H, w: rect.w * W, h: rect.h * H };
      if (box.w < 1 || box.h < 1) continue;
      this.drawn.add(layer.id);
      ctx.save();
      ctx.globalAlpha = layer.opacity;
      ctx.globalCompositeOperation = layer.blend;
      try {
        this.drawLayer(sourced(layer), layer, box, r);
      } catch (e) {
        if (e instanceof GraphicsLost) { ctx.restore(); throw e; }
        console.error(`layer ${layer.name} failed`, e);
      }
      ctx.restore();
    }

    const fx = r.project.effects;
    let out: HTMLCanvasElement = ctx.canvas;
    if (fx && anyEffectOn(fx)) {
      if (this.fx?.context.restored) { this.fx.dispose(); this.fx = undefined; }
      if (this.fx === undefined) this.fx = PostFx.create();
      const done = this.fx?.apply(ctx, fx, r.t, Math.min(1, Math.max(0, d.frame.bass)), !r.keepEffectsCanvas);
      if (this.fx && !done && !r.preview) throw new GraphicsLost();
      out = done ?? ctx.canvas;
    }

    for (const [id, m] of this.milk) if (!live.has(id)) { m.dispose(); this.milk.delete(id); }
    for (const [id, v] of this.videos) {
      if (!live.has(id)) { stopVideo(v.el); this.videos.delete(id); } else if (!this.drawn.has(id)) v.el.pause();
    }
    return out;
  }

  /** Keeps a preview <video> near the playhead: free-running while playing, seeking exactly while paused. */
  private previewVideo(layer: VideoLayer, r: RenderInput): { frame: CanvasImageSource; w: number; h: number } | null {
    const asset = r.assets[layer.props.assetId ?? ''];
    let v = this.videos.get(layer.id);
    if (!asset?.video) { if (v) { stopVideo(v.el); this.videos.delete(layer.id); } return null; }
    if (v?.el.src !== asset.url) {
      if (v) stopVideo(v.el);
      const el = document.createElement('video');
      el.muted = true;
      el.loop = true;
      el.playsInline = true;
      el.preload = 'auto';
      el.src = asset.url;
      this.videos.set(layer.id, (v = { el, held: null }));
    }
    const { el } = v;
    const dur = asset.video.duration;
    const want = clipTime(layer.props, dur, r.t);
    let drift = Math.abs(el.currentTime - want);
    drift = Math.min(drift, dur - drift); // across the loop point
    if (r.playing) {
      if (el.playbackRate !== layer.props.speed) el.playbackRate = layer.props.speed;
      if (el.paused) el.play().catch(() => {});
      if (drift > 0.3 && !el.seeking) el.currentTime = want;
    } else {
      if (!el.paused) el.pause();
      if (drift > 0.02 && !el.seeking) el.currentTime = want;
    }
    // Seeking, and looping back to the start, leave the element without a frame for a moment.
    if (el.readyState < 2) return v.held && { frame: v.held, w: v.held.width, h: v.held.height };
    const k = Math.min(1, HELD_WIDTH / el.videoWidth);
    v.held ??= Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(el.videoWidth * k)), height: Math.max(1, Math.round(el.videoHeight * k)) });
    v.held.getContext('2d')!.drawImage(el, 0, 0, v.held.width, v.held.height);
    return { frame: el, w: el.videoWidth, h: el.videoHeight };
  }

  private st(id: string) {
    let s = this.state.get(id);
    if (!s) this.state.set(id, (s = {}));
    return s;
  }

  private drawLayer(d: DrawCtx, layer: Layer, box: Box, r: RenderInput) {
    switch (layer.type) {
      case 'solid': return drawSolid(d, box, layer.props);
      case 'video': {
        if (r.videoFrames) {
          const f = r.videoFrames.get(layer.id) ?? null;
          return drawVideo(d, box, layer.props, f, f && { w: f.width, h: f.height }, this.st(layer.id));
        }
        const v = this.previewVideo(layer, r);
        return drawVideo(d, box, layer.props, v && v.frame, v, this.st(layer.id));
      }
      case 'particles': return drawParticles(d, box, layer.props, this.st(layer.id));
      case 'milkdrop': {
        const k = r.milkScale ?? 1;
        const w = Math.max(2, Math.round(box.w * k)), h = Math.max(2, Math.round(box.h * k));
        let m = this.milk.get(layer.id);
        if (m?.context.restored) { m.dispose(); this.milk.delete(layer.id); m = undefined; }
        if (!m && !this.milkOff) {
          try {
            this.milk.set(layer.id, (m = new MilkInstance(w, h)));
          } catch (e) {
            this.milkOff = true;
            console.warn(NO_WEBGL2, e);
          }
        }
        if (!m) return placeholder(d, box, NO_WEBGL2);
        if (m.lost) { if (r.preview) return; throw new GraphicsLost(); }
        m.resize(w, h);
        if (m.render(layer.props, d.t, d.dt, d.frame, activeTempo(r.project))) this.ctx.drawImage(m.canvas, box.x, box.y, box.w, box.h);
        return;
      }
      case 'image': return drawImage(d, box, layer.props, r.assets[layer.props.assetId ?? '']?.image, this.st(layer.id));
      case 'text': return drawText(d, box, layer.props);
      case 'lyrics': return drawLyrics(d, box, layer.props, r.assets[layer.props.assetId ?? '']?.cues);
      case 'socials': return drawSocials(d, box, layer.props);
      case 'waveform': return drawWaveform(d, box, layer.props);
      case 'spectrum': return drawSpectrum(d, box, layer.props, this.st(layer.id));
      case 'vu': return drawVu(d, box, layer.props, this.st(layer.id));
    }
  }

  currentPreset(layerId: string) { return this.milk.get(layerId)?.currentPreset() ?? ''; }

  dispose() {
    for (const m of this.milk.values()) m.dispose();
    this.milk.clear();
    for (const v of this.videos.values()) stopVideo(v.el);
    this.videos.clear();
    this.fx?.dispose();
    this.fx = undefined;
  }
}

function stopVideo(v: HTMLVideoElement) {
  v.pause();
  v.removeAttribute('src');
  v.load();
}
