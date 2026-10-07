# v2 subscriptions: parked (founder decision, 2026-10-07 about 21:10 Paris, point 95)

v2 ships as send and receive. This branch keeps the subscription work for later. Nothing here is deployed; no devnet program was upgraded.

Done:
- Phase A: live devnet envelopes (okind 2) on the deployed programs: create, take-back before due, draw after due, early draw refused (scripts/bench/subs/envelope-live.mts).
- Phase B: the v2-wp9subs lane merged onto master be149fe4 (realSubsCore, core hooks sendEnvelopeVjs, ownerDigest, nullifierOf, landingOf, envelopeGuard, onSync, subsSeed), suites green at 5d874505.
- Phase C design: the relayer holds each envelope opening (sealed over OHTTP) and draws; the merchant sees price, a common due grid, the landing and a per-period access token. The adversarial merchant test is green at 90 simulated years with positive controls red (dff99eab).

Not done (decided 2026-10-07, points 92 to 94, then parked):
- The circuit change: the envelope draw (okind 2, rb 1) authorized by the statement PK = the merchant's Ed25519 key, plus a subscriber take-back after a grace period; prover, verifier and zk_shielded upgrade on devnet; forensics pass.
- Phase D: the relayer draw service, the web provider, the merchant signer, the license client over our route.
- The last commit on this branch is WORK IN PROGRESS from the stopped agent (circuit work, untested).

Resume: read coord/founder-decisions-2026-10-04.md points 88 to 95 and coord/briefs/wp9subs.md, rebase this branch on master, finish the circuit change with red tests first, then phase D.
