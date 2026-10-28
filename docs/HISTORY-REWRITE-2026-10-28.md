# History rewrite of 2026-10-28

On 2026-10-28 the history of this repository was rewritten and force-pushed again, by decision of the project's founder, to take out two API keys and personal data that old commits still held.

## What changed

1. Two API keys that old commits held, a Helius RPC key and a Google API key, were replaced by `REDACTED_HELIUS_API_KEY` and `REDACTED_GOOGLE_API_KEY` in every commit. Both keys count as exposed and are to be revoked at their providers; no current file held either of them.
2. These paths were purged from every published branch and tag: `docs/distribution-strategy-2026-07-01.md`, `apps/mugen/GRANT-APPLICATION-RESPONSE.md`, `apps/mugen/TRANCHE-2-SUBMISSION.md`, `docs/pitch-deck-plugstart.html`, `docs/plan-financier-plugstart.html`, `apps/web/public/card-print.html`, and the Git LFS pointers `apps/mobile/p01-standalone.apk`, `apps/web/public/downloads/P01-Mobile-v0.2.apk` and `apps/web/public/downloads/P01-Mobile-v0.3.apk`. They held personal data, a third party's contact among it, or pointed to old Android builds.
3. The founder's commits now carry the GitHub noreply address of the account IsSlashy as author, committer and tagger email. Names and dates are unchanged.
4. In commit messages, the abbreviated hashes that name a rewritten commit were changed to that commit's new hash (git filter-repo).

## Scope

- 2,760 commits: `master`, `feat/subs-v2`, `v2-forensics` and 29 tags. No commit was dropped, so every old hash maps to exactly one new hash.
- The tree of `master` is byte-identical to the tree before the rewrite. `feat/subs-v2` and `v2-forensics` lose `docs/distribution-strategy-2026-07-01.md` at their tips.
- Checks run on the rewritten copy before the push, for each of the 2,760 commits: the author and committer names and dates are identical, and the emails are identical or became the noreply address; the message differs only by rewritten hashes; the tree is the old tree minus the purged paths, and the 5 files that differ inside it differ only where a key stood. Two secret scanners, gitleaks 8.30.1 and our own rules, found neither key, no Ed25519 keypair and no Git LFS pointer in the rewritten history.

## Citations

The commit hashes cited in `docs/CLAIMS.md` (169), `docs/CLAIMS-v2.md` (44), `docs/WHITEPAPER.md` (23), `docs/CHANGELOG-v2.md` (12), `docs/WHITEPAPER-v2.md` (6) and `docs/HISTORY-REWRITE-2026-09.md` (1) were updated to their new values in the same commit as this file. Hashes in code comments, tests, benchmark logs and verify records name the versions as they were written, and were left unchanged. `docs/history-rewrite-2026-10-28-map.txt` maps every rewritten commit from its old hash to its new one. The new columns of `docs/history-rewrite-2026-09-map.txt` and `docs/history-rewrite-2026-10-map.txt` hold hashes from before this rewrite: trace them through this map as well.

Copies of the old history may persist outside this repository, in clones and caches.
