import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/envelope/chain';
import { connectionMirrorRpc, memoryRecordStore, rawRpcOf, rpcEpochSource, type MirrorRpc } from '@protocol-01/pool-core/envelope/mirror-rpc';
import { encodeWindow, type Mirror } from '@protocol-01/pool-core/mirror';

// The first finalized transaction of this program on devnet. Window boundaries are stable across restarts.
const FIRST_SLOT = 527_429_030;
const EPOCH_SLOTS = 750;
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

async function openArchive(endpoint: string) {
  const raw = rawRpcOf(endpoint, { tries: 2 });
  const [genesis, config] = await Promise.all([
    raw('getGenesisHash', []),
    raw('getAccountInfo', [pdas.config(0n).toBase58(), { encoding: 'base64', commitment: 'finalized' }]),
  ]);
  const value = (config as { value?: { owner: string; data: [string, string] } } | null)?.value;
  const data = Buffer.from(value?.data[0] ?? '', 'base64');
  if (genesis !== DEVNET_GENESIS || value?.owner !== ZK_SHIELDED.toBase58() || data.length < 144 ||
      data.toString('ascii', 0, 7) !== 'P1V2CFG' || data.readBigUInt64LE(8) !== 0n || data.readBigUInt64LE(136) !== BigInt(EPOCH_SLOTS)) {
    throw new Error('Envelope devnet pool configuration mismatch');
  }
  return connectionMirrorRpc({ rpcEndpoint: endpoint }, raw);
}

const archives = new Map<string, Promise<MirrorRpc>>();

/**
 * The archive RPC (the first of P01_V2_RPC_URLS, else P01_FUNDER_RPC) and the second RPC that cross-checks a window
 * before the edge keeps it (F5, 2026-11-30: STYX_ENVELOPE_CHECK_RPC_URL; off when absent or equal to the first).
 */
export function envelopeEndpoints(env: Record<string, string | undefined> = process.env): { primary?: string; check?: string } {
  const primary = (env.P01_V2_RPC_URLS ?? '').split(',')[0].trim() || env.P01_FUNDER_RPC?.trim() || undefined;
  const check = (env.STYX_ENVELOPE_CHECK_RPC_URL ?? '').trim();
  return { primary, check: check && check !== primary ? check : undefined };
}

/** One finalized head and one signature pagination per request, including a whole range of 256 windows. */
export async function envelopeMirror(endpoint = envelopeEndpoints().primary): Promise<Mirror> {
  if (!endpoint) throw new Error('Envelope archive RPC unavailable');
  let archive = archives.get(endpoint);
  if (!archive) {
    archive = openArchive(endpoint).catch(error => { archives.delete(endpoint); throw error; });
    archives.set(endpoint, archive);
  }
  const rpc = await archive;
  const slot = await rpc.finalizedSlot();
  if (!Number.isSafeInteger(slot) || slot < FIRST_SLOT) throw new Error('Invalid finalized devnet slot');
  const pages = new Map<string, ReturnType<MirrorRpc['signatures']>>();
  const source = rpcEpochSource({
    ...rpc,
    finalizedSlot: async () => slot,
    signatures(program, options) {
      const key = options.before ?? '';
      const page = pages.get(key) ?? rpc.signatures(program, options);
      pages.set(key, page);
      return page;
    },
  }, { firstSlot: FIRST_SLOT, epochSlots: EPOCH_SLOTS, records: memoryRecordStore() });
  const last = await source.lastCompletedEpoch();
  return {
    lastCompletedEpoch: async () => last,
    async window(epoch) {
      if (epoch < 0n || epoch > last) throw new Error('epoch not completed');
      return encodeWindow(epoch, await source.events(epoch));
    },
  };
}
