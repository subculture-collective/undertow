import { describe, expect, it, vi } from 'vitest';
import { submitRender, type RenderOptions } from '../src/cloud/renders';
import type { Project } from '../src/types';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), DELETE: vi.fn(async () => ({})) }));
vi.mock('../src/api/client', () => ({
  api,
  ApiProblem: class extends Error {},
  unwrap: async (request: Promise<{ data?: unknown; error?: Error }>) => {
    const { data, error } = await request;
    if (error) throw error;
    return data;
  },
}));

describe('submitting a cloud render', () => {
  it('cancels the job when it cannot be started, so it stops holding a slot', async () => {
    api.POST.mockImplementation(async (path: string) => path.endsWith('/start')
      ? { error: new Error('start failed') }
      : { data: { id: 'rnd_1', uploads: [] } });
    const project = { audioAssetId: null, layers: [] } as unknown as Project;
    await expect(submitRender(project, {}, {} as RenderOptions, () => {})).rejects.toThrow('start failed');
    expect(api.DELETE).toHaveBeenCalledWith('/v1/renders/{id}', { params: { path: { id: 'rnd_1' } } });
  });
});
