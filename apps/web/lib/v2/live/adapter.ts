/**
 * The client core (createStyxWallet of @protocol-01/pool-core) as the classic screens call it (lib/pay-v2/core.ts
 * StyxWalletView and WalletSetupView). What this layer adds, and nothing else:
 * - create or unlock at the first send, with the backup medium chosen in the dialog (M19: the vault is written to it
 *   before anything irreversible; without it every irreversible step is refused by the core);
 * - a held v1 note pays through migrate_v1 into v2 first, on the click, never before it: prepare() does not prove a
 *   plan that needs a move, send() moves the notes, then waits for the moved notes to mature and sends through the
 *   same guarded schedule as a scheduled send (lib/pay-v2/scheduled.ts);
 * - the static Styx address made once and kept (its blind is backed up by the core before the text exists);
 * - the take-back of unclaimed link payments (core claimRefunds / refundClaim);
 * - the sync with the pool in the background once the balance is open (hotfix 2026-10-07): create and unlock no
 *   longer wait for the first sync of every window, the screens read its progress, a failure is said with a retry,
 *   and a run that makes no progress for STALL_MS ends as failed instead of spinning (pool-core easy.ts syncRunner);
 * - plug and play (founder 2026-10-07 point 78): with `plug`, the private balance pool-core opened by itself
 *   (openPrivateBalance: recoverable mode, no setup step, its own background sync); this layer only adds the screens'
 *   extras around it.
 */
import { linkIdHex, SHORT_LINK_TTL_SECONDS, type KeyValueStore, type PoolParams, type ShortLinkClient, type StyxWallet, type XLockClient } from "@protocol-01/pool-core";
import { syncRunner, type PrivateBalance, type SyncMeter } from "@protocol-01/pool-core/easy";
import type {
  BalanceView, ClaimRefundView, DepositSigner, LockDraftView, PaymentPlan, Payee, PoolParamsView, PreparedPayment,
  SendResult, ShortLinkKindView, StyxWalletView, WalletSetupView, XLockOutcomeView,
} from "@/lib/pay-v2/core";
import { scheduleSend } from "@/lib/pay-v2/scheduled";
import type { ChosenMedium, MediumTarget } from "./backupMedia";
import type { RawStore } from "./idbStore";

export { meteredMirror, timedFetch, STALL_MS, MIRROR_TIMEOUT_MS, type SyncMeter } from "@protocol-01/pool-core/easy";

export const ADDRESS_KEY = "v2:static-address";
/**
 * founder 2026-10-16: this wallet's short address link as put from this device: { id, until (unix seconds), gen (the
 * store generation that acknowledged the put), counter (verify3 F16: which link of the address, 0 the first), stale (it
 * may be gone: the screens give the full link, and only a user action mints the next one) }. A record of before F16 is
 * a string `${id}:${until}:${gen}`, read as counter 0, not stale.
 */
export const SHORT_ADDRESS_KEY = "v2:short-address-until";
/** the short address link is put again when less than this is left of its lifetime, on a user action only */
const SHORT_RENEW_SECONDS = 30 * 86_400;
/**
 * verify3 F8, F10 and F16: the address link's id is public (anyone computes it from the link). The wallet never reads
 * it back, never puts it on its own (only when the user opens or copies their receive address), and never next to a
 * delete of a request's or a claim's link: an address put is not made on a page that ATTEMPTED a delete nor within
 * SHORT_QUIET_SECONDS of a delete attempt on any page of this browser (SHORT_QUIET_KEY; the screen then gives the full
 * link), and the deletes wait the same way after an address put attempt. 30 minutes: six times the longest delay of a
 * delete run (1 to 5 minutes after open).
 */
export const SHORT_QUIET_SECONDS = 30 * 60;
/** the last delete attempt and the last address put attempt (unix seconds), `${deleteAt}:${addressAt}` */
export const SHORT_QUIET_KEY = "v2:short-links-quiet";
/**
 * The ids (hex, nothing else) of the request and claim short links this device made and has not deleted yet: once the
 * request is paid or the link payment claimed or taken back, cleanShortLinks deletes them with the owner token.
 */
export const SHORT_MADE_KEY = "v2:short-links-made";
export const SCHEDULE_KEY = "v2:scheduled-send";
const MS_KEY = "wallet:ms";
/** WP10d point 55: the wallet-guard decisions, in this browser's own store only (never sent anywhere) */
export const FLOW_RECORD_KEY = "v2:flow-record";
const FLOW_RECORD_MAX = 500;

/**
 * hardening 2026-10-19 (vaultids, plan review B1): the records above name the user's activity (the Styx address, a
 * scheduled send's recipient and amount, the guard decisions, the short links' ids and times). With a plug-and-play
 * balance they are kept in its sealed records (pool-core PrivateBalance.records: under the local key, like the master
 * secret), so a dump of the browser's storage without the wallet names nothing. 152598c2 kept them in clear under the
 * names above: moved at open, each written sealed before its clear row goes, and read from its clear row while it
 * could not be written. privacy-2026-11 fix 4: a balance made the earlier way is sealed at open under the local key of
 * the wallet that opens it (pool-core sealClearBalance), and its records move the same way (`records`).
 */
const RECORD_KEYS = [ADDRESS_KEY, SHORT_ADDRESS_KEY, SHORT_QUIET_KEY, SHORT_MADE_KEY, SCHEDULE_KEY, FLOW_RECORD_KEY] as const;
type RecordKey = (typeof RECORD_KEYS)[number];

function screenRecords(store: RawStore, sealed: KeyValueStore | null) {
  const name = (k: RecordKey) => k.slice("v2:".length);
  const read = async (k: RecordKey): Promise<unknown> => {
    const b = await sealed!.get(name(k));
    return b ? JSON.parse(new TextDecoder().decode(b)) : undefined;
  };
  const seal = (k: RecordKey, v: unknown) => sealed!.put(name(k), new TextEncoder().encode(JSON.stringify(v)));
  return {
    async get(k: RecordKey): Promise<unknown> {
      if (!sealed) return store.getAny(k);
      const v = await read(k);
      return v === undefined ? store.getAny(k) : v;
    },
    put: (k: RecordKey, v: unknown): Promise<void> => (sealed ? seal(k, v) : store.putAny(k, v)),
    // a clear row a failed move left would otherwise be read in its place
    async delete(k: RecordKey): Promise<void> {
      if (sealed) await sealed.delete(name(k));
      await store.delete(k);
    },
    /**
     * The move of 152598c2's clear rows. A crash between the two writes, or a tab still on that version writing again:
     * the made ids are joined, the quiet times are the latest of the two, and the sealed copy stands for the rest.
     */
    async move(): Promise<void> {
      if (!sealed) return;
      for (const k of RECORD_KEYS) {
        try {
          const old = await store.getAny(k);
          if (old === undefined) continue;
          const held = await read(k);
          if (held === undefined) await seal(k, old);
          else if (k === SHORT_MADE_KEY) await seal(k, [...new Set([...(held as string[]), ...(old as string[])])]);
          else if (k === SHORT_QUIET_KEY) {
            const [a, b] = [held, old].map((x) => String(x).split(":").map((n) => Number(n) || 0));
            await seal(k, `${Math.max(a[0], b[0])}:${Math.max(a[1] ?? 0, b[1] ?? 0)}`);
          }
          await store.delete(k);
        } catch {
          // the clear row stays, read in its place until the next open moves it
        }
      }
    },
  };
}
/** the events of the plug-and-play balance itself (the core's own events reach the screens directly) */
const PLUG_EVENTS = new Set(["syncState", "syncProgress", "backupState", "walletReady"]);

/** One wallet-guard decision as the local flow record keeps it (the core's guardDecision event). */
export interface GuardDecisionRecord {
  kind: "guardDecision";
  planId: string;
  phase: "plan" | "send" | "recheck";
  payment: string;
  verdict: string;
  crowd: number;
  threshold: number;
  waitSeconds: number | null;
  reasons: { code: string; blocking: boolean; crowd?: number; detail: string }[];
  at: number;
}

/**
 * The payment of a v1 note once its move into the private balance was asked: it leaves by itself when the moved note
 * is ready (the scheduled send with nothing to deposit), and the promise settles on sent, failed or cancelled.
 *
 * Repair 2026-11-19 (correctness review M1): the moved note is held like a deposit (pool-core ownHold), for up to 40
 * other wallets and 7 days. This send does not wait that out behind a spinner with no way on: at the first look that
 * finds the hold it stops and fails with the code "hold-money" (the screens' "this payment is held"). The note is in
 * the private balance by then, and the Send screen plans the payment as any held one, with both of its buttons.
 */
export function sendMoved(wallet: StyxWalletView, to: Payee, amountLamports: bigint, onEnd: () => void): Promise<SendResult> {
  return new Promise<SendResult>((ok, fail) => {
    let held = false;
    let run: ReturnType<typeof scheduleSend> | null = null;
    run = scheduleSend({
      wallet, signer: NO_DEPOSIT, to, amountLamports, pieces: [],
      onState: (s) => {
        if (s.phase === "sent") ok({ planId: "moved", attempts: 1, slot: s.slot, claimLink: s.claimLink });
        if (s.phase === "failed") fail(s.error);
        if (s.phase === "waiting" && s.reason === "hold") {
          held = true;
          run?.cancel();
        }
        if (s.phase === "cancelled") fail(Object.assign(new Error(held ? "held" : "cancelled"), { code: held ? "hold-money" : "cancelled" }));
      },
    });
    // (the first look runs inside scheduleSend, before `run` is set)
    if (held) run.cancel();
    void run.done.finally(onEnd);
  });
}

/**
 * Part 5 (review of part 4, the D54 note): what the flow record keeps of a decision. While the hold on money just
 * added holds a payment (not forced), the guard's other reasons still carry counts ("N other wallet groups ... entered
 * since your last deposit") and the verdict a crowd. Written at each change with its time, they were a series of
 * counts and times of the very kind D54 keeps off the default screen, in a record that is sealed but lasts. Such a
 * decision is kept with the hold's own reasons and no figure: no crowd, no wait, no count. Every decision after it
 * that says the same is then the same entry (sameDecision), so one held payment is one entry, whatever the pool does.
 * A decision the hold does not hold (a send, a forced send, the exit guard alone) is kept whole, as before.
 */
const HOLD_REASONS = new Set(["fresh-money", "after-request"]);
export function recordOf(e: GuardDecisionRecord): GuardDecisionRecord {
  const held = e.verdict === "hold" && e.reasons.some((r) => HOLD_REASONS.has(r.code) && r.blocking);
  if (!held) return { ...e };
  return { ...e, crowd: 0, waitSeconds: null, reasons: e.reasons.filter((r) => HOLD_REASONS.has(r.code)).map((r) => ({ code: r.code, blocking: r.blocking, detail: r.detail })) };
}

/** a plan-phase decision that says what the entry before it said (its plan id and its time aside) */
export function sameDecision(last: GuardDecisionRecord | undefined, next: GuardDecisionRecord): boolean {
  if (!last || next.phase !== "plan" || last.phase !== "plan") return false;
  const strip = (d: GuardDecisionRecord) => JSON.stringify({ ...d, planId: "", at: 0 });
  return strip(last) === strip(next);
}

export interface SavedSchedule {
  to: Payee;
  amountLamports: string;
  /**
   * D50: the plain warnings the user accepted for this payout before leaving it to wait (a withdrawal to their own
   * wallet waits under the hold like any payment). Two flags, kept with the send in the sealed vault; absent on a
   * send saved before, which then asks again by failing at its warning.
   */
  confirm?: { self?: boolean; exact?: boolean };
}

export interface LiveWallet {
  view(): StyxWalletView & LiveExtras;
  setup: WalletSetupView;
  /** true once created or unlocked with a backup medium in place */
  ready(): boolean;
  /** pull the completed windows from the mirror (the core verifies them); events wake the screens */
  sync(): Promise<void>;
  /**
   * Founder 2026-10-16: deletes the short links of the requests and link payments this wallet is done with (one sealed
   * delete each, the owner token), those this device made; returns how many the worker no longer holds. PayV2Live runs
   * it once per open, minutes after it, never at the moment a payment lands.
   */
  cleanShortLinks(): Promise<number>;
  /**
   * verify3 F16: the worker's store generation `g` (carried by the sealed reads every page makes) as a local hint only.
   * When it differs from the one that acknowledged this device's address put, the short address link may be gone: it
   * is marked stale, here, sending nothing; the screens give the full link from then on, and the user's next open or
   * copy of their receive address mints a new one. True when it was just marked (the screens are drawn again). A record
   * from before generations were known adopts `g`.
   */
  generationHint(g: string): Promise<boolean>;
}

export interface LiveExtras {
  /** a scheduled send survives a reload (founder point 22): saved at its start, cleared when it ends */
  scheduleStore: { load(): Promise<SavedSchedule | null>; save(s: SavedSchedule): Promise<void>; clear(): Promise<void> };
  /** WP10d point 55: the guard decisions kept in this browser (the local flow record), oldest first */
  flowRecord(): Promise<GuardDecisionRecord[]>;
  /** option d (wallet-2026-11-04): finishes a one-time deposit whose funding was stopped part way (pool-core) */
  resumeOneTime(id: string, keys: Parameters<StyxWallet["resumeOneTime"]>[1]): Promise<string>;
}

export async function liveWallet(o: {
  core: StyxWallet;
  /** the pool parameters read from the chain before any unlock (the screens' limits) */
  chainParams: PoolParams | null;
  medium: ChosenMedium;
  store: RawStore;
  /** the counted mirror the core reads (meteredMirror): the sync's progress; absent, done follows the replica only */
  meter?: SyncMeter;
  stallMs?: number;
  /** the waits before a failed sync runs again by itself (pool-core SYNC_RETRY_MS by default) */
  retryMs?: readonly number[];
  /** plug and play: the private balance pool-core opened (its core is `core`); no setup step, its own sync */
  plug?: PrivateBalance;
  /** privacy-2026-11 fix 4: a balance made the earlier way, sealed at open: its records under the same local key */
  records?: KeyValueStore;
  /** point 86: where the chain reads and deposits go now (lib/net/readRoute.ts kind()); absent under Tor */
  reads?: () => "ohttp" | "site";
  /** founder 2026-10-16: the short links' sealed client (pool-core shortLinkClient); absent, no short link is made */
  links?: ShortLinkClient;
  /** F10: the worker's store generation as this page last saw it (lib/net/readRoute.ts linksGeneration) */
  generation?: () => string | null;
  /**
   * xlock2-2026-10-18: the X lock's sealed client (pool-core xLockClient, the short links' route and proof of work):
   * a lock put before a locked link payment, the dummy POST of a free one, a cancel; absent, nothing is locked
   */
  xlock?: XLockClient;
  now?: () => number;
}): Promise<LiveWallet> {
  const { core, medium, store, plug } = o;
  let open = !!plug;
  let hasMs = !!(await store.get(MS_KEY));
  let chosen = !!(await store.getAny("v2:backup-target"));
  const recs = screenRecords(store, plug?.records ?? o.records ?? null);
  await recs.move();
  let address: string | null = ((await recs.get(ADDRESS_KEY)) as string | undefined) ?? null;
  const local = new Set<(e: { kind: string }) => void>();
  const ping = (kind: string) => {
    for (const l of local) l({ kind });
  };
  const moving = new WeakSet<PreparedPayment>();

  // WP10d point 55: every guard decision goes to the local flow record, one write after the other; nothing leaves
  let recordChain: Promise<void> = Promise.resolve();
  const readRecord = async () => ((await recs.get(FLOW_RECORD_KEY)) as GuardDecisionRecord[] | undefined) ?? [];
  core.on((e) => {
    if (e.kind !== "guardDecision") return;
    const entry = recordOf(e as unknown as GuardDecisionRecord);
    recordChain = recordChain
      .then(async () => {
        const had = await readRecord();
        // Repair 2026-11-19 (security review L3): a held payment is planned again every 30 s for as long as its page
        // is open. The same plan-phase decision as the entry before it is not written again: four hours of an open
        // held page no longer push every older decision out. Part 5: with recordOf above, a payment the hold holds
        // is one entry with no count, so the record holds no series of counts and times for it either.
        if (sameDecision(had[had.length - 1], entry)) return;
        await recs.put(FLOW_RECORD_KEY, [...had, entry].slice(-FLOW_RECORD_MAX));
      })
      .catch(() => {});
  });

  // The sync in the background, one run at a time: the private balance's own, or a runner over the core.
  const runner = plug
    ? null
    : syncRunner({ sync: () => core.sync(), held: () => core.replica?.nextEpoch ?? 0n, meter: o.meter, stallMs: o.stallMs, retryMs: o.retryMs, onChange: ping });
  const syncView = () => (plug ? plug.syncState() : runner!.state());
  const runSync = (): Promise<void> => (plug ? plug.sync() : open ? runner!.run() : Promise.resolve());
  if (plug) plug.on((e) => PLUG_EVENTS.has(e.kind) && ping(e.kind));

  /** the static Styx address, made once and kept (never waited for by a screen) */
  async function makeAddress() {
    if (address) return;
    try {
      address = (await core.staticAddress()).text;
      await recs.put(ADDRESS_KEY, address);
    } catch {
      address = null;
    }
    ping("walletReady");
  }
  if (plug) void makeAddress();

  async function afterOpen() {
    open = true;
    hasMs = true;
    chosen = true;
    ping("walletReady");
    await makeAddress();
    // never awaited: the dialog closes now and the balance card shows the sync
    runSync().catch(() => {});
  }

  function params(): PoolParams | null {
    try {
      return core.poolParams();
    } catch {
      return o.chainParams;
    }
  }

  const setup: WalletSetupView = {
    state: () => (plug || (open && medium.target()) ? "ready" : hasMs && chosen ? "locked" : "none"),
    media: () => medium.offers().map((m) => ({ id: m.id, kind: "local" as const, label: m.label })),
    async create({ mode }) {
      const made = await core.create({ mode });
      hasMs = true;
      return { words: made.words };
    },
    async writeBackup(mediumId) {
      await medium.choose(mediumId as MediumTarget);
      // the whole vault to the chosen medium now (rejects when the write fails), then read it back
      await core.vault().writePending([]);
      await core.vault().restoreTest();
      await afterOpen();
    },
    async unlock() {
      await core.unlock();
      if (!(await medium.resume())) throw new Error("the backup medium is not available");
      // the restore test's result lives in memory: run it again, or a file-medium wallet is blocked over 1 SOL after
      // every reload (phase 1c); a download cannot be read back until the user picks it (checkBackup)
      await core.vault().restoreTest().catch(() => []);
      await afterOpen();
    },
    backupMedium: () => medium.target(),
    async saveFreshBackup() {
      await core.vault().writePending([]);
    },
    async checkBackup(readBack) {
      if (readBack && medium.target() === "download") medium.readBack(readBack);
      const r = await core.vault().restoreTest();
      ping("backupState");
      return r.length > 0 && r.every((x) => x.ok);
    },
  };

  /**
   * Founder 2026-10-16: one sealed put per long link and page (the same promise for every screen that shows it); every
   * link lives SHORT_LINK_TTL_SECONDS from its last put, and the Styx address's is put again only in its last month
   * (SHORT_ADDRESS_KEY), so opening Receive sends nothing most days. A request's or a claim's id joins SHORT_MADE_KEY
   * for cleanShortLinks. The secrets come from the core (the wallet's key); a failure gives null, never a retry loop:
   * the screen shows the full link.
   */
  const shortLinks = new Map<string, Promise<string | null>>();
  // one write of the made-ids list after the other
  let madeChain: Promise<unknown> = Promise.resolve();
  const readMade = async () => ((await recs.get(SHORT_MADE_KEY)) as string[] | undefined) ?? [];
  const changeMade = (f: (ids: string[]) => string[]) =>
    (madeChain = madeChain.then(async () => recs.put(SHORT_MADE_KEY, f(await readMade()))).catch(() => {}));
  // verify3 F8: what this page attempted (an attempt counts, whatever its outcome), and the same across pages
  let deleteAttempted = false;
  let addressAttempted = false;
  const nowSeconds = () => Math.floor((o.now ?? Date.now)() / 1000);
  async function quiet(): Promise<{ deleteAt: number; addressAt: number }> {
    const [d, r] = String((await recs.get(SHORT_QUIET_KEY)) ?? "").split(":");
    return { deleteAt: Number(d) || 0, addressAt: Number(r) || 0 };
  }
  async function mark(job: "delete" | "address") {
    const q = await quiet();
    const t = nowSeconds();
    await recs.put(SHORT_QUIET_KEY, job === "delete" ? `${t}:${q.addressAt}` : `${q.deleteAt}:${t}`);
  }

  type AddressRecord = { id: string; until: number; gen: string; counter: number; stale: boolean };
  async function addressRecord(): Promise<AddressRecord | null> {
    const v = await recs.get(SHORT_ADDRESS_KEY);
    if (typeof v === "string") {
      const [id, until, gen] = v.split(":");
      return id ? { id, until: Number(until) || 0, gen: gen ?? "", counter: 0, stale: false } : null;
    }
    if (!v || typeof v !== "object") return null;
    const r = v as Partial<AddressRecord>;
    return typeof r.id === "string" ? { id: r.id, until: Number(r.until) || 0, gen: r.gen ?? "", counter: Number(r.counter) || 0, stale: !!r.stale } : null;
  }
  // the record of THIS address (its id matches the link of its counter): another balance's record is never trusted
  async function ownRecord(): Promise<AddressRecord | null> {
    const rec = address ? await addressRecord() : null;
    return rec && rec.id === linkIdHex(core.shortLinkSecrets("address", address!, rec.counter).s) ? rec : null;
  }

  /**
   * The Styx address's short link. `make` (a user action: opening or copying the receive address) is the only way it is
   * ever put: the first time, in the last month of its lifetime, or, when it is stale (verify3 F16), as a NEW link of
   * the next counter, whose id nobody can compute from the old public link. Without `make`, nothing is sent: the live
   * link, or null (the full link).
   */
  let addressPut: Promise<string | null> | null = null;
  async function addressLink(make: boolean): Promise<string | null> {
    const links = o.links;
    if (!links || !open || !address) return null;
    const rec = await ownRecord();
    const nowS = nowSeconds();
    const live = !!rec && !rec.stale && rec.until > nowS;
    const liveUrl = live ? links.url(core.shortLinkSecrets("address", address, rec!.counter).s) : null;
    if (live && rec!.until - nowS > SHORT_RENEW_SECONDS) return liveUrl;
    if (!make) return liveUrl;
    // verify3 F8: no address put on a page that attempted a delete, nor within the quiet time of one on any page
    if (deleteAttempted || nowS - (await quiet()).deleteAt < SHORT_QUIET_SECONDS) return liveUrl;
    addressPut ??= (async () => {
      let counter = rec ? (rec.stale ? rec.counter + 1 : rec.counter) : 0;
      addressAttempted = true;
      await mark("address");
      // an id another owner holds ('taken': a squatted id after a lost store) moves to the next counter, at most twice
      for (let k = 0; k < 3; k++, counter++) {
        const secrets = core.shortLinkSecrets("address", address!, counter);
        const out = await links.put({ kind: "address", text: address!, secrets });
        if (out.url) {
          // F10: the generation of the store that just acknowledged the put (the acknowledgment carried it)
          await recs.put(SHORT_ADDRESS_KEY, { id: linkIdHex(secrets.s), until: nowSeconds() + SHORT_LINK_TTL_SECONDS, gen: o.generation?.() ?? "", counter, stale: false });
          return out.url;
        }
        if (out.outcome !== "taken") return liveUrl;
        await recs.put(SHORT_ADDRESS_KEY, { id: linkIdHex(secrets.s), until: 0, gen: "", counter, stale: true });
      }
      return null;
    })().finally(() => {
      addressPut = null;
    });
    return addressPut;
  }

  async function generationHint(g: string): Promise<boolean> {
    if (!/^[0-9a-f]{32}$/.test(g)) return false;
    const rec = await ownRecord();
    if (!rec || rec.stale) return false;
    if (!rec.gen) {
      await recs.put(SHORT_ADDRESS_KEY, { ...rec, gen: g });
      return false;
    }
    if (rec.gen === g) return false;
    await recs.put(SHORT_ADDRESS_KEY, { ...rec, stale: true });
    return true;
  }

  function shortLink(kind: ShortLinkKindView, text: string, opt: { make?: boolean } = {}): Promise<string | null> {
    const links = o.links;
    if (!links || !open || !text) return Promise.resolve(null);
    // verify3 F16: the address is never put but on a user action (`make`), and never kept in the page's promises
    if (kind === "address") return text === address ? addressLink(!!opt.make).catch(() => null) : Promise.resolve(null);
    const k = `${kind}:${text}`;
    let p = shortLinks.get(k);
    if (!p) {
      p = (async () => {
        const secrets = core.shortLinkSecrets(kind, text);
        const url = await links.share({ kind, text, secrets });
        if (url) {
          const id = linkIdHex(secrets.s);
          await changeMade((ids) => (ids.includes(id) ? ids : [...ids, id]));
        }
        return url;
      })().catch(() => null);
      // a failed put is asked again by the next screen that shows the link, not by this one
      void p.then((u) => u === null && shortLinks.delete(k));
      shortLinks.set(k, p);
    }
    return p;
  }

  async function cleanShortLinks(): Promise<number> {
    const links = o.links;
    // verify3 F7: only after this session's latest sync verified against the chain (no mirror decides a delete)
    if (!links || !open || !core.syncVerified?.()) return 0;
    // verify3 F8: never on a page that attempted an address put, nor within the quiet time of one on any page
    if (addressAttempted || nowSeconds() - (await quiet()).addressAt < SHORT_QUIET_SECONDS) return 0;
    await madeChain;
    const made = new Set(await readMade());
    if (made.size === 0) return 0;
    let gone = 0;
    for (const d of core.shortLinksDone?.() ?? []) {
      const secrets = core.shortLinkSecrets(d.kind, d.text);
      const id = linkIdHex(secrets.s);
      if (!made.has(id)) continue;
      // marked before it is sent: an attempt that fails still keeps the address put away
      deleteAttempted = true;
      await mark("delete");
      const out = await links.remove(secrets).catch(() => "busy" as const);
      if (out !== "deleted" && out !== "missing") continue; // asked again at the next open
      made.delete(id);
      gone += 1;
      await changeMade((ids) => ids.filter((x) => x !== id));
    }
    return gone;
  }

  /**
   * xlock2-2026-10-18: the lock put of a locked link payment, before it pays: the owner token comes from this wallet's
   * key (only it cancels the lock, from any of its devices)
   */
  async function xLock(x: { integrator: string; handle: string }): Promise<{ outcome: XLockOutcomeView; draft: LockDraftView | null }> {
    if (!o.xlock || !open) return { outcome: "error", draft: null };
    return o.xlock.lock({ integrator: x.integrator, handle: x.handle, owner: (lockId) => core.xLockOwner(lockId) });
  }

  /** the sender cancels a lock; once the worker no longer holds it (deleted, or already gone) the vault says so */
  async function cancelXLock(lockId: Uint8Array): Promise<XLockOutcomeView> {
    if (!o.xlock || !open) return "error";
    const same = (a: Uint8Array) => a.length === lockId.length && a.every((x, i) => x === lockId[i]);
    const entry = core.claimRefunds().find((c) => c.locked && same(c.locked.lockId));
    const out = await o.xlock.cancel({ lockId, owner: core.xLockOwner(lockId) });
    if (entry && (out === "deleted" || out === "missing")) {
      await core.xLockCancelled(entry.id);
      ping("xLockCancelled");
    }
    return out;
  }

  const scheduleStore: LiveExtras["scheduleStore"] = {
    async load() {
      const raw = (await recs.get(SCHEDULE_KEY)) as string | undefined;
      return raw ? (JSON.parse(raw) as SavedSchedule) : null;
    },
    save: (s) => recs.put(SCHEDULE_KEY, JSON.stringify(s)),
    clear: () => recs.delete(SCHEDULE_KEY),
  };

  function view(): StyxWalletView & LiveExtras {
    const v: StyxWalletView & LiveExtras = {
      scheduleStore,
      async flowRecord() {
        await recordChain;
        return readRecord();
      },
      balance(): BalanceView {
        if (!open) throw new Error("locked");
        return core.balance() as BalanceView;
      },
      poolParams(): PoolParamsView {
        const p = params();
        if (!p) throw new Error("no pool parameters yet");
        // verify8 L1 (2026-10-18): the deposit fee too, else the screens count a door at its face value (the funding
        // tab's "stays" line, /app's deposit-fee notices)
        return { F: p.F, V_min: p.V_min, V_exit: p.V_exit, C_note: p.C_note, doors: p.doors, depositFeeBps: p.depositFeeBps };
      },
      planPayment(x) {
        return core.planPayment(x as Parameters<StyxWallet["planPayment"]>[0]) as unknown as PaymentPlan;
      },
      async prepare(plan, opt) {
        if (plan.route.migration) {
          // a move into v2 happens on the click (send), never on the paste
          const pp: PreparedPayment = { plan, proofStartedAt: 0, cancel() {} };
          moving.add(pp);
          return pp;
        }
        return (await core.prepare(plan as unknown as Parameters<StyxWallet["prepare"]>[0], opt)) as unknown as PreparedPayment;
      },
      async send(pp, opt) {
        if (!moving.has(pp)) return (await core.send(pp as unknown as Parameters<StyxWallet["send"]>[0], opt)) as SendResult;
        // a move into v2 waits for its own schedule: never a locked link
        if (opt?.xLock) throw Object.assign(new Error("a move into v2 cannot be locked to an X account"), { code: "x-lock" });
        const m = pp.plan.route.migration as { v1NoteId: string; v1NoteIds?: string[] };
        for (const id of m.v1NoteIds ?? [m.v1NoteId]) await core.migrate(id, { residualShown: true });
        await scheduleStore.save({ to: pp.plan.to, amountLamports: pp.plan.amount.toString() });
        return await sendMoved(v, pp.plan.to, pp.plan.amount, () => void scheduleStore.clear());
      },
      // the hold on money just added (D39 to D49): what a screen may show, and the request's first sight; both local
      moneyHold: (x) => core.moneyHold(x),
      // D63: the arrival estimate of a queued payment (public data only, display only)
      holdEstimate: (x) => core.holdEstimate(x),
      requestSeen: (text: string, at?: number) => core.requestSeen(text, at),
      createRequest: (x) => core.createRequest(x),
      deposit: (door: bigint, signer: DepositSigner, o?: { chain?: string }) => (o?.chain ? core.deposit(door, signer, { chain: o.chain }) : core.deposit(door, signer)),
      depositMany: (doors: bigint[], signer: DepositSigner) => core.depositMany(doors, signer),
      planPaymentTopUp: (x: { amountLamports: bigint; oneDoor?: boolean; maxDoorSum?: bigint }) => core.planPaymentTopUp(x),
      oneDoorReach: () => core.oneDoorReach(),
      moveAmount: () => core.moveAmount(),
      twoDoorReach: () => core.twoDoorReach(),
      // WP10f item 2: a multi-door top-up goes one door at a time, hours apart (the core refuses several at once)
      planDeposit: (x: { targetLamports: bigint }) => core.planDeposit(x),
      depositSpreadSeconds: () => core.depositSpreadSeconds(),
      on(listener) {
        local.add(listener);
        const off = core.on(listener);
        return () => {
          local.delete(listener);
          off();
        };
      },
      route: () => ({ oblivious: core.route().oblivious, notice: core.route().notice, ...(o.reads ? { reads: o.reads() } : {}) }),
      address: () => (open ? address ?? "" : ""),
      ...(o.links ? { shortLink } : {}),
      claim: (link: string) => core.claim(link) as Promise<SendResult>,
      exitDiluted: (x) => core.exitDiluted(x) as Promise<{ pieces: bigint[]; kept: bigint; results: SendResult[] }>,
      withdraw: (x) => core.withdraw(x) as Promise<SendResult>,
      ownWallet: (address: string) => core.connect(address),
      selfLinkFor: (address: string) => core.selfLinkFor(address),
      pendingOneTime: () => (open ? core.pendingOneTime().map((p) => ({ id: p.id, door: p.door, address: p.address, sentAt: p.sentAt })) : []),
      resumeOneTime: (id, keys) => core.resumeOneTime(id, keys),
      claimRefunds(): ClaimRefundView[] {
        if (!open) return [];
        return core.claimRefunds().map((c) => ({
          id: c.id, lamports: c.lamports, tExp: c.tExp, link: c.link,
          locked: c.locked ? { text: c.locked.text, lockId: c.locked.lockId, cancelled: c.locked.cancelled } : null,
          lockUnknown: !!c.lockUnknown,
          claimed: c.claimed || c.refunded,
        }));
      },
      ...(o.xlock ? { xLock, xLockDummy: () => o.xlock!.dummy(), cancelXLock } : {}),
      refundClaim: (id: string) => core.refundClaim(id) as Promise<SendResult>,
      syncState: syncView,
      resync: () => void runSync().catch(() => {}),
    };
    return v;
  }

  return {
    view,
    setup,
    ready: () => open,
    sync: runSync,
    cleanShortLinks,
    generationHint,
  };
}

/** A scheduled send that only waits (pieces []) never deposits: its signer is never called. */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  sendDeposit: async () => {
    throw new Error("no deposit in a resumed or moved send");
  },
};
