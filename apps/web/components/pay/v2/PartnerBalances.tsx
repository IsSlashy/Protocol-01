"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { partnerBalanceWords } from "@protocol-01/pool-core/keys";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { formatSol } from "@/lib/pay-v2/amount";
import { errorKey } from "@/lib/pay-v2/errors";
import { scheduleSend, type Scheduled, type ScheduleState } from "@/lib/pay-v2/scheduled";
import type { DepositSigner, StyxWalletView } from "@/lib/pay-v2/core";
import { integrators, type Integrator } from "@/lib/embed/integrators";
import HeldMove from "./HeldMove";

/** a sweep never deposits: it moves what the partner balance already holds */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  funders: async () => [],
  sendDeposit: async () => {
    throw new Error("a sweep makes no deposit");
  },
};

type Row =
  | { integrator: Integrator; phase: "opening" | "syncing" }
  // moving: what a sweep took, said once it landed (the balance itself reads 0 by then); set, no second sweep
  | { integrator: Integrator; phase: "ready"; wallet: StyxWalletView; ready: bigint; maturing: bigint; unclaimed: number; run?: ScheduleState; moving?: bigint }
  | { integrator: Integrator; phase: "failed"; reason: string };

/**
 * /app, Advanced (sdkv2-2026-10-17, founder pick): the balances this balance's 24 words can open on the partner sites
 * Styx knows (one per integrator, pool-core partnerBalanceWords), each opened here in memory on the user's request,
 * shown, and moved into this balance with one button: a private payment to a request of this balance, through the
 * usual guard (a hold waits). For a partner site that is gone, or a browser that lost its frame. Nothing is kept.
 *
 * QP6 (founder 2026-11-19): a sweep the hold on money just added holds shows the hold line and "Move it now" behind
 * the forced send's dialog (HeldMove), not the generic wait. Part 6 (D63, D64): the sweep is queued and goes by itself,
 * with its arrival estimate; "Move it now" sits inside the hold line's unfolded detail.
 */
export default function PartnerBalances() {
  const t = useT();
  const { wallet, privateBalance, partnerBalance } = usePayV2();
  const [rows, setRows] = useState<Row[] | null>(null);
  const opened = useRef<{ close(): void }[]>([]);
  const runs = useRef<Scheduled[]>([]);
  // the sweep running for each partner balance, to hand it the forced send's confirmation
  const runOf = useRef(new Map<string, Scheduled>());
  // one sweep per partner balance at a time, held before the first await (a double click moves once)
  const sweeping = useRef(new Set<string>());
  useEffect(
    () => () => {
      for (const r of runs.current) r.cancel();
      for (const o of opened.current) o.close();
    },
    [],
  );
  if (!wallet || !privateBalance || !partnerBalance || privateBalance.signToOpen || privateBalance.cannotOpen) return null;

  const set = (id: string, row: Row) => setRows((rs) => (rs ?? []).map((r) => (r.integrator.id === id ? row : r)));

  async function look() {
    const list = integrators();
    setRows(list.map((integrator) => ({ integrator, phase: "opening" })));
    const words = await privateBalance!.words();
    for (const integrator of list) {
      try {
        const derived = partnerBalanceWords(words, integrator.id);
        const p = await partnerBalance!.open(derived);
        derived.fill("");
        opened.current.push(p);
        set(integrator.id, { integrator, phase: "syncing" });
        void watch(integrator, p.wallet);
      } catch (e) {
        set(integrator.id, { integrator, phase: "failed", reason: t(errorKey(e, "generic")) });
      }
    }
    words.fill("");
  }

  /** shows the balance once its first sync ends, then again at each of its events */
  async function watch(integrator: Integrator, w: StyxWalletView) {
    for (let i = 0; i < 900 && !(w.syncState?.().everSynced ?? true); i++) await new Promise((r) => setTimeout(r, 1_000));
    const show = () => {
      const b = w.balance();
      const unclaimed = (w.claimRefunds?.() ?? []).filter((c) => !c.claimed).length;
      setRows((rs) =>
        (rs ?? []).map((r) =>
          r.integrator.id === integrator.id
            ? {
                integrator,
                phase: "ready",
                wallet: w,
                ready: b.v2.ready,
                maturing: b.v2.maturing.reduce((s, n) => s + n.v, 0n),
                unclaimed,
                run: r.phase === "ready" ? r.run : undefined,
                moving: r.phase === "ready" ? r.moving : undefined,
              }
            : r,
        ),
      );
    };
    show();
    w.on(show);
  }

  async function sweep(row: Extract<Row, { phase: "ready" }>) {
    const id = row.integrator.id;
    if (sweeping.current.has(id)) return;
    sweeping.current.add(id);
    const params = row.wallet.poolParams();
    const amount = row.ready - params.F;
    setRows((rs) => (rs ?? []).map((r) => (r.integrator.id === id && r.phase === "ready" ? { ...r, moving: amount } : r)));
    try {
      const req = await wallet!.createRequest({ amountLamports: amount });
      const run = scheduleSend({
        wallet: row.wallet,
        signer: NO_DEPOSIT,
        to: { kind: "request", text: req.text },
        amountLamports: amount,
        pieces: [],
        // review F6: this balance made the request a moment ago, for this sweep: no request sight in the partner one
        ownMove: true,
        onState: (st) => {
          // over (landed, stopped or cancelled): a later look may move what arrives since
          if (st.phase === "sent" || st.phase === "failed" || st.phase === "cancelled") sweeping.current.delete(id);
          setRows((rs) => (rs ?? []).map((r) => (r.integrator.id === id && r.phase === "ready" ? { ...r, run: st } : r)));
        },
      });
      runs.current.push(run);
      runOf.current.set(id, run);
    } catch (e) {
      sweeping.current.delete(id);
      set(row.integrator.id, { integrator: row.integrator, phase: "failed", reason: t(errorKey(e, "sendGeneric")) });
    }
  }

  return (
    <div className="styx-tool-row" data-testid="v2-partner-balances">
      <div className="min-w-0 space-y-2">
        <p className="styx-tool-title">{t("v2.partners.title")}</p>
        <p className="styx-tool-note">{t("v2.partners.note")}</p>
        {rows === null ? (
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void look()} data-testid="v2-partner-look">
            {t("v2.partners.look")}
          </button>
        ) : (
          rows.map((r) => (
            <PartnerRow key={r.integrator.id} row={r} onSweep={sweep} onForce={(sentence) => runOf.current.get(r.integrator.id)?.forceNow(sentence, "sweep")} onStop={() => runOf.current.get(r.integrator.id)?.cancel()} />
          ))
        )}
      </div>
    </div>
  );
}

function PartnerRow({ row, onSweep, onForce, onStop }: { row: Row; onSweep: (r: Extract<Row, { phase: "ready" }>) => void; onForce: (sentence: string) => void; onStop: () => void }) {
  const t = useT();
  const name = row.integrator.name;
  if (row.phase !== "ready") {
    if (row.phase === "failed") return <p className="styx-tool-note text-p01-red">{t("v2.partners.failed").replace("{name}", name).replace("{reason}", row.reason)}</p>;
    return (
      <p className="styx-tool-note flex items-center gap-1.5" role="status">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.partners.reading").replace("{name}", name)}
      </p>
    );
  }
  const params = row.wallet.poolParams();
  const movable = row.ready - params.F;
  const run = row.run;
  let line: string | null = null;
  if (run?.phase === "waiting") line = t("v2.partners.waiting");
  else if (run?.phase === "leaving") line = t("v2.schedule.leaving");
  else if (!run && row.moving !== undefined) line = t("v2.partners.waiting");
  return (
    <div className="space-y-1" data-testid={`v2-partner-${row.integrator.id}`}>
      <p className="styx-tool-note">
        {t("v2.partners.row").replace("{name}", name).replace("{amount}", formatSol(row.ready))}
        {row.maturing > 0n && ` ${t("v2.partners.maturing").replace("{amount}", formatSol(row.maturing))}`}
        {row.unclaimed > 0 && ` ${t("v2.partners.unclaimed").replace("{n}", String(row.unclaimed))}`}
      </p>
      {run?.phase === "sent" ? (
        <p className="styx-tool-note text-p01-cyan" data-testid="v2-partner-moved">{t("v2.partners.moved").replace("{amount}", formatSol(row.moving ?? movable))}</p>
      ) : run?.phase === "failed" ? (
        <p className="styx-tool-note text-p01-red">{t("v2.partners.failed").replace("{name}", name).replace("{reason}", t(errorKey(run.error, "sendGeneric")))}</p>
      ) : run?.phase === "waiting" && run.reason === "hold" ? (
        <HeldMove hold={run.hold} estimate={run.estimate} onForce={onForce} onStop={onStop} testid={`v2-partner-held-${row.integrator.id}`} />
      ) : line ? (
        <p className="styx-tool-note flex items-center gap-1.5" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {line}
        </p>
      ) : row.ready === 0n ? null : movable >= params.V_min ? (
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => onSweep(row)} data-testid="v2-partner-sweep">
          {t("v2.partners.sweep").replace("{amount}", formatSol(movable))}
        </button>
      ) : (
        <p className="styx-tool-note">{t("v2.partners.tooSmall").replace("{min}", formatSol(params.V_min + params.F))}</p>
      )}
    </div>
  );
}
