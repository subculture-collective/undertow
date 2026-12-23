import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ meta: vi.fn(), me: vi.fn(), session: vi.fn(), signOut: vi.fn() }));
vi.mock('../src/api/client', () => ({
  api: { GET: (path: string) => (path === '/v1/meta' ? mocks.meta() : mocks.me()), PUT: vi.fn() },
  unwrap: (p: Promise<unknown>) => p,
}));
vi.mock('../src/api/auth', () => ({ authClient: { getSession: mocks.session, signOut: mocks.signOut } }));
vi.mock('../src/cloud/renders', () => ({ resetRenders: vi.fn() }));

const META = { providers: { google: true, discord: false }, renderOutputDays: 7 };
const SESSION = { data: { user: { id: 'u1' }, session: {} }, error: null };
const down = () => Promise.reject(new Error('down'));
let useAccount: typeof import('../src/cloud/account')['useAccount'];
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  mocks.meta.mockResolvedValue(META);
  mocks.me.mockResolvedValue({ id: 'u1', defaults: { artistName: 'A', website: '', socials: [], palette: null, font: '' } });
  mocks.session.mockResolvedValue(SESSION);
  ({ useAccount } = await import('../src/cloud/account'));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const refresh = () => useAccount.getState().refresh();

it('keeps a valid session when only the server details fail to load, and asks for them again', async () => {
  mocks.meta.mockImplementationOnce(down);
  await refresh();
  expect(useAccount.getState()).toMatchObject({ status: 'signed-in', offline: false, providers: { google: false } });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(useAccount.getState().providers.google).toBe(true);
});

it('recovers by itself when nothing answered at first', async () => {
  mocks.meta.mockImplementationOnce(down);
  mocks.session.mockImplementationOnce(down);
  await refresh();
  expect(useAccount.getState()).toMatchObject({ status: 'signed-out', offline: true });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(useAccount.getState()).toMatchObject({ status: 'signed-in', offline: false });
});

it('stops asking after a few tries where there is no API, also when a page answers', async () => {
  mocks.meta.mockImplementation(down);
  mocks.session.mockResolvedValue({ data: '<!doctype html>', error: null });
  await refresh();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(useAccount.getState()).toMatchObject({ status: 'signed-out', offline: true });
  expect(mocks.meta).toHaveBeenCalledTimes(4);
  mocks.meta.mockClear();
});

it('finishes the check when the profile fails to load, and keeps someone already signed in', async () => {
  mocks.me.mockImplementationOnce(down);
  await refresh();
  expect(useAccount.getState()).toMatchObject({ status: 'signed-out', offline: true });
  await refresh();
  mocks.session.mockResolvedValueOnce({ data: null, error: { status: 503 } });
  await refresh();
  expect(useAccount.getState().status).toBe('signed-in');
  mocks.session.mockResolvedValueOnce({ data: null, error: null });
  await refresh();
  expect(useAccount.getState()).toMatchObject({ status: 'signed-out', offline: false });
});

it.each([['an error answer', () => Promise.resolve({ data: null, error: { status: 500 } })], ['no answer', down]])('stays signed in when signing out gets %s', async (_, answer) => {
  await refresh();
  mocks.signOut.mockImplementationOnce(answer);
  await expect(useAccount.getState().signOut()).rejects.toThrow('still signed in');
  expect(useAccount.getState().status).toBe('signed-in');
  mocks.signOut.mockResolvedValueOnce({ data: { success: true }, error: null });
  await useAccount.getState().signOut();
  expect(useAccount.getState().status).toBe('signed-out');
});
