/**
 * Option d (founder pick 2026-10-15; wallet-2026-11-04): between pool-core's one-time deposit signer
 * (chain/oneTimeSigner.ts: it asks the screen to show a funding, updates it at every balance read, closes it when the
 * deposit ends) and the screens, which subscribe. One funding at a time, as deposits go one at a time. Framework-free,
 * so it is tested without React.
 */
import { solanaPayUrl } from "@protocol-01/pool-core/envelope";
import type { FundingProgress, FundingRequest, FundingView } from "@protocol-01/pool-core/envelope/chain";
import type { OneTimeFundingView } from "@/envelope-runtime/lib/pay-v2/core";

export interface FundingStore {
  show(req: FundingRequest): FundingView;
  current(): OneTimeFundingView | null;
  subscribe(listener: () => void): () => void;
}

export function fundingStore(): FundingStore {
  let cur: OneTimeFundingView | null = null;
  const listeners = new Set<() => void>();
  const ping = () => {
    for (const l of [...listeners]) l();
  };
  return {
    show(req) {
      let stop: () => void = () => {};
      const stopped = new Promise<void>((ok) => {
        stop = ok;
      });
      let closed = false;
      // the request shows at once, for the whole amount, before the first balance read answers
      const at = (p: FundingProgress | null): OneTimeFundingView => ({
        address: req.address,
        need: req.need,
        door: req.door,
        held: p ? p.held : 0n,
        state: p ? p.state.kind : "waiting",
        ask: p ? p.ask : req.need,
        url: p ? p.url : solanaPayUrl(req.address, req.need),
        stop: () => stop(),
      });
      cur = at(null);
      ping();
      return {
        update(p) {
          if (closed) return;
          cur = at(p);
          ping();
        },
        stopped,
        close() {
          if (closed) return;
          closed = true;
          if (cur?.address === req.address) cur = null;
          ping();
        },
      };
    },
    current: () => cur,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** Words mode: whether this browser keeps a words-mode balance (an IndexedDB store named pool-core WORDS_STORE_PREFIX). */
export async function wordsBalanceOnDevice(prefix: string, idb: Pick<IDBFactory, "databases"> | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB): Promise<boolean> {
  if (!idb?.databases) return false;
  try {
    return (await idb.databases()).some((d) => !!d.name && d.name.startsWith(prefix));
  } catch {
    return false;
  }
}
