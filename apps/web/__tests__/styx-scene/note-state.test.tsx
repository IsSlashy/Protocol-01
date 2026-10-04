import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createBlurMix,
  isNoteBlur,
  NOTE_BLUR_MS,
  onNoteBlur,
  setNoteState,
} from '@/app/_styx/scene/noteState';
import { useNoteBlur, useNoteState } from '@/app/_styx/scene/useNoteState';
import StyxScene from '@/app/_styx/StyxScene';
import StyxCalmGround from '@/app/_styx/StyxCalmGround';
import ContentRiver from '@/app/_content/ContentRiver';

/**
 * The note-state blur (founder, 2026-09-30): no button. The scene's NTSC blur
 * and grain says something about the wallet the page has open: on while a
 * shield is in progress and while it holds at least one unspent note, off with
 * no wallet, with no notes, and again once the last note is spent. It is read
 * from the app's own panel state and written nowhere: no network call, no
 * storage, no log. PoolPanel's side of it is in
 * __tests__/components/PoolPanel.test.tsx ("the note-state blur").
 */

afterEach(() => {
  cleanup();
  setNoteState('test', { shielding: false, holding: false });
  setNoteState('other', { shielding: false, holding: false });
  vi.unstubAllGlobals();
});

describe('the note-state signal', () => {
  it('is clear with no note, soft while a shield runs or a note is held, and clear once the last is spent', () => {
    expect(isNoteBlur()).toBe(false);
    setNoteState('test', { shielding: true, holding: false });
    expect(isNoteBlur()).toBe(true);
    setNoteState('test', { shielding: false, holding: true });
    expect(isNoteBlur()).toBe(true);
    setNoteState('test', { shielding: false, holding: false });
    expect(isNoteBlur()).toBe(false);
  });

  it('stays soft while any source still holds a note, and tells listeners only of real changes', () => {
    const heard = vi.fn();
    const stop = onNoteBlur(heard);
    setNoteState('test', { shielding: false, holding: true });
    setNoteState('other', { shielding: false, holding: true });
    setNoteState('test', { shielding: false, holding: false });
    expect(isNoteBlur()).toBe(true);
    setNoteState('other', { shielding: false, holding: false });
    stop();
    setNoteState('test', { shielding: true, holding: false });
    expect(heard.mock.calls).toEqual([[true], [false]]);
  });

  it('eases over NOTE_BLUR_MS, within the 600 to 900 ms asked for, and can jump for a still', () => {
    expect(NOTE_BLUR_MS).toBeGreaterThanOrEqual(600);
    expect(NOTE_BLUR_MS).toBeLessThanOrEqual(900);
    const mix = createBlurMix(false);
    expect(mix.at(0)).toBe(0);
    mix.aim(true, 1000);
    expect(mix.moving(1000)).toBe(true);
    const half = mix.at(1000 + NOTE_BLUR_MS / 2);
    expect(half).toBeGreaterThan(0.3);
    expect(half).toBeLessThan(0.7);
    expect(mix.at(1000 + NOTE_BLUR_MS)).toBe(1);
    expect(mix.moving(1000 + NOTE_BLUR_MS)).toBe(false);
    // Turned back mid-fade, it starts from where it stands, not from the end.
    mix.aim(false, 5000);
    mix.aim(true, 5000 + NOTE_BLUR_MS / 4);
    const back = mix.at(5000 + NOTE_BLUR_MS / 4);
    expect(back).toBeGreaterThan(0.5);
    expect(back).toBeLessThan(1);
    mix.jump(false);
    expect(mix.at(9000)).toBe(0);
    expect(mix.moving(9000)).toBe(false);
  });
});

function Publisher({ shielding, holding }: { shielding: boolean; holding: boolean }) {
  useNoteState('test', shielding, holding);
  const blurred = useNoteBlur();
  return <p data-blurred={blurred ? 'yes' : 'no'} />;
}

describe('the hooks and the pictures that read them', () => {
  it('marks the scene, the calm ground and the river soft or clear, and clears when the publisher unmounts', () => {
    const view = render(
      <>
        <Publisher shielding={false} holding={false} />
        <StyxScene label="scene" />
        <StyxCalmGround />
        <ContentRiver />
      </>,
    );
    const marks = () =>
      Array.from(view.container.querySelectorAll('.styx-scene, .styx-calm, .cx-river')).map((el) =>
        el.getAttribute('data-notes'),
      );
    expect(marks()).toEqual(['clear', 'clear', 'clear']);
    // jsdom has no WebGL2, so the scene says the CSS stand-in draws its blur.
    expect(view.container.querySelector('.styx-scene')?.getAttribute('data-grain')).toBe('css');

    view.rerender(
      <>
        <Publisher shielding holding={false} />
        <StyxScene label="scene" />
        <StyxCalmGround />
        <ContentRiver />
      </>,
    );
    expect(marks()).toEqual(['blur', 'blur', 'blur']);
    expect(view.container.querySelector('p')?.getAttribute('data-blurred')).toBe('yes');

    view.rerender(
      <>
        <Publisher shielding={false} holding />
        <StyxScene label="scene" />
        <StyxCalmGround />
        <ContentRiver />
      </>,
    );
    expect(marks()).toEqual(['blur', 'blur', 'blur']);

    // The wallet goes away (the panel unmounts): clear again.
    view.rerender(
      <>
        <StyxScene label="scene" />
        <StyxCalmGround />
        <ContentRiver />
      </>,
    );
    expect(marks()).toEqual(['clear', 'clear', 'clear']);
  });

  it('makes no network call, writes no storage and logs nothing while the state moves', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open');
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    const clear = vi.spyOn(Storage.prototype, 'clear');
    const cookie = vi.spyOn(Document.prototype, 'cookie', 'set');
    const idb = typeof indexedDB !== 'undefined' ? vi.spyOn(indexedDB, 'open') : null;
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const localBefore = JSON.stringify({ ...localStorage });
    const sessionBefore = JSON.stringify({ ...sessionStorage });
    const htmlBefore = Array.from(document.documentElement.attributes).map((a) => `${a.name}=${a.value}`);

    const view = render(
      <>
        <Publisher shielding={false} holding={false} />
        <StyxScene label="scene" />
        <ContentRiver />
      </>,
    );
    for (const [shielding, holding] of [
      [true, false],
      [false, true],
      [true, true],
      [false, false],
    ] as const) {
      act(() => {
        view.rerender(
          <>
            <Publisher shielding={shielding} holding={holding} />
            <StyxScene label="scene" />
            <ContentRiver />
          </>,
        );
      });
    }
    view.unmount();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    if (idb) expect(idb).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    // Only these spies are restored: restoring every mock would also undo the setup file's matchMedia.
    for (const spy of [open, setItem, removeItem, clear, cookie, ...(idb ? [idb] : []), ...logs]) spy.mockRestore();
    expect(JSON.stringify({ ...localStorage })).toBe(localBefore);
    expect(JSON.stringify({ ...sessionStorage })).toBe(sessionBefore);
    // Nothing on the document says "this browser holds notes" either.
    expect(Array.from(document.documentElement.attributes).map((a) => `${a.name}=${a.value}`)).toEqual(htmlBefore);
  });

  it('keeps the signal modules free of any network, storage or logging call', () => {
    const scene = path.resolve(__dirname, '../../app/_styx/scene');
    for (const file of ['noteState.ts', 'useNoteState.ts']) {
      const source = readFileSync(path.join(scene, file), 'utf8')
        // Comments name what the module never does; only the code is checked.
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(source, file).not.toMatch(
        /fetch\(|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|console\.|setAttribute|dataset/,
      );
    }
  });
});

describe('where the grain is drawn', () => {
  it('lets the engine and the pool diagram fade the filter by the signal, and drops the old visitor switch', () => {
    const root = path.resolve(__dirname, '../../app/_styx');
    const engine = readFileSync(path.join(root, 'scene/engine.ts'), 'utf8');
    const pool = readFileSync(path.join(root, 'PoolDiagram.tsx'), 'utf8');
    for (const source of [engine, pool]) {
      expect(source).toMatch(/onNoteBlur\(/);
      expect(source).toMatch(/createBlurMix\(/);
      expect(source).not.toMatch(/ntscSwitch|isNtscWanted/);
    }
    // The fade lays the filtered picture over the clean one at its share.
    expect(engine).toMatch(/screen\.draw\(canvas\.width, canvas\.height, share\)/);
    expect(pool).toMatch(/drawFiltered\(share\)/);
    // The v2 diagram (behind the switch) fades its disc by the same signal, through the same worker.
    const poolV2 = readFileSync(path.join(root, 'PoolDiagramV2.tsx'), 'utf8');
    expect(poolV2).toMatch(/onNoteBlur\(/);
    expect(poolV2).toMatch(/createBlurMix\(/);
    expect(poolV2).toMatch(/drawFiltered\(share\)/);
    expect(poolV2).not.toMatch(/ntscSwitch|isNtscWanted/);
    // No toggle anywhere, and nothing stored for it.
    expect(() => readFileSync(path.join(root, 'StyxNtscToggle.tsx'))).toThrow();
    expect(() => readFileSync(path.join(root, 'scene/ntscSwitch.ts'))).toThrow();
  });
});
