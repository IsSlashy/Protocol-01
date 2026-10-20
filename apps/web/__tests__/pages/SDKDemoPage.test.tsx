import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SDKDemoPage from '@/app/sdk-demo/page';

// The SDK Demo page uses its own internal P01WalletProvider, not the global one
// so we need to mock window.protocol01

describe('SDKDemoPage -- Developer SDK playground and widget showcase', () => {
  beforeEach(() => {
    // Reset window.protocol01 to not installed state
    delete (window as unknown as Record<string, unknown>).protocol01;
    render(<SDKDemoPage />);
  });

  // [2026-10-16] The v1 SDKs are retired: the page opens on that, and no tab
  // tells a visitor to install specter-sdk or p01-js.
  describe('Retired notice', () => {
    it('opens on the retired banner, before the page title', () => {
      const note = screen.getByRole('note', { name: 'Retired' });
      expect(note).toHaveTextContent('Retired on 2026-10-16: these v1 SDKs are no longer maintained.');
      const h1 = screen.getByRole('heading', { level: 1, name: 'SDK Demo' });
      expect(note.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('tells nobody to install a retired package, on any tab', async () => {
      const user = userEvent.setup();
      const install = /(pnpm add|npm i(nstall)?|yarn add)[^\n]*@protocol-01\/(specter-sdk|p01-js|privacy-sdk)/;
      for (const tab of ['Devnet', 'Privacy SDKs', 'Subscriptions', 'Widgets', 'Buttons', 'Cards']) {
        await user.click(screen.getByRole('button', { name: tab }));
        expect(document.body.textContent ?? '', tab).not.toMatch(install);
      }
    });
  });

  describe('Page Header', () => {
    // The shared header is now <StyxHeader />, whose wordmark is "Styx" plus a
    // "Protocol" suffix in two nodes, labelled "Styx Protocol, home". The old
    // single "PROTOCOL 01" text node no longer exists anywhere in the tree.
    // Still scoped to the banner, because the footer repeats the wordmark.
    // [2026-09-30] Spizz's bar sets the mark as "Styx" alone, in spaced mono
    // capitals (styx.css); the link's name still carries "Protocol".
    it('displays the Styx Protocol brand link to homepage', () => {
      const header = screen.getByRole('banner');
      const brand = within(header).getByRole('link', { name: 'Styx Protocol, home' });
      expect(brand).toHaveAttribute('href', '/');
      expect(brand.textContent).toBe('Styx');
    });

    // "SDK Demo" was also a footer link (footer.sdkDemo) until 2026-10-16, so
    // this pins the <h1>.
    it('shows "SDK Demo" page title', () => {
      expect(screen.getByRole('heading', { level: 1, name: 'SDK Demo' })).toBeInTheDocument();
    });

    // The kicker says the page is the v1 record (founder 2026-10-20; it read "Developer Preview").
    it('shows the "v1 SDKs, retired 2026-10-16" hero kicker', () => {
      expect(screen.getByText('v1 SDKs, retired 2026-10-16')).toBeInTheDocument();
    });

    // Was the "100% Serverless" badge (sdkDemo.serverless). Deleted from the
    // page on 2026-08-11, not restyled: the developer access form in the same
    // file POSTs to /api/whitelist and mirrors the request to a Discord
    // webhook, so the badge contradicted its own page. The hero now wears
    // sdkDemo.beta, and this pins that chip so a silent drop still fails.
    it('displays the "Beta" badge', () => {
      expect(screen.getByText('Beta')).toBeInTheDocument();
    });

    it('displays "On-chain verification" badge', () => {
      expect(screen.getByText('On-chain verification')).toBeInTheDocument();
    });
  });

  describe('Tab Navigation', () => {
    // "Devnet" is rendered twice: as the network badge in the hero and as the
    // tab label. Query the tab by its button role so this still fails if the
    // tab is renamed or dropped.
    it('renders the "Devnet" tab', () => {
      expect(screen.getByRole('button', { name: 'Devnet' })).toBeInTheDocument();
    });

    // Tab added after this suite was written (Privacy SDKs section).
    it('renders the "Privacy SDKs" tab', () => {
      expect(screen.getByRole('button', { name: 'Privacy SDKs' })).toBeInTheDocument();
    });

    // [2026-09-30, redesign claims survey H9] Was the "Stream SDK" tab. The
    // stream and whitelist programs were closed on devnet and deleted on
    // 2026-09-23 (docs/CLAIMS.md K133, K134), and the SDK calls its samples
    // made (P01SDK, verifyDeveloperAccess, useStreams, STREAM_PROGRAM_ID)
    // exist in no package. The tab now shows the subscription vaults of the
    // pool program, with calls that exist.
    it('renders the "Subscriptions" tab', () => {
      expect(screen.getByRole('button', { name: 'Subscriptions' })).toBeInTheDocument();
      expect(screen.queryByText('Stream SDK')).toBeNull();
    });

    it('renders the "Widgets" tab', () => {
      expect(screen.getByText('Widgets')).toBeInTheDocument();
    });

    it('renders the "Buttons" tab', () => {
      expect(screen.getByText('Buttons')).toBeInTheDocument();
    });

    it('renders the "Cards" tab', () => {
      expect(screen.getByText('Cards')).toBeInTheDocument();
    });

    it('starts with the Devnet tab active by default', () => {
      // Devnet section content should be visible
      expect(screen.getByText('Devnet Testing')).toBeInTheDocument();
    });

    it('switches to the Subscriptions tab when clicked', async () => {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Subscriptions' }));
      expect(screen.getByRole('heading', { level: 2, name: 'Subscription vaults' })).toBeInTheDocument();
      // The samples call what the packages export, and nothing deleted. The
      // p01-js steps went on 2026-10-16 with the package: a retired notice
      // stands in their place.
      const text = document.body.textContent ?? '';
      expect(text).not.toMatch(/new Protocol01\(|createSubscription\(/);
      expect(screen.getByRole('heading', { name: '2. p01-js: retired' })).toBeInTheDocument();
      expect(text).toMatch(/Retired on 2026-10-16: p01-js, the browser drop-in/);
      expect(text).toMatch(/hasActiveVaultAccessForVault/);
      expect(text).not.toMatch(/P01SDK|verifyDeveloperAccess|useStreams|STREAM_PROGRAM_ID/);
      expect(text).not.toMatch(/closed ecosystem|closed circuit/i);
    });

    // The arrow keys move between the tabs, as in a tab list.
    it('moves between tabs with the arrow keys', async () => {
      const user = userEvent.setup();
      screen.getByRole('button', { name: 'Devnet' }).focus();
      await user.keyboard('{ArrowRight}');
      expect(screen.getByRole('button', { name: 'Privacy SDKs' })).toHaveAttribute('aria-pressed', 'true');
      await user.keyboard('{End}');
      expect(screen.getByRole('button', { name: 'Cards' })).toHaveAttribute('aria-pressed', 'true');
    });
  });

  describe('Devnet Section -- Wallet Connection', () => {
    it('shows "Connect Wallet" as the first step', () => {
      expect(screen.getByText('1. Connect Wallet')).toBeInTheDocument();
    });

    // [2026-09-30, claims survey H5] The extension is paused, and its
    // released build makes proofs the current verifier rejects (README); the
    // page no longer tells a visitor to install it, and points at /app.
    it('says the Styx extension is paused when it is not installed', () => {
      expect(screen.getByText('Styx wallet extension not detected: it is paused')).toBeInTheDocument();
    });

    it('points a visitor without the extension at the web app', () => {
      expect(screen.getByText(/The same flows run in the web app at \/app/)).toBeInTheDocument();
      expect(screen.queryAllByText(/Make sure the extension is installed and enabled/)).toHaveLength(0);
    });
  });

  describe('Tab Switching', () => {
    it('shows Widgets section content when Widgets tab is clicked', async () => {
      const user = userEvent.setup();
      await user.click(screen.getByText('Widgets'));
      expect(screen.getByText(/Subscription Widget/)).toBeInTheDocument();
    });

    it('shows Buttons section content when Buttons tab is clicked', async () => {
      const user = userEvent.setup();
      await user.click(screen.getByText('Buttons'));
      expect(screen.getByText(/Wallet Button/)).toBeInTheDocument();
    });

    it('shows Cards section content when Cards tab is clicked', async () => {
      const user = userEvent.setup();
      await user.click(screen.getByText('Cards'));
      expect(screen.getByText(/Subscription Card/)).toBeInTheDocument();
    });
  });
});
