"use client";

import { Component, useEffect, useState, type ReactNode } from "react";
import { Connection, Keypair } from "@solana/web3.js";
import StyxShell from "../../_styx/StyxShell";
import StyxCalmGround from "../../_styx/StyxCalmGround";
import { WalletProvider } from "@/components/WalletProvider";
import Stepper from "@/components/pay/Stepper";
import ChainCoinSelector from "@/components/pay/ChainCoinSelector";
import PoolPanel from "@/components/pay/PoolPanel";
import SubscribePanel from "@/components/pay/SubscribePanel";
import SubscriptionsPanel from "@/components/pay/SubscriptionsPanel";
import SendForm from "@/components/pay/SendForm";
import ReceivePanel from "@/components/pay/ReceivePanel";
import { ALL_ASSETS, getAdapter } from "@/lib/privacy/chains";
import type { DerivedIdentity } from "@/lib/privacy/chains/types";
import { HoldDialogPreview, holdSections } from "./HoldPreview";
/* The app's own sheet, which PayApp loads for /app and the landing. The
   panels here are mounted without PayApp (lib/analyticsScope.test.ts derives
   the private routes from what imports PayApp), so the sheet is imported by
   itself: a preview without it would show panels no visitor ever sees. If the
   sheet moves, this line moves with PayApp's. */
import "@/components/pay/styx-app.css";

/**
 * /dev/panels: DESIGN PREVIEW ONLY, development builds only.
 *
 * The pay panels can only be reached in the real app behind a connected
 * wallet and a signature, which no screenshot tool has. This route mounts
 * every panel side by side with inert props (a random owner, no signer, a
 * devnet connection) so their look can be checked against the rest of the
 * site without a wallet. Nothing here can move funds: `signOne` is null and
 * the owner key is thrown away on every load. Not found in production: the
 * route's page.tsx (a server component) answers before this file is loaded,
 * and imports it in development builds only.
 *
 * Since 2026-09-30 it previews the panels the way the redesigned site frames
 * them: over /app's calm river (StyxCalmGround), each panel on a sheet in the
 * `styx-pay` skin, and a switch between the two grounds the skin follows,
 * paper (the landing, /app) and ink (a `styx-ink` block), so one visit checks
 * both. The old WebGL field (StyxField) was deleted on 2026-09-30.
 *
 * 2026-11-19 (hold part 2): `?only=hold` shows the screens of the hold on money just added alone, on a stand-in
 * wallet (HoldPreview.tsx), and `?only=hold-dialog` / `?only=hold-dialog-request` the forced send's dialog; the
 * other panels are then not mounted, so that view reads nothing from devnet.
 */

class Boundary extends Component<{ name: string; children: ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { err: e.message };
  }
  render() {
    if (this.state.err) {
      return <p className="text-xs text-p01-red">{this.props.name}: {this.state.err}</p>;
    }
    return this.props.children;
  }
}

const owner = Keypair.generate().publicKey;
const meta = "p01pq:preview";

type Ground = "paper" | "ink";

export default function PanelsPreview() {
  const [ground, setGround] = useState<Ground>("paper");
  // read after mount (the server's draw has no query): null until then, "" when there is none
  const [only, setOnly] = useState<string | null>(null);
  useEffect(() => setOnly(new URLSearchParams(window.location.search).get("only") ?? ""), []);
  // `&w=400` (hold repair, copy review M9): the hold's screens in a column of that width. Headless Chrome on Windows
  // will not open a window under 500 px, so a narrow phone is drawn as a narrow column in a 500 px window (still under
  // the `sm` breakpoint); the transform makes the dialog's fixed overlay fill the column, not the window.
  const [narrow, setNarrow] = useState(0);
  useEffect(() => setNarrow(Number(new URLSearchParams(window.location.search).get("w")) || 0), []);
  // (the partner's funding tab is not previewed here: importing it would make this route one that mounts the prover,
  // which __tests__/lib/isolationHeaders.test.ts rightly asks to be cross-origin isolated)
  // `&s=3-5`: only those sections of ?only=hold (from 0), so one screenshot holds a few screens at a readable size
  const [range, setRange] = useState([0, 99]);
  useEffect(() => {
    const m = /^(\d+)-(\d+)$/.exec(new URLSearchParams(window.location.search).get("s") ?? "");
    if (m) setRange([Number(m[1]), Number(m[2])]);
  }, []);
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const adapter = getAdapter("solana");
  const asset = ALL_ASSETS.find((a) => a.status === "live") ?? ALL_ASSETS[0]!;
  const identity = { chain: "solana", address: owner.toBase58() } as unknown as DerivedIdentity;
  const sheet = ground === "ink" ? "styx-panel styx-ink" : "styx-panel styx-paper";
  const section = (title: string, node: ReactNode) => (
    <section className="mx-auto w-full max-w-5xl">
      <p className="styx-overline" style={{ marginBottom: "0.75rem", color: "var(--styx-paper)" }}>
        {title}
      </p>
      <div className={sheet} style={{ padding: "1.5rem" }}>
        {/* The two hooks PayApp puts around the panels: the skin and the app's sheet. */}
        <div className="styx-pay">
          <div className="styx-app">{node}</div>
        </div>
      </div>
    </section>
  );

  if (only === null) return null;
  if (only.startsWith("hold"))
    return (
      <StyxShell>
        <StyxCalmGround />
        <div
          className="styx-container"
          style={{ paddingBlock: "2rem", display: "grid", gap: "2.5rem", ...(narrow ? { width: narrow, maxWidth: narrow, marginInline: 0, paddingInline: "0.75rem", transform: "translateZ(0)", minHeight: 900 } : {}) }}
        >
          <p className="styx-overline" style={{ margin: 0, color: "var(--styx-paper)" }}>
            dev · the hold, preview on a stand-in wallet · nothing here is live
          </p>
          {only === "hold" ? holdSections().slice(range[0], range[1] + 1).map(([title, node]) => <Boundary key={title} name={title}>{section(title, node)}</Boundary>) : section("hold · the forced send's dialog", <HoldDialogPreview afterRequest={only === "hold-dialog-request"} old={only.endsWith("-old")} kind={only.startsWith("hold-dialog-own") ? "own" : only === "hold-dialog-move" ? "move" : "payment"} />)}
        </div>
      </StyxShell>
    );

  return (
    <StyxShell>
      <StyxCalmGround />
      <WalletProvider network="devnet">
        <div className="styx-container" style={{ paddingBlock: "2rem", display: "grid", gap: "2.5rem" }}>
          <div
            className="styx-paper"
            style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "1rem", padding: "1rem 1.25rem" }}
          >
            <p className="styx-overline" style={{ margin: 0 }}>
              dev · panels preview · nothing here is live
            </p>
            <div className="styx-tabs" role="tablist" aria-label="Ground" style={{ position: "static", marginLeft: "auto" }}>
              {(["paper", "ink"] as const).map((g) => (
                <button
                  key={g}
                  type="button"
                  role="tab"
                  aria-selected={ground === g}
                  onClick={() => setGround(g)}
                >
                  {g}
                </button>
              ))}
            </div>
          </div>
          {section("stepper + asset", (
            <div className="space-y-4">
              <Stepper current={1} />
              <ChainCoinSelector assets={ALL_ASSETS} selected={asset} onSelect={() => undefined} />
              <div className="inline-flex flex-wrap rounded-lg border border-p01-border bg-p01-surface p-1">
                {["Envoyer", "Recevoir", "Blinder", "S’abonner", "Abonnements"].map((label, i) => (
                  <span key={label} className={i === 3 ? "rounded-md bg-p01-text px-3 py-1.5 text-sm font-medium text-p01-void" : "rounded-md px-3 py-1.5 text-sm font-medium text-p01-text-muted"}>{label}</span>
                ))}
              </div>
              <div className="flex flex-wrap gap-3">
                <button className="btn-primary">Signer pour créer vos clés</button>
                <button className="btn-secondary">Rafraîchir</button>
                <button className="btn-ghost">Déconnecter</button>
              </div>
            </div>
          ))}
          {section("blinder (PoolPanel)", (
            <Boundary name="PoolPanel"><PoolPanel token="SOL" meta={meta} owner={owner} connection={connection} signOne={null} /></Boundary>
          ))}
          {section("s’abonner (SubscribePanel)", (
            <Boundary name="SubscribePanel"><SubscribePanel meta={meta} owner={owner} connection={connection} signOne={null} token="SOL" /></Boundary>
          ))}
          {section("abonnements (SubscriptionsPanel)", (
            <Boundary name="SubscriptionsPanel"><SubscriptionsPanel meta={meta} owner={owner} connection={connection} /></Boundary>
          ))}
          {section("envoyer (SendForm)", (
            <Boundary name="SendForm"><SendForm adapter={adapter} asset={asset} meta={meta} owner={owner} /></Boundary>
          ))}
          {section("recevoir (ReceivePanel)", (
            <Boundary name="ReceivePanel"><ReceivePanel adapter={adapter} identity={identity} destination={owner.toBase58()} meta={meta} owner={owner} /></Boundary>
          ))}
        </div>
      </WalletProvider>
    </StyxShell>
  );
}
