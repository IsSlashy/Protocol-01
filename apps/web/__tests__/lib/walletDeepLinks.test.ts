import { describe, expect, it } from 'vitest';
import { isMobileBrowser, walletBrowseLinks } from '@/lib/pay/walletDeepLinks';

/**
 * Phantom and Solflare on a phone browser (founder 2026-10-20): the page opens inside the wallet app's browser
 * through the wallets' documented browse links, and only the page's origin and path ever go into the link.
 */
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

describe('isMobileBrowser', () => {
  it('is true on iPhone, Android and an iPad that announces a Mac but has a touch screen', () => {
    expect(isMobileBrowser(IPHONE)).toBe(true);
    expect(isMobileBrowser(ANDROID)).toBe(true);
    expect(isMobileBrowser(IPAD_AS_MAC, 5)).toBe(true);
  });

  it('is false on a desktop, a Mac with no touch screen included', () => {
    expect(isMobileBrowser(WINDOWS)).toBe(false);
    expect(isMobileBrowser(IPAD_AS_MAC, 0)).toBe(false);
  });
});

describe('walletBrowseLinks', () => {
  it('builds the two documented browse links from the origin and the path', () => {
    expect(walletBrowseLinks('https://styx.cash', '/app')).toEqual([
      { name: 'Phantom', href: 'https://phantom.app/ul/browse/https%3A%2F%2Fstyx.cash%2Fapp?ref=https%3A%2F%2Fstyx.cash' },
      { name: 'Solflare', href: 'https://solflare.com/ul/v1/browse/https%3A%2F%2Fstyx.cash%2Fapp?ref=https%3A%2F%2Fstyx.cash' },
    ]);
  });

  it('carries no fragment and no query: the page is encoded once, and the only "?" is the ref', () => {
    for (const { href } of walletBrowseLinks('https://styx.cash', '/claim')) {
      expect(href).not.toMatch(/#|%23/);
      expect(href.split('?')).toHaveLength(2);
      expect(decodeURIComponent(href.split('/browse/')[1].split('?')[0])).toBe('https://styx.cash/claim');
    }
  });
});
