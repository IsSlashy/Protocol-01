# perf-2026-10-10 (lane SPEED): targeted mutants of the lane's changes, one at a time on the worktree's pool-core,
# each against its named test files, stop at the first failing test (vitest --bail 1). Restores every file after each.
# Usage: python mutants.py <repo> <out.tsv> [first id]
import subprocess, sys, shutil, os, time

REPO = sys.argv[1]
OUT = sys.argv[2]
START = int(sys.argv[3]) if len(sys.argv) > 3 else 1
PC = os.path.join(REPO, 'packages', 'pool-core')
RUN = 'src/relayer/runner.ts'
SVC = 'src/relayer/service.ts'
IDX = 'src/relayer/index.ts'
CV = 'src/relayer/chainView.ts'
FLOW = 'src/chain/flow.ts'
T_RL = 'test/runnerLatency.test.ts'
T_R = 'test/runner.test.ts'
T_PR = 'test/perfReads.test.ts'
T_B = 'test/budget.test.ts'
T_TR = 'test/treasury.test.ts'

M = [
  # 1-5: the legacy compile skip (wireOf)
  (RUN, "if (ixs.reduce((n, ix) => n + ix.data.length, 0) <= LEGACY_MAX_WIRE_BYTES) {", "if (true) {", [T_RL]),
  (RUN, "if (ixs.reduce((n, ix) => n + ix.data.length, 0) <= LEGACY_MAX_WIRE_BYTES) {", "if (ixs.reduce((n, ix) => n + ix.data.length, 0) > LEGACY_MAX_WIRE_BYTES) {", [T_RL]),
  (RUN, "export const LEGACY_MAX_WIRE_BYTES = 1_232;", "export const LEGACY_MAX_WIRE_BYTES = 4_096;", [T_RL]),
  (RUN, "if (ixs.reduce((n, ix) => n + ix.data.length, 0) <= LEGACY_MAX_WIRE_BYTES) {", "if (ixs.reduce((n, ix) => n + ix.data.length, 0) <= 0) {", [T_RL]),
  (RUN, "      if (wire.length > LEGACY_MAX_WIRE_BYTES) throw new Error(`v0 transaction ${wire.length} bytes`);", "", [T_R]),
  # 6-11: the stage writes sent together
  (RUN, "          await sendStage(stageTxs);", "          for (const ixs of stageTxs) await send(ixs, [], rpc0, mid);", [T_RL]),
  (RUN, "        const r = await Promise.allSettled(txs.map((ixs) => Promise.resolve().then(() => send(ixs, [], rpc0, mid))));\n        const bad = r.find((x): x is PromiseRejectedResult => x.status === 'rejected');\n        if (bad) throw bad.reason;", "        await Promise.all(txs.map((ixs) => send(ixs, [], rpc0, mid)));", [T_RL]),
  (RUN, "        if (bad) throw bad.reason;", "        void bad;", [T_RL]),
  (RUN, "          await sendStage(stageTxs);", "          await sendStage(stageTxs.slice(1));", [T_RL]),
  (FLOW, "  for (let o = 0; o < stage.length; o += bytes) out.push([vpStageWrite(submitter, o, stage.slice(o, o + bytes))]);", "  for (let o = 0; o < stage.length; o += bytes) out.push([vpStageWrite(submitter, o + 1, stage.slice(o, o + bytes))]);", [T_RL, T_R]),
  (RUN, "              await sendStage(stageWrites(submitter, fresh, cfg.stageWriteBytes));", "              void fresh;", [T_R]),
  # 12-17: the open-epoch tail read
  (SVC, "export const TAIL_PAGE = 100;", "export const TAIL_PAGE = 1_000;", [T_PR]),
  (SVC, "    if (page[page.length - 1].slot < lo || page.length < TAIL_PAGE) break;", "    if (page[page.length - 1].slot < lo || page.length <= TAIL_PAGE) break;", [T_PR]),
  (SVC, "    if (page[page.length - 1].slot < lo || page.length < TAIL_PAGE) break;", "    if (page.length < TAIL_PAGE) break;", [T_PR]),
  (SVC, "  for (let i = 0; i < sigs.length; i += TAIL_READS) {", "  for (let i = 0; i < sigs.length; i += TAIL_READS * 2) {", [T_PR]),
  (SVC, "export const TAIL_READS = 8;", "export const TAIL_READS = 1;", [T_PR]),
  (SVC, "      for (let k = 0; !t && k < 4; k++) {", "      for (let k = 0; !t && k < 0; k++) {", [T_PR]),
  # 18-19: the tail cache
  (SVC, "  for (const [k, v] of cache) if (v.slot < lo) cache.delete(k);", "", [T_PR]),
  (SVC, "    for (const it of page) if (!it.err && it.slot >= lo && !cache.has(it.signature)) sigs.push(it.signature);", "    for (const it of page) if (!it.err && it.slot >= lo) sigs.push(it.signature);", [T_PR]),
  # 20-21: the pool accounts' trees
  (CV, "  gs.forEach((g, i) => { const t = ts[i]; if (t) trees.set(g, new PublicKey(new Uint8Array(t.data).slice(24, 56))); });", "  gs.forEach((g) => { const t = ts[0]; if (t) trees.set(g, new PublicKey(new Uint8Array(t.data).slice(24, 56))); });", [T_PR, T_TR]),
  (CV, "  const ts = await Promise.all(gs.map((g) => conn.getAccountInfo(pdas.tree(era, g), 'confirmed')));", "  const ts: (Awaited<ReturnType<typeof conn.getAccountInfo>>)[] = []; for (const g of gs) ts.push(await conn.getAccountInfo(pdas.tree(era, g), 'confirmed'));", [T_PR]),
  # 22-24: the operator flow's overlapped reads
  (RUN, "          await gate();\n          r = await resP;", "          r = await resP;", [T_PR]),
  (RUN, "        const resP = reservationStep(st, pa.era, st.tHi);\n        const recP = leaseOf(buf);", "        await gate();\n        const resP = reservationStep(st, pa.era, st.tHi);\n        const recP = leaseOf(buf);", [T_PR]),
  (RUN, "          const rec = await recP;", "          const rec = await leaseOf(buf);", [T_PR]),
  # 25-27: the budget's chain worth
  (IDX, "        chain = b.stopLossWorthLamports ? (cwP ? await cwP : worth) : worth;", "        chain = worth;", [T_B]),
  (IDX, "        const cwP = b.stopLossWorthLamports && b.chainWorth ? b.chainWorth() : null;", "        const cwP = null as Promise<bigint> | null;", [T_B]),
  (IDX, "        const cwP = b.stopLossWorthLamports && b.chainWorth ? b.chainWorth() : null;\n        cwP?.catch(() => {});\n        worth = (await b.balance()) + b.lockedRent();\n        chain = b.stopLossWorthLamports ? (cwP ? await cwP : worth) : worth;", "        worth = (await b.balance()) + b.lockedRent();\n        chain = b.stopLossWorthLamports ? (b.chainWorth ? await b.chainWorth() : worth) : worth;", [T_B]),
]

def run(i, f, old, new, tests):
    path = os.path.join(PC, f)
    src = open(path, encoding='utf-8').read()
    if old not in src:
        return 'NOT-APPLIED', 0
    open(path, 'w', encoding='utf-8', newline='\n').write(src.replace(old, new, 1))
    t = time.time()
    try:
        r = subprocess.run(['npx', 'vitest', 'run', '--bail', '1', *tests], cwd=PC, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=900, shell=True)
        out = r.stdout + r.stderr
        status = 'KILLED' if r.returncode != 0 else 'SURVIVED'
        if 'TS' in out and 'error' in out and r.returncode != 0 and 'Tests' not in out:
            status = 'KILLED(compile)'
    finally:
        open(path, 'w', encoding='utf-8', newline='\n').write(src)
    return status, round(time.time() - t)

with open(OUT, 'a', encoding='utf-8') as o:
    for i, (f, old, new, tests) in enumerate(M, 1):
        if i < START:
            continue
        st, secs = run(i, f, old, new, tests)
        line = f"{i}\t{st}\t{f}\t{secs}s\t{' '.join(tests)}\t{new.strip()[:90]!r}"
        print(line, flush=True)
        o.write(line + '\n')
