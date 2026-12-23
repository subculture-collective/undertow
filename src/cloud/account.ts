import { create } from 'zustand';
import { authClient } from '../api/auth';
import { api, unwrap, type Schemas } from '../api/client';
import { BRAND } from '../brand';
import { resetRenders } from './renders';
import { hasDefaults, loadLocalDefaults, saveLocalDefaults, type Defaults } from './defaults';

export type Me = Schemas['Me'];

interface AccountState {
  /** 'unknown' until the first session check finishes, so the UI doesn't flash "Sign in". */
  status: 'unknown' | 'signed-out' | 'signed-in';
  me: Me | null;
  /** The defaults in effect: the account's when signed in, this browser's otherwise. */
  defaults: Defaults;
  providers: { google: boolean; discord: boolean };
  /** Days a finished cloud render is kept, from the server. */
  renderOutputDays: number;
  /** Set when the API can't be reached; the editor keeps working on this device. */
  offline: boolean;

  refresh: () => Promise<void>;
  saveDefaults: (d: Defaults) => Promise<void>;
  signOut: () => Promise<void>;
}

/** A check with no answer counts as failed after this long, because saving a new project waits for it. */
const CHECK_TIMEOUT_MS = 10_000;
const RETRY_MS = [5_000, 15_000, 60_000];
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** Failed checks in a row. The retries stop after a few, because the editor also runs with no API at all. */
let failed = 0;

export const useAccount = create<AccountState>((set, get) => ({
  status: 'unknown',
  me: null,
  defaults: loadLocalDefaults(),
  providers: { google: false, discord: false },
  renderOutputDays: 7,
  offline: false,

  refresh: async () => {
    clearTimeout(retryTimer);
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const [meta, session] = await Promise.all([
      unwrap(api.GET('/v1/meta', { signal })).catch(() => null),
      authClient.getSession({ fetchOptions: { signal } }).catch(() => null),
    ]);
    if (meta) set({ providers: meta.providers, renderOutputDays: meta.renderOutputDays });
    // A static host may answer with a page instead of a session.
    const user = session?.data?.user;
    let me = user ? await unwrap(api.GET('/v1/me', { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })).catch(() => null) : null;
    const signedOut = !!session && !session.error && !session.data;
    if (meta && (me || signedOut)) failed = 0;
    else if (failed < RETRY_MS.length) retryTimer = setTimeout(() => void get().refresh(), RETRY_MS[failed++]);
    if (signedOut) {
      set({ status: 'signed-out', me: null, defaults: loadLocalDefaults(), offline: false });
      return;
    }
    if (!me) {
      // No answer says nothing about the session, so someone signed in stays signed in.
      if (get().status !== 'signed-in') set({ status: 'signed-out', offline: true });
      return;
    }
    // First sign-in from this browser: carry over defaults set while signed out.
    const local = loadLocalDefaults();
    if (!hasDefaults(me.defaults) && hasDefaults(local)) {
      // Carrying them over is a convenience; a rejected upload must not block signing in.
      const saved = await unwrap(api.PUT('/v1/me/defaults', { body: local })).catch(() => null);
      if (saved) me = { ...me, defaults: saved };
    }
    set({ status: 'signed-in', me, defaults: me.defaults, offline: false });
  },

  saveDefaults: async (d) => {
    if (get().status === 'signed-in') {
      const saved = await unwrap(api.PUT('/v1/me/defaults', { body: d }));
      set((s) => ({ defaults: saved, me: s.me && { ...s.me, defaults: saved } }));
    } else {
      saveLocalDefaults(d);
      set({ defaults: d });
    }
  },

  signOut: async () => {
    const { error } = await authClient.signOut().catch(() => ({ error: true }));
    // Saying "signed out" while the session lives on would leave the account open on a shared computer.
    if (error) throw new Error(`You are still signed in, because ${BRAND.name} didn’t answer. Check your connection and try again.`);
    resetRenders();
    set({ status: 'signed-out', me: null, defaults: loadLocalDefaults() });
  },
}));

export const isSignedIn = () => useAccount.getState().status === 'signed-in';
