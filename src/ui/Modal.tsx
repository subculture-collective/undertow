import { useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';

/**
 * Every dialog in the editor. A native <dialog> opened with showModal(), so
 * focus moves in and stays in, the page behind is inert, Escape closes it and
 * focus returns to whatever opened it. The <dialog> fills the viewport and is
 * its own backdrop; clicking outside the box closes it.
 *
 * Closing always goes through `onClose`, which may ask first. The browser can
 * also close a <dialog> without asking (a second Escape, or the back gesture
 * on Android), so one that is still wanted opens again.
 *
 * `locked` holds it open while work that shouldn't be abandoned is running.
 * With `onSubmit` the box is a <form>. `backClassName` styles the backdrop,
 * for example `dock`, which sits the box at the bottom over a light scrim.
 */
export function Modal({ className = '', backClassName = '', labelledBy, onClose, locked = false, onSubmit, children }: {
  className?: string; backClassName?: string; labelledBy: string; onClose: () => void; locked?: boolean;
  onSubmit?: (e: FormEvent) => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBack = useRef(false);
  const close = () => { if (!locked) onClose(); };
  // Layout effect: close() has to run before React removes the element, or focus isn't handed back.
  useLayoutEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => d.close();
  }, []);
  const Box = onSubmit ? 'form' : 'div';
  return (
    <dialog ref={ref} className={`modal-back ${backClassName}`} aria-labelledby={labelledBy}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); close(); } }}
      // Not cancelable means the browser closes it regardless; onClose below deals with that.
      onCancel={(e) => { if (e.nativeEvent.cancelable) { e.preventDefault(); close(); } }}
      onClose={(e) => { const d = e.currentTarget; if (d.isConnected && !d.open) { d.showModal(); close(); } }}
      // On click rather than pointerdown, so a tap doesn't also press what is behind, and only when
      // the press began outside too, so selecting text past the edge of the box doesn't close it.
      onPointerDown={(e) => { pressedBack.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && pressedBack.current) close(); }}>
      <Box className={`modal ${className}`} onSubmit={onSubmit}>{children}</Box>
    </dialog>
  );
}
