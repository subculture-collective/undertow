/** `uncertain` marks a word that automatic alignment could not time from the song; LRC does not store it. */
export interface LyricWord { t: number; text: string; uncertain?: boolean }
export interface LyricCue { start: number; end: number; text: string; words?: LyricWord[] }

/** `mm:ss`, `mm:ss.xx` (also with `,` or `:`), or `h:mm:ss.xx`. Three parts without a decimal are minutes, seconds and hundredths. */
const TIME = '(?:(\\d+):(?=\\d+:\\d+[.,]))?(\\d+):(\\d+(?:[.,:]\\d+)?)';
const LRC_TIME = new RegExp(`\\[${TIME}\\]`, 'g');
const WORD_TIME = new RegExp(`<${TIME}>`, 'g');
const toSec = ([, h, m, s]: RegExpMatchArray) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s.replace(/[,:]/, '.'));

/** Parses LRC, including enhanced LRC with per-word <mm:ss.xx> stamps. */
export function parseLrc(src: string): LyricCue[] {
  let offset = 0;
  const cues: LyricCue[] = [];
  for (const raw of src.split(/\r?\n/)) {
    // LRC convention: a positive offset (milliseconds) makes lyrics appear sooner.
    const off = raw.match(/^\[offset:\s*([+-]?\d+(?:\.\d+)?)\]/i);
    if (off) { offset = -Number(off[1]) / 1000; continue; }
    const times = [...raw.matchAll(LRC_TIME)];
    if (!times.length) continue;
    const body = raw.replace(LRC_TIME, '').trim();
    // Word times are absolute; a word before the first stamp (t = null) starts with the line.
    let words: { t: number | null; text: string }[] | undefined;
    const tags = [...body.matchAll(WORD_TIME)];
    if (tags.length) {
      const list: { t: number | null; text: string }[] = [];
      const add = (t: number | null, text: string) => {
        const last = list[list.length - 1];
        if (text.trim()) list.push({ t, text });
        // A space between a word's end stamp and the next word's start belongs to the word before.
        else if (text && last && !/\s$/.test(last.text)) last.text += text;
      };
      add(null, body.slice(0, tags[0].index));
      tags.forEach((m, i) => add(toSec(m), body.slice(m.index + m[0].length, tags[i + 1]?.index)));
      words = list;
    }
    const text = body.replace(WORD_TIME, '').replace(/\s+/g, ' ').trim();
    const starts = times.map(toSec);
    // A line repeated under several timestamps gets its own copy of the word
    // timings, shifted by how far this repeat is from the one they were
    // written for: the timestamp closest to the first word.
    const sung = words?.find((w) => w.t !== null)?.t ?? starts[0];
    const written = starts.reduce((a, b) => (Math.abs(b - sung) < Math.abs(a - sung) ? b : a));
    for (const start of starts) {
      const shift = start - written;
      cues.push({ start, end: 0, text, words: words?.map((w) => ({ t: w.t === null ? start : w.t + shift, text: w.text })) });
    }
  }
  return finish(cues, offset);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ', lrm: '\u200e', rlm: '\u200f' };
/** A subtitle's text without styling: tags, SRT position codes such as `{\an8}`, and HTML entities. */
const plain = (s: string) => s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>|\{\\[^}]*\}/g, '')
  .replace(/&(amp|lt|gt|quot|apos|#39|nbsp|lrm|rlm);/g, (_, e: string) => ENTITIES[e]).trim();

/** Parses SRT or WebVTT subtitles. A cue without two readable times is skipped. */
export function parseSubtitles(src: string): LyricCue[] {
  const cues: LyricCue[] = [];
  const stamp = (s: string) => {
    const p = s.trim().replace(',', '.').split(':').map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  };
  // Cues are separated by blank lines, which may contain stray spaces.
  for (const block of src.replace(/\r/g, '').split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const text = plain(lines.slice(i + 1).join(' '));
    // Cue settings can follow the end time.
    const start = stamp(a), end = stamp(b.trim().split(/\s+/)[0]);
    if (text && Number.isFinite(start) && Number.isFinite(end)) cues.push({ start, end, text });
  }
  return finish(cues, 0);
}

function finish(cues: LyricCue[], offset: number): LyricCue[] {
  cues.sort((a, b) => a.start - b.start);
  cues.forEach((c, i) => {
    c.start += offset;
    c.words?.forEach((w) => (w.t += offset));
    if (!c.end) c.end = i + 1 < cues.length ? cues[i + 1].start + offset : c.start + 5;
    else c.end += offset;
  });
  // Blank timestamp lines in LRC are instrumental gaps, not lyrics.
  return cues.filter((c) => c.text);
}

export function parseLyrics(name: string, src: string): LyricCue[] {
  src = src.replace(/^﻿/, '');
  // A .txt file may hold subtitles: cue arrows without any LRC [mm:ss] tag.
  const subtitles = /\.(srt|vtt)$/i.test(name) || src.startsWith('WEBVTT')
    || (src.includes('-->') && !/^\s*\[\d+:\d+/m.test(src));
  return subtitles ? parseSubtitles(src) : parseLrc(src);
}

/** Index of the cue showing at time t, or -1. */
export function cueAt(cues: LyricCue[], t: number): number {
  let lo = 0, hi = cues.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  // Subtitle cues can overlap: a long cue stays on screen after a shorter later one ends.
  for (let i = found; i >= 0; i--) if (t < cues[i].end) return i;
  return -1;
}

/**
 * An LRC time stamp without brackets: `mm:ss.xx`, or `mm:ss.xxx` when the
 * time has millisecond detail (from SRT or VTT), so nothing is rounded away.
 */
export function lrcTime(t: number): string {
  t = Math.max(0, t);
  const cs = t * 100;
  const centis = Math.abs(cs - Math.round(cs)) < 1e-6;
  const per = centis ? 100 : 1000;
  const units = Math.round(t * per);
  const m = Math.floor(units / (60 * per)), rest = units - m * 60 * per;
  const s = Math.floor(rest / per), frac = rest - s * per;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(frac).padStart(centis ? 2 : 3, '0')}`;
}

/**
 * Writes cues as LRC, one `[mm:ss.xx]` line per cue, with enhanced-LRC word
 * stamps where the cue has them. LRC has no end times: a line lasts until the
 * next one starts, so a cue that ends earlier is followed by a blank stamped
 * line, which parseLrc reads as an instrumental gap. A cue that overlaps the
 * next one ends where the next one starts.
 */
export function toLrc(cues: LyricCue[]): string {
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const out: string[] = [];
  sorted.forEach((c, i) => {
    const body = c.words?.length ? c.words.map((w) => `<${lrcTime(w.t)}>${w.text}`).join('') : c.text;
    out.push(`[${lrcTime(c.start)}]${body}`);
    const next = sorted[i + 1];
    // Without a following stamp parseLrc gives the last line five seconds.
    const gap = next ? c.end < next.start - 0.0005 : Math.abs(c.end - (c.start + 5)) > 0.0005;
    if (gap) out.push(`[${lrcTime(c.end)}]`);
  });
  return out.join('\n') + '\n';
}
