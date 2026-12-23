import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RuntimeAsset } from '../src/assets';
import { createLayer, starterProject } from '../src/defaults';
import type { Project } from '../src/types';

/** The real store, media and document code over an in-memory library, with the API and the account stubbed. */
const mocks = vi.hoisted(() => ({
  patch: vi.fn(), post: vi.fn(), get: vi.fn(), del: vi.fn(), confirm: vi.fn(async () => false),
  rows: new Map<string, Record<string, unknown>>(), storageFull: false,
}));
vi.mock('../src/api/client', () => ({
  api: { PATCH: mocks.patch, POST: mocks.post, GET: mocks.get, DELETE: mocks.del },
  unwrap: (p: Promise<unknown>) => p,
  ApiProblem: class extends Error { constructor(public status: number, public title: string, public detail?: string) { super(detail ?? title); } },
}));
vi.mock('../src/cloud/account', async () => {
  const { create } = await import('zustand');
  const useAccount = create(() => ({ status: 'signed-in', offline: false, refresh: vi.fn(async () => {}) }));
  return { useAccount, isSignedIn: () => useAccount.getState().status === 'signed-in' };
});
vi.mock('../src/ui/ask', () => ({ confirmAsk: mocks.confirm }));
vi.mock('../src/idb', () => ({
  // One request per call, like the real one; a write made in onsuccess is part of the same transaction.
  tx: async (_store: string, mode: string, fn: (s: unknown) => { result: unknown; onsuccess?: () => void }) => {
    await Promise.resolve();
    if (mode === 'readwrite' && mocks.storageFull) throw new Error('The quota has been exceeded.');
    const { rows } = mocks;
    const request = fn({
      get: (id: string) => ({ result: structuredClone(rows.get(id)) }),
      put: (rec: Record<string, unknown>, id: string) => { rows.set(id, structuredClone(rec)); return { result: id }; },
      delete: (id: string) => { rows.delete(id); return { result: undefined }; },
      getAll: () => ({ result: [...rows.values()] }),
    });
    request.onsuccess?.();
    return request.result;
  },
}));

type Docs = typeof import('../src/cloud/documents');
type Store = typeof import('../src/store')['useStore'];
let docs: Docs, useStore: Store, setAccount: (s: { status?: string; offline?: boolean }) => void;
const stored = new Map<string, string>();

/** Loads the page: fresh modules, with whatever the browser kept. */
async function start() {
  vi.clearAllTimers();
  vi.resetModules();
  docs = await import('../src/cloud/documents');
  ({ useStore } = await import('../src/store'));
  const { useAccount } = await import('../src/cloud/account');
  setAccount = (s) => useAccount.setState(s as never);
}
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.rows.clear();
  mocks.storageFull = false;
  mocks.confirm.mockResolvedValue(false);
  stored.clear();
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  vi.stubGlobal('window', { setTimeout, addEventListener: vi.fn() });
  await start();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const named = (name: string): Project => ({ ...starterProject(), name });
const rename = (name: string) => useStore.getState().change((p) => ({ ...p, name }));
const problem = async (status: number, detail?: string) => {
  const { ApiProblem } = await import('../src/api/client');
  return new ApiProblem(status, 'Problem', detail);
};
const rowNames = () => [...mocks.rows.values()].map((r) => r.name);
/** Opens account project A at revision 1. */
async function openA(media: unknown[] = [], data = named('A')) {
  mocks.get.mockResolvedValueOnce({ id: 'A', revision: 1, data, media });
  await docs.openDoc('cloud', 'A');
}
const asset = (id: string, kind: string, name: string) => ({ meta: { id, kind, name, mime: '' }, blob: new Blob(['x']), url: '' }) as unknown as RuntimeAsset;
const imageProject = (assetId: string) => ({ ...named('A'), layers: [createLayer('image', { assetId })] });
const layerFile = () => (useStore.getState().project.layers[0].props as { assetId: string | null }).assetId;

it('keeps edits that did not save as a project on this device when another one replaces them', async () => {
  await openA();
  mocks.patch.mockRejectedValue(await problem(0));
  rename('A edited offline');
  await wait(2000);
  expect(docs.useDoc.getState().status).toBe('offline');
  mocks.post.mockResolvedValue({ id: 'N', revision: 1 });
  await docs.newDoc(named('New'));
  expect(rowNames()).toEqual(['A edited offline (my copy)']);
  expect(docs.useDoc.getState().keptCopy).toBe('A edited offline (my copy)');
  await wait(0);
  expect(docs.useDoc.getState()).toMatchObject({ ref: { id: 'N' }, status: 'saved', unsaved: false });
});

it('asks before discarding edits when this device cannot store them either', async () => {
  await openA();
  mocks.patch.mockRejectedValue(await problem(409, 'Saved from somewhere else.'));
  rename('A in conflict');
  await wait(2000);
  mocks.storageFull = true;
  await docs.newDoc(named('New'));
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(useStore.getState().project.name).toBe('A in conflict');
  mocks.confirm.mockResolvedValue(true);
  await docs.newDoc(named('New'));
  expect(useStore.getState().project.name).toBe('New');
});

it.each([['fails', ['A in flight (my copy)']], ['succeeds', []]])('keeps a copy only if a save still running %s after switching', async (how, copies) => {
  await openA();
  let settle!: () => void;
  const failure = await problem(503);
  mocks.patch.mockReturnValueOnce(new Promise((resolve, reject) => { settle = () => (how === 'fails' ? reject(failure) : resolve({ id: 'A', revision: 2 })); }));
  rename('A in flight');
  await wait(2000);
  mocks.get.mockResolvedValueOnce({ id: 'B', revision: 1, data: named('B'), media: [] });
  expect(await docs.openDoc('cloud', 'B')).toBe(true);
  settle();
  await wait(0);
  expect(rowNames()).toEqual(copies);
  expect(docs.useDoc.getState()).toMatchObject({ ref: { id: 'B' }, status: 'saved' });
});

it('makes no copy of a project without unsaved edits', async () => {
  await openA();
  mocks.get.mockResolvedValueOnce({ id: 'B', revision: 1, data: named('B'), media: [] });
  await docs.openDoc('cloud', 'B');
  expect(rowNames()).toEqual([]);
});

it('saves edits made just before a reload', async () => {
  await openA();
  rename('A last edit');
  await wait(300);
  await start();
  expect(useStore.getState().project.name).toBe('A last edit');
  mocks.patch.mockResolvedValue({ id: 'A', revision: 2 });
  await wait(2000);
  expect(mocks.patch.mock.calls.at(-1)?.[1]).toMatchObject({ params: { path: { id: 'A' } }, body: { name: 'A last edit', baseRevision: 1 } });
  await start();
  await wait(5000);
  expect(mocks.patch).toHaveBeenCalledTimes(1);
});

it('saves edits made while another project is loading, before replacing them', async () => {
  await openA();
  let arrive!: (v: unknown) => void;
  mocks.get.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
  mocks.patch.mockResolvedValue({ id: 'A', revision: 2 });
  const opening = docs.openDoc('cloud', 'B');
  await wait(0);
  rename('A edited while B loads');
  arrive({ id: 'B', revision: 1, data: named('B'), media: [] });
  await opening;
  expect(mocks.patch.mock.calls[0][1].body.name).toBe('A edited while B loads');
  expect(useStore.getState().project.name).toBe('B');
});

it('opens the project chosen last, even if an earlier one arrives later', async () => {
  let arrive!: (v: unknown) => void;
  mocks.get.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }))
    .mockResolvedValueOnce({ id: 'B', revision: 1, data: named('B'), media: [] });
  const slow = docs.openDoc('cloud', 'A');
  await docs.openDoc('cloud', 'B');
  arrive({ id: 'A', revision: 1, data: named('A'), media: [] });
  expect(await slow).toBe(false);
  expect(docs.useDoc.getState().ref?.id).toBe('B');
});

it('reports a project on this device that another tab saved or deleted', async () => {
  mocks.rows.set('loc_1', { id: 'loc_1', name: 'L', data: named('L'), media: [], updatedAt: '' });
  await docs.openDoc('local', 'loc_1');
  rename('L mine');
  await wait(600);
  expect(mocks.rows.get('loc_1')).toMatchObject({ name: 'L mine', revision: 1 });
  // The other tab saves.
  mocks.rows.set('loc_1', { ...mocks.rows.get('loc_1')!, name: 'L theirs', data: named('L theirs'), revision: 2 });
  rename('L mine again');
  await wait(600);
  expect(docs.useDoc.getState().status).toBe('conflict');
  expect(rowNames()).toEqual(['L theirs']);
  await docs.resolveConflict('reload');
  expect(docs.useDoc.getState()).toMatchObject({ status: 'saved', ref: { revision: 2 }, unsaved: false });
  expect(useStore.getState().project.name).toBe('L theirs');
  mocks.rows.clear();
  rename('L after delete');
  await wait(600);
  expect(docs.useDoc.getState().status).toBe('missing');
  expect(rowNames()).toEqual([]);
  await docs.resolveConflict('copy');
  expect(rowNames()).toEqual(['L after delete (my copy)']);
});

it('keeps trying while the API cannot be reached', async () => {
  await openA();
  mocks.patch.mockRejectedValueOnce(await problem(0)).mockRejectedValueOnce(await problem(0)).mockResolvedValue({ id: 'A', revision: 2 });
  rename('A2');
  await wait(2000);
  expect(docs.useDoc.getState().status).toBe('offline');
  await wait(5_000);
  await wait(15_000);
  expect(docs.useDoc.getState()).toMatchObject({ status: 'saved', unsaved: false });
});

it('shows the plan limit in the server’s words and does not retry it', async () => {
  mocks.post.mockRejectedValue(await problem(403, 'Your plan allows 50 projects. Delete one to make room.'));
  await docs.newDoc(named('Fifty-first'));
  await wait(120_000);
  expect(docs.useDoc.getState()).toMatchObject({ status: 'error', message: 'Your plan allows 50 projects. Delete one to make room.' });
  expect(mocks.post).toHaveBeenCalledTimes(1);
});

const cover = { id: 'gone', kind: 'image' as const, name: 'cover.png', size: 1 };

it('remembers the names of missing files across a reload and into a new project', async () => {
  docs.storedFilesLoaded();
  await openA([cover], imageProject('gone'));
  expect(docs.useDoc.getState().missing).toEqual([cover]);
  rename('A2');
  await wait(300);
  await start();
  expect(docs.useDoc.getState().missing).toEqual([]);
  docs.storedFilesLoaded();
  expect(docs.useDoc.getState().missing).toEqual([cover]);
  mocks.patch.mockResolvedValue({ id: 'A', revision: 2 });
  await wait(2000);
  expect(mocks.patch.mock.calls[0][1].body.media).toEqual([cover]);
  mocks.post.mockResolvedValue({ id: 'N', revision: 1 });
  await docs.newDoc(imageProject('gone'));
  expect(docs.useDoc.getState().missing).toEqual([cover]);
  await docs.newDoc({ ...named('Imported'), audioAssetId: 'song' });
  expect(docs.useDoc.getState().missing).toEqual([{ id: 'song', kind: 'audio', name: 'Unknown file' }]);
});

it('relinks a missing file when one with its name is added, without an undo step', async () => {
  docs.storedFilesLoaded();
  await openA([cover], imageProject('gone'));
  useStore.getState().registerAssets([asset('new', 'image', 'cover.png')]);
  expect(layerFile()).toBe('new');
  expect(docs.useDoc.getState()).toMatchObject({ missing: [], unsaved: true });
  expect(useStore.getState().past).toEqual([]);
});

it('follows files chosen in the Inspector and files deleted while in use', async () => {
  docs.storedFilesLoaded();
  await openA([cover], imageProject('gone'));
  useStore.getState().registerAssets([asset('art', 'image', 'art.png')]);
  useStore.getState().updateProps(useStore.getState().project.layers[0].id, { assetId: 'art' });
  expect(docs.useDoc.getState().missing).toEqual([]);
  mocks.patch.mockResolvedValue({ id: 'A', revision: 2 });
  await wait(2000);
  useStore.setState({ assets: {} });
  expect(docs.useDoc.getState().missing).toMatchObject([{ id: 'art', name: 'art.png' }]);
});

it('waits for the session check before deciding where a new project is saved', async () => {
  setAccount({ status: 'unknown' });
  await docs.newDoc(named('Early'));
  await wait(5000);
  expect(rowNames()).toEqual([]);
  mocks.post.mockResolvedValue({ id: 'N', revision: 1 });
  setAccount({ status: 'signed-in' });
  await wait(0);
  expect(docs.useDoc.getState().ref).toEqual({ source: 'cloud', id: 'N', revision: 1 });
  expect(rowNames()).toEqual([]);
});

it('saves an account project once the account can be reached again', async () => {
  await openA();
  setAccount({ status: 'signed-out', offline: true });
  rename('A2');
  await wait(2000);
  expect(docs.useDoc.getState().status).toBe('offline');
  mocks.patch.mockResolvedValue({ id: 'A', revision: 2 });
  setAccount({ status: 'signed-in', offline: false });
  await wait(0);
  expect(docs.useDoc.getState().status).toBe('saved');
});

it('does not create a deleted project again', async () => {
  mocks.rows.set('loc_1', { id: 'loc_1', name: 'L', data: named('L'), media: [], updatedAt: '' });
  await docs.openDoc('local', 'loc_1');
  rename('L edited');
  await docs.deleteDoc({ source: 'local', id: 'loc_1' });
  await wait(5000);
  mocks.post.mockResolvedValue({ id: 'N', revision: 1 });
  await docs.newDoc(named('Fresh'));
  await wait(0);
  expect(rowNames()).toEqual([]);
  expect(docs.useDoc.getState().keptCopy).toBe('');
});

it('sends edits made while a project moves to the account', async () => {
  mocks.rows.set('loc_1', { id: 'loc_1', name: 'L', data: named('L'), media: [], updatedAt: '' });
  await docs.openDoc('local', 'loc_1');
  let created = (_: unknown) => {};
  mocks.post.mockReturnValue(new Promise((resolve) => { created = resolve; }));
  mocks.patch.mockResolvedValue({ id: 'N', revision: 2 });
  const moved = docs.moveToAccount('loc_1');
  await wait(0);
  rename('L edited');
  await wait(1000);
  expect(rowNames()).toEqual(['L edited']);
  created({ id: 'N', revision: 1 });
  await moved;
  await wait(0);
  expect(rowNames()).toEqual([]);
  expect(mocks.patch.mock.calls.map((c) => c[1].body.name)).toEqual(['L edited']);
  expect(docs.useDoc.getState()).toMatchObject({ ref: { source: 'cloud', id: 'N', revision: 2 }, status: 'saved', unsaved: false });
});
