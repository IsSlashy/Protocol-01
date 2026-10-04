/**
 * Our relayer (SD 8, D-V17), Node only. Principal goal (c): no stored record
 * joins an IP address, or its hash, to a submission, a transaction or a time
 * finer than the rate-limit window. The rate limiter lives in memory, keyed by
 * window, and forgets each window when it closes; logs carry no IP; the only
 * persistent store holds discreet submissions waiting for their slot, keyed by
 * a random id. Every answer is one fixed-size acknowledgment after one fixed
 * delay, real or cover, accepted or refused (M16); it never reports a result.
 */
import type { PublicKey } from '@solana/web3.js';
import { checkMigration, decodeMigration, type MigrationRequest } from '../migrate.js';
import { toHex } from '../felt.js';
import { randomBytes, type Csprng } from '../rng.js';
import type { KeyValueStore } from '../vault.js';
import { preUploadChecks, type CheckFailure, type RelayerPoolView } from './checks.js';
import { ACK_BYTES, ACK_DELAY_MS, decodeSubmission, SUBMISSION_BYTES, type Submission } from './submission.js';

export * from './submission.js';
export * from './checks.js';

/** The chain side of one flow (lease or tx A, 46 chunks, 8 fragments + 3 parts, pool tx). */
export interface FlowTransport {
  /** runs the whole flow; chunk and fragment sends fan out over the endpoint list; resolves with the pool tx signature */
  runFlow(sub: Submission, opts: { openNextTree: boolean; endpoints: readonly string[] }): Promise<string>;
  /** migrate_v1: the C7 uploads signed as buffer authority, then vp_migrate_v1; resolves with its signature */
  runMigration?(m: MigrationRequest): Promise<string>;
}

export interface RelayerConfig {
  /** fan-out endpoints (several providers; each provider's terms of service are an open item) */
  endpoints: readonly string[];
  transport: FlowTransport;
  view: () => Promise<RelayerPoolView>;
  verifyProof: (s: Submission) => boolean;
  /** claims: the signature check (relayer/claimSig.ts claimSigOk with the statement digest); without it a claim is refused */
  claimOk?: (s: Submission) => boolean;
  rng: Csprng;
  /** discreet window per epoch: [t_lo + E, t_hi - margin] in slots */
  epochSlots: bigint;
  store: KeyValueStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rateWindowMs?: number;
  ratePerWindow?: number;
  /** the OHTTP path's one global bucket per window (no client address there) */
  ohttpPerWindow?: number;
  log?: (line: string) => void;
  /** the relayer's key (fee payer and C7 buffer authority of a migration) */
  relayerKey?: PublicKey;
}

export interface Relayer {
  /** ip is used only by the in-memory limiter of the current window */
  submit(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** migrate_v1 request (one v1 note into v2): the same fixed answer after the same delay */
  migrate(ip: string, body: Uint8Array): Promise<Uint8Array>;
  /** M9: every field the relayer received, by name (never the IP: it is listed as received, not stored) */
  receivedFields(): readonly string[];
  /** releases discreet submissions whose slot has come */
  tick(slot: bigint): Promise<string[]>;
}

/** The limiter key of every submission that came through the OHTTP gateway. */
export const OHTTP_LIMIT_KEY = 'ohttp-gateway';

export function createRelayer(cfg: RelayerConfig): Relayer {
  const now = cfg.now ?? (() => Date.now());
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const windowMs = cfg.rateWindowMs ?? 60_000;
  const perWindow = cfg.ratePerWindow ?? 30;
  const log = cfg.log ?? (() => {});
  let limiterWindow = -1;
  let limiter = new Map<string, number>();
  const fields = new Set<string>();

  const ack = () => randomBytes(cfg.rng, ACK_BYTES);

  function allow(ip: string): boolean {
    const wdx = Math.floor(now() / windowMs);
    if (wdx !== limiterWindow) { limiterWindow = wdx; limiter = new Map(); }
    const c = (limiter.get(ip) ?? 0) + 1;
    limiter.set(ip, c);
    return c <= (ip === OHTTP_LIMIT_KEY ? cfg.ohttpPerWindow ?? 600 : perWindow);
  }

  const migrating = new Set<string>();
  async function handleMigration(body: Uint8Array): Promise<void> {
    let m: MigrationRequest;
    try { m = decodeMigration(body); } catch { log('refused: migration decode'); return; }
    fields.add('migration');
    if (!cfg.transport.runMigration || !cfg.relayerKey) { log('refused: migration not served'); return; }
    const view = await cfg.view();
    const fails = checkMigration(m, cfg.relayerKey, view.era, migrating);
    if (fails.length) { log(`refused: migration ${fails.join(',')}`); return; }
    const nf = toHex(m.args.nullifier);
    migrating.add(nf);
    try { await cfg.transport.runMigration(m); } catch (e) { log(`migration failed: ${(e as Error).message}`); } finally { migrating.delete(nf); }
  }

  async function handle(body: Uint8Array): Promise<void> {
    if (body.length !== SUBMISSION_BYTES) { log('refused: size'); return; }
    let sub: Submission;
    try { sub = decodeSubmission(body); } catch { log('refused: decode'); return; }
    for (const f of ['mode', 'kind', 'statement', 'proof', 'record_1', 'record_2', 'recipient']) fields.add(f);
    if (sub.kind === 'cover') return;
    const view = await cfg.view();
    const res = preUploadChecks(sub, view, cfg.verifyProof, cfg.claimOk);
    if (!res.ok) { log(`refused: ${res.failures.join(',')}`); return; }
    if (sub.mode === 'discreet') {
      const st = res.statement;
      if (view.slot >= st.tLo + cfg.epochSlots) { log('refused: discreet-late'); return; }
      const lo = st.tLo + cfg.epochSlots;
      const hi = st.tHi - view.marginSlots - view.stageSlots;
      if (hi < lo) { log('refused: discreet-window'); return; }
      const span = hi - lo + 1n;
      const r = BigInt('0x' + toHex(randomBytes(cfg.rng, 8))) % span;
      const id = toHex(randomBytes(cfg.rng, 16));
      await cfg.store.put(`discreet:${id}`, new TextEncoder().encode(JSON.stringify({ at: (lo + r).toString(), body: toHex(body) })));
      log('queued: discreet');
      return;
    }
    await run(sub, res.openNextTree, res.failures);
  }

  async function run(sub: Submission, openNextTree: boolean, _f: CheckFailure[]): Promise<void> {
    try {
      const sig = await cfg.transport.runFlow(sub, { openNextTree, endpoints: cfg.endpoints });
      log(`landed: ${sig}`);
    } catch (e) {
      log(`flow failed: ${(e as Error).message}`);
    }
  }

  return {
    async submit(ip, body) {
      const t0 = now();
      if (allow(ip)) {
        // the flow runs detached: the answer never waits for, nor reports, the outcome
        void handle(body).catch((e) => log(`error: ${(e as Error).message}`));
      } else {
        log('refused: rate');
      }
      const wait = ACK_DELAY_MS - (now() - t0);
      if (wait > 0) await sleep(wait);
      return ack();
    },
    async migrate(ip, body) {
      const t0 = now();
      if (allow(ip)) void handleMigration(body).catch((e) => log(`error: ${(e as Error).message}`));
      else log('refused: rate');
      const wait = ACK_DELAY_MS - (now() - t0);
      if (wait > 0) await sleep(wait);
      return ack();
    },
    receivedFields: () => [...fields],
    async tick(slot) {
      const out: string[] = [];
      for (const k of await cfg.store.keys()) {
        if (!k.startsWith('discreet:')) continue;
        const v = await cfg.store.get(k);
        if (!v) continue;
        const { at, body } = JSON.parse(new TextDecoder().decode(v)) as { at: string; body: string };
        if (BigInt(at) > slot) continue;
        await cfg.store.delete(k);
        const sub = decodeSubmission(Uint8Array.from(body.match(/../g)!.map((x) => parseInt(x, 16))));
        const view = await cfg.view();
        const res = preUploadChecks(sub, view, cfg.verifyProof, cfg.claimOk);
        if (!res.ok) { log(`refused at release: ${res.failures.join(',')}`); continue; }
        await run(sub, res.openNextTree, []);
        out.push(k);
      }
      return out;
    },
  };
}
