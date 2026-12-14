import { describe, expect, it } from 'vitest';
import { listViewOf, quizOutline, type CameraView, type RegionOutline } from '../../src/shared/types';

const view = (x: number): CameraView => ({ position: [x, 0, 5], target: [0, 0, 0], up: [0, 1, 0], quaternion: [0, 0, 0, 1], zoom: 1, fov: 45, aspect: 1.5 });
const outline = (v?: CameraView): RegionOutline => ({ eye: [0, 0, 5], forward: [0, 0, -1], up: [0, 1, 0], points: [[0, 0], [1, 0], [0, 1]], hidden: [], ...(v ? { view: v } : {}) });

describe('annotation views', () => {
  it('list view: its own, else the quiz view, else the first drawing view, else none', () => {
    expect(listViewOf({ listView: view(1), quizView: view(2), region: { outlines: [outline(view(3))] } })).toEqual(view(1));
    expect(listViewOf({ quizView: view(2), region: { outlines: [outline(view(3))] } })).toEqual(view(2));
    expect(listViewOf({ listView: null, quizView: null, region: { outlines: [outline(view(3))] } })).toEqual(view(3));
    expect(listViewOf({ region: { outlines: [outline()] } })).toBeNull();
    expect(listViewOf({})).toBeNull();
  });

  it('the quiz ignores the list view', () => {
    expect(quizOutline({ quizView: view(2), region: { outlines: [outline(view(3))] } })!.view).toEqual(view(2));
  });
});
