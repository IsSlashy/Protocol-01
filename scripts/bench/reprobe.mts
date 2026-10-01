/**
 * Re-run the post-run probes of a PUBLISHED run, read-only on that run.
 *
 *   node --import tsx scripts/bench/reprobe.mts --run <published run dir>
 *        --key <bench key JSON> --cluster devnet --rpc-env <VAR>
 *        [--rpc-plan "<plan>"] [--min-interval-ms <n>] [--out-root <dir>] [--dry-run]
 *
 * WHY (2026-09-23): the probes of that morning's runs were unusable (p01-verify
 * exited 2 on every version-1 chunk read, p01-crowd on the rate limit). The
 * measurements themselves are publishable and are NOT re-measured; only their
 * probes are re-run, with the fixed tools, into a separate directory:
 *
 *   <out root>/<run date>/reprobe-<UTC ts>/
 *     probes.json    runProbes (scripts/bench/probes.mts), same shape as a run's
 *     raw/           the tools' logs and JSON
 *     REPROBE.json   the source run id, its manifest commit, this tool's commit
 *
 * <out root> defaults to docs/bench of THIS checkout. The source directory is
 * only read (signatures.txt, manifest.json and each flow's JSON for the spend
 * signatures); an output root inside it is refused, and so is a key whose
 * fingerprint is not the run's measurement key (the probes name that wallet).
 *
 * The gates are the benchmark's own (scripts/bench/live.mts: --cluster devnet,
 * a dedicated key outside the repository, the RPC URL from an environment
 * variable, the genesis hash checked before any probe). --dry-run prints the
 * plan and stops: no network call, nothing written.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertDevnetEndpoint, checkLiveGates, redactSecrets, redactUrl } from './live.mts';
import { minIntervalMsForPlan, probesSummaryLine, runProbes, type ProbeSpend, type RunChildFn } from './probes.mts';

export interface ReprobeOptions {
  run: string;
  key?: string;
  cluster?: string;
  rpcEnv?: string;
  rpcPlan: string | null;
  minIntervalMs?: number;
  outRoot?: string;
  dryRun: boolean;
  repoRoot: string;
}

export interface ReprobeDeps {
  runChild?: RunChildFn;
  assertDevnet?: (rpcUrl: string) => Promise<void>;
  now?: () => Date;
  toolCommit?: () => string;
  log?: (line: string) => void;
}

export interface ReprobeResult {
  dryRun: boolean;
  sourceRun: string;
  outDir: string;
  spends: ProbeSpend[];
  summary: string | null;
}

const utcStamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** The spends of a published run: each flow's samples, checked against signatures.txt. */
export function readSourceRun(runDir: string) {
  const manifest = JSON.parse(readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  const sigText = readFileSync(path.join(runDir, 'signatures.txt'), 'utf8');
  // "<flow> run <tag>: <sig> <sig> ..." per line (run.mts); every token after the colon.
  const listed = new Set(
    sigText
      .split(/\r?\n/)
      .flatMap((l) => (l.includes(': ') ? l.slice(l.indexOf(': ') + 2).trim().split(/\s+/) : []))
      .filter(Boolean),
  );
  const spends: ProbeSpend[] = [];
  for (const flow of (manifest.flows ?? []) as string[]) {
    const file = path.join(runDir, `${flow}.json`);
    if (!existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8')) as { samples?: Array<{ run: number; counted?: boolean; spend_signature?: string | null }> };
    for (const s of data.samples ?? []) {
      if (!s.spend_signature) continue;
      if (!listed.has(s.spend_signature)) {
        throw new Error(`${flow} run ${s.run}: spend ${s.spend_signature.slice(0, 12)}… is not in signatures.txt; refusing to probe a signature the run did not record`);
      }
      spends.push({ flow, run: s.run <= 0 ? 'warmup' : String(s.run), counted: !!s.counted, sig: s.spend_signature });
    }
  }
  return { manifest, spends };
}

function defaultRunChild(secrets: () => string[]): RunChildFn {
  return (cmd, args, o) =>
    new Promise((resolve) => {
      const t0 = performance.now();
      const child = spawn(cmd, args, { env: o.env ?? process.env, windowsHide: true });
      let out = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      child.on('close', (code) => {
        writeFileSync(o.log, redactSecrets(out, secrets()));
        resolve({ code, out, ms: performance.now() - t0 });
      });
    });
}

export async function reprobe(o: ReprobeOptions, deps: ReprobeDeps = {}): Promise<ReprobeResult> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const now = (deps.now ?? (() => new Date()))();
  const runDir = path.resolve(o.run);
  const runId = path.basename(runDir);
  const m = /^run-(\d{4})(\d{2})(\d{2})T\d{6}Z$/.exec(runId);
  if (!m) throw new Error(`--run must be a published run directory named run-<YYYYMMDD>T<HHMMSS>Z (got ${runId})`);
  const runDate = `${m[1]}-${m[2]}-${m[3]}`;
  const outRoot = path.resolve(o.outRoot ?? path.join(o.repoRoot, 'docs', 'bench'));
  const outDir = path.join(outRoot, runDate, `reprobe-${utcStamp(now)}`);
  const realRun = realpathSync(runDir);
  if (inside(outDir, realRun) || inside(outDir, runDir)) {
    throw new Error(`the output directory ${outDir} is inside the source run directory; a re-probe never writes there`);
  }
  if (existsSync(outDir)) throw new Error(`${outDir} already exists; a re-probe never overwrites`);

  const { manifest, spends } = readSourceRun(runDir);
  if (manifest.dry_run) throw new Error(`${runId} is a dry run: it has no spend to probe`);
  const firstSlot: number | null = Number.isInteger(manifest.live?.first_slot) ? manifest.live.first_slot : null;
  const poolPda: string | null = manifest.protocol?.pool?.pool_pda ?? null;
  const sourceCommit: string | null = manifest.environment?.tree?.commit ?? null;

  const gates = checkLiveGates({ cluster: o.cluster, key: o.key, rpcEnv: o.rpcEnv }, o.repoRoot, false);
  if (!gates.ctx) throw new Error(`refused:\n  - ${gates.errors.join('\n  - ')}`);
  const live = gates.ctx;
  if (!o.rpcEnv) throw new Error('--rpc-env <VAR> is required: the probes read the URL from that variable');
  if (manifest.live?.key && manifest.live.key !== live.keyFingerprint) {
    throw new Error(`--key ${live.keyFingerprint} is not the measurement key of ${runId} (${manifest.live.key}); the probes would name the wrong wallet`);
  }
  const minIntervalMs = o.minIntervalMs ?? minIntervalMsForPlan(o.rpcPlan);

  log(`[reprobe] source ${runId} (manifest commit ${sourceCommit ?? 'unknown'}), read only`);
  log(`[reprobe] ${spends.length} spend(s): ${[...new Set(spends.map((s) => s.flow))].join(', ') || 'none'}; pool ${poolPda ?? 'unknown'}; --since-slot ${firstSlot ?? '(omitted)'}`);
  log(`[reprobe] p01-verify --spend <sig> --wallet ${live.keyFingerprint} --max-root-age 0 --rpc-env ${o.rpcEnv} --min-interval-ms ${minIntervalMs} --report-json raw/probe-verify-<flow>-<run>.json, per spend`);
  log(`[reprobe] p01-crowd ${spends.length ? '--spends raw/probe-crowd-spends.txt' : `--pool ${poolPda}`} --json raw/probe-crowd.json, once`);
  log(`[reprobe] RPC ${live.rpcHost}${o.rpcPlan ? ` (${o.rpcPlan})` : ''}; output ${outDir}`);
  if (o.dryRun) {
    log('[reprobe] --dry-run: nothing sent, nothing written.');
    return { dryRun: true, sourceRun: runId, outDir, spends, summary: null };
  }

  await (deps.assertDevnet ?? assertDevnetEndpoint)(live.rpcUrl);
  const toolCommit = (deps.toolCommit ?? (() => execFileSync('git', ['-C', o.repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()))();
  const rawDir = path.join(outDir, 'raw');
  mkdirSync(rawDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const probes = await runProbes({
    spends,
    poolPda,
    sinceSlot: firstSlot,
    walletPubkey: live.pubkey,
    walletFingerprint: live.keyFingerprint,
    rpcEnvVar: o.rpcEnv,
    env: process.env,
    rpcPlan: o.rpcPlan,
    minIntervalMs,
    rawDir,
    repoRoot: o.repoRoot,
    runChild: deps.runChild ?? defaultRunChild(() => [live.rpcUrl]),
  });
  const summary = probesSummaryLine(probes);
  writeFileSync(path.join(outDir, 'probes.json'), `${JSON.stringify(probes, null, 2)}\n`);
  writeFileSync(
    path.join(outDir, 'REPROBE.json'),
    `${JSON.stringify(
      {
        tool: 'scripts/bench/reprobe.mts',
        note:
          'Post-run probes re-run read-only on a published run with the 2026-09-23 probe fixes. The measurements of the ' +
          'source run are not re-measured and its directory is not written.',
        source_run: runId,
        source_manifest_commit: sourceCommit,
        tool_commit: toolCommit,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        rpc_host: redactUrl(live.rpcUrl),
        rpc_plan: o.rpcPlan,
        min_interval_ms: minIntervalMs,
        key: live.keyFingerprint,
        spends: spends.length,
        probes_status: probes.probes_status,
        summary,
      },
      null,
      2,
    )}\n`,
  );
  log(`[reprobe] ${summary}`);
  return { dryRun: false, sourceRun: runId, outDir, spends, summary };
}

function parseArgs(argv: string[]) {
  const opt = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mi = opt('min-interval-ms');
  if (mi !== undefined && !/^\d+$/.test(mi)) throw new Error(`--min-interval-ms takes a whole number, got "${mi}"`);
  if (opt('rpc') !== undefined) throw new Error('--rpc is not accepted here: pass --rpc-env <VAR> so the URL is never on a command line');
  return {
    run: opt('run'),
    key: opt('key'),
    cluster: opt('cluster'),
    rpcEnv: opt('rpc-env'),
    rpcPlan: opt('rpc-plan') ?? null,
    minIntervalMs: mi === undefined ? undefined : Number(mi),
    outRoot: opt('out-root'),
    dryRun: argv.includes('--dry-run'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  try {
    const a = parseArgs(process.argv.slice(2));
    if (!a.run) throw new Error('--run <published run directory> is required');
    await reprobe({ ...a, run: a.run, repoRoot });
  } catch (e) {
    console.error(`reprobe: ${(e as Error).message}`);
    process.exit(2);
  }
}
