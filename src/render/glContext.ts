/**
 * The browser can take a WebGL context away (a driver reset, sleep, too many
 * open at once) and later give it back empty. The preview waits for it and
 * starts over; an export can't, because the frames in between would be wrong.
 */
export class GraphicsLost extends Error {
  constructor() {
    super('The browser lost access to the graphics card, so the export was stopped. Close other tabs and try again, or pick a lower resolution.');
  }
}

/** Follows a WebGL canvas. `restored` turns true once a lost context is back, and whatever used it has to be made anew. */
export function watchContext(canvas: HTMLCanvasElement): { restored: boolean } {
  const state = { restored: false };
  // Without preventDefault the browser never gives the context back.
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { state.restored = true; });
  return state;
}
