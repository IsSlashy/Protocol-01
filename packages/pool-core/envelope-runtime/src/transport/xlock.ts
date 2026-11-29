/**
 * The X lock's client side (xlock.ts, founder 2026-10-17). Browser-safe.
 *
 * A put, a cancel and a claim are sealed to the gateway and posted to the relay like a submission (transport/ohttp.ts
 * sealedCall: the same padded size, the proof of work of the route); the integrator's public X app data and a released
 * box are sealed reads of the read route, answered by the gateway itself. The relay sees an address and sealed bytes;
 * the gateway sees the lock id, K2 and, in transit, the handle (put) or the code (claim), never s, K1 or the link.
 * Nothing is ever sent in plain: without a sealed route no lock is made and none is claimed.
 */
import { ACK_BYTES } from '../relayer/submission';
import { platformCsprng, type Csprng } from '../../../src/rng';
import { fromBase64url } from '../notes';
import {
  decodeClaimAnswer, encodeLockCancel, encodeLockClaim, encodeLockDummy, encodeLockPut, integratorIdOk, lockClaimLink, newLockDraft,
  normalizeHandle, xLockOutcomeOf, XLOCK_APP_METHOD, XLOCK_BOX_BYTES, XLOCK_PATH, XLOCK_PICKUP_METHOD,
  type LockDraft, type LockedView, type XAppInfo, type XLockOutcome,
} from '../xlock';
import { routeKeyConfig, sealedCall, type OhttpRoute } from './ohttp';
import type { JsonRpcReader } from './ohttpRead';
import type { FixedForTest } from '../../../src/ohttp/index';
import type { FetchLike } from './http';

/** one sealed lock body in, the gateway's answer bytes out */
export type XLockPoster = (body: Uint8Array) => Promise<Uint8Array>;

export function sealedXLockPoster(r: OhttpRoute, fetchFn: FetchLike, fixed?: FixedForTest): XLockPoster {
  const cfg = routeKeyConfig(r);
  return (body) => sealedCall(r, cfg, fetchFn, 'POST', body, XLOCK_PATH, fixed);
}

export interface XLockClient {
  /**
   * The sender, before it pays: draws the lock (lock id, salt, K2), and the worker resolves @handle with the
   * integrator's X app and keeps K2 beside the salted hash of the id. `owner` gives the wallet's owner token of a lock
   * id (wallet/core.ts xLockOwner). 'stored' gives the draft to seal the link with once the payment is made.
   */
  lock(o: { integrator: string; handle: string; owner: (lockId: Uint8Array) => Uint8Array }): Promise<{ outcome: XLockOutcome | 'error'; draft: LockDraft | null }>;
  /** the locked link's text from the payment's claim link ("styx-claim:...") and the stored draft */
  seal(linkText: string, draft: LockDraft): string;
  /**
   * xlock2-2026-10-18: a free link payment's sealed lock POST, at the click before it pays, as a locked one's put: the
   * site sees the same count of sealed POSTs either way. Its answer says nothing and is not read; it never throws.
   */
  dummy(): Promise<void>;
  /** the sender deletes its lock: the link can no longer be claimed (the payment comes back after its expiry) */
  cancel(o: { lockId: Uint8Array; owner: Uint8Array }): Promise<XLockOutcome | 'error'>;
  /** the integrator's public X app data (client id, the one redirect URI, X's authorize page), or null */
  app(integrator: string): Promise<XAppInfo | null>;
  /**
   * The popup, after X's redirect: the code traded at the worker, K2 released sealed to `session` on a match. `view`
   * needs only what the locked link shows its holder (the integrator, the lock id, the salt).
   */
  claim(o: { view: Pick<LockedView, 'integrator' | 'lockId' | 'salt'>; session: Uint8Array; verifier: string; code: string }): Promise<{ outcome: XLockOutcome | 'error'; box: Uint8Array | null }>;
  /** the page: a released box by its pickup id (pickupIdOf), or filler of the same size, or null with no answer */
  pickup(pickupId: string): Promise<Uint8Array | null>;
}

export function xLockClient(o: { post: XLockPoster | null; read: JsonRpcReader | null; rng?: Csprng }): XLockClient {
  const rng = o.rng ?? platformCsprng;
  async function call(method: string, params: string[]): Promise<unknown> {
    if (!o.read) return null;
    let r: { status: number; body: string };
    try { r = await o.read(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })); } catch { return null; }
    if (r.status !== 200) return null;
    try { return (JSON.parse(r.body) as { result?: unknown }).result ?? null; } catch { return null; }
  }
  return {
    async lock({ integrator, handle, owner }) {
      if (!o.post || !integratorIdOk(integrator) || !normalizeHandle(handle)) return { outcome: 'error', draft: null };
      const draft = newLockDraft(integrator, rng);
      try {
        const a = await o.post(encodeLockPut({ draft, owner: owner(draft.lockId), handle }));
        if (a.length !== ACK_BYTES) return { outcome: 'refused', draft: null };
        const outcome = xLockOutcomeOf(a[0]);
        return { outcome, draft: outcome === 'stored' ? draft : null };
      } catch {
        return { outcome: 'error', draft: null };
      }
    },
    seal: (linkText, draft) => lockClaimLink(linkText, draft),
    async dummy() {
      if (!o.post) return;
      await o.post(encodeLockDummy()).catch(() => undefined);
    },
    async cancel(x) {
      if (!o.post) return 'error';
      try {
        const a = await o.post(encodeLockCancel(x));
        return a.length === ACK_BYTES ? xLockOutcomeOf(a[0]) : 'refused';
      } catch {
        return 'error';
      }
    },
    async app(integrator) {
      if (!integratorIdOk(integrator)) return null;
      const j = await call(XLOCK_APP_METHOD, [integrator]) as Partial<XAppInfo> | null;
      if (!j || typeof j.clientId !== 'string' || typeof j.redirectUri !== 'string' || typeof j.authorizeUrl !== 'string') return null;
      return { clientId: j.clientId, redirectUri: j.redirectUri, authorizeUrl: j.authorizeUrl };
    },
    async claim({ view, session, verifier, code }) {
      if (!o.post) return { outcome: 'error', box: null };
      try {
        return decodeClaimAnswer(await o.post(encodeLockClaim({ integrator: view.integrator, lockId: view.lockId, salt: view.salt, session, verifier, code })));
      } catch {
        return { outcome: 'error', box: null };
      }
    },
    async pickup(pickupId) {
      if (!/^[0-9a-f]{32}$/.test(pickupId)) return null;
      const j = await call(XLOCK_PICKUP_METHOD, [pickupId]);
      if (typeof j !== 'string' || !/^[A-Za-z0-9_-]+$/.test(j)) return null;
      const b = fromBase64url(j);
      return b.length === XLOCK_BOX_BYTES ? b : null;
    },
  };
}
