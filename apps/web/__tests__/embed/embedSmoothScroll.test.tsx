import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

/**
 * sdkux-2026-10-17: the site's smooth scroll (Lenis) cancels every wheel over its document. Inside the SDK frame inline
 * in a partner's card that would stop the partner's page from scrolling under the pointer, so /embed has none.
 */

const nav = vi.hoisted(() => ({ path: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
vi.mock('lenis/react', () => ({ ReactLenis: ({ children }: { children: unknown }) => <div data-testid="lenis">{children as never}</div> }));
vi.mock('lenis/dist/lenis.css', () => ({}));

describe('no smooth scroll in the SDK frame', () => {
  it('the site keeps it; /embed/<id> and /embed/pair have none', async () => {
    const { default: SmoothScroll } = await import('@/components/SmoothScroll');
    for (const [path, has] of [['/', true], ['/app', true], ['/embed/loofta', false], ['/embed/pair', false]] as const) {
      nav.path = path;
      const r = render(
        <SmoothScroll>
          <p data-testid="inside">x</p>
        </SmoothScroll>,
      );
      expect(screen.getByTestId('inside')).toBeInTheDocument();
      expect(!!screen.queryByTestId('lenis'), path).toBe(has);
      r.unmount();
    }
  });
});
