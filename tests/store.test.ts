import { beforeEach, expect, it, vi } from 'vitest';
import { remapAsset } from '../src/cloud/media';
import { starterProject } from '../src/defaults';
import { useStore } from '../src/store';

beforeEach(() => useStore.getState().openProject(starterProject()));

it('keeps redo when a change does nothing', () => {
  vi.spyOn(performance, 'now').mockReturnValue(10_000);
  const s = useStore.getState();
  s.change((p) => ({ ...p, name: 'Renamed' }));
  s.undo();
  const top = useStore.getState().project.layers.at(-1)!.id;
  s.moveLayer(top, 1);
  s.updateProps('not a layer', { text: 'x' });
  expect(useStore.getState()).toMatchObject({ past: [], future: [{ name: 'Renamed' }] });
  s.moveLayer(top, -1);
  expect(useStore.getState()).toMatchObject({ past: [{ name: 'Untitled' }], future: [] });
});

it('moves the tempo along when the song is relinked', () => {
  const tempo = { bpm: 87, offset: 1.25, audioAssetId: 'old', manual: true };
  const p = { ...starterProject(), audioAssetId: 'old', tempo };
  expect(remapAsset(p, 'old', 'new')).toMatchObject({ audioAssetId: 'new', tempo: { ...tempo, audioAssetId: 'new' } });
  expect(remapAsset(p, 'art', 'new')).toMatchObject({ audioAssetId: 'old', tempo });
});
