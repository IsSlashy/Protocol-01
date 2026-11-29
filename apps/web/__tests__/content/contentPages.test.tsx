import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { render, screen, within, act } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import FounderPage from '@/app/founder/page';
import CareersPage from '@/app/careers/page';
import ExplorerPage from '@/app/explorer/ExplorerView';
import UpdatesPage from '@/app/updates/page';
import ExtensionPage from '@/app/extension/page';
import CardPage from '@/app/card/page';
import PitchDeck from '@/app/demo/pitch/page';
import WaitlistHero from '@/app/waitlist/WaitlistHero';
import WaitlistBands from '@/app/waitlist/WaitlistBands';
import WaitlistConfirmedPage from '@/app/waitlist/confirmed/page';
import WaitlistRemovedPage from '@/app/waitlist/removed/page';
import InvalidResult from '@/app/waitlist/invalid/InvalidResult';

/**
 * The content pages after the redesign of 2026-09-30 (the veil's language),
 * rendered in jsdom against the English dictionary (setup.tsx mocks useT).
 *
 * Two things are held here. The shape: each page opens on the content
 * masthead and renders exactly one h1. The copy corrected against README.md at
 * 869de581 that must not drift back: the audit status is "not externally
 * audited", the mobile app and the extension are paused, the verifier accepts
 * eight circuits, the web withdrawal is circuit 7, the older-note exchange
 * names this deployment as the one that knows the note it issued, and no page
 * uses a forbidden property word or a dash character.
 */

/** Words and marks no content page may print (house rules and the claims rules). */
const FORBIDDEN: Array<[RegExp, string]> = [
  // "unlinkable" too: scripts/check-live-claims.mjs bans it outside the few
  // sentences that deny it, and /updates tripped that sweep on 2026-09-30.
  [/untraceab|unlinkab|trustless|no one can link|nobody can link/i, 'a property the protocol does not have'],
  [/zero[-\s]?knowledge/i, '"zero-knowledge" used as a property'],
  [/\b128[-\s]?bits?\b/i, 'a soundness figure the calculator does not give'],
  [/open[-\s]?source/i, 'the code is private since 2026-10-02, not open source'],
  [/source[-\s]available|source disponible/i, 'the code is private since 2026-10-02, not source-available'],
  // The status phrasing ("Not audited.", "not audited,"), not "we have not
  // audited what this build does", which is a statement about a check.
  [/\bnot audited[.,)]|has not been audited|\bunaudited\b/i, 'an internal audit ran: say "not externally audited"'],
  [new RegExp('[\\u2013\\u2014]'), 'a dash character (house style: none)'],
];

function assertClean(text: string) {
  for (const [re, why] of FORBIDDEN) {
    const m = text.match(re);
    expect(m ? text.slice(Math.max(0, m.index! - 60), m.index! + 60) : null, why).toBeNull();
  }
}

/** The page body only, so the shared chrome cannot mask a page defect. */
function body(): string {
  return document.getElementById('styx-content')?.textContent ?? document.body.textContent ?? '';
}

describe('content pages open on the masthead, with one h1', () => {
  const pages: Array<[string, () => ReactElement]> = [
    ['founder', () => <FounderPage />],
    ['careers', () => <CareersPage />],
    ['updates', () => <UpdatesPage />],
    ['extension', () => <ExtensionPage />],
    ['waitlist', () => <WaitlistHero />],
    ['waitlist/confirmed', () => <WaitlistConfirmedPage />],
    ['waitlist/removed', () => <WaitlistRemovedPage />],
    ['waitlist/invalid', () => <InvalidResult />],
  ];
  for (const [name, page] of pages) {
    it(`/${name}`, () => {
      const { container } = render(page());
      expect(container.querySelector('.cx-mast')).not.toBeNull();
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      assertClean(container.textContent ?? '');
    });
  }
});

describe('/founder', () => {
  it('counts what is live, with its sources, and names the paused apps', () => {
    render(<FounderPage />);
    expect(screen.getByText('devnet · getMultipleAccounts · slot 505,697,136 · 2026-09-29')).toBeInTheDocument();
    expect(screen.getByText(en.founder.statsNote.apps)).toBeInTheDocument();
    expect(screen.getByText(en.founder.stats.circuits)).toBeInTheDocument();
    expect(en.founder.stats.circuits).toBe('STARK Circuits');
  });

  it('no longer lists the closed vaults as built, and marks what is paused as hollow', () => {
    render(<FounderPage />);
    expect(body()).not.toMatch(/Winternitz one-time signature vault|Hash-timelock vault$/m);
    const closed = screen.getByText(en.founder.builtItems.quantum4);
    expect(closed.getAttribute('data-mark')).toBe('hollow');
    expect(screen.getByText(en.founder.builtItems.clients3).getAttribute('data-mark')).toBe('hollow');
    expect(screen.getByText(en.founder.builtItems.privacy3).textContent).toMatch(/can spend it until you do/);
  });

  it('keeps the Spout Finance entry of the journey, and sends the waitlist link to /waitlist', () => {
    render(<FounderPage />);
    expect(screen.getByText(en.founder.timeline.spout.title)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: en.waitlist.heroCta })).toHaveAttribute('href', '/waitlist');
    expect(document.querySelector('a[href="/#download"]')).toBeNull();
  });
});

describe('/careers', () => {
  it('keeps both deep links and the JobPosting, and says the extension is paused', () => {
    const { container } = render(<CareersPage />);
    expect(container.querySelector('#bd-cofounder')).not.toBeNull();
    expect(container.querySelector('#apply')).not.toBeNull();
    const ld = container.querySelector('script[type="application/ld+json"]');
    expect(JSON.parse(ld?.textContent ?? '{}')['@type']).toBe('JobPosting');
    expect(ld?.textContent).not.toMatch(/\bfirst\b/i);
    expect(body()).toMatch(/paused: the current verifier rejects their proofs/);
    // The limits in the pitch are v2's since 2026-10-20 (founder): they were v1's older-note exchange.
    expect(body()).toMatch(/on a quiet pool, timing and amount can still give a payment away/);
    expect(body()).toMatch(/a split that holds only while their logs are never joined/);
  });
});

describe('/explorer', () => {
  const METRICS = {
    live: true,
    network: 'devnet',
    snapshotAt: Date.UTC(2026, 8, 29, 23, 11, 0),
    tvlByToken: { SOL: 12, USDC: 0, USDT: 0 },
    totalNotes: 12,
    activePools: 1,
    pools: [{ token: 'SOL', denomination: 1, noteCount: 12, tvl: 12, address: '6NUS4E5Pexample' }],
    circuits: [],
  };

  // Not vi.restoreAllMocks(): it would also strip the setup's matchMedia mock
  // from every test that runs after this block.
  const realFetch = global.fetch;
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({ json: async () => METRICS }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('counts eight circuits, says who proves on each, and shows the snapshot it read', async () => {
    await act(async () => {
      render(<ExplorerPage />);
    });
    expect(screen.getByText(en.explorer.circuits.title)).toBeInTheDocument();
    expect(en.explorer.circuits.title).toBe('Eight STARK circuits');
    for (let id = 0; id <= 7; id++) expect(screen.getByText(`C${id}`)).toBeInTheDocument();
    expect(screen.getAllByText(en.explorer.circuits.useWeb)).toHaveLength(3);
    expect(screen.getAllByText(en.explorer.circuits.usePaused)).toHaveLength(2);
    expect(body()).toContain(en.explorer.sourceLine);
    assertClean(body());
  });

  it('draws the web path in the observer test: a public payment, then a circuit-7 spend', async () => {
    await act(async () => {
      render(<ExplorerPage />);
    });
    expect(screen.getByText('C7 · spend')).toBeInTheDocument();
    expect(body()).not.toMatch(/C3 Merkle Path/);
    expect(screen.getByText(en.explorer.observer.legPay)).toBeInTheDocument();
    expect(screen.getByText(en.explorer.observer.footnote)).toBeInTheDocument();
    expect(en.explorer.observer.footnote).toMatch(/This deployment can: it handed you that note/);
  });

  it('shows one square per note, and says the count includes spent notes', async () => {
    const { container } = await act(async () => render(<ExplorerPage />));
    expect(container.querySelectorAll('.cx-explorer-cells > li')).toHaveLength(12);
    expect(en.explorer.anon.subtitle).toMatch(/includes spent notes/);
  });
});

describe('/updates', () => {
  it('keeps every week anchor, and dates the claims that changed since', () => {
    const { container } = render(<UpdatesPage />);
    for (let w = 1; w <= 9; w++) expect(container.querySelector(`#week-${w}`)).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Latest entry' })).toHaveAttribute('href', '#week-9');
    expect(body()).toMatch(/relayer nodes were retired on 2026-08-28/);
    expect(body()).toMatch(/a web withdrawal runs on circuit 7 and publishes no commitment/);
    expect(body()).not.toMatch(/that link is still open today/);
    // The v1 trust point beside it: the deployment issued the older note.
    expect(body()).toMatch(/this deployment hands you an older note, so it still knows which note is yours/);
    assertClean(body());
  });
});

describe('/extension', () => {
  it('points at the web app and the waitlist, never the dead /#download anchor', () => {
    render(<ExtensionPage />);
    expect(screen.getByRole('link', { name: en.waitlist.extensionIncompatCta })).toHaveAttribute('href', '/app');
    expect(screen.getByRole('link', { name: en.waitlist.extensionNoticeCta })).toHaveAttribute('href', '/waitlist');
    expect(document.querySelector('a[href="/#download"]')).toBeNull();
    expect(body()).toMatch(/current verifier rejects the proofs it makes/);
  });
});

describe('/waitlist', () => {
  it('puts the form panel (#join) in the masthead, and the record on ink', () => {
    const { container } = render(
      <>
        <WaitlistHero />
        <WaitlistBands />
      </>,
    );
    const join = container.querySelector('#join') as HTMLElement;
    expect(join.closest('.cx-mast')).not.toBeNull();
    expect(within(join).getByRole('button', { name: en.waitlist.submit })).toBeInTheDocument();
    expect(screen.getByText('WaitlistRecord').closest('.styx-ink')).not.toBeNull();
    expect(screen.getByText(en.waitlist.cardAuditValue)).toBeInTheDocument();
    expect(en.waitlist.cardAuditNote).toMatch(/79 confirmed findings, 1 of them critical/);
    assertClean(container.textContent ?? '');
  });

  it('names Styx Protocol on the confirmation, in both locales', () => {
    expect(en.waitlist.confirmedBody).not.toMatch(/Protocol 01/);
    expect(fr.waitlist.confirmedBody).not.toMatch(/Protocol 01/);
    render(<WaitlistConfirmedPage />);
    expect(screen.getByText(en.waitlist.confirmedBody)).toBeInTheDocument();
  });
});

describe('/card', () => {
  it('puts the card between two bands of the river, keeps the QR payload and both downloads', () => {
    const { container } = render(<CardPage />);
    expect(container.querySelector('.cx-card .cx-river')).not.toBeNull();
    expect((container.querySelector('.cx-card') as HTMLElement).dataset.waves).toBe('sides');
    expect(container.querySelector('.cx-card-column')?.closest('.cx-waves')).toBeNull();
    expect(screen.getByTestId('qr-code').getAttribute('data-value')).toMatch(/^BEGIN:VCARD/);
    expect(screen.getByRole('link', { name: 'Save contact' })).toHaveAttribute('href', '/slashy.vcf');
    expect(container.querySelector('a[href="/slashy-card.pdf"]')).not.toBeNull();
    expect(screen.getByText(/no external audit/)).toBeInTheDocument();
  });
});

describe('/demo/pitch', () => {
  it('opens on the ferryman under the veil, with the web path told as it is', () => {
    const { container } = render(<PitchDeck />);
    expect(container.querySelector('.cx-deck-title .styx-scene')).not.toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(body()).toMatch(/the note you later spend is an older one/);
    expect(body()).toMatch(/The deployment knows which note it gave you/);
    assertClean(container.textContent ?? '');
  });
});
