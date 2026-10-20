/**
 * PayApp — gate 1, the connect screen, and the doors it offers.
 *
 * THIS FILE EXISTS BECAUSE THE GATE WAS ONCE CLOSED BY A CORRECT ARGUMENT.
 *
 * On 2026-08-17 every door but the P01 extension was removed here, reasoning
 * that a buyer who connects an external wallet is a buyer whose deposit can
 * name them. The reasoning is right and is unchanged. What it did in practice
 * was different: a browser without the extension got a screen that said so and
 * stopped, so shield, subscribe and the whole /pay app were unreachable rather
 * than public. Nothing was made private by it — the walk it avoids is still two
 * RPC calls — and the honest disclosure that would have described the linkage
 * never rendered, because nothing ever completed.
 *
 * So the assertions below are about REACHABILITY, not preference:
 *
 *   1. A browser that has Phantom can connect it. That is the regression that
 *      cost the product its entire entry path, and it is the first test.
 *   2. The P01 extension still LEADS. Order is the argument, and a fallback
 *      that quietly becomes the default would undo the point of the fold.
 *   3. A wallet the browser does not actually have is never offered — a button
 *      that opens a download page reads as a broken connect.
 *
 * The screen used to carry a sentence about what connecting an external wallet
 * costs. It was removed on 2026-08-19: the founder's call is that a disclosure
 * which does not remove the linkage is a layer, not a fix, and the classic
 * screen is the one that ships. Nothing here asserts that copy any more.
 *
 * `useWallet` is stubbed because the gate is a pure function of what the
 * adapter reports; the heavy panels are stubbed because they only mount after
 * the gate and would pull a Web Worker into jsdom.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const select = vi.fn();
let walletState: {
  wallets: Array<{ adapter: { name: string; icon?: string; connected?: boolean }; readyState: string }>;
  connected: boolean;
};

vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => ({
    publicKey: null,
    connected: walletState.connected,
    signMessage: undefined,
    signTransaction: undefined,
    signAllTransactions: undefined,
    disconnect: vi.fn(),
    wallets: walletState.wallets,
    select,
  }),
  useConnection: () => ({ connection: { rpcEndpoint: "http://localhost:8899" } }),
}));

// Everything behind the gate. None of it mounts while disconnected; stubbing it
// keeps a Worker and a pool scan out of this test rather than out of the app.
vi.mock("@/lib/privacy/workerClient", () => ({ initStealthWorker: vi.fn() }));
vi.mock("@/components/pay/SendForm", () => ({ default: () => null }));
vi.mock("@/components/pay/ReceivePanel", () => ({ default: () => null }));
vi.mock("@/components/pay/PoolPanel", () => ({ default: () => null }));
vi.mock("@/components/pay/SubscribePanel", () => ({ default: () => null }));
vi.mock("@/components/pay/SubscriptionsPanel", () => ({ default: () => null }));
vi.mock("@/components/pay/P01ConnectModal", () => ({ default: () => null }));

import PayApp from "@/components/pay/PayApp";

const phantom = {
  adapter: { name: "Phantom", icon: "data:image/svg+xml,<svg/>", connected: false },
  readyState: "Installed",
};
const p01 = {
  adapter: { name: "Protocol 01", connected: false },
  readyState: "Installed",
};

beforeEach(() => {
  select.mockClear();
  walletState = { wallets: [], connected: false };
});

describe("the connect gate offers every door the browser actually has", () => {
  it("offers Phantom when Phantom is installed, and selecting it connects", async () => {
    walletState.wallets = [phantom];
    render(<PayApp />);

    const button = screen.getByRole("button", { name: /connect phantom/i });
    await userEvent.click(button);

    // `select()` alone is the whole connect — the adapter connects on selection,
    // which is why there is no second step and no modal to assert.
    expect(select).toHaveBeenCalledWith("Phantom");
  });

  it("still leads with the P01 extension when both are installed", () => {
    walletState.wallets = [phantom, p01];
    render(<PayApp />);

    const p01Button = screen.getByRole("button", { name: /connect the p01 extension/i });
    const phantomButton = screen.getByRole("button", { name: /connect phantom/i });

    // Order is the argument: the product's own wallet is first in the document,
    // the external one sits under it.
    expect(p01Button.compareDocumentPosition(phantomButton)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("never offers a wallet the browser does not have", () => {
    walletState.wallets = [{ adapter: { name: "Solflare" }, readyState: "NotDetected" }];
    render(<PayApp />);

    expect(screen.queryByRole("button", { name: /connect solflare/i })).toBeNull();
  });

  it("does not leave a buyer with no extension at a dead end", () => {
    walletState.wallets = [phantom];
    render(<PayApp />);

    // 2026-10-02: with a wallet to press, the notice about the paused extension
    // is gone; the wallets sit under "Select wallet".
    expect(screen.queryByText(/no wallet found/i)).toBeNull();
    expect(screen.getByText(/select wallet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /connect phantom/i })).toBeInTheDocument();
  });

  it("says so honestly when there is genuinely nothing to connect", () => {
    walletState.wallets = [];
    render(<PayApp />);

    expect(screen.getByText(/no wallet found/i)).toBeInTheDocument();
    // ⚠️ WORDING UPDATED 2026-08-21 with the copy it asserts. The notice used to
    // read "no OTHER wallet announced itself", which framed the P01 extension as
    // the default and every real wallet as the alternative — backwards for a
    // public test, where the tester arrives with Phantom and no extension. What
    // must not change is that a browser with nothing installed is TOLD so
    // instead of being shown a button that cannot work.
    // 2026-09-12: the notice is two short sentences now (founder: no
    // cluttering detail) — but it still TELLS the visitor, and still names
    // the two things that would make a button appear.
    // 2026-10-02: one sentence, naming Phantom or any Solana wallet (the
    // extension is paused, so it is no longer offered as the fix).
    expect(screen.getByText(/install phantom or another solana wallet, then reload/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^connect /i })).toBeNull();
  });
});

describe("the asset with the v2 switch (founder 2026-10-04: SOL only)", () => {
  it("ON: no asset before a wallet connects, no picker, no USDC anywhere", () => {
    // v2 is SOL only, and since 2026-10-08 (spizz/landing-tweaks) no asset shows before step 3, as in v1; main
    // showed a static SOL label above the steps.
    vi.stubEnv("NEXT_PUBLIC_STYX_V2", "1");
    walletState = { wallets: [phantom], connected: false };
    const { container } = render(<PayApp />);
    expect(screen.queryByTestId("v2-asset")).toBeNull();
    expect(container.querySelector(".styx-app-asset")).toBeNull();
    expect(container.querySelector("button[aria-expanded]")).toBeNull();
    expect(container.textContent).not.toMatch(/USDC|USD Coin/);
    vi.unstubAllEnvs();
  });

  it("OFF: no asset before a wallet connects; the picker waits in the step-3 toolbar", () => {
    // Since 2026-10-02 (spizz/landing-tweaks) the v1 picker no longer floats above the connect gate.
    walletState = { wallets: [phantom], connected: false };
    const { container } = render(<PayApp />);
    expect(screen.queryByTestId("v2-asset")).toBeNull();
    expect(container.querySelector("button[aria-expanded]")).toBeNull();
  });
});
