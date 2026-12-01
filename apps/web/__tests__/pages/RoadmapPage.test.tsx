import { describe, it, expect, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import RoadmapPage from '@/app/roadmap/page';

/**
 * The roadmap page was rebuilt as a dashboard: the three phases are now TABS
 * (the stat tiles double as the tab bar) and only the ACTIVE phase renders its
 * items. "Next" is the tab selected on mount, so shipped/future copy is only in
 * the DOM after the corresponding tile is clicked.
 *
 * Shipped items are additionally grouped into collapsible categories; only
 * "Privacy Core" is expanded on mount (see `openCats` in app/roadmap/page.tsx).
 */
const showPhase = (tab: RegExp) => {
  fireEvent.click(screen.getByRole('button', { name: tab }));
};

const COLLAPSED_SHIPPED_CATEGORIES = [
  /^Pools & Notes/,
  /^Payments/,
  /^Infrastructure/,
  /^Apps & SDK/,
  /^Ecosystem/,
];

const expandAllShippedCategories = () => {
  COLLAPSED_SHIPPED_CATEGORIES.forEach((name) => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

describe('RoadmapPage -- Styx Protocol development roadmap', () => {
  beforeEach(() => {
    render(<RoadmapPage />);
  });

  describe('Page Header', () => {
    // The page-local header (P01 badge + "ROADMAP" + Back) was replaced by the
    // shared <SiteHeader/> in 97339ea6, which showed an icon + the "PROTOCOL 01"
    // wordmark. The Styx rebrand replaced that header with app/_styx/StyxHeader:
    // no logo image at all, and the wordmark is set in type as "Styx" +
    // "Protocol". The identity this asserts is the only thing that changed; the
    // requirement is unchanged, the header still names the site.
    // [2026-09-30] Spizz's bar: the wordmark is "Styx" alone, set in spaced
    // mono capitals by styx.css, and its link names the whole protocol.
    it('displays the Styx Protocol wordmark', () => {
      const header = within(screen.getByRole('banner'));
      expect(header.getByText('Styx')).toBeInTheDocument();
      expect(header.getByRole('link', { name: 'Styx Protocol, home' })).toBeInTheDocument();
    });

    it('has a "Roadmap" nav link pointing at this page', () => {
      const header = within(screen.getByRole('banner'));
      expect(header.getByText('Roadmap').closest('a')).toHaveAttribute('href', '/roadmap');
    });

    it('links back to the homepage from the wordmark', () => {
      const header = within(screen.getByRole('banner'));
      expect(header.getByText('Styx').closest('a')).toHaveAttribute('href', '/');
    });

    it('has a "Docs" link in the header', () => {
      const header = within(screen.getByRole('banner'));
      expect(header.getByText('Docs').closest('a')).toHaveAttribute('href', '/docs');
    });

    // Was a deliberately red regression test: before 97339ea6 the page rendered
    // `<h1>{t('roadmap.title')}</h1>` ("ROADMAP"), and folding the per-page
    // header into the shared SiteHeader dropped the h1 entirely, leaving the
    // document to start at <h2>. The Styx port fixed that, so this passes now.
    // It still does not assert the old copy back, only that the page exposes one
    // top-level heading for screen readers and search engines.
    it('exposes exactly one top-level heading (h1)', () => {
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    });
  });

  describe('Hero Section', () => {
    // Still `roadmap.heroSubtitle`, which used to read "> PROTOCOL 01 //
    // DEVELOPMENT ROADMAP". The retired identity and its terminal chevron do not
    // survive the rebrand, so the key itself was rewritten in both locales; the
    // page renders it through stripChevron as before. An intermediate pass had
    // hardcoded "Styx Protocol" in this slot and pinned the hardcode here, which
    // deleted the French half of the overline, so the assertion is back on the
    // translated key.
    it('displays the protocol identifier string', () => {
      expect(screen.getByText('STYX PROTOCOL // DEVELOPMENT ROADMAP')).toBeInTheDocument();
    });

    it('shows "Building Private Finance" as the main heading', () => {
      // "Private Finance" is its own span since 2026-10-19 (the title's blue gleam), so ask for the heading's name.
      expect(screen.getByRole('heading', { level: 1, name: 'Building Private Finance' })).toBeInTheDocument();
    });

    // [2026-09-30, redesign docs lane] Was "Our path from stealth addresses and
    // ZK proofs to fully on-chain privacy with no backend required." The
    // default web shield goes through this deployment, which issues the note
    // (docs/CLAIMS.md K10, K14), so "no backend required" promised more than
    // v1 does. The line now says what the page lists.
    it('says what the page lists: live, paused or retired, and next', () => {
      expect(
        screen.getByText(
          'What runs on devnet today, what was built and then paused or retired, and what is being built next.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryAllByText(/no backend required/)).toHaveLength(0);
    });

    // The audit that exists is v1's (founder 2026-10-20: the line said "the only review so far" with no version).
    it("carries the devnet admission, with the audit that exists, named as v1's", () => {
      expect(screen.getByText(/^Devnet only, test SOL, no real funds\. Not externally audited\. v1’s internal, AI-assisted audit reported 79 confirmed findings/)).toBeInTheDocument();
    });
  });

  describe('Shipped Phase -- built, on devnet', () => {
    beforeEach(() => {
      showPhase(/SHIPPED/);
    });

    it('shows the "SHIPPED" status badge', () => {
      expect(screen.getByText('SHIPPED')).toBeInTheDocument();
    });

    it('shows the "Current" phase title', () => {
      expect(screen.getByText('Current')).toBeInTheDocument();
    });

    // `roadmap.currentSub` reads "Live in production". Nothing is deployed to
    // mainnet, so the page must not say it, and this is not a copy tweak the
    // test may reassert. The shipped chapter now carries
    // `roadmap.builtFromScratch`, an existing key in both locales. The
    // assertion still holds the page to printing a subtitle for this phase, it
    // just holds it to the true one.
    it('shows the shipped-phase subtitle', () => {
      expect(screen.getByText('Built from scratch for privacy')).toBeInTheDocument();
    });

    it('groups shipped work under the six category headers', () => {
      ['Privacy Core', 'Pools & Notes', 'Payments', 'Infrastructure', 'Apps & SDK', 'Ecosystem'].forEach(
        (category) => {
          expect(screen.getByText(category)).toBeInTheDocument();
        },
      );
    });

    it('lists Stealth Addresses (ECDH) as shipped', () => {
      // Privacy Core is the one category expanded on mount.
      expect(screen.getByText('Stealth Addresses (ECDH)')).toBeInTheDocument();
    });

    // [2026-09-30] Was "ZK Shielded Pool (STARK)": the proofs are not claimed
    // zero-knowledge anywhere on this site (docs, Security Model), so a title
    // may not give the pool that property either.
    it('lists the Shielded Pool (STARK) as shipped', () => {
      expect(screen.getByText('Shielded Pool (STARK)')).toBeInTheDocument();
      expect(screen.queryByText('ZK Shielded Pool (STARK)')).toBeNull();
    });

    // [2026-09-30, redesign claims survey G1] The relayer is deployed and no
    // node operates it; the quantum vault that shipped beside it was closed
    // on devnet on 2026-09-13. The title says both halves of that.
    it('lists the On-Chain Relayer as shipped, deployed and not operated', () => {
      expandAllShippedCategories();
      expect(screen.getByText('On-Chain Relayer (deployed, not operated)')).toBeInTheDocument();
      expect(screen.queryByText('On-Chain Relayer + Quantum Vault')).toBeNull();
    });

    // [G2] Shipped once, removed on 2026-09-23 with its programs.
    it('lists Payment Streams as shipped and removed', () => {
      expandAllShippedCategories();
      expect(screen.getByText('Payment Streams (removed 2026-09-23)')).toBeInTheDocument();
    });

    it('lists Jupiter Swap Integration as shipped', () => {
      expandAllShippedCategories();
      expect(screen.getByText('Jupiter Swap Integration')).toBeInTheDocument();
    });

    // [G22] The fiat on-ramp named a partner and a regulated service with no
    // source behind it in the repository; it left the list until one exists.
    it('does not list a fiat on-ramp', () => {
      expandAllShippedCategories();
      expect(screen.queryByText('Fiat On-Ramp (Cards + MoonPay)')).toBeNull();
      expect(document.body.textContent ?? '').not.toMatch(/MoonPay/);
    });

    // [G28] Paused and retired work is marked, and not counted as in use.
    it('marks paused and retired work on the shipped list', () => {
      expandAllShippedCategories();
      expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Retired').length).toBeGreaterThan(0);
      // No progress percentage: the old ring printed one, over a denominator
      // that counted removed work as shipped.
      expect(screen.queryByText(/^\d+%$/)).toBeNull();
    });

    it('lists Mobile App + Browser Extension as shipped', () => {
      expandAllShippedCategories();
      expect(screen.getByText('Mobile App + Browser Extension')).toBeInTheDocument();
    });

    it('lists On-Chain Smart Contracts as shipped', () => {
      expandAllShippedCategories();
      expect(screen.getByText('On-Chain Smart Contracts')).toBeInTheDocument();
    });

    // [G5] Permissionless, and said with its limit: the default web shield
    // goes through this deployment, which issues the note.
    it('describes the on-chain programs as permissionless, and never as trustless', () => {
      expandAllShippedCategories();
      const line = screen.getByText(/Permissionless on the core path/);
      expect(line.textContent).toMatch(/goes through this deployment, which issues the note/);
      expect(document.body.textContent ?? '').not.toMatch(/trustless/i);
    });

    // Was "Advanced Privacy (Decoy Transactions + Noise)". Decoy transactions
    // are not shipped: they are `roadmap.items.coverTraffic` in the PLANNED
    // phase, so the shipped title advertised the one part of itself that does
    // not exist, and it did so while the page suppressed the body sentence for
    // the same reason. The title was rewritten in both locales to the two
    // mechanisms that do ship. Same item, same phase, true name.
    it('lists the amount and timing noise item as shipped', () => {
      expect(screen.getByText('Amount and Timing Noise')).toBeInTheDocument();
    });
  });

  describe('In Progress Phase -- Actively building', () => {
    // "Next" is the tab selected on mount, so no click is needed here.
    it('shows the "IN PROGRESS" status badge', () => {
      expect(screen.getByText('IN PROGRESS')).toBeInTheDocument();
    });

    it('shows the "Next" phase title', () => {
      expect(screen.getByText('Next')).toBeInTheDocument();
    });

    it('shows "Actively building" subtitle', () => {
      expect(screen.getByText('Actively building')).toBeInTheDocument();
    });

    // [2026-09-30, claims survey G26] v2 is the current work (README,
    // Security status), so it leads the phase; the network mapping item stays
    // in the phase. The "Current focus" line that repeated it above the phase
    // was removed on 2026-10-19 (spizz/landing-tweaks).
    it('lists Styx v2 in progress, with no separate current-focus line', () => {
      expect(screen.queryByText('Current focus')).toBeNull();
      expect(screen.getByText('Styx v2')).toBeInTheDocument();
      expect(screen.getByText('Internal Network Mapping')).toBeInTheDocument();
    });

    it('lists External Security Audit as in progress', () => {
      expect(screen.getByText('External Security Audit')).toBeInTheDocument();
    });

    // [G23] The line named three audit firms with no engagement recorded
    // anywhere; naming them implied one. It now says who the review needs and
    // what it starts from (docs/CLAIMS.md K24, K18). Since 2026-11-30 it no longer ties the review to a mainnet
    // deployment, which is not the plan of record (D20, 2026-11-04); it says only that it is not done and has no date.
    it('describes the external review without naming firms that are not engaged', () => {
      expect(
        screen.getByText(
          'An external review by independent cryptographers and Solana auditors, starting from the internal AI-assisted audit (79 confirmed findings, 1 critical). Not done yet, and no date is set.',
        ),
      ).toBeInTheDocument();
      expect(document.body.textContent ?? '').not.toMatch(/before any mainnet deployment/);
      expect(document.body.textContent ?? '').not.toMatch(/OtterSec|Neodyme|Trail of Bits/);
    });

    // [G24] v1 never goes to mainnet (README, docs/CLAIMS.md K4).
    it('says v1 never goes to mainnet', () => {
      expect(screen.getByText(/v1 never goes to mainnet/)).toBeInTheDocument();
    });

    it('lists Mainnet Launch as in progress', () => {
      expect(screen.getByText('Mainnet Launch')).toBeInTheDocument();
    });
  });

  describe('Future Phase -- On the horizon', () => {
    beforeEach(() => {
      showPhase(/PLANNED/);
    });

    it('shows the "PLANNED" status badge', () => {
      expect(screen.getByText('PLANNED')).toBeInTheDocument();
    });

    it('shows the "Future" phase title', () => {
      expect(screen.getByText('Future')).toBeInTheDocument();
    });

    it('shows "On the horizon" subtitle', () => {
      expect(screen.getByText('On the horizon')).toBeInTheDocument();
    });

    it('lists Cover Traffic (Self-Loop Dummies) as a future feature', () => {
      expect(screen.getByText('Cover Traffic (Self-Loop Dummies)')).toBeInTheDocument();
    });

    it('lists Desktop App as a future feature', () => {
      expect(screen.getByText('Desktop App')).toBeInTheDocument();
    });

    it('lists CLI Tool as a future feature', () => {
      expect(screen.getByText('CLI Tool')).toBeInTheDocument();
    });
  });

  describe('CTA Section', () => {
    // The translated string is still `roadmap.buildWithUs`; the page strips the
    // leading "> " because the terminal chevron was Protocol 01 chrome. Same
    // words, same key, both locales, minus two retired characters.
    it('displays "BUILD WITH US" call-to-action', () => {
      expect(screen.getByText('BUILD WITH US')).toBeInTheDocument();
    });

    it('displays "Shape the Future of Privacy" heading', () => {
      expect(screen.getByText('Shape the Future of Privacy')).toBeInTheDocument();
    });

    it('invites people to test and follow progress', () => {
      // Was "P-01 is open source ..." -- retracted; the source repo is not public
      // and the CTA link now points at the releases-only mirror.
      expect(
        screen.getByText('Join the community. Test, suggest features, or follow our progress.'),
      ).toBeInTheDocument();
    });

    // The GitHub CTA pointed at IsSlashy/Protocol-01-releases. The code has been
    // private since 2026-10-02, so the button is gone and no link on the page may
    // point at one of the project's repositories.
    it('has no GitHub CTA and no link to the private repositories', () => {
      expect(screen.queryByRole('link', { name: 'GitHub' })).toBeNull();
      const hrefs = screen.getAllByRole('link').map((l) => l.getAttribute('href') ?? '');
      expect(hrefs.filter((h) => /github\.com\/IsSlashy/i.test(h))).toEqual([]);
    });

    it('has a Discord CTA button', () => {
      const links = screen.getAllByRole('link', { name: 'Discord' });
      const discordLink = links.find((l) => l.getAttribute('href') === 'https://discord.gg/EfqnVmb2dV');
      expect(discordLink).toBeDefined();
    });
  });
});
