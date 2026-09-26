# txv1-chunk-2026-09-23

One real `write_proof_chunk` transaction of **version 1**, recorded read-only on
2026-09-23 from the public devnet endpoint (`api.devnet.solana.com`, no key).

- Source: the spend of withdrawal run 1 of the published benchmark run
  `run-20260923T042841Z` (`3z6yNRoW…`, itself a legacy transaction). Its fee
  payer, the ephemeral proof-buffer authority, has 26 transactions: 3 legacy and
  23 version-1 chunk uploads. This is one of the 23 (`4bbX4ZfF…`).
- Under `maxSupportedTransactionVersion: 0` the RPC answers error `-32015`
  (kept verbatim in `under_cap_0`); under 1 it answers `version: 1`.
- `result` is trimmed to the fields `trimForFixture` in `verify/p01-verify.mjs`
  keeps, plus `version`. `expect` holds what was read from the untrimmed answer:
  3 account keys, the chunk at proof offset 76,800, 2,605 bytes.

Read by the READ CONTROL block of every `p01-verify.mjs --self-test`: `getTx`
must return it, `accountKeysOf` must give 3 keys, and the `write_proof_chunk`
parse must give the recorded offset and length. Every account in it is public on
chain: the ephemeral payer, its proof buffer and the verifier program. It does
not name the measurement key or an operator wallet.

Not a replay fixture: no manifest, no probe pins. The replay fixture of a
version-1 withdrawal is a separate recording.
