/**
 * Transaction v1 envelopes (SIMD-0385, 4,096 bytes; the gate is active on
 * devnet, apps/web/lib/privacy/pool/txv1.ts) for the flow's transactions: a
 * 3,840-byte write_chunk does not fit a 1,232-byte legacy transaction. A v1
 * message declares its compute and loaded-accounts limits in its config, so
 * ComputeBudget instructions are folded into it. Signed by the caller (raw
 * ed25519 over the message bytes).
 */
import {
  AccountRole, address, appendTransactionMessageInstruction, compileTransaction, createTransactionMessage,
  getTransactionEncoder, pipe, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, type Blockhash, type Instruction, type SignatureBytes,
} from '@solana/kit';
import { ComputeBudgetProgram, type PublicKey, type TransactionInstruction } from '@solana/web3.js';

export const V1_MAX_WIRE_BYTES = 4_096;
const LOADED_LIMIT = 4 * 1024 * 1024;

export interface Lifetime { blockhash: string; lastValidBlockHeight: number }

function role(isSigner: boolean, isWritable: boolean): AccountRole {
  if (isSigner) return isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER;
  return isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
}

/** The unsigned v1 message for these instructions; the payer is the only signer. */
export function compileV1(ixs: TransactionInstruction[], payer: PublicKey, life: Lifetime, priorityFeeLamports = 0n): { messageBytes: Uint8Array; signers: string[] } {
  let cu = 200_000;
  const body: Instruction[] = [];
  for (const ix of ixs) {
    if (ix.programId.equals(ComputeBudgetProgram.programId)) {
      if (ix.data[0] === 2) cu = ix.data.readUInt32LE(1);
      continue;
    }
    body.push({
      programAddress: address(ix.programId.toBase58()),
      accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: role(k.isSigner, k.isWritable) })),
      data: new Uint8Array(ix.data),
    });
  }
  const fp = address(payer.toBase58());
  let m = pipe(
    createTransactionMessage({ version: 1 }),
    (x) => setTransactionMessageFeePayer(fp, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: life.blockhash as Blockhash, lastValidBlockHeight: BigInt(life.lastValidBlockHeight) }, x),
  );
  for (const ix of body) m = appendTransactionMessageInstruction(ix, m) as unknown as typeof m;
  const withCfg = setTransactionMessageConfig({ computeUnitLimit: cu, loadedAccountsDataSizeLimit: LOADED_LIMIT, priorityFeeLamports }, m);
  const c = compileTransaction(withCfg);
  return { messageBytes: new Uint8Array(c.messageBytes), signers: Object.keys(c.signatures) };
}

/** Wire bytes: the message under the signatures, in the order the message lists its signers. */
export function encodeV1(messageBytes: Uint8Array, signers: string[], sign: (signer: string) => Uint8Array): Uint8Array {
  const wire = getTransactionEncoder().encode({
    messageBytes: messageBytes as unknown as Parameters<ReturnType<typeof getTransactionEncoder>['encode']>[0]['messageBytes'],
    signatures: Object.fromEntries(signers.map((k) => [k, sign(k) as SignatureBytes])),
  } as Parameters<ReturnType<typeof getTransactionEncoder>['encode']>[0]);
  if (wire.length > V1_MAX_WIRE_BYTES) throw new Error(`v1 transaction: ${wire.length} bytes > ${V1_MAX_WIRE_BYTES}`);
  return new Uint8Array(wire);
}
