/**
 * Page headers beyond the anti-framing ones (audit 2026-12-04 W-3, plan C8).
 *
 * Read on 2026-12-07 with `curl -I` on /enveloppes, /app and /claim: styx.cash sent only
 * `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY` and HSTS. Nothing limited where a page
 * may send data or which script may run, and the full address of a page could leave in the Referer of an outgoing
 * link.
 *
 * Enforced here, on every path:
 * - Referrer-Policy: no-referrer. No outgoing request or link carries the address of the page it left.
 * - X-Content-Type-Options: nosniff. A response is never run as a script on a guessed type.
 * - Permissions-Policy: the device features no page of ours uses are off for the page and anything it frames.
 *   USB, HID and Bluetooth are NOT listed: hardware wallets reach the browser through them.
 *
 * Measured only, NOT enforced: the script, connect and worker policy, sent as Content-Security-Policy-Report-Only.
 * A report-only policy blocks nothing; the browser console lists what an enforced one would block. It is the step
 * before enforcing: Next writes inline scripts that need a per-request nonce, and the hosts the wallet talks to
 * (RPC, relay, read route, onion gateway) must be listed from a real session, not guessed. Until that is done an
 * injected script is not stopped by a header. The enforced Content-Security-Policy key stays the anti-framing rule
 * of lib/embed/integratorList.mjs alone (Next keeps one value per key and path).
 */
export const REFERRER_POLICY = "no-referrer";

export const PERMISSIONS_POLICY = [
  "accelerometer=()", "ambient-light-sensor=()", "browsing-topics=()", "camera=()", "display-capture=()",
  "geolocation=()", "gyroscope=()", "magnetometer=()", "microphone=()", "midi=()",
].join(", ");

/** the policy to measure: what the wallet pages should be allowed, before the nonce and the host list exist */
export const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");

/** the rule next.config.mjs adds to its headers(): every path, keys that no other rule sets */
export function pageHeaderRules() {
  return [
    {
      source: "/:path*",
      headers: [
        { key: "Referrer-Policy", value: REFERRER_POLICY },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Permissions-Policy", value: PERMISSIONS_POLICY },
        { key: "Content-Security-Policy-Report-Only", value: CSP_REPORT_ONLY },
      ],
    },
  ];
}
