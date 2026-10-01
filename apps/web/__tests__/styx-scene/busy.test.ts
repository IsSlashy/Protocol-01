import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isSceneHeld, onSceneHold, setSceneHold } from '@/app/_styx/scene/busy';

/**
 * The hold: while the app is busy, every animated ground on the page holds on
 * its last frame (app/_styx/scene/busy.ts). What is pinned here is the whole
 * contract the scenes and PayApp rely on, and that PayApp's side of it is one
 * read-only line.
 */
describe('the scene hold', () => {
  afterEach(() => {
    setSceneHold('a', false);
    setSceneHold('b', false);
  });

  it('starts free, holds while any reason holds, and frees when the last one lets go', () => {
    expect(isSceneHeld()).toBe(false);
    setSceneHold('a', true);
    setSceneHold('b', true);
    expect(isSceneHeld()).toBe(true);
    setSceneHold('a', false);
    expect(isSceneHeld()).toBe(true);
    setSceneHold('b', false);
    expect(isSceneHeld()).toBe(false);
  });

  it('tells its listeners only when held turns into free or back', () => {
    const heard = vi.fn();
    const stop = onSceneHold(heard);
    setSceneHold('a', true);
    setSceneHold('b', true);
    setSceneHold('a', true);
    setSceneHold('a', false);
    setSceneHold('b', false);
    stop();
    setSceneHold('a', true);
    expect(heard.mock.calls).toEqual([[true], [false]]);
  });

  it('marks the document, so the CSS motion of the chrome pauses with the scenes', () => {
    setSceneHold('a', true);
    expect(document.documentElement.hasAttribute('data-styx-hold')).toBe(true);
    setSceneHold('a', false);
    expect(document.documentElement.hasAttribute('data-styx-hold')).toBe(false);
  });

  it('is fed by PayApp from the busy flags it already keeps, and by nothing else in the app', () => {
    const source = readFileSync(path.join(__dirname, '../../components/pay/PayApp.tsx'), 'utf8');
    const calls = source.match(/useSceneHold\(/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(source).toContain('useSceneHold(Object.values(busyTabs).some(Boolean));');
    // The hold is write-only from the app's side: nothing in PayApp reads it back.
    expect(source).not.toMatch(/isSceneHeld|onSceneHold/);
  });
});
