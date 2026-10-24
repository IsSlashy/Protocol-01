# History rewrite of 2026-10-24

On 2026-10-24 the history of this repository was rewritten and force-pushed, by decision of the project's founder, to take out what the product does not ship.

## What changed

1. These paths were purged from every published branch and tag: `apps/weekly-update/` (a video project), `agents/` (an agent colony), `contracts/starknet/`, `jp-translate-extension/`, `apps/web/app/parcours/` with `apps/web/public/models/` and the page's gameplay video, `docs/deck/`, the exported pitch decks and comparisons (`docs/pitch-x-quantum-2026-05-24.pptx`, its `-v2.pptx` and `.html`, `docs/pitch-bridge-demo-day-2026-07-15.html` and `.pdf`, `docs/strk20-vs-protocol01-technique-2026-07-22.html` and `.pdf`, `docs/showcase-3modes.html`, `docs/project-tree.html`), the root files `.release-notes-v0.9.9.md`, `.wsl-bootstrap.sh`, `.wsl-deploy-qwallet.sh`, `cloudflared.exe` and `ngrok.exe`. The commit before the rewrite had already removed them from the tree.
2. 92 media files of more than 256 KB that no published branch holds at its tip any more (old APKs, extension ZIPs, executables, videos, audio, PDFs, images and decks) were stripped from every commit that held them.
3. In commit messages, the 126 abbreviated hashes that name a rewritten commit were changed to that commit's new hash (git filter-repo 2.47.0). Hashes of commits outside the published history were left as they were.

## Scope

- 2,758 commits: `master`, `feat/subs-v2`, `v2-forensics` and 29 tags. No commit was dropped, empty or not, so every old hash maps to exactly one new hash.
- Authors, committers, dates and every other file are unchanged.
- The other branches were deleted from GitHub.
- Checks run on the rewritten copy before the push: the tree of `master` is byte-identical to the tree before the rewrite (`67eb3a9d`); for each of the 2,758 commits, the author, committer and dates are identical, the message differs only by the rewritten hashes, and the tree is the old tree minus the purged paths and files (no path fell back to an older version); no purged file is reachable from any ref. The packed repository went from 314.9 MiB to 83.8 MiB (`git count-objects -vH`, `size-pack`).

## Citations

The commit hashes cited in `docs/CLAIMS.md` (169), `docs/CLAIMS-v2.md` (44), `docs/WHITEPAPER.md` (23), `docs/CHANGELOG-v2.md` (12), `docs/WHITEPAPER-v2.md` (6) and `docs/HISTORY-REWRITE-2026-09.md` (1) were updated to their new values in the same commit as this file. Hashes in code comments, tests, benchmark logs and verify records name the versions as they were written, and were left unchanged. `docs/history-rewrite-2026-10-map.txt` maps every rewritten commit from its old hash to its new one, so an old hash cited anywhere can still be traced. The new column of `docs/history-rewrite-2026-09-map.txt` holds hashes from before this rewrite: trace them through this map as well.

Copies of the old history may persist outside this repository, in clones and caches.
