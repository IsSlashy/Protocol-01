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
 *   and a run that makes no progress for STALL_MS ends as failed instead of spinning.
 */
import type { FetchLike, MirrorClient, PoolParams, StyxWallet } from "@protocol-01/pool-core";
import type {
  BalanceView, ClaimRefundView, DepositSigner, PaymentPlan, Payee, PoolParamsView, PreparedPayment,
  SendResult, StyxWalletView, SyncView, WalletSetupView,
} from "@/lib/pay-v2/core";
import { scheduleSend } from "@/lib/pay-v2/scheduled";
import type { ChosenMedium, MediumTarget } from "./backupMedia";
import type { RawStore } from "./idbStore";

const ADDRESS_KEY = "v2:static-address";
const SCHEDULE_KEY = "v2:scheduled-send";
const MS_KEY = "wallet:ms";
/** WP10d point 55: the wallet-guard decisions, in this browser's own store only (never sent anywhere) */
export const FLOW_RECORD_KEY = "v2:flow-record";
const FLOW_RECORD_MAX = 500;
/** a sync with no new window and no answer for this long ends as failed (it may still land later) */
export const STALL_MS = 90_000;
/** one mirror read (headers and body) that does not answer in this long fails, and httpMirror tries it again */
export const MIRROR_TIMEOUT_MS = 30_000;
/** progress events to the screens, at most this often */
const PROGRESS_MS = 500;

/** What the mirror has completed and what this device has fetched, read by the sync state (its progress). */
export interface SyncMeter {
  last: bigint | null;
  next: bigint;
  movedAt: number;
  onMove: (() => void) | null;
}

/** The mirror as the core reads it, counted: the last completed epoch it reported and the next window to fetch. */
export function meteredMirror(m: MirrorClient): { mirror: MirrorClient; meter: SyncMeter } {
  const meter: SyncMeter = { last: null, next: 0n, movedAt: Date.now(), onMove: null };
  const moved = () => {
    meter.movedAt = Date.now();
    meter.onMove?.();
  };
  return {
    meter,
    mirror: {
      async lastCompletedEpoch() {
        const e = await m.lastCompletedEpoch();
        meter.last = e;
        moved();
        return e;
      },
      async window(e) {
        const b = await m.window(e);
        if (e + 1n > meter.next) meter.next = e + 1n;
        moved();
        return b;
      },
    },
  };
}

/** A fetch whose answer (headers, then body) must come within `ms`, else it fails like a dropped connection. */
export function timedFetch(f: FetchLike, ms: number): FetchLike {
  return async (url, init) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_ok, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer within ${ms} ms`)), ms);
    });
    late.catch(() => {});
    const within = <T>(p: Promise<T>) => Promise.race([p, late]);
    const body = <T>(p: Promise<T>) => within(p).finally(() => clearTimeout(timer));
    const r = await within(f(url, init)).catch((e: unknown) => {
      clearTimeout(timer);
      throw e;
    });
    return { ok: r.ok, status: r.status, arrayBuffer: () => body(r.arrayBuffer()), json: () => body(r.json()) };
  };
}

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
}): Promise<LiveWallet> {
  const { core, medium, store } = o;
  const stallMs = o.stallMs ?? STALL_MS;
  let open = false;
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

  // The sync in the background: one run at a time (a second caller joins it), its state for the screens.
  const sync: SyncView = { phase: "idle", done: 0, total: null, startedAt: null, everSynced: false, error: null };
  let running: Promise<void> | null = null;
  let lastPing = 0;
  if (o.meter) {
    o.meter.onMove = () => {
      if (Date.now() - lastPing < PROGRESS_MS) return;
      lastPing = Date.now();
      ping("syncProgress");
    };
  }
  function syncView(): SyncView {
    const held = core.replica?.nextEpoch ?? 0n;
    const next = o.meter && o.meter.next > held ? o.meter.next : held;
    const total = o.meter?.last != null ? Number(o.meter.last) + 1 : null;
    return { ...sync, done: total !== null ? Math.min(Number(next), total) : Number(next), total };
  }
  function runSync(): Promise<void> {
    if (!open) return Promise.resolve();
    if (running) return running;
    Object.assign(sync, { phase: "syncing", startedAt: Date.now(), error: null });
    ping("syncState");
    const startedAt = Date.now();
    const work = core.sync().then(
      () => void Object.assign(sync, { phase: "synced", everSynced: true, error: null }),
      (e: unknown) => {
        Object.assign(sync, { phase: "failed", error: (e as { name?: string } | null)?.name === "SyncError" ? "check" : "network" });
        throw e;
      },
    );
    // over for the screens when it ends, or when nothing moved for stallMs (it may still land later)
    const stalled = new Promise<never>((_ok, fail) => {
      const timer = setInterval(() => {
        if (Date.now() - Math.max(startedAt, o.meter?.movedAt ?? 0) > stallMs) {
          clearInterval(timer);
          fail(new Error("the sync made no progress"));
        }
      }, 1_000);
      work.then(() => clearInterval(timer), () => clearInterval(timer));
    });
    const run: Promise<void> = Promise.race([work, stalled])
      .catch((e: unknown) => {
        if (sync.phase === "syncing") Object.assign(sync, { phase: "failed", error: "network" });
        throw e;
      })
      .finally(() => {
        if (running === run) running = null;
        ping("syncState");
      });
    // a run that ends after its stall still counts, and wakes the screens
    work.then(() => ping("syncState"), () => {});
    running = run;
    return run;
  }

  async function afterOpen() {
    open = true;
    hasMs = true;
    chosen = true;
    ping("walletReady");
    if (!address) {
      try {
        address = (await core.staticAddress()).text;
        await store.putAny(ADDRESS_KEY, address);
      } catch {
        address = null;
      }
    }
    ping("walletReady");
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
    state: () => (open && medium.target() ? "ready" : hasMs && chosen ? "locked" : "none"),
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
      on(listener) {
        local.add(listener);
        const off = core.on(listener);
        return () => {
          local.delete(listener);
          off();
        };
      },
      route: () => ({ oblivious: core.route().oblivious, notice: core.route().notice }),
      address: () => (open ? address ?? "" : ""),
      claim: (link: string) => core.claim(link) as Promise<SendResult>,
      exitDiluted: (x) => core.exitDiluted(x) as Promise<{ pieces: bigint[]; kept: bigint; results: SendResult[] }>,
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
  };
}

/** A scheduled send that only waits (pieces []) never deposits: its signer is never called. */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  sendDeposit: async () => {
    throw new Error("no deposit in a resumed or moved send");
  },
};
