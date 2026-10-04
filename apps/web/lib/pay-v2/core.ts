/**
 * The part of the client core (lane wp9core, @protocol-01/pool-core, COORD wp9core-api.md) the classic screens call,
 * as local types with the core's own names and shapes (packages/pool-core/src/wallet/types.ts, guard.ts, routing.ts
 * on branch v2-wp9core). The web app does not import the package here; the integration wires the real wallet in
 * lib/pay-v2/wire.ts. `planDeposit` is the note's name for a call the core does not have yet (planTopUp is its pure
 * helper); the top-up screen falls back to splitting the amount into the pool's doors itself when it is absent.
 */

export interface GuardReason {
  code: string;
  blocking: boolean;
  crowd?: number;
  detail: string;
}

export interface GuardVerdict {
  verdict: "send" | "discreet" | "hold";
  /** the smallest crowd any check found (distinct funding addresses) */
  crowd: number;
  threshold: number;
  reasons: GuardReason[];
  /** expected wait at the current entry rate; null when the rate is zero */
  waitSeconds: number | null;
  youngNote: boolean;
}

export interface Route {
  route: "v1" | "v2" | "refused";
  reason?: string;
  v1NoteId?: string;
  needsDeposit?: boolean;
  migration?: { v1NoteId: string; residual: string };
}

export type Payee = { kind: "request"; text: string } | { kind: "address"; address: string };

export interface PaymentPlan {
  id: string;
  route: Route;
  amount: bigint;
  to: Payee;
  guard: GuardVerdict;
  fee: bigint;
  abandonLamports: bigint;
  youngNoteWarning?: string;
}

export interface PreparedPayment {
  plan: PaymentPlan;
  proofStartedAt: number;
  cancel(): void;
}

export interface SendResult {
  planId: string;
  attempts: number;
  slot: bigint;
}

export interface BackupState {
  backedLamports: bigint;
  unbackedLamports: bigint;
  notInOnlineCopyLamports: bigint;
  lastBackupAt: number | null;
  warning: boolean;
  blockNewNotes: boolean;
}

export interface BalanceView {
  totalLamports: bigint;
  v1: { notes: { id: string; lamports: bigint }[]; lamports: bigint };
  v2: { ready: bigint; maturing: { id: string; v: bigint; secondsLeft: number; crowd: number }[]; lamports: bigint };
  backup: BackupState;
}

export interface PoolParamsView {
  F: bigint;
  V_min: bigint;
  V_exit: bigint;
  C_note: bigint;
  doors: readonly bigint[];
}

export interface DepositPlan {
  pieces: bigint[];
  spreadSeconds: number[];
}

export interface DepositSigner {
  address: string;
  sendDeposit(door: bigint, x: Uint8Array): Promise<string>;
}

export interface StyxWalletView {
  balance(): BalanceView;
  poolParams(): PoolParamsView;
  planPayment(o: { to: Payee; amountLamports: bigint; source?: "v2-balance" | "public-wallet" | "v1-note" | "auto" }): PaymentPlan;
  prepare(plan: PaymentPlan): Promise<PreparedPayment>;
  send(pp: PreparedPayment, o?: { mode?: "immediate" | "discreet" }): Promise<SendResult>;
  createRequest(o?: { amountLamports?: bigint }): Promise<{ id: string; text: string }>;
  planDeposit?(o: { targetLamports: bigint }): DepositPlan;
  deposit(door: bigint, signer: DepositSigner): Promise<string>;
  on(listener: (e: { kind: string }) => void): () => void;
}
