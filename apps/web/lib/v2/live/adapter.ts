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
import { linkIdHex, SHORT_LINK_TTL_SECONDS, type PoolParams, type ShortLinkClient, type StyxWallet } from "@protocol-01/pool-core";
import { syncRunner, type PrivateBalance, type SyncMeter } from "@protocol-01/pool-core/easy";
import type {
  BalanceView, ClaimRefundView, DepositSigner, PaymentPlan, Payee, PoolParamsView, PreparedPayment,
  SendResult, ShortLinkKindView, StyxWalletView, WalletSetupView,
} from "@/lib/pay-v2/core";
import { scheduleSend } from "@/lib/pay-v2/scheduled";
import type { ChosenMedium, MediumTarget } from "./backupMedia";
import type { RawStore } from "./idbStore";

export { meteredMirror, timedFetch, STALL_MS, MIRROR_TIMEOUT_MS, type SyncMeter } from "@protocol-01/pool-core/easy";

export const ADDRESS_KEY = "v2:static-address";
/**
 * founder 2026-10-16: this wallet's short address link as put from this device, `${id}:${until}:${generation}`: its
 * id, until when the worker keeps it (unix seconds), and the store generation that acknowledged the put (F10)
 */
export const SHORT_ADDRESS_KEY = "v2:short-address-until";
/** the short address link is put again when less than this is left of its lifetime (one sealed put a year or so) */
const SHORT_RENEW_SECONDS = 30 * 86_400;
/**
 * verify3 F8 and F10: the address link's id is public (anyone computes it from the link), so the wallet never reads it
 * back (no get by that id, ever), and its re-put after a lost store never sits next to a delete of a request's or a
 * claim's link: the re-put is skipped on a page that ATTEMPTED a delete and within SHORT_QUIET_SECONDS of a delete
 * attempt on any page of this browser (SHORT_QUIET_KEY), and the deletes wait the same way after a re-put attempt.
 * 30 minutes: six times the longest delay of a delete run (1 to 5 minutes after open).
 */
export const SHORT_QUIET_SECONDS = 30 * 60;
/** the last delete attempt and the last address re-put attempt (unix seconds), `${deleteAt}:${reputAt}` */
export const SHORT_QUIET_KEY = "v2:short-links-quiet";
/**
 * verify3 F15: a new store generation is acted on only by a LATER page than the one that first saw it, at least
 * SHORT_GEN_MIN_AGE_SECONDS after it was first seen, and only if that page still sees the same value; a value seen
 * before (a flip back) is ignored. So a worker that shows a new generation for some minutes right after a submission
 * cannot make the sender's open page put its public address id then. 6 hours: far longer than any page session and the
 * 20 minutes such a lie needs, short enough that a real loss is repaired at the next visit of the day. Kept in this
 * browser's store: { pending: { g, at, page } | null, seen: the generations met, the latest last (at most 16) }.
 */
export const SHORT_GEN_KEY = "v2:short-links-generations";
export const SHORT_GEN_MIN_AGE_SECONDS = 6 * 3_600;
/** one per page load (a module is loaded once per page), so every wallet view of this page counts as the same page */
const PAGE_ID = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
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

export interface SavedSchedule {
  to: Payee;
  amountLamports: string;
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
   * F10 and F15: notes the worker's store generation `g` (carried by the sealed reads every page makes); true when THIS
   * page should put the address link again: `g` differs from the generation that acknowledged this device's address
   * put, was first seen by an earlier page at least SHORT_GEN_MIN_AGE_SECONDS ago, and is no value met before. A first
   * sight only records it; a record from before generations were known adopts `g`.
   */
  generationSeen(g: string): Promise<boolean>;
  /**
   * F10: puts the address link again with the owner token after a store loss (PayV2Live, once, at a drawn delay).
   * Skipped on a page that attempted a delete, within SHORT_QUIET_SECONDS of a delete attempt on any page, before this
   * session's sync verified, when another page of this browser already put it under the current generation, and unless
   * generationSeen still says this page may act (F15).
   */
  reputShortAddress(): Promise<"renewed" | "skipped" | "failed">;
}

export interface LiveExtras {
  /** a scheduled send survives a reload (founder point 22): saved at its start, cleared when it ends */
  scheduleStore: { load(): Promise<SavedSchedule | null>; save(s: SavedSchedule): Promise<void>; clear(): Promise<void> };
  /** WP10d point 55: the guard decisions kept in this browser (the local flow record), oldest first */
  flowRecord(): Promise<GuardDecisionRecord[]>;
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
  /** point 86: where the chain reads and deposits go now (lib/net/readRoute.ts kind()); absent under Tor */
  reads?: () => "ohttp" | "site";
  /** founder 2026-10-16: the short links' sealed client (pool-core shortLinkClient); absent, no short link is made */
  links?: ShortLinkClient;
  /** F10: the worker's store generation as this page last saw it (lib/net/readRoute.ts linksGeneration) */
  generation?: () => string | null;
  /** verify3 F15 test seam: the page-load id (PAGE_ID by default) */
  pageId?: string;
  now?: () => number;
}): Promise<LiveWallet> {
  const { core, medium, store, plug } = o;
  let open = !!plug;
  let hasMs = !!(await store.get(MS_KEY));
  let chosen = !!(await store.getAny("v2:backup-target"));
  let address: string | null = ((await store.getAny(ADDRESS_KEY)) as string | undefined) ?? null;
  const local = new Set<(e: { kind: string }) => void>();
  const ping = (kind: string) => {
    for (const l of local) l({ kind });
  };
  const moving = new WeakSet<PreparedPayment>();

  // WP10d point 55: every guard decision goes to the local flow record, one write after the other; nothing leaves
  let recordChain: Promise<void> = Promise.resolve();
  const readRecord = async () => ((await store.getAny(FLOW_RECORD_KEY)) as GuardDecisionRecord[] | undefined) ?? [];
  core.on((e) => {
    if (e.kind !== "guardDecision") return;
    const entry = { ...(e as unknown as GuardDecisionRecord) };
    recordChain = recordChain
      .then(async () => store.putAny(FLOW_RECORD_KEY, [...(await readRecord()), entry].slice(-FLOW_RECORD_MAX)))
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
      await store.putAny(ADDRESS_KEY, address);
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
  const readMade = async () => ((await store.getAny(SHORT_MADE_KEY)) as string[] | undefined) ?? [];
  const changeMade = (f: (ids: string[]) => string[]) =>
    (madeChain = madeChain.then(async () => store.putAny(SHORT_MADE_KEY, f(await readMade()))).catch(() => {}));
  function shortLink(kind: ShortLinkKindView, text: string): Promise<string | null> {
    const links = o.links;
    if (!links || !open || !text) return Promise.resolve(null);
    const k = `${kind}:${text}`;
    let p = shortLinks.get(k);
    if (!p) {
      p = (async () => {
        const secrets = core.shortLinkSecrets(kind, text);
        const nowS = Math.floor((o.now ?? Date.now)() / 1000);
        if (kind === "address" && text === address) {
          // kept with the link's id, so a balance restored or replaced here never trusts another address's record
          const id = linkIdHex(secrets.s);
          const [heldId, until] = String((await store.getAny(SHORT_ADDRESS_KEY)) ?? "").split(":");
          if (heldId === id && Number(until) - nowS > SHORT_RENEW_SECONDS) return links.url(secrets.s);
          const url = await links.share({ kind, text, secrets });
          // F10: the generation of the store that just acknowledged the put (the acknowledgment carried it)
          if (url) await store.putAny(SHORT_ADDRESS_KEY, `${id}:${nowS + SHORT_LINK_TTL_SECONDS}:${o.generation?.() ?? ""}`);
          return url;
        }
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

  // verify3 F8: what this page attempted (an attempt counts, whatever its outcome), and the same across pages
  let deleteAttempted = false;
  let reputAttempted = false;
  const nowSeconds = () => Math.floor((o.now ?? Date.now)() / 1000);
  async function quiet(): Promise<{ deleteAt: number; reputAt: number }> {
    const [d, r] = String((await store.getAny(SHORT_QUIET_KEY)) ?? "").split(":");
    return { deleteAt: Number(d) || 0, reputAt: Number(r) || 0 };
  }
  async function mark(job: "delete" | "reput") {
    const q = await quiet();
    const t = nowSeconds();
    await store.putAny(SHORT_QUIET_KEY, job === "delete" ? `${t}:${q.reputAt}` : `${q.deleteAt}:${t}`);
  }

  // verify3 F15: this page load, as the generation record names it (the page that first sees a generation never acts on it)
  const pageId = o.pageId ?? PAGE_ID;
  type GenRecord = { pending: { g: string; at: number; page: string } | null; seen: string[] };
  async function generations(): Promise<GenRecord> {
    const r = (await store.getAny(SHORT_GEN_KEY)) as GenRecord | undefined;
    return r && Array.isArray(r.seen) ? { pending: r.pending ?? null, seen: r.seen } : { pending: null, seen: [] };
  }
  const seenWith = (seen: string[], g: string) => (seen.includes(g) ? seen : [...seen, g].slice(-16));

  async function generationSeen(g: string): Promise<boolean> {
    if (!o.links || !open || !address || !/^[0-9a-f]{32}$/.test(g)) return false;
    const id = linkIdHex(core.shortLinkSecrets("address", address).s);
    const [heldId, until, put] = String((await store.getAny(SHORT_ADDRESS_KEY)) ?? "").split(":");
    // no address link put from this device: the screen puts it when it shows it
    if (heldId !== id) return false;
    const rec = await generations();
    if (!put) {
      await store.putAny(SHORT_ADDRESS_KEY, `${id}:${until}:${g}`);
      await store.putAny(SHORT_GEN_KEY, { pending: null, seen: seenWith(rec.seen, g) });
      return false;
    }
    // the generation of the put: nothing changed, and a pending change that flipped back is dropped
    if (g === put) {
      if (rec.pending || !rec.seen.includes(g)) await store.putAny(SHORT_GEN_KEY, { pending: null, seen: seenWith(rec.seen, g) });
      return false;
    }
    // the pending change, seen again: acted on only by a later page, once it is old enough
    if (rec.pending?.g === g) return rec.pending.page !== pageId && nowSeconds() - rec.pending.at >= SHORT_GEN_MIN_AGE_SECONDS;
    // a value met before (a flip-flop): ignored for good
    if (rec.seen.includes(g)) return false;
    // a first sight: recorded, never acted on by this page
    await store.putAny(SHORT_GEN_KEY, { pending: { g, at: nowSeconds(), page: pageId }, seen: seenWith(seenWith(rec.seen, put), g) });
    return false;
  }

  async function cleanShortLinks(): Promise<number> {
    const links = o.links;
    // verify3 F7: only after this session's latest sync verified against the chain (no mirror decides a delete)
    if (!links || !open || !core.syncVerified?.()) return 0;
    // verify3 F8: never on a page that attempted the address re-put, nor within the quiet time of one on any page
    if (reputAttempted || nowSeconds() - (await quiet()).reputAt < SHORT_QUIET_SECONDS) return 0;
    await madeChain;
    const made = new Set(await readMade());
    if (made.size === 0) return 0;
    let gone = 0;
    for (const d of core.shortLinksDone?.() ?? []) {
      const secrets = core.shortLinkSecrets(d.kind, d.text);
      const id = linkIdHex(secrets.s);
      if (!made.has(id)) continue;
      // marked before it is sent: an attempt that fails still keeps the address re-put away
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

  async function reputShortAddress(): Promise<"renewed" | "skipped" | "failed"> {
    const links = o.links;
    if (!links || !open || !address || !core.syncVerified?.()) return "skipped";
    // verify3 F8: never on a page that attempted a delete, nor within the quiet time of a delete attempt on any page
    if (deleteAttempted || nowSeconds() - (await quiet()).deleteAt < SHORT_QUIET_SECONDS) return "skipped";
    // asked again now: another page of this browser may have put it under the current generation meanwhile
    const g = o.generation?.() ?? null;
    if (!g || !(await generationSeen(g))) return "skipped";
    const secrets = core.shortLinkSecrets("address", address);
    const id = linkIdHex(secrets.s);
    reputAttempted = true;
    await mark("reput");
    const url = await links.share({ kind: "address", text: address, secrets });
    if (!url) {
      // not put back (another blob holds the id, or the put failed): the record and this page's answer are dropped, so
      // the screens show the full link until a put succeeds, never a short link that does not open
      await store.delete(SHORT_ADDRESS_KEY);
      shortLinks.delete(`address:${address}`);
      return "failed";
    }
    const latest = o.generation?.() ?? g;
    await store.putAny(SHORT_ADDRESS_KEY, `${id}:${nowSeconds() + SHORT_LINK_TTL_SECONDS}:${latest}`);
    await store.putAny(SHORT_GEN_KEY, { pending: null, seen: seenWith((await generations()).seen, latest) });
    return "renewed";
  }

  const scheduleStore: LiveExtras["scheduleStore"] = {
    async load() {
      const raw = (await store.getAny(SCHEDULE_KEY)) as string | undefined;
      return raw ? (JSON.parse(raw) as SavedSchedule) : null;
    },
    save: (s) => store.putAny(SCHEDULE_KEY, JSON.stringify(s)),
    clear: () => store.delete(SCHEDULE_KEY),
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
        return { F: p.F, V_min: p.V_min, V_exit: p.V_exit, C_note: p.C_note, doors: p.doors };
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
        const m = pp.plan.route.migration as { v1NoteId: string; v1NoteIds?: string[] };
        for (const id of m.v1NoteIds ?? [m.v1NoteId]) await core.migrate(id, { residualShown: true });
        await scheduleStore.save({ to: pp.plan.to, amountLamports: pp.plan.amount.toString() });
        return await new Promise<SendResult>((ok, fail) => {
          const run = scheduleSend({
            wallet: v, signer: NO_DEPOSIT, to: pp.plan.to, amountLamports: pp.plan.amount, pieces: [],
            onState: (s) => {
              if (s.phase === "sent") ok({ planId: "moved", attempts: 1, slot: s.slot, claimLink: s.claimLink });
              if (s.phase === "failed") fail(s.error);
              if (s.phase === "cancelled") fail(Object.assign(new Error("cancelled"), { code: "cancelled" }));
            },
          });
          void run.done.finally(() => void scheduleStore.clear());
        });
      },
      createRequest: (x) => core.createRequest(x),
      deposit: (door: bigint, signer: DepositSigner) => core.deposit(door, signer),
      depositMany: (doors: bigint[], signer: DepositSigner) => core.depositMany(doors, signer),
      planPaymentTopUp: (x: { amountLamports: bigint }) => core.planPaymentTopUp(x),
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
      claimRefunds(): ClaimRefundView[] {
        if (!open) return [];
        return core.claimRefunds().map((c) => ({ id: c.id, lamports: c.lamports, tExp: c.tExp, link: c.link, claimed: c.claimed || c.refunded }));
      },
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
    generationSeen,
    reputShortAddress,
  };
}

/** A scheduled send that only waits (pieces []) never deposits: its signer is never called. */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  sendDeposit: async () => {
    throw new Error("no deposit in a resumed or moved send");
  },
};
