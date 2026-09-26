# History rewrite of 2026-09-27

On 2026-09-27 the history of this repository was rewritten and force-pushed, by decision of the project's founder.

## What changed

1. A personal document holding private data, added on 2026-06-16 and removed from the tree on 2026-09-23, was purged from every published branch and tag.
2. In the 31 raw withdrawal logs of the benchmark run `docs/bench/2026-09-23/run-20260923T042841Z/raw/`, the deposit leaf number inside `job unshield-v4:<pool>:<leaf>:<payee>` was redacted, as the scrub rule of `docs/BENCHMARK-METHOD.md` requires. One line changed per file. Every measured figure of that run is unchanged. The redaction was made with the rescrub tool of the benchmark fix (rule "job-id leaf segment"), which reported 94 raw logs scanned, 31 changed and every other file byte-identical.
3. Co-Authored-By trailer lines were removed from the messages of the rewritten commits.

## Scope

- The 918 commits that descend from the commit of 2026-06-16 (now `e3575cf8`), on 24 branches and 3 tags.
- Authors, committers, dates and every other file are unchanged.
- Commits and tags older than 2026-06-16, including v0.1.0 to v1.0.2, keep their hashes.
- Checks run on the rewritten copy before the push: the document is unreachable from every branch and tag; no leaf number is left in those logs; each rewritten commit differs from its original only by the purged file, the redacted lines and the removed trailer lines; no older commit changed; every branch and tag moved as planned; after the push, every published branch and tag equals the rewritten copy.

## Citations

The commit hashes cited in `docs/WHITEPAPER.md` (11) and `docs/CLAIMS.md` (27) were updated to their new values in the same commit as this file. `docs/history-rewrite-2026-09-map.txt` maps every rewritten commit from its old hash to its new one, so an old hash cited anywhere else can still be traced.

Copies of the old history may persist outside this repository, in forks, clones and caches.
