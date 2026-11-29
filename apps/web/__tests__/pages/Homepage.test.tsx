import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import Home from '@/app/page';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { vi } from 'vitest';

vi.mock('@/components/pay/PayApp', () => ({
  default: () => <div data-testid="pay-app-stub">pay app</div>,
}));
vi.mock('@/components/WalletProvider', () => ({
  WalletProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

it('shows only fixed envelope amounts on the public landing and preserves access to the classic wallet', () => {
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  try {
    render(<Home />);
    expect(screen.getByRole('link', { name: en.v2site.hero.currentApp })).toHaveAttribute('href', '/enveloppes');
    const beta = screen.getByRole('region', { name: en.v2site.hero.beta });
    expect(within(beta).getAllByRole('radio').map(input => input.getAttribute('value'))).toEqual(['1','2','3','4','5','10','20','50','100']);
    expect(within(beta).getByRole('button', { name: en.v2site.envelopes.phantom })).toBeEnabled();
    expect(within(beta).getByRole('link', { name: en.v2site.envelopes.styxWallet })).toHaveAttribute('href', '/app?wallet=styx');
    expect(screen.queryByTestId('pay-app-stub')).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

/**
 * Updated on 2026-08-11 for the Styx Protocol rebrand of `/`.
 *
 * What changed in the page, and therefore here:
 *  - components/SiteHeader.tsx and components/Footer.tsx are gone from this
 *    route. app/_styx/StyxShell.tsx renders StyxHeader and StyxFooter instead,
 *    so the wordmark, the nav destinations and the social links all moved.
 *  - `fixed top-0` is no longer in the markup. `.styx-header` in
 *    app/_styx/styx.css carries position:fixed;top:0, and jsdom does not apply
 *    that stylesheet, so the class name is what a test can observe.
 *  - hero.protocolActive ("Protocol Active"), footer.tagline ("The system cannot
 *    see you") and ecosystem.quantumSafeField ("Quantum-Safe Field") are not
 *    rendered any more. The first two were status theatre and a claim about
 *    being unseen; the third was a chip that claimed more than the page can
 *    stand behind. The assertions on them are replaced by assertions on the copy
 *    that took their place, not deleted.
 *
 * Nothing here was loosened to make it pass: every rewritten assertion names a
 * concrete element, href or dictionary value.
 */
describe('Homepage, the Styx Protocol landing page', () => {
  beforeEach(() => {
    render(<Home />);
  });

  describe('Navigation Bar', () => {
    it('renders the site header at the top, wrapping the nav', () => {
      // The bar is still a <header> wrapping the <nav>, and it is still fixed to
      // the top. The positioning moved from Tailwind classes into `.styx-header`
      // (app/_styx/styx.css), which also reserves the 4rem of space on `.styx`.
      const nav = screen.getByRole('navigation');
      expect(nav).toBeInTheDocument();
      const header = nav.closest('header');
      expect(header).not.toBeNull();
      expect(header!.className).toContain('styx-header');
    });

    it('displays the Styx wordmark linking home in the site header', () => {
      // Was an <img alt="Protocol 01"> pointing at /icon.png. The Styx bar sets
      // a typographic wordmark instead. Since 2026-09-30 it is Spizz's: "Styx"
      // alone, which styx.css sets in spaced mono capitals; the link still
      // names the whole protocol for assistive technology.
      const header = screen.getByRole('navigation').closest('header')!;
      const home = within(header).getByRole('link', {
        name: 'Styx Protocol, home',
      });
      expect(home).toHaveAttribute('href', '/');
      expect(home.textContent).toBe('Styx');
    });

    it('does not display the retired "PROTOCOL 01" wordmark anywhere', () => {
      // The rename is cosmetic in the code and total in the chrome: no header or
      // footer on this route carries the old wordmark.
      expect(screen.queryByText('PROTOCOL 01')).toBeNull();
    });

    it('exposes the four bar links first, then every other destination for the phone menu, in order', () => {
      // Replaces the "Features -> #features" assertion. The anchor nav is gone:
      // the shared bar links to whole routes.
      //
      // [2026-09-30] The bar is Spizz's minimal header (founder's decision):
      // Docs, SDK, Roadmap and Explorer in the wide bar; SDK left on 2026-10-16
      // with the retired v1 SDKs. The rest follow in the
      // same nav, marked data-more: the wide bar hides them (styx.css, which
      // jsdom does not apply), the phone menu lists them, and the footer
      // carries them too.
      const nav = screen.getByRole('navigation');
      const links = within(nav).getAllByRole('link');
      expect(links.map((l) => l.getAttribute('href'))).toEqual([
        '/docs',
        '/roadmap',
        '/whitepaper',
        '/updates',
        '/extension',
        '/founder',
        '/careers',
        '/waitlist',
      ]);
      expect(links.map((l) => l.textContent)).toEqual([
        'Docs',
        'Roadmap',
        en.footer.whitepaper,
        en.footer.updates,
        en.footer.extensionPaused,
        'Founder',
        'Careers',
        'Waitlist',
      ]);
      expect(links.filter((l) => !l.hasAttribute('data-more')).map((l) => l.textContent)).toEqual([
        'Docs',
        'Roadmap',
      ]);
    });

    it('has an "App" link in the bar pointing to /app', () => {
      const header = screen.getByRole('banner');
      const app = within(header).getByRole('link', { name: en.nav.app });
      expect(app).toHaveAttribute('href', '/app');
    });

    it('offers the EN / FR switch in the bar, English pressed by default', () => {
      const nav = screen.getByRole('navigation');
      const group = within(nav).getByRole('group', { name: en.nav.language });
      const english = within(group).getByRole('button', { name: 'EN' });
      const french = within(group).getByRole('button', { name: 'FR' });
      expect(english).toHaveAttribute('aria-pressed', 'true');
      expect(french).toHaveAttribute('aria-pressed', 'false');
      expect(french).toHaveAttribute('lang', 'fr');
    });

    // [2026-10-16] /sdk-demo shows the retired v1 SDKs: no link to it is left
    // in the bar, the footer or the doors.
    it('links /sdk-demo from nowhere on the page', () => {
      const hrefs = Array.from(document.querySelectorAll('a')).map((a) => a.getAttribute('href'));
      expect(hrefs).not.toContain('/sdk-demo');
    });

    it('has a "Docs" navigation link pointing to /docs', () => {
      const link = screen.getByRole('link', { name: 'Docs' });
      expect(link).toHaveAttribute('href', '/docs');
    });

    it('has a "Roadmap" navigation link pointing to /roadmap', () => {
      const links = screen.getAllByRole('link', { name: 'Roadmap' });
      const roadmapLink = links.find(l => l.getAttribute('href') === '/roadmap');
      expect(roadmapLink).toBeDefined();
    });

    it('omits the retired explorer from the header and footer', () => {
      expect(document.querySelector('a[href="/explorer"]')).toBeNull();
      expect(screen.queryByRole('link', { name: en.nav.explorer })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Live' })).toBeNull();
    });
  });

  describe('Social Links', () => {
    // The socials moved out of the nav: StyxHeader carries destinations and one
    // CTA, StyxFooter carries X and Discord as named links in its Project
    // column. There are no aria-label-only icon links left on this route.
    it('links to X from the footer', () => {
      const x = screen.getByRole('link', { name: 'X' });
      expect(x).toHaveAttribute('href', 'https://x.com/Styx_PQ');
      expect(x).toHaveAttribute('target', '_blank');
      expect(x).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('links to Discord from the footer (the invitation section left with the long page, 2026-09-12)', () => {
      const footerDiscord = screen.getByRole('link', { name: 'Discord' });
      expect(footerDiscord).toHaveAttribute(
        'href',
        'https://discord.gg/EfqnVmb2dV'
      );
      expect(footerDiscord).toHaveAttribute('target', '_blank');
      // The old CTA section's "Join Discord" button left with the long page. Its
      // dictionary key was deleted on 2026-09-23, so the guard names the text.
      expect(screen.queryByRole('link', { name: 'Join Discord' })).toBeNull();
    });

    it('exposes exactly Discord and X as outbound links, and no GitHub link', () => {
      // The code has been private since 2026-10-02 (app/_styx/StyxFooter.tsx):
      // there is no GitHub link anywhere on this page.
      const external = screen
        .getAllByRole('link')
        .map(l => l.getAttribute('href') ?? '')
        .filter(href => href.startsWith('http'));
      const hosts = [...new Set(external.map(href => new URL(href).host))].sort();
      expect(hosts).toEqual(['discord.gg', 'x.com']);
    });
  });

  describe('Page Sections', () => {
    // 2026-09-12: the landing page IS the product. One headline, the devnet
    // app, three links. The long sections (problem, features, technology,
    // logos, film, waitlist) are gone from this route. Their components and
    // their dictionary keys were deleted on 2026-09-23, so the absence checks
    // below name the old copy as literals: it must not come back on this page.
    // [2026-09-30] The headline is Spizz's, on his two lines (founder's
    // decision), and the line under it is still ours, with the two buttons
    // of his landing: Connect to /app and Read the docs.
    it('leads with the two-line headline, one line under it, and the two buttons', () => {
      const h1 = screen.getByRole('heading', { level: 1 });
      expect(h1.textContent).toBe(`${en.landing.titleLine1} ${en.landing.titleLine2}`);
      expect(en.landing.titleLine1).toBe('Private payments');
      expect(en.landing.titleLine2).toBe('on Solana');
      expect(fr.landing.titleLine1).toBe('Paiements privés');
      expect(fr.landing.titleLine2).toBe('sur Solana');
      expect(h1.querySelector('br')).not.toBeNull();
      const lede = screen.getByText(`${en.hero.desc3} ${en.hero.desc4}`);
      const aside = lede.parentElement!;
      // The app is the next section, so the hero scrolls to it instead of
      // sending anybody to /app (2026-10-02).
      const links = within(aside).getAllByRole('link');
      expect(links.map((a) => a.textContent)).toEqual([en.hero.tryStyx, en.hero.documentation]);
      expect(links[0]).toHaveAttribute('href', '#app');
      expect(links[1]).toHaveAttribute('href', '/docs');
      expect(document.getElementById('app')).not.toBeNull();
    });
    // Ported from the deleted __tests__/components/Hero.test.tsx (2026-09-23):
    // this is now the only test that pins the line under the headline word for
    // word. Since 2026-10-02 the code is private: the closing line must claim
    // neither open source nor source available.
    //
    // [2026-09-29] desc3 said "Post-quantum proofs, ... shielded pools": the
    // proofs are hash-based, but the wallets and the stealth keys are Ed25519,
    // and one pool takes deposits (claims survey of the redesign, F1 and A5).
    // It now names what the proofs are and that devnet means test SOL.
    //
    // [2026-10-20] Spizz's line of 2026-10-02 (styx-fe, src/landing/Landing.tsx), rewritten by the founder's
    // decision to pass the claims guards: no "without leaving a trail", no absolute "no one can link the two"
    // (landing-copy.test.ts, claims-lexicon.test.ts); what the pool does is said against a chain reader, and desc4
    // keeps that the deployment can spend a note it hands over (auditV1PublicClaims, closeV1FrParity).
    it('pins the line under the headline word for word, claiming neither open source nor source available', () => {
      expect(en.hero.desc3).toBe(
        'Pay on Solana from a shielded pool: your note goes in and an older one comes out, so a chain reader cannot match the two by their fingerprint. Live on devnet, test SOL only.'
      );
      expect(en.hero.desc3).not.toMatch(/post.?quantum|trail|no one can|nobody can/i);
      expect(fr.hero.desc3).not.toMatch(/sans laisser de trace|personne ne peut/i);
      expect(en.hero.desc4).toBe(
        'Keys stay on your device. A note this deployment hands you is not yours alone: it can spend it until you do. No KYC.'
      );
      expect(en.hero.desc4).not.toMatch(/open.?source/i);
      expect(en.hero.desc4).not.toMatch(/source.?available/i);
      expect(fr.hero.desc4).not.toMatch(/source disponible|open.?source/i);
      expect(screen.getByText(
        'Pay on Solana from a shielded pool: your note goes in and an older one comes out, so a chain reader cannot match the two by their fingerprint. Live on devnet, test SOL only. ' +
        'Keys stay on your device. A note this deployment hands you is not yours alone: it can spend it until you do. No KYC.'
      )).toBeInTheDocument();
    });
    it('renders the devnet app itself, with the devnet line under it', () => {
      const app = document.getElementById('app');
      expect(app).toBeTruthy();
      expect(within(app!).getByTestId('pay-app-stub')).toBeInTheDocument();
      expect(within(app!).getByText(en.pay.page.devnetTag)).toBeInTheDocument();
      expect(within(app!).getByText(en.homeSimple.devnetShort)).toBeInTheDocument();
    });
    it('offers exactly two doors out: docs, roadmap', () => {
      const links = screen.getByRole('region', { name: en.homeSimple.linksLabel });
      const anchors = within(links).getAllByRole('link');
      expect(anchors.map((a) => a.getAttribute('href'))).toEqual(['/docs', '/roadmap']);
      expect(within(links).getByText(en.homeSimple.docsLine)).toBeInTheDocument();
      expect(within(links).queryByText(en.homeSimple.sdkLine)).toBeNull();
      expect(within(links).getByText(en.homeSimple.roadmapLine)).toBeInTheDocument();
    });
    it('no longer renders the long sections', () => {
      for (const id of ['problem', 'features', 'download', 'tech']) {
        expect(document.getElementById(id)).toBeNull();
      }
      expect(screen.queryByText('WHO YOU PAY. WHAT YOU BUY. HOW MUCH.')).toBeNull();
      expect(screen.queryByText('Standard chain')).toBeNull();
      expect(screen.queryByText('Privacy Pools')).toBeNull();
      expect(screen.queryByText('Ecosystem & Technologies')).toBeNull();
    });
    // [2026-09-29] The caveat said "Not audited. Use funds you can afford to
    // lose.": devnet SOL has no value, and an internal audit did run, so the
    // honest line is "no real funds" and "not externally audited" (claims
    // survey of the redesign, E2). It is a dictionary key now, in both locales.
    it('renders the Footer, with its devnet warning and the discreet waitlist admin entrance', () => {
      expect(en.footer.caveat).toBe('Devnet only, test SOL, no real funds. Not externally audited.');
      expect(fr.footer.caveat.length).toBeGreaterThan(0);
      expect(screen.getByText(en.footer.caveat)).toBeInTheDocument();
      expect(screen.queryByText(/The system cannot see you/)).toBeNull();
      const admin = screen.getByRole('link', { name: 'Waitlist admin' });
      expect(admin).toHaveAttribute('href', '/admin/waitlist');
    });
  });

  describe('Copy comes from the dictionary', () => {
    it('says the same thing in both locales, with no retired brand and no claim the app page does not make', () => {
      for (const d of [en, fr]) {
        expect(d.pay.page.h1.length).toBeGreaterThan(0);
        expect(d.homeSimple.docsLine).not.toMatch(/protocol[\s-]?01/i);
        expect(d.homeSimple.sdkLine).not.toMatch(/protocol[\s-]?01/i);
        expect(d.homeSimple.roadmapLine).not.toMatch(/protocol[\s-]?01/i);
        for (const line of [d.homeSimple.docsLine, d.homeSimple.sdkLine, d.homeSimple.roadmapLine, d.pay.page.h1]) {
          expect(line).not.toMatch(/zero[\s-]?knowledge|untraceable|trustless|128[\s-]?bit/i);
        }
      }
    });
  });

  describe('App Button in Navigation', () => {
    it('has one "App" CTA button in the bar, opening the app', () => {
      const header = screen.getByRole('banner');
      const ctaButton = within(header).getByRole('link', { name: en.nav.app });
      expect(ctaButton).toHaveAttribute('href', '/app');
      expect(ctaButton.className).toContain('styx-btn');
    });

    // The nav no longer carries a separate "Pay" link: the CTA button above is
    // the only route into the app from this bar.
    it('has no "Pay" nav link competing with it', () => {
      expect(screen.queryByRole('link', { name: 'Pay' })).toBeNull();
    });
  });
});
