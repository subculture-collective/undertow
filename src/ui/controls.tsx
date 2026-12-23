import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { hexColor } from '../projectShape';

/** A labelled form row. `group` is for rows holding several labelled controls, where a wrapping <label> would be
 *  invalid and clicking the row's label would toggle the first of them. */
export function Row({ label, group = false, children }: { label: string; group?: boolean; children: ReactNode }) {
  if (group) {
    return (
      <div className="row" role="group" aria-label={label}>
        <span className="row-label" aria-hidden="true">{label}</span>
        <span className="row-control">{children}</span>
      </div>
    );
  }
  return (
    <label className="row">
      <span className="row-label">{label}</span>
      <span className="row-control">{children}</span>
    </label>
  );
}

/**
 * Text being typed into a field. It reaches the project on Enter or when the field is left, so half-typed values
 * ("-", or the 1 of 128) never do. `apply` is kept from when typing began: a click on another layer changes what
 * the field edits just before it loses focus.
 */
function useDraft(apply: (text: string) => void) {
  const [text, setText] = useState<string | null>(null);
  const typing = useRef<{ text: string; apply: (text: string) => void } | null>(null);
  const drop = () => { typing.current = null; setText(null); };
  const commit = () => { const t = typing.current; drop(); t?.apply(t.text); };
  // Selecting something else on the stage can remove the field before it loses focus.
  useEffect(() => () => { const t = typing.current; typing.current = null; t?.apply(t.text); }, []);
  return {
    text, drop,
    type: (next: string) => { typing.current = { text: next, apply: typing.current?.apply ?? apply }; setText(next); },
    handlers: { onBlur: commit, onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter') commit(); } },
  };
}

/** A number box. Typing is applied on Enter or when leaving it; the arrow keys and the spinner apply at once. */
export function NumberField({ value, onChange, ...rest }: { value: number | null; onChange: (v: number) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  // An empty or unfinished number keeps the old value.
  const apply = (text: string) => { if (text.trim() && Number.isFinite(Number(text))) onChange(Number(text)); };
  const draft = useDraft(apply);
  return (
    <input {...rest} type="number" value={draft.text ?? value ?? ''} {...draft.handlers} onChange={(e) => {
      // Steps come without an input type, or in Firefox as a replacement.
      const how = (e.nativeEvent as InputEvent).inputType;
      if (how && how !== 'insertReplacementText') draft.type(e.target.value);
      else { draft.drop(); apply(e.target.value); }
    }} />
  );
}

export function Slider({ label, value, min, max, step = 0.01, onChange, format }: {
  label: string; value: number; min: number; max: number; step?: number;
  onChange: (v: number) => void; format?: (v: number) => string;
}) {
  return (
    <Row label={label}>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="value">{format ? format(value) : Number(value.toFixed(2))}</span>
    </Row>
  );
}

export function Color({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const draft = useDraft((text) => { const c = hexColor(text); if (c) onChange(c); });
  return (
    <Row label={label}>
      <input type="color" value={value.slice(0, 7)} onChange={(e) => onChange(e.target.value)} />
      <input className="hex" value={draft.text ?? value} {...draft.handlers} onChange={(e) => draft.type(e.target.value)} />
    </Row>
  );
}

export function Select<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: readonly (T | readonly [T, string])[]; onChange: (v: T) => void;
}) {
  const opts = options.map((o) => (Array.isArray(o) ? o : [o, String(o)]) as readonly [T, string]);
  return (
    <Row label={label}>
      <select value={String(value)} onChange={(e) => {
        const hit = opts.find(([v]) => String(v) === e.target.value);
        if (hit) onChange(hit[0]);
      }}>
        {opts.map(([v, l]) => <option key={String(v)} value={String(v)}>{l}</option>)}
      </select>
    </Row>
  );
}

export function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <Row label={label}>
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
    </Row>
  );
}

export function NumberInput({ label, value, step = 1, onChange }: { label: string; value: number; step?: number; onChange: (v: number) => void }) {
  return (
    <Row label={label}>
      <NumberField step={step} value={Math.round(value * 100) / 100} onChange={onChange} />
    </Row>
  );
}
