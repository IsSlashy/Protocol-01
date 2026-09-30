import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { useRef } from 'react';
import en from '@/i18n/en';
import StyxScene, { SCENE_POSTER } from '@/app/_styx/StyxScene';
import StyxCalmGround, { CALM_STILL } from '@/app/_styx/StyxCalmGround';
import StyxVeil from '@/app/_styx/StyxVeil';
import StyxVeilEdge from '@/app/_styx/StyxVeilEdge';
import PoolDiagram from '@/app/_styx/PoolDiagram';

/**
 * The shared pieces of the redesign in a DOM with no WebGL, no 2D canvas, no
 * Worker and no media playback (jsdom): each must render its still or its
 * markup and fail silently, never reach for the GPU, and keep its words.
 */

let getContext: MockInstance;

beforeEach(() => {
  getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext') as unknown as MockInstance;
});
afterEach(() => {
  getContext.mockRestore();
});

describe('the scenes, without a GPU', () => {
  it('StyxScene puts the poster in the markup and, with no WebGL2, loops the plain clip over it', () => {
    const { container } = render(<StyxScene label={en.landing.sceneLabel} />);
    const scene = container.querySelector('.styx-scene')!;
    const poster = scene.querySelector('img.styx-scene-poster')!;
    expect(poster.getAttribute('src')).toBe(SCENE_POSTER);
    expect(poster.getAttribute('aria-hidden')).toBe('true');
    // No WebGL2 here (jsdom), and motion is welcome: Spizz's fallback, the clip itself.
    expect(scene.getAttribute('data-mode')).toBe('clip');
    const clip = scene.querySelector('video')!;
    expect(clip.getAttribute('poster')).toBe(SCENE_POSTER);
    expect(clip.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('img', { name: en.landing.sceneLabel }).tagName).toBe('CANVAS');
    expect(getContext).not.toHaveBeenCalled();
  });

  it('StyxScene stays on the poster under reduced motion when it cannot draw', () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...matchMedia(query),
      matches: query.includes('reduce'),
    })) as typeof window.matchMedia;
    try {
      const { container } = render(<StyxScene label={en.landing.sceneLabel} />);
      expect(container.querySelector('.styx-scene')!.getAttribute('data-mode')).toBe('poster');
      expect(container.querySelector('video')).toBeNull();
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it('StyxCalmGround shows its still, out of the accessibility tree', () => {
    const { container } = render(<StyxCalmGround />);
    const ground = container.querySelector('.styx-calm')!;
    expect(ground.getAttribute('aria-hidden')).toBe('true');
    expect(ground.getAttribute('data-live')).toBe('false');
    expect(ground.querySelector('img')!.getAttribute('src')).toBe(CALM_STILL);
    expect(getContext).not.toHaveBeenCalled();
  });

  it('StyxVeil and StyxVeilEdge render their canvases and draw nothing', () => {
    function Stage() {
      const stage = useRef<HTMLDivElement | null>(null);
      return (
        <section>
          <div ref={stage}>
            <p data-veil-anchor="lines">covered</p>
          </div>
          <StyxVeil stageRef={stage} boat reveal />
        </section>
      );
    }
    const { container } = render(
      <>
        <Stage />
        <StyxVeilEdge into="paper" solid={1} ragged={2} seed={3} />
      </>,
    );
    expect(container.querySelector('canvas.styx-veil')!.getAttribute('aria-hidden')).toBe('true');
    const edge = container.querySelector('.styx-edge')!;
    expect(edge.getAttribute('data-into')).toBe('paper');
    expect(edge.getAttribute('aria-hidden')).toBe('true');
    expect(getContext).not.toHaveBeenCalled();
  });
});

describe('the pool diagram', () => {
  it('names what it shows, and says in words what it cannot', () => {
    const { container } = render(<PoolDiagram />);
    const art = screen.getByRole('img', { name: en.landing.poolAria });
    for (const text of [
      en.landing.poolNewTitle,
      en.landing.poolNewNote,
      en.landing.poolOldTitle,
      en.landing.poolOldNote,
      ...en.landing.poolAmong.split('\n'),
    ]) {
      expect(within(art).getByText(text)).toBeInTheDocument();
    }
    const caption = container.querySelector('figcaption.styx-pool-issuer')!;
    expect(caption.textContent).toContain(en.landing.poolIssuerTag);
    expect(caption.textContent).toContain(en.landing.poolIssuer);
    expect(getContext).not.toHaveBeenCalled();
  });

  it('draws no leaf number: an illustration must never read as a record of which note funded which', () => {
    const { container } = render(<PoolDiagram />);
    expect(container.textContent).not.toMatch(/leaf\s*\d/i);
    expect(container.querySelector('svg')!.getAttribute('aria-label')).not.toMatch(/leaf\s*\d/i);
  });
});
