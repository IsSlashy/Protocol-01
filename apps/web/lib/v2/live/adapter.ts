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
import { linkIdHex, shortLinkPayload, SHORT_LINK_TTL_SECONDS, type PoolParams, type ShortLinkClient, type StyxWallet } from "@protocol-01/pool-core";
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
/** founder 2026-10-16: until when (unix seconds) the worker keeps this wallet's short address link */
export const SHORT_ADDRESS_KEY = "v2:short-address-until";
/** the short address link is put again when less than this is left of its lifetime (one sealed put a year or so) */
const SHORT_RENEW_SECONDS = 30 * 86_400;
/**
 * verify3 F4: the wallet reads its own address link back at most once a day (one sealed read, like a payer's open), so
 * a link the worker lost (a lost volume) is put again instead of shown dead for up to a year.
 */
const SHORT_CHECK_SECONDS = 86_400;
/**
 * verify3 F8: the address link's id is public (anyone computes it from the link), so its read-back must never sit next
 * to a delete of a request's or a claim's link: the worker would tie that address to those payments. A page does one
 * of the two jobs, never both (shortLinkJob), and either job is skipped while the other was ATTEMPTED within
 * SHORT_QUIET_SECONDS, on any page of this browser (SHORT_QUIET_KEY), or at all on this page. 30 minutes: six times the
 * longest delay of a delete run (1 to 5 minutes after open).
 */
export const SHORT_QUIET_SECONDS = 30 * 60;
/** the last delete attempt and the last address read-back attempt (unix seconds), `${deleteAt}:${readAt}` */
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
   * verify3 F4: reads this wallet's Styx address link back (at most once a day, on a page whose job is the address,
   * shortLinkJob) and puts it again with the owner token when the worker no longer holds it, or holds a blob that does
   * not open to the address ('gone'); a route that does not answer changes nothing. verify3 F8: skipped on a page that
   * attempted a delete, and within SHORT_QUIET_SECONDS of a delete attempt on any page.
   */
  checkShortAddress(): Promise<"ok" | "renewed" | "skipped" | "failed">;
  /**
   * verify3 F8: which job this page's delayed short-link run does: the address read-back (only when one is due, and then
   * on one page in two, drawn) or the deletes, never both on one page.
   */
  shortLinkJob(random?: () => number): Promise<"address" | "clean">;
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
          // `${id}:${until}:${checkedAt}`, the last field since verify3 F4 (checkShortAddress)
          const [heldId, until] = String((await store.getAny(SHORT_ADDRESS_KEY)) ?? "").split(":");
          if (heldId === id && Number(until) - nowS > SHORT_RENEW_SECONDS) return links.url(secrets.s);
          const url = await links.share({ kind, text, secrets });
          if (url) await store.putAny(SHORT_ADDRESS_KEY, `${id}:${nowS + SHORT_LINK_TTL_SECONDS}:${nowS}`);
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
  let readAttempted = false;
  const nowSeconds = () => Math.floor((o.now ?? Date.now)() / 1000);
  async function quiet(): Promise<{ deleteAt: number; readAt: number }> {
    const [d, r] = String((await store.getAny(SHORT_QUIET_KEY)) ?? "").split(":");
    return { deleteAt: Number(d) || 0, readAt: Number(r) || 0 };
  }
  async function mark(job: "delete" | "read") {
    const q = await quiet();
    const t = nowSeconds();
    await store.putAny(SHORT_QUIET_KEY, job === "delete" ? `${t}:${q.readAt}` : `${q.deleteAt}:${t}`);
  }

  async function addressCheckDue(): Promise<boolean> {
    if (!o.links || !open || !address) return false;
    const id = linkIdHex(core.shortLinkSecrets("address", address).s);
    const [heldId, , checked] = String((await store.getAny(SHORT_ADDRESS_KEY)) ?? "").split(":");
    return heldId === id && nowSeconds() - Number(checked || 0) >= SHORT_CHECK_SECONDS;
  }

  async function shortLinkJob(random: () => number = Math.random): Promise<"address" | "clean"> {
    return (await addressCheckDue()) && random() < 0.5 ? "address" : "clean";
  }

  async function cleanShortLinks(): Promise<number> {
    const links = o.links;
    // verify3 F7: only after this session's latest sync verified against the chain (no mirror decides a delete)
    if (!links || !open || !core.syncVerified?.()) return 0;
    // verify3 F8: never on a page that read the address link back, nor within the quiet time of a read on any page
    if (readAttempted || nowSeconds() - (await quiet()).readAt < SHORT_QUIET_SECONDS) return 0;
    await madeChain;
    const made = new Set(await readMade());
    if (made.size === 0) return 0;
    let gone = 0;
    for (const d of core.shortLinksDone?.() ?? []) {
      const secrets = core.shortLinkSecrets(d.kind, d.text);
      const id = linkIdHex(secrets.s);
      if (!made.has(id)) continue;
      // marked before it is sent: an attempt that fails still keeps the address read-back away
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

  async function checkShortAddress(): Promise<"ok" | "renewed" | "skipped" | "failed"> {
    const links = o.links;
    if (!links || !open || !address || !core.syncVerified?.()) return "skipped";
    // verify3 F8: never on a page that attempted a delete, nor within the quiet time of a delete attempt on any page
    if (deleteAttempted || nowSeconds() - (await quiet()).deleteAt < SHORT_QUIET_SECONDS) return "skipped";
    const secrets = core.shortLinkSecrets("address", address);
    const id = linkIdHex(secrets.s);
    const nowS = nowSeconds();
    const [heldId, until, checked] = String((await store.getAny(SHORT_ADDRESS_KEY)) ?? "").split(":");
    // never made on this device (the screen puts it when it shows it), or read back less than a day ago
    if (heldId !== id || nowS - Number(checked || 0) < SHORT_CHECK_SECONDS) return "skipped";
    readAttempted = true;
    await mark("read");
    const r = await links.open(secrets.s);
    if ("payload" in r && r.payload === shortLinkPayload("address", address)) {
      await store.putAny(SHORT_ADDRESS_KEY, `${id}:${until}:${nowS}`);
      return "ok";
    }
    if ("error" in r && r.error === "unreachable") return "failed";
    const url = await links.share({ kind: "address", text: address, secrets });
    if (!url) {
      // gone and not put back (another blob holds the id, or the put failed): the record and this page's answer are
      // dropped, so the screens show the full link until a put succeeds, never a short link that does not open
      await store.delete(SHORT_ADDRESS_KEY);
      shortLinks.delete(`address:${address}`);
      return "failed";
    }
    await store.putAny(SHORT_ADDRESS_KEY, `${id}:${nowS + SHORT_LINK_TTL_SECONDS}:${nowS}`);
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
    checkShortAddress,
    shortLinkJob,
  };
}

/** A scheduled send that only waits (pieces []) never deposits: its signer is never called. */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  sendDeposit: async () => {
    throw new Error("no deposit in a resumed or moved send");
  },
};
