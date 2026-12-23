/**
 * The project library and autosave. The open project is saved to the account
 * when signed in and to this browser otherwise. Saves carry the revision they
 * were based on, so an edit from another tab or device is reported as a
 * conflict instead of being overwritten.
 */
import { create } from 'zustand';
import { api, ApiProblem, unwrap } from '../api/client';
import { tx } from '../idb';
import { toProject } from '../projectShape';
import { useStore } from '../store';
import type { Project } from '../types';
import { confirmAsk } from '../ui/ask';
import { isSignedIn, useAccount } from './account';
import { autoRelink, buildManifest, type MediaRef } from './media';
import { initialWorkingCopy, writeWorkingCopy, type DocRef, type Source } from '../workingCopy';

export type { DocRef, Source };

export type SaveStatus =
  | 'idle' | 'saving' | 'saved'
  /** Signed out while an account project is open: edits are kept in this browser until you sign in. */
  | 'waiting-sign-in'
  | 'offline' | 'conflict'
  /** The saved project is gone (deleted elsewhere, or another account is signed in): save it as a new one. */
  | 'missing'
  /** The save failed; temporary failures retry on their own. */
  | 'error';

export interface LibraryItem {
  source: Source;
  id: string;
  name: string;
  updatedAt: string;
  /** Object URL or API URL for the preview image. */
  thumbnail: string | null;
}

interface LocalRecord {
  id: string; name: string; data: Project; media: MediaRef[]; updatedAt: string; thumbnail?: Blob;
  /** Goes up with every save, like an account project's. Absent in records from before it existed; that means 0. */
  revision?: number;
}

interface DocState {
  ref: DocRef | null;
  status: SaveStatus;
  message: string;
  /** Files the open project uses that aren't on this device. */
  missing: MediaRef[];
  media: MediaRef[];
  /** The open project has edits that aren't in the account or this device's library yet. */
  unsaved: boolean;
  /** Name of the copy made of a project that was closed with edits that didn't save; empty when there is nothing to tell. */
  keptCopy: string;
}

const restored = initialWorkingCopy();
export const useDoc = create<DocState>(() => ({
  ref: restored?.ref ?? null, status: 'idle', message: '', missing: [], media: restored?.media ?? [], unsaved: false, keptCopy: '',
}));

// The working copy pairs the layout with the reference and revision its edits are based on.
// A new reference (a save, opening a project) is written at once; edits shortly after they stop.
let workingCopyTimer = 0;
const writeNow = () => {
  clearTimeout(workingCopyTimer);
  const { project, assets } = useStore.getState();
  const { ref, unsaved, media } = useDoc.getState();
  writeWorkingCopy({ project, ref, unsaved, media: buildManifest(project, assets, media) });
};
useDoc.subscribe((s, prev) => { if (s.ref !== prev.ref) writeNow(); });
useStore.subscribe((s, prev) => {
  if (s.project === prev.project) return;
  clearTimeout(workingCopyTimer);
  workingCopyTimer = window.setTimeout(writeNow, 300);
});
window.addEventListener('pagehide', writeNow);

const localId = () => `loc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
const nameOf = (p: Project) => p.name.trim() || 'Untitled';

// ---- thumbnails ---------------------------------------------------------------------------------------
let thumbSource: (() => HTMLCanvasElement | null) | null = null;
/** The stage registers its canvas so saves can include a preview image. */
export function registerThumbnailSource(fn: () => HTMLCanvasElement | null) { thumbSource = fn; }

/** Resolves once the stage has drawn the open project; false in a hidden tab, which draws nothing. */
const stageDrawn = () => new Promise<boolean>((resolve) => {
  const giveUp = setTimeout(() => resolve(false), 1000);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(giveUp); resolve(true); }));
});

async function captureThumbnail(): Promise<Blob | null> {
  // A project saved right after opening would otherwise get a picture of the one before it.
  if (!thumbSource?.() || !(await stageDrawn())) return null;
  const src = thumbSource?.();
  if (!src?.width) return null;
  const w = 320, h = Math.round((src.height / src.width) * w);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d')!.drawImage(src, 0, 0, w, h);
  return new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.8));
}

const THUMB_EVERY_MS = 60_000;
let lastThumb = { key: '', at: 0 };
const thumbDue = (ref: DocRef) => lastThumb.key !== `${ref.source}:${ref.id}` || Date.now() - lastThumb.at > THUMB_EVERY_MS;

// ---- saving -------------------------------------------------------------------------------------------------
let loading = false;
let timer = 0;
/** Edits no save has picked up yet: its timer is running, or it waits behind another save. */
let pending = false;
let documentGeneration = 0;
/** Counts projects opened, so slow work (an import) can tell that the project it was for is gone. */
let opened = 0;
export const openedCount = () => opened;
/** The last save asked for; resolves to whether everything it covered was saved. */
let saveChain: Promise<boolean> = Promise.resolve(true);
/** Failed saves in a row; sets how long the next automatic retry waits. */
let retryAttempt = 0;
const RETRY_MS = [5_000, 15_000, 60_000];

/** Resolves once the first session check is done. Before that, a signed-in user would look signed out. */
const accountChecked = () => new Promise<void>((resolve) => {
  if (useAccount.getState().status !== 'unknown') { resolve(); return; }
  const stop = useAccount.subscribe((s) => { if (s.status !== 'unknown') { stop(); resolve(); } });
});

function saveNow(): Promise<boolean> {
  const generation = documentGeneration;
  saveChain = saveChain.then(async () => {
    if (useDoc.getState().ref?.source !== 'local') await accountChecked();
    if (generation !== documentGeneration) return false;
    // An earlier save in the queue may have covered these edits already.
    if (!pending) return !useDoc.getState().unsaved;
    pending = false;
    return saveSnapshot(generation);
  }).catch(() => false);
  return saveChain;
}

/** Keeps the edits here and tries again later, waiting longer while saving keeps failing. */
function retryLater(status: SaveStatus, message: (seconds: number) => string) {
  const delay = RETRY_MS[Math.min(retryAttempt++, RETRY_MS.length - 1)];
  useDoc.setState({ status, message: message(delay / 1000) });
  scheduleSave(delay);
}
const OFFLINE = 'Offline. Your changes are kept in this browser and will save when you reconnect.';

/** Saves the open project as it is now. Returns whether that worked. */
async function saveSnapshot(generation: number): Promise<boolean> {
  const { project, assets } = useStore.getState();
  const doc = useDoc.getState();
  // These need a decision first; saving again would only repeat the failure.
  if (doc.status === 'conflict' || doc.status === 'missing') return false;
  const media = buildManifest(project, assets, doc.media);
  const ref = doc.ref ?? { source: isSignedIn() ? 'cloud' : 'local', id: '' };

  if (ref.source === 'cloud' && !isSignedIn()) {
    if (useAccount.getState().offline) {
      // Nobody could say who is signed in. Ask again; saving goes on once the account is back.
      retryLater('offline', () => OFFLINE);
      void useAccount.getState().refresh();
    } else {
      useDoc.setState({ status: 'waiting-sign-in', message: 'Sign in to save changes to your account. They are kept in this browser meanwhile.' });
    }
    return false;
  }
  useDoc.setState({ status: 'saving', message: '' });
  try {
    const next = ref.source === 'local' ? await saveLocal(ref, project, media) : await saveCloud(ref, project, media);
    if (generation !== documentGeneration) return true;
    retryAttempt = 0;
    const edited = useStore.getState().project !== project;
    useDoc.setState({ ref: next, media, status: edited ? 'idle' : 'saved', unsaved: edited });
    if (thumbDue(next)) void saveThumbnail(next, generation);
    return true;
  } catch (e) {
    if (generation !== documentGeneration) return false;
    const p = e instanceof ApiProblem ? e : null;
    const code = p?.status;
    if (code === 409) useDoc.setState({ status: 'conflict', message: p?.detail ?? 'This project was changed somewhere else.' });
    else if (code === 0) retryLater('offline', () => OFFLINE);
    else if (code === 401) {
      // The session ended; saving resumes when the account is signed in again.
      useDoc.setState({ status: 'waiting-sign-in', message: 'Your session ended. Sign in to save to your account; your changes are kept in this browser meanwhile.' });
      void useAccount.getState().refresh();
    } else if (code === 404) {
      useDoc.setState({ status: 'missing', message: ref.source === 'local'
        ? 'This project was deleted from this device. Your version is kept in this browser; save it as a new project to keep it.'
        : 'This project isn’t in the signed-in account any more: it was deleted, or another account is signed in. Your version is kept in this browser; save it as a new project to keep it.' });
    } else {
      const detail = p?.detail ?? (e as Error).message;
      // Server and network trouble usually passes. A rejected layout or a full plan (403) won't change by itself.
      if (code === undefined || code >= 500 || code === 408 || code === 429) retryLater('error', (s) => `${detail} Trying again in ${s} s.`);
      else useDoc.setState({ status: 'error', message: detail });
    }
    return false;
  }
}

/** An empty id makes a new project. */
async function saveCloud(ref: DocRef, project: Project, media: MediaRef[]): Promise<DocRef> {
  const saved = ref.id
    ? await unwrap(api.PATCH('/v1/projects/{id}', { params: { path: { id: ref.id } }, body: { name: nameOf(project), data: project as never, media, baseRevision: ref.revision } }))
    : await unwrap(api.POST('/v1/projects', { body: { name: nameOf(project), data: project as never, media } }));
  return { source: 'cloud', id: saved.id, revision: saved.revision };
}

/**
 * Reads a project on this device and writes what `change` makes of it, in one transaction so no other tab can
 * save in between. Nothing is written when `change` returns undefined.
 */
const updateLocal = (id: string, change: (prev: LocalRecord | undefined) => LocalRecord | undefined) =>
  tx<LocalRecord | undefined>('projects', 'readwrite', (s) => {
    const read = s.get(id) as IDBRequest<LocalRecord | undefined>;
    read.onsuccess = () => { const next = change(read.result); if (next) s.put(next, id); };
    return read;
  });

async function saveLocal(ref: DocRef, project: Project, media: MediaRef[]): Promise<DocRef> {
  const id = ref.id || localId(), base = ref.revision ?? 0;
  let problem: ApiProblem | null = null;
  await updateLocal(id, (prev) => {
    // The same answers the account gives, so both kinds of project are handled alike.
    if (ref.id && !prev) problem = new ApiProblem(404, 'Not found');
    else if (prev && (prev.revision ?? 0) !== base) problem = new ApiProblem(409, 'Conflict', 'This project was saved in another tab after you opened it here.');
    if (problem) return undefined;
    return { id, name: nameOf(project), data: project, media, updatedAt: new Date().toISOString(), thumbnail: prev?.thumbnail, revision: base + 1 };
  });
  if (problem) throw problem;
  return { source: 'local', id, revision: base + 1 };
}

/** Retries a failed save straight away. */
export function retrySave() {
  retryAttempt = 0;
  scheduleSave(0);
}

async function saveThumbnail(ref: DocRef, generation: number) {
  const blob = await captureThumbnail();
  // Another project may be on the stage by now.
  if (!blob || generation !== documentGeneration) return;
  lastThumb = { key: `${ref.source}:${ref.id}`, at: Date.now() };
  // A missing preview is not worth an error.
  if (ref.source === 'local') await updateLocal(ref.id, (prev) => prev && { ...prev, thumbnail: blob }).catch(() => {});
  else await fetch(`/v1/projects/${ref.id}/thumbnail`, { method: 'PUT', body: blob, credentials: 'include', headers: { 'content-type': 'image/jpeg' } }).catch(() => {});
}

/** Saves soon after edits stop: quickly on this device, a little later to the account. */
export function scheduleSave(delay?: number) {
  clearTimeout(timer);
  const { ref, unsaved } = useDoc.getState();
  pending = true;
  if (!unsaved) useDoc.setState({ unsaved: true });
  timer = window.setTimeout(() => void saveNow(), delay ?? (ref?.source === 'local' ? 600 : 2000));
}

/** Drops the scheduled save, because its edits are kept elsewhere or no longer wanted. */
function cancelSave() {
  clearTimeout(timer);
  pending = false;
}

/** Saves edits still waiting for the autosave delay. Failures stay in the save status. */
async function flushPendingSave() {
  let sent: Project | null = null;
  // Go round again for edits made while the save ran, but not for a failed save waiting to retry.
  while (pending && useStore.getState().project !== sent) {
    clearTimeout(timer);
    sent = useStore.getState().project;
    await saveNow();
  }
}

/**
 * Makes the open project safe to replace: saves waiting edits, and keeps edits that didn't save as a project on
 * this device. Returns false if the user chose to stay with them instead.
 */
async function leaveProject(): Promise<boolean> {
  await flushPendingSave();
  const { ref, status, media, unsaved } = useDoc.getState();
  if (!unsaved) return true;
  // A save already on its way may still succeed. Switching doesn't wait for it; the copy goes away if it does.
  const covered = useStore.getState().project;
  const saving = status === 'saving' ? saveChain : Promise.resolve(false);
  const id = localId();
  let project: Project, name: string;
  let stored: boolean;
  do {
    const s = useStore.getState();
    project = s.project;
    name = ref?.id ? `${nameOf(project)} (my copy)` : nameOf(project);
    const copy: LocalRecord = {
      id, name, data: { ...project, name }, media: buildManifest(project, s.assets, media), updatedAt: new Date().toISOString(), revision: 1,
    };
    try { await tx('projects', 'readwrite', (store) => store.put(copy, id)); stored = true; } catch { stored = false; }
  } while (stored && useStore.getState().project !== project); // Edited while the copy was written.
  if (stored) {
    void saving.then(async (saved) => {
      if (saved && project === covered) await tx('projects', 'readwrite', (store) => store.delete(id));
      else useDoc.setState({ keptCopy: name });
    }).catch(() => {});
    return true;
  }
  return (await saving && useStore.getState().project === covered) || confirmAsk({
    title: `Discard your changes to “${nameOf(project)}”?`,
    body: 'They could not be saved to your account or to this device. Cancel to keep this project open.',
    action: 'Discard changes', danger: true,
  });
}

useStore.subscribe((s, prev) => {
  if (loading) return;
  if (s.project !== prev.project) scheduleSave();
  // A missing file can be replaced in the Inspector, added by name or deleted while in use.
  if (s.project !== prev.project || s.assets !== prev.assets) refreshMissing();
});

// Retry an offline save when the connection comes back.
window.addEventListener('online', () => { if (useDoc.getState().status === 'offline') retrySave(); });
// Resume saving an account project after signing back in, or once the account can be reached again.
useAccount.subscribe((s, prev) => {
  const { status } = useDoc.getState();
  if (s.status === 'signed-in' && prev.status !== 'signed-in' && (status === 'waiting-sign-in' || status === 'offline')) retrySave();
});
// Edits made just before a reload hadn't been saved yet.
if (restored?.unsaved) scheduleSave();

// ---- opening ----------------------------------------------------------------------------------------------------
/** The latest request to open something. Earlier ones still loading are dropped, so the last click wins. */
let openRequest = 0;

function show(project: Project, ref: DocRef | null, media: MediaRef[]) {
  cancelSave();
  documentGeneration++;
  opened++;
  retryAttempt = 0;
  const { project: relinked, missing } = filesLoaded ? autoRelink(project, media, useStore.getState().assets) : { project, missing: [] };
  loading = true;
  useStore.getState().openProject(relinked);
  loading = false;
  useDoc.setState({ ref, media, missing, status: ref ? 'saved' : 'idle', message: '', unsaved: false });
  // Save straight away if the project is new or relinking changed references, so the stored layout points at this device's files.
  if (!ref || relinked !== project) scheduleSave(0);
}

async function load(source: Source, id: string): Promise<Parameters<typeof show>> {
  const readable = (data: unknown) => {
    const project = toProject(data);
    if (!project) throw new Error('That project could not be read. It may come from a newer version of the editor.');
    return project;
  };
  if (source === 'local') {
    const rec = await tx<LocalRecord | undefined>('projects', 'readonly', (s) => s.get(id));
    if (!rec) throw new Error('That project is no longer on this device.');
    return [readable(rec.data), { source, id, revision: rec.revision ?? 0 }, rec.media ?? []];
  }
  const p = await unwrap(api.GET('/v1/projects/{id}', { params: { path: { id } } }));
  return [readable(p.data), { source, id, revision: p.revision }, p.media];
}

/** Returns whether the project opened: false if another was chosen meanwhile, or the user stayed with unsaved edits. */
export async function openDoc(source: Source, id: string): Promise<boolean> {
  const request = ++openRequest;
  await flushPendingSave();
  const next = await load(source, id);
  if (request !== openRequest || !(await leaveProject()) || request !== openRequest) return false;
  show(...next);
  return true;
}

/** Starts a new project (from a template) and saves it: to the account when signed in. */
export async function newDoc(project: Project) {
  const request = ++openRequest;
  if (!(await leaveProject()) || request !== openRequest) return;
  // Media carried over from the open project may be missing here; keep its names.
  show(project, null, buildManifest(project, useStore.getState().assets, useDoc.getState().media));
}

/** After a conflict: load the saved version, or keep this version as a new copy. */
export async function resolveConflict(choice: 'reload' | 'copy') {
  const ref = useDoc.getState().ref;
  if (!ref) return;
  if (choice === 'reload') {
    const request = ++openRequest;
    try {
      const next = await load(ref.source, ref.id);
      if (request === openRequest) show(...next);
    } catch (e) {
      useDoc.setState({ message: `The saved version didn’t load: ${(e as Error).message}` });
    }
    return;
  }
  loading = true;
  useStore.getState().change((p) => ({ ...p, name: `${nameOf(p)} (my copy)` }));
  loading = false;
  // An empty id makes the next save create a new project instead of overwriting.
  documentGeneration++;
  useDoc.setState({ ref: { source: ref.source, id: '' }, status: 'idle', message: '' });
  clearTimeout(timer);
  pending = true;
  await saveNow();
}

/** Stored files load in the background at startup. Until they have, none can be called missing. */
let filesLoaded = false;
export function storedFilesLoaded() {
  filesLoaded = true;
  refreshMissing();
}

const idsOf = (list: MediaRef[]) => list.map((m) => m.id).join();
/** Relinks files that have turned up on this device and updates the missing-files list. */
export function refreshMissing() {
  if (!filesLoaded) return;
  const { project, assets } = useStore.getState();
  const doc = useDoc.getState();
  const { project: relinked, missing } = autoRelink(project, doc.media, assets);
  if (idsOf(missing) !== idsOf(doc.missing)) useDoc.setState({ missing });
  // Not an undo step: undoing it would only bring the missing file back.
  if (relinked !== project) useStore.setState({ project: relinked });
}

// ---- library ---------------------------------------------------------------------------------------------------------
const localUrls: string[] = [];

export async function listLocal(): Promise<LibraryItem[]> {
  for (const u of localUrls.splice(0)) URL.revokeObjectURL(u);
  const rows = await tx<LocalRecord[]>('projects', 'readonly', (s) => s.getAll());
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((r) => {
    const thumbnail = r.thumbnail ? URL.createObjectURL(r.thumbnail) : null;
    if (thumbnail) localUrls.push(thumbnail);
    return { source: 'local' as const, id: r.id, name: r.name, updatedAt: r.updatedAt, thumbnail };
  });
}

export async function listCloud(): Promise<LibraryItem[]> {
  const out: LibraryItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await unwrap(api.GET('/v1/projects', { params: { query: { limit: 100, cursor } } }));
    out.push(...page.items.map((p) => ({
      source: 'cloud' as const, id: p.id, name: p.name, updatedAt: p.updatedAt,
      thumbnail: p.hasThumbnail ? `/v1/projects/${p.id}/thumbnail?v=${p.revision}` : null,
    })));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

export async function deleteDoc(item: Pick<LibraryItem, 'source' | 'id'>) {
  if (item.source === 'local') await tx('projects', 'readwrite', (s) => s.delete(item.id));
  else await unwrap(api.DELETE('/v1/projects/{id}', { params: { path: { id: item.id } } }));
  const ref = useDoc.getState().ref;
  if (ref?.source === item.source && ref.id === item.id) {
    // A save still waiting would create the project again.
    cancelSave();
    documentGeneration++;
    useDoc.setState({ ref: null, status: 'idle', message: '', unsaved: false });
  }
}

export async function renameDoc(item: Pick<LibraryItem, 'source' | 'id'>, name: string) {
  const ref = useDoc.getState().ref;
  if (ref?.source === item.source && ref.id === item.id) {
    useStore.getState().change((p) => ({ ...p, name }));
    return;
  }
  if (item.source === 'local') {
    await updateLocal(item.id, (prev) => prev && { ...prev, name, data: { ...prev.data, name }, revision: (prev.revision ?? 0) + 1 });
  } else {
    await unwrap(api.PATCH('/v1/projects/{id}', { params: { path: { id: item.id } }, body: { name } }));
  }
}

export async function duplicateDoc(item: Pick<LibraryItem, 'source' | 'id'>) {
  if (item.source === 'cloud') {
    await unwrap(api.POST('/v1/projects/{id}/duplicate', { params: { path: { id: item.id } }, body: {} }));
    return;
  }
  const rec = await tx<LocalRecord | undefined>('projects', 'readonly', (s) => s.get(item.id));
  if (!rec) return;
  const id = localId(), name = `${rec.name} copy`;
  await tx('projects', 'readwrite', (s) => s.put({ ...rec, id, name, data: { ...rec.data, name }, updatedAt: new Date().toISOString() }, id));
}

/** Copies a project from this browser into the account, then removes the browser copy. */
export async function moveToAccount(id: string) {
  const rec = await tx<LocalRecord | undefined>('projects', 'readonly', (s) => s.get(id));
  if (!rec) return;
  const created = await unwrap(api.POST('/v1/projects', { body: { name: rec.name, data: rec.data as never, media: rec.media ?? [] } }));
  if (rec.thumbnail) {
    await fetch(`/v1/projects/${created.id}/thumbnail`, { method: 'PUT', body: rec.thumbnail, credentials: 'include', headers: { 'content-type': rec.thumbnail.type || 'image/jpeg' } }).catch(() => {});
  }
  const last = await tx<LocalRecord | undefined>('projects', 'readwrite', (s) => {
    const read = s.get(id) as IDBRequest<LocalRecord | undefined>;
    read.onsuccess = () => { s.delete(id); };
    return read;
  });
  const ref = useDoc.getState().ref;
  if (ref?.source === 'local' && ref.id === id) {
    documentGeneration++;
    useDoc.setState({ ref: { source: 'cloud', id: created.id, revision: created.revision }, status: 'saved', message: '' });
    // Edits made since the copy was read go to the account, also those autosaved to the browser copy just deleted.
    if (useDoc.getState().unsaved || last?.revision !== rec.revision) scheduleSave(0);
  }
}
