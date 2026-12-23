import {
  AudioBufferSource, VideoSample, VideoSampleSource, QUALITY_HIGH, QUALITY_VERY_HIGH,
  canEncodeAudio, getFirstEncodableVideoCodec, type AudioCodec, type VideoCodec,
} from 'mediabunny';
import type { AudioTrack } from '../audio/analysis';
import type { RuntimeAsset } from '../assets';
import { Compositor, type DecodedFrame } from '../render/compositor';
import { clipTime } from '../render/layers';
import { loadPresets, milkdropProblem } from '../render/milkdrop';
import { ASPECTS, type AspectId, type Project, type VideoLayer } from '../types';
import { builtinFontsReady } from '../fonts';
import { ClipReader } from './clipReader';
import { createBlobOutput, type Container } from './blobOutput';

/** Yields a macrotask so the page stays responsive; encoder promises can resolve without ever doing so. */
const channel = new MessageChannel();
const yieldToBrowser = () => new Promise<void>((resolve) => {
  channel.port1.onmessage = () => resolve();
  channel.port2.postMessage(null);
});

/**
 * Turns the rendered frame into an encoder frame. `src` is the 2D canvas, or the
 * effects canvas when whole-frame effects are on (reading it directly saves a
 * full-frame copy back into the 2D canvas). The fast path copies a GPU frame
 * into CPU memory: handing a GPU canvas frame straight to the encoder measured
 * ~75 ms/frame at 1080p in Chrome on Apple silicon, copying first ~6 ms/frame.
 * Where that copy is unavailable (no pixel format reported, or copyTo fails)
 * it falls back to reading the pixels of the 2D canvas with getImageData,
 * drawing the effects result into it first.
 */
function frameCapturer(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  let pixels: Uint8Array | null = null;
  let mode: 'copy' | 'readback' = 'copy';
  const W = canvas.width, H = canvas.height;
  const toCanvas = (img: CanvasImageSource) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(img, 0, 0, W, H);
    ctx.restore();
  };
  const capture = async (src: HTMLCanvasElement, t: number, dur: number): Promise<VideoSample> => {
    const us = Math.round(t * 1e6), dus = Math.round(dur * 1e6);
    if (mode === 'copy') {
      // Taken before any await: the effects canvas only holds the frame until this task ends.
      const gpu = new VideoFrame(src, { timestamp: us });
      try {
        const format = gpu.format;
        if (!format) throw new Error('canvas VideoFrame has no pixel format');
        const size = gpu.allocationSize();
        if (pixels?.length !== size) pixels = new Uint8Array(size);
        const layout = await gpu.copyTo(pixels);
        const cpu = new VideoFrame(pixels, { format, codedWidth: W, codedHeight: H, timestamp: us, duration: dus, layout });
        return new VideoSample(cpu, { timestamp: t, duration: dur });
      } catch (e) {
        console.warn('VideoFrame copy unavailable, reading canvas pixels instead:', e);
        mode = 'readback';
        if (src !== canvas) toCanvas(gpu);
      } finally {
        gpu.close();
      }
    } else if (src !== canvas) toCanvas(src);
    const img = ctx.getImageData(0, 0, W, H);
    const cpu = new VideoFrame(img.data, { format: 'RGBA', codedWidth: W, codedHeight: H, timestamp: us, duration: dus });
    return new VideoSample(cpu, { timestamp: t, duration: dur });
  };
  return { capture, mode: () => mode };
}

const AUDIO_CHUNK_SECONDS = 10;

/**
 * The song between start and end as consecutive buffers of at most `seconds`.
 * Boundaries are whole samples, so the pieces join without gaps or overlaps.
 */
function* audioChunks(buffer: AudioBuffer, start: number, end: number, seconds: number): Generator<AudioBuffer> {
  const rate = buffer.sampleRate;
  const first = Math.floor(start * rate), last = Math.max(first + 1, Math.min(buffer.length, Math.ceil(end * rate)));
  const step = Math.max(1, Math.round(seconds * rate));
  for (let a = first; a < last; a += step) {
    const b = Math.min(last, a + step);
    const out = new AudioBuffer({ length: b - a, numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
    for (let c = 0; c < buffer.numberOfChannels; c++) out.copyToChannel(buffer.getChannelData(c).subarray(a, Math.min(b, buffer.length)), c);
    yield out;
  }
}

export interface ExportOptions {
  aspect: AspectId;
  /** Output height for landscape, width for portrait; i.e. the short side. */
  shortSide: 720 | 1080 | 1440 | 2160;
  fps: 24 | 30 | 60;
  start: number;
  end: number;
  quality: 'high' | 'very-high';
  /** Encode the song into the file (default). Cloud renders skip this and mux the original song afterwards. */
  includeAudio?: boolean;
  /** MP4 (default) or WebM with VP9/AV1 video and Opus audio. */
  container?: Container;
}

/** Codecs to try, best first, for each container. MP4 falls back to VP9/AV1 and Opus where H.264 or AAC can't be encoded. */
export const CONTAINER_CODECS = {
  mp4: { video: ['avc', 'hevc', 'vp9', 'av1'], audio: ['aac', 'opus'] },
  webm: { video: ['vp9', 'av1'], audio: ['opus'] },
} as const satisfies Record<Container, { video: readonly VideoCodec[]; audio: readonly AudioCodec[] }>;

export interface ExportProgress { frame: number; frames: number; fps: number; eta: number }

export interface ExportResult {
  blob: Blob;
  container: Container;
  width: number;
  height: number;
  videoCodec: string;
  /** Null when the browser has no audio encoder and the video is silent. */
  audioCodec: string | null;
  capture: 'copy' | 'readback';
  msPerFrame: number;
}

export async function exportVideo(
  project: Project, track: AudioTrack | null, assets: Record<string, RuntimeAsset>, o: ExportOptions,
  onProgress: (p: ExportProgress) => void, signal: AbortSignal,
): Promise<ExportResult> {
  const base = ASPECTS[o.aspect];
  const k = o.shortSide / Math.min(base.w, base.h);
  const even = (n: number) => Math.round(n / 2) * 2;
  const W = even(base.w * k), H = even(base.h * k);

  const container = o.container ?? 'mp4';
  const codecs = CONTAINER_CODECS[container];
  const videoCodec = await getFirstEncodableVideoCodec([...codecs.video], { width: W, height: H });
  if (!videoCodec) {
    throw new Error(container === 'webm'
      ? `This browser cannot encode ${W}x${H} VP9 or AV1 video for WebM. Try MP4 or a lower resolution.`
      : `This browser cannot encode ${W}x${H} video. Try a lower resolution or Chrome.`);
  }

  if (project.layers.some((l) => l.type === 'milkdrop' && l.visible)) {
    const problem = milkdropProblem();
    if (problem) throw new Error(`${problem} Hide the Milkdrop layers to export without them, or export in another browser.`);
    await loadPresets();
  }
  await builtinFontsReady();

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const comp = new Compositor(ctx);
  const capturer = frameCapturer(canvas, ctx);

  const blobOutput = createBlobOutput(container);
  const { output } = blobOutput;
  const bitrate = o.quality === 'very-high' ? QUALITY_VERY_HIGH : QUALITY_HIGH;
  const video = new VideoSampleSource({ codec: videoCodec, bitrate, keyFrameInterval: 2 });
  output.addVideoTrack(video, { frameRate: o.fps });

  let audio: AudioBufferSource | null = null;
  let audioCodec: AudioCodec | null = null;
  if (track && o.includeAudio !== false) {
    const { numberOfChannels, sampleRate } = track.buffer;
    // Surround sound a codec can't take is mixed down to stereo before trying the next codec.
    const mixes = numberOfChannels > 2 ? [numberOfChannels, 2] : [numberOfChannels];
    for (const [codec, channels] of codecs.audio.flatMap((c) => mixes.map((n) => [c, n] as const))) {
      if (!(await canEncodeAudio(codec, { numberOfChannels: channels, sampleRate }))) continue;
      audioCodec = codec;
      audio = new AudioBufferSource({ codec, bitrate: QUALITY_HIGH, transform: channels === numberOfChannels ? undefined : { numberOfChannels: channels } });
      break;
    }
    if (audio) output.addAudioTrack(audio);
    else console.warn('No encodable audio codec; exporting silent video.');
  }

  // Video layers read exact frames from their clips rather than a playing <video>.
  const clips: { id: string; reader: ClipReader; layer: VideoLayer; duration: number }[] = [];
  const videoFrames = new Map<string, DecodedFrame | null>();
  const closeClips = () => Promise.all(clips.map((c) => c.reader.close()));
  let msPerFrame = 0;
  const checkCancelled = () => { if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError'); };
  try {
    for (const l of project.layers) {
      checkCancelled();
      const a = l.type === 'video' && l.visible ? assets[l.props.assetId ?? ''] : undefined;
      if (l.type !== 'video' || !a?.video) continue;
      // As wide as the clip is ever drawn: a landscape clip covering a portrait frame is scaled to its height.
      const rect = l.rects[o.aspect], width = Math.ceil(Math.max(rect.w * W, (rect.h * H * a.video.width) / a.video.height));
      clips.push({ id: l.id, layer: l, duration: a.video.duration, reader: await ClipReader.open(a.blob, a.meta.name, width) });
    }
    checkCancelled();
    await output.start();
    if (audio && track) {
      // In chunks, so Cancel takes effect during a long song's audio encode.
      for (const chunk of audioChunks(track.buffer, o.start, o.end, AUDIO_CHUNK_SECONDS)) {
        checkCancelled();
        await audio.add(chunk);
      }
      audio.close();
    }
    const frames = Math.max(1, Math.round((o.end - o.start) * o.fps));
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      checkCancelled();
      const t = o.start + i / o.fps;
      for (const c of clips) videoFrames.set(c.id, await c.reader.frameAt(clipTime(c.layer.props, c.duration, t)));
      const frame = comp.render({ project, aspect: o.aspect, t, dt: 1 / o.fps, track, assets, preview: false, videoFrames, keepEffectsCanvas: true });
      const sample = await capturer.capture(frame, i / o.fps, 1 / o.fps);
      try { await video.add(sample); } finally { sample.close(); }
      await yieldToBrowser();
      if (i % 5 === 0 || i === frames - 1) {
        const secs = (performance.now() - t0) / 1000, rate = (i + 1) / secs;
        onProgress({ frame: i + 1, frames, fps: rate, eta: (frames - i - 1) / rate });
      }
    }
    msPerFrame = (performance.now() - t0) / frames;
    video.close();
    await output.finalize();
  } catch (e) {
    try { await output.cancel(); } catch (cleanupError) { console.warn('Export cleanup failed:', cleanupError); }
    blobOutput.clear();
    throw e;
  } finally {
    comp.dispose();
    await closeClips();
  }
  return {
    blob: blobOutput.finish(),
    container,
    width: W, height: H, videoCodec, audioCodec: audio ? audioCodec : null, capture: capturer.mode(), msPerFrame,
  };
}
