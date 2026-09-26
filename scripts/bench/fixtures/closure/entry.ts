// Fixture for closure.test.mts: never executed, only parsed.
import type { OnlyType } from './typeOnly';
export type { OtherType } from './typeOnlyReexport';
// Every named binding inline-type: dropped by the transpiler, so not followed.
import { type A, type B } from './inlineTypeOnly';
export { type C } from './inlineTypeReexport';
// One value binding next to an inline type: followed.
import { type M, mixedValue } from './mixed';
import { value } from './value';
export * from './reexported';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import './sideEffect.mjs';

export async function later(): Promise<unknown> {
  // A string that looks like an import must not be followed:
  const s = "import x from './notAModule'";
  const t: [A, B, M] | null = null;
  return [s, t, await import('./dynamic'), value, mixedValue, readFileSync, PublicKey] as unknown as OnlyType;
}
