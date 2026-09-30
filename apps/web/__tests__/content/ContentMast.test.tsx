import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import ContentMast from '@/app/_content/ContentMast';
import VeilEdgeStatic from '@/app/_content/VeilEdgeStatic';
import { Fact, Facts, InkBand } from '@/app/_content/Chapter';
import { edgeRows } from '@/app/_styx/veil/veil';

/**
 * The content pages' building blocks (app/_content), in a DOM with no WebGL,
 * no 2D canvas and no Worker.
 *
 * The masthead opens as Spizz's interior pages do (review of 2026-09-30):
 * paper, the words first, so nothing on it waits for a script and the page's
 * first content follows straight after it. It renders the page's one h1, then
 * the line on the left and the side on the right under one rule. Since the
 * founder's choice of 2026-09-30 a page can ask for the calm river's windows
 * in it (`waves`: pattern 1 "corner" or pattern 3 "sides", MastWaves); the
 * shapes themselves are pinned in wavesShape.test.ts.
 */
describe('ContentMast', () => {
  it('renders the words on paper, with one h1, labelled by it', () => {
    const { container } = render(
      <ContentMast
        overline="Styx Protocol · Test"
        title="A title"
        titleId="mast-title"
        lede="A lede."
        actions={<a href="#x">Act</a>}
        note="A note."
      />,
    );
    const mast = container.querySelector('.cx-mast') as HTMLElement;
    expect(mast).not.toBeNull();
    const h1s = screen.getAllByRole('heading', { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0].id).toBe('mast-title');
    expect(mast.getAttribute('aria-labelledby')).toBe('mast-title');
    expect(screen.getByText('Styx Protocol · Test')).toBeInTheDocument();
    expect(screen.getByText('A lede.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Act' })).toHaveAttribute('href', '#x');
  });

  it('without waves, opens on no scene: no river, no veil, nothing hidden before a script runs', () => {
    const { container } = render(<ContentMast title="T" lede="L" aside={<div>Side</div>} />);
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('.cx-river')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-veil-anchor], [data-veil-clear], [data-revealed="false"]')).toBeNull();
  });

  it('with waves, lays the river and its veil behind the words, hidden until drawn, and marks what they must spare', () => {
    const { container } = render(
      <ContentMast waves="corner" title="T" titleId="t" lede="L" aside={<div>Side</div>} note="N" />,
    );
    const mast = container.querySelector('.cx-mast') as HTMLElement;
    expect(mast.dataset.waves).toBe('corner');
    const waves = mast.querySelector('.cx-waves') as HTMLElement;
    expect(waves.getAttribute('aria-hidden')).toBe('true');
    expect(waves.dataset.pattern).toBe('corner');
    // No 2D canvas here, so the veil is never drawn and the layer stays hidden: the masthead is its paper.
    expect(waves.dataset.drawn).toBeUndefined();
    // The still is in the HTML, painted before the live river.
    expect(waves.querySelector('img')?.getAttribute('src')).toBe('/styx/calm-river.jpg');
    expect(waves.querySelectorAll('canvas')).toHaveLength(2);
    // The words are outside the layer, and marked for the veil to keep on paper.
    expect(screen.getByRole('heading', { level: 1 }).closest('.cx-waves')).toBeNull();
    expect(mast.querySelector('.cx-mast-head')?.getAttribute('data-waves-text')).toBe('lines');
    expect(mast.querySelector('.cx-mast-head')?.hasAttribute('data-waves-under')).toBe(true);
    expect(mast.querySelector('.cx-mast-main')?.getAttribute('data-waves-text')).toBe('lines');
    expect(mast.querySelector('.cx-mast-aside')?.getAttribute('data-waves-text')).toBe('block');
    expect(mast.querySelector('.cx-mast-body')?.hasAttribute('data-waves-rule')).toBe(true);
    expect(mast.querySelector('[data-revealed="false"]')).toBeNull();
  });

  it('puts the line on the left and the side on the right, under one rule', () => {
    const { container } = render(
      <ContentMast title="T" lede="L" actions={<a href="#a">A</a>} aside={<div>Side</div>} note="N" />,
    );
    const body = container.querySelector('.cx-mast-body') as HTMLElement;
    expect(body.dataset.cols).toBe('2');
    const [main, side] = Array.from(body.children) as HTMLElement[];
    expect(main.className).toBe('cx-mast-main');
    expect(within(main).getByText('L')).toBeInTheDocument();
    expect(within(main).getByRole('link', { name: 'A' })).toBeInTheDocument();
    expect(side.className).toBe('cx-mast-aside');
    expect(within(side).getByText('Side')).toBeInTheDocument();
    expect(within(side).getByText('N')).toBeInTheDocument();
  });

  it('lets one column take the row, and renders no body when there is nothing under the title', () => {
    const one = render(<ContentMast title="T" lede="L" />);
    expect((one.container.querySelector('.cx-mast-body') as HTMLElement).dataset.cols).toBe('1');
    one.unmount();
    const { container } = render(<ContentMast title="T" />);
    expect(container.querySelector('.cx-mast-body')).toBeNull();
  });
});

describe('VeilEdgeStatic', () => {
  it('draws the edge as square cells in an aria-hidden svg, the rows of its shape tall', () => {
    const { container } = render(<VeilEdgeStatic into="ink" solid={2} ragged={3} seed={4} />);
    const edge = container.querySelector('.cx-edge') as HTMLElement;
    expect(edge).toHaveAttribute('aria-hidden', 'true');
    expect(edge.style.getPropertyValue('--cx-edge-rows')).toBe(String(edgeRows({ solid: 2, ragged: 3 })));
    const svg = edge.querySelector('svg') as SVGSVGElement;
    expect(svg.getAttribute('preserveAspectRatio')).toBe('xMidYMin slice');
    // The ink background plus at least the solid rows of cover.
    expect(svg.querySelectorAll('rect').length).toBeGreaterThan(90 * 2);
  });

  it('draws the same edge upside down into paper', () => {
    const { container } = render(<VeilEdgeStatic into="paper" />);
    expect(container.querySelector('svg')?.getAttribute('preserveAspectRatio')).toBe('xMidYMax slice');
    expect(container.querySelector('.cx-edge')?.getAttribute('data-into')).toBe('paper');
  });
});

describe('InkBand and Facts', () => {
  it('puts an ink section between two edges, and a figure with its source', () => {
    const { container } = render(
      <InkBand id="band" label="Figures">
        <Facts>
          <Fact label="Programs" value="4" source="devnet · 2026-09-29" />
        </Facts>
      </InkBand>,
    );
    const edges = container.querySelectorAll('.cx-edge');
    expect(edges).toHaveLength(2);
    expect(edges[0].getAttribute('data-into')).toBe('ink');
    expect(edges[1].getAttribute('data-into')).toBe('paper');
    const band = container.querySelector('section#band') as HTMLElement;
    expect(band.className).toContain('styx-ink');
    expect(band.getAttribute('aria-label')).toBe('Figures');
    expect(screen.getByText('devnet · 2026-09-29').className).toBe('cx-fact-source');
  });
});
