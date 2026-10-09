/**
 * FROZEN LITERAL: the founder's mailbox on protocol-01.dev, the domain on the business registration (founder
 * 2026-10-09). public/.well-known/security.txt carries the same address, and __tests__/pages/SecurityPage.test.tsx
 * fails if the two drift apart. Kept out of page.tsx because a Next.js page may only export its component and its
 * route config.
 */
export const SECURITY_CONTACT = "amirramy.chatbi@protocol-01.dev";
