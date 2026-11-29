/**
 * ops-2026-11-03: the mainnet launch budget, pure arithmetic. Every input is a flag whose default names its source;
 * rerun it with the sizes of the builds that will really be deployed (after the proof-shape change).
 *
 *   node --import tsx scripts/bench/ops/launch-budget.mts [--rent-per-byte 5080] [--zk-so 464576] [--verifier-so 523536]
 *     [--buffer 176416] [--frags 8] [--parts 3] [--alt-addresses 19] [--float 100000000] [--crank 50000000]
 *     [--zk-data 0] [--verifier-data 0]
 *
 * Envelope V61, fresh deployment, one reusable operator buffer and one simultaneous payment:
 *   node --import tsx scripts/bench/ops/launch-budget.mts --profile envelopes-v61 [--check]
 *     [--launch-funds N] [--relayer-funds N] [--crank-funds N] [--reserve-funds N]
 *     [--fee-reserve-available N --fee-reserve-target N]
 *     [--deployment-fees N] [--stop-loss N] [--relayer-floor N] [--priority-fee N]
 * All funding flags are lamports in distinct, non-personal accounts. Count each lamport once.
 * Reserve means unallocated, withdrawable protocol/sponsor cash. Separately, fee-reserve-available is the
 * on-chain reserve's excess over rent; it can only fund its relayer, up to its immutable target.
 * A check requires a positive allowance for deployment transactions and funds already allocated to each payer.
 * The V61 defaults are the local zk_shielded with the fee reserve and authority handover (491824 bytes)
 * and the trial's verifier (682648 bytes).
 * Override them with the final mainnet artifacts' byte lengths.
 *
 * Sources of the defaults:
 *   rent-per-byte 5080   mainnet getMinimumBalanceForRentExemption, 2026-11-03 (logs/ops/m01-chain.json: 920 B ->
 *                        5,323,840 = (920 + 128) x 5,080; the same on devnet)
 *   zk-so 464576         zk_shielded --features mainnet built from feat/spend-brake 36d7cf0d, cargo-build-sbf 3.1.9
 *                        (logs/ops/sbf-brake/MANIFEST, 2026-11-03); master 5d2ef286 gives 467,384
 *   verifier-so 523536   p01_stark_verifier_v2, same build (identical bytes on master and on the brake branch)
 *   buffer 176416        BUF_SIZE (programs/zk_shielded/src/value_pool/mod.rs), the verifier buffer of one flow
 *   frags 8, parts 3     the 11 receipts: 8 fragment receipts of 80 B and 3 part receipts of 104 B
 *                        (p01_stark_verifier_v2 receipt_len; 11,988,800 lamports on devnet, MAINNET-BUDGET.md)
 *   alt-addresses 19     the 17 of poolLookupAddresses plus the relayer's stage PDA and the treasury authority
 *                        (ops report, ALT freeze); a table is 56 + 32 n bytes (devnet: 17 -> 600 B)
 *   float, crank         MAINNET-BUDGET.md section 6 (2026-10-06): the relayer float and the crank's first funding,
 *                        both founder items
 *   zk-data, verifier-data  program data bytes when the deploy is NOT exact size (0 = exact: .so + 45)
 * Loader v3 headers: program account 36 B, program data 45 B + the code, deploy buffer 37 B + the code.
 * Pool account sizes: MAINNET-BUDGET.md section 1 (devnet reads of 2026-10-05), config, queue and tree state read again
 * on devnet on 2026-11-03 (m01-chain.json).
 */
import { parseArgs } from 'node:util';

const common = ['rent-per-byte', 'zk-so', 'verifier-so', 'alt-addresses', 'float', 'crank', 'zk-data', 'verifier-data'];
const legacy = ['buffer', 'frags', 'parts'];
const funding = ['launch-funds', 'relayer-funds', 'crank-funds', 'reserve-funds', 'fee-reserve-available', 'fee-reserve-target', 'deployment-fees', 'stop-loss', 'relayer-floor', 'priority-fee'];
const strings = Object.fromEntries(['profile', ...common, ...legacy, ...funding].map(k => [k, { type: 'string' as const }]));
const { values } = parseArgs({ options: { ...strings, check: { type: 'boolean' } } as Record<string, { type: 'string' | 'boolean' }> });
const envelopes = values.profile === 'envelopes-v61';
if (values.profile !== undefined && !envelopes) throw new Error('Unknown profile. Use --profile envelopes-v61 or omit --profile for the historical model.');
const incompatible = (envelopes ? legacy : [...funding, 'check']).find(k => values[k] !== undefined);
if (incompatible) throw new Error(`--${incompatible} is unavailable in this profile.`);

function unsigned(k: string, fallback: bigint): bigint {
  const raw = values[k];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error(`--${k} requires a nonnegative integer.`);
  return BigInt(raw);
}
function num(k: string, fallback: number): number {
  if (!envelopes) return values[k] === undefined ? fallback : Number(values[k]);
  const n = Number(unsigned(k, BigInt(fallback)));
  if (!Number.isSafeInteger(n)) throw new Error(`--${k} exceeds the safe integer range.`);
  return n;
}
const R = num('rent-per-byte', 5_080);
const ZK = num('zk-so', envelopes ? 491_824 : 464_576);
const VER = num('verifier-so', envelopes ? 682_648 : 523_536);
const ALT_N = num('alt-addresses', envelopes ? 17 : 19);
const ZK_DATA = num('zk-data', 0);
const VER_DATA = num('verifier-data', 0);

const rent = (bytes: number) => (bytes + 128) * R;
const sol = (l: number) => (l / 1e9).toFixed(4);
const fmt = (l: number) => l.toLocaleString('en-US');

const POOL: [string, number][] = [
  ['config', 920], ['vault', 16], ['fee pot', 24], ['accumulator', 2_624], ['commitment queue', 41_024],
  ['checkpoint table (168 rows)', 10_784], ['tree 0 state', 1_168], ['nullifier tree 0', 224_144], [`address lookup table (${ALT_N} addresses)`, 56 + 32 * ALT_N],
];
const zkData = ZK_DATA || ZK + 45;
const verData = VER_DATA || VER + 45;
if (envelopes) await envelopeBudget();
else historicalBudget();

function historicalBudget() {
  const BUF = num('buffer', 176_416);
  const FRAGS = num('frags', 8);
  const PARTS = num('parts', 3);
  const FLOAT = num('float', 100_000_000);
  const CRANK = num('crank', 50_000_000);
  const rows: [string, number, number][] = [
    ['zk_shielded program account', 36, rent(36)],
    [`zk_shielded program data (${ZK_DATA ? 'given size' : 'exact size'})`, zkData, rent(zkData)],
    ['p01_stark_verifier_v2 program account', 36, rent(36)],
    [`p01_stark_verifier_v2 program data (${VER_DATA ? 'given size' : 'exact size'})`, verData, rent(verData)],
    ...POOL.map(([n, b]) => [n, b, rent(b)] as [string, number, number]),
    ['one operator buffer', BUF, rent(BUF)],
    ['its lease record', 104, rent(104)],
    ['relayer float (founder item)', 0, FLOAT],
    ['crank first funding (founder item)', 0, CRANK],
  ];
  const total = rows.reduce((a, r) => a + r[2], 0);
  console.log(`rent ${R} lamports per byte: (bytes + 128) x ${R}`);
  console.log('item | bytes | lamports | SOL');
  for (const [n, b, l] of rows) console.log(`${n} | ${b ? fmt(b) : '-'} | ${fmt(l)} | ${sol(l)}`);
  console.log(`locked at launch | | ${fmt(total)} | ${sol(total)}`);
  const pool = POOL.reduce((a, [, b]) => a + rent(b), 0);
  console.log(`  of which pool accounts ${fmt(pool)} (${sol(pool)} SOL), programs ${fmt(rent(36) * 2 + rent(zkData) + rent(verData))}`);
  // the deploy of zk_shielded holds its buffer (37 B + code) next to the program data until the CLI closes it
  // (measured on devnet 2026-10-06, MAINNET-BUDGET.md section 6); the pool accounts come after both deploys
  const zkBuf = rent(ZK + 37); const verBuf = rent(VER + 37);
  const programs = rent(36) * 2 + rent(zkData) + rent(verData);
  const peak = programs + zkBuf;
  console.log(`deploy peak, verifier first then zk_shielded: both programs + the zk deploy buffer ${fmt(zkBuf)} = ${fmt(peak)} (${sol(peak)} SOL); the verifier's own buffer ${fmt(verBuf)} is back before`);
  console.log(`the deployer holds at most max(deploy peak, locked at launch) = ${sol(Math.max(peak, total))} SOL, plus the transaction fees of the deploy`);
  const receipts = FRAGS * rent(80) + PARTS * rent(104);
  console.log(`per flow in flight (returned when it lands): ${FRAGS + PARTS} receipts ${fmt(receipts)}, lease bond 10,000,000, two reservations of 72 B, 2 x (rent ${fmt(rent(72))} + bond 1,000,000)`);
  console.log(`a further tree (state + nullifier tree): ${fmt(rent(1_168) + rent(224_144))} (${sol(rent(1_168) + rent(224_144))} SOL); a further operator buffer + lease record: ${fmt(rent(BUF) + rent(104))}`);
  console.log(`formulas: program data (code + 45 + 128) x R; deploy buffer (code + 37 + 128) x R; operator buffer (BUF + 128) x R; receipts R x (208 x frags + 232 x parts); ALT (56 + 32 n + 128) x R`);
}

async function envelopeBudget() {
  const { BUFFER_BYTES } = await import('../../../packages/pool-core/src/constants.ts');
  const { perFlowLamports } = await import('../../../packages/pool-core/src/relayer/service.ts');
  const { budgetFromEnv, FLOW_COST_LAMPORTS, MAX_POOL_PRIORITY_FEE_LAMPORTS } = await import('../../../packages/pool-core/src/relayer/guards.ts');
  const { LEASE_BOND, RES_BYTES, RES_BOND } = await import('../../../packages/pool-core/src/chain/operator.ts');
  const { AGGREGATE_BYTES, RECEIPTS, PHASE2_PARTS } = await import('../../../packages/pool-core/src/chain/ix.ts');
  const { FEE_RESERVE_BYTES, FEE_RESERVE_CONFIG_EXTENSION_BYTES } = await import('../../../packages/pool-core/src/chain/feeReserve.ts');
  const max = (a: bigint, b: bigint) => a > b ? a : b;
  const min = (a: bigint, b: bigint) => a < b ? a : b;
  const crankNeed = unsigned('crank', 50_000_000n);
  if (!R || !ZK || !VER || ALT_N > 256 || zkData < ZK + 45 || verData < VER + 45 || !crankNeed) {
    throw new Error('Check the positive rent, program sizes, data account sizes, lookup table capacity and crank target.');
  }
  const accountRent = (size: number) => {
    if (!Number.isSafeInteger(size)) throw new Error('The account size exceeds the safe integer range.');
    return (BigInt(size) + 128n) * BigInt(R);
  };
  const verifier = accountRent(36) + accountRent(verData);
  const programs = verifier + accountRent(36) + accountRent(zkData);
  // Loader v3 drains the upload buffer to the payer before funding ProgramData in the same transaction.
  // With fresh sequential deployments and exact or larger ProgramData, the final pair is also the peak.
  const pool = POOL.reduce((sum, [, size]) => sum + accountRent(size), 0n);
  const feeReserveRent = accountRent(FEE_RESERVE_BYTES) + BigInt(FEE_RESERVE_CONFIG_EXTENSION_BYTES) * BigInt(R);
  const buffer = accountRent(BUFFER_BYTES) + accountRent(104);
  const deploymentFees = unsigned('deployment-fees', 0n);
  const launchNeed = programs + pool + buffer + feeReserveRent + deploymentFees;

  const priority = unsigned('priority-fee', 0n);
  if (priority > MAX_POOL_PRIORITY_FEE_LAMPORTS) throw new Error('The priority fee exceeds the default V61 relayer limit.');
  // First funded-envelope settlement window on devnet, slots 527446576–527447160, including relay maintenance.
  const observedFirstFlowFees = 440_000n;
  const sdkFees = FLOW_COST_LAMPORTS + priority;
  const flowCost = max(FLOW_COST_LAMPORTS, observedFirstFlowFees) + priority;
  const sdkFlow = perFlowLamports({ operator: true, bufferRentLamports: 0, flowCostLamports: sdkFees });
  const receipts = BigInt(RECEIPTS - PHASE2_PARTS) * accountRent(80) + BigInt(PHASE2_PARTS) * accountRent(112);
  const flowAtRent = flowCost + receipts + LEASE_BOND + 2n * (accountRent(RES_BYTES) + RES_BOND) + accountRent(AGGREGATE_BYTES);
  const perFlow = max(sdkFlow + (flowCost - sdkFees), flowAtRent);
  const floor = unsigned('relayer-floor', 0n);
  const stop = unsigned('stop-loss', budgetFromEnv({}).stopLossWorthLamports);
  if (stop === 0n) throw new Error('--stop-loss must be positive, as required by the relayer.');
  // vp_stage_write pays rent for STG_SIZE (value_pool/mod.rs) from the submitter on its first call.
  // This persistent account is absent from both perFlowLamports and the worker's chainWorth.
  const firstStage = accountRent(4_096);
  const relayerNeed = max(unsigned('float', 0n), firstStage + max(floor + perFlow, stop + flowCost));
  const rows = [
    { name: 'Lancement', need: launchNeed, funds: unsigned('launch-funds', 0n) },
    { name: 'Relais', need: relayerNeed, funds: unsigned('relayer-funds', 0n) },
    { name: 'Crank', need: crankNeed, funds: unsigned('crank-funds', 0n) },
  ];
  const reserve = unsigned('reserve-funds', 0n);
  const feeReserve = unsigned('fee-reserve-available', 0n);
  const feeReserveTarget = unsigned('fee-reserve-target', 0n);
  if (feeReserve > 0n && feeReserveTarget < accountRent(0)) throw new Error('Supply the on-chain reserve target with --fee-reserve-target.');
  const gaps = rows.map(row => max(row.need - row.funds, 0n));
  const operatingGap = gaps[1] + gaps[2];
  const requestedRefill = min(feeReserve, max(feeReserveTarget - rows[1].funds, 0n));
  const refill = rows[1].funds === 0n && requestedRefill < accountRent(0) ? 0n : requestedRefill;
  const capitalGap = gaps[0] + max(operatingGap - min(refill, gaps[1]) - reserve, 0n);

  console.log('Enveloppes V61 · financement de la première opération · montants en lamports');
  console.log(`Déploiement neuf, vérifieur en premier. Binaires de ${ZK} et ${VER} octets. Loyer supposé de ${R} lamports par octet, avec 128 octets par compte.`);
  console.log('Les tailles par défaut proviennent des binaires V61. Le loyer par défaut a été vérifié sur mainnet le 29/11/2026. Vérifier ces hypothèses pour le lancement.');
  console.log(`Programmes ${programs}, comptes de pool ${pool}, buffer opérateur et bail ${buffer}. Pic de déploiement séquentiel des programmes ${programs} (le chargeur réaffecte le tampon). Frais de mise en service prévus ${deploymentFees}.`);
  console.log(`Activation de la réserve de frais et extension de la configuration incluses dans le lancement pour ${feeReserveRent} lamports de loyer.`);
  console.log(`Un flux direct, un buffer réutilisable, aucune autre tâche en cours. Besoin par flux ${perFlow} (SDK ${sdkFlow}, au loyer indiqué ${flowAtRent}), dont ${flowCost} de frais provisionnés. Frais du modèle SDK ${FLOW_COST_LAMPORTS}, premier cycle observé ${observedFirstFlowFees}, priorité additionnelle ${priority}.`);
  console.log(`Premier paiement de cette clé de relais. Son compte de préparation de 4096 octets immobilise ${firstStage} lamports supplémentaires, une seule fois.`);
  console.log(`Seuil d’arrêt du relais ${stop}, plancher ${floor}. Les valeurs doivent correspondre au worker déployé.`);
  console.log('Poste | besoin | fonds externes déjà attribués | déficit');
  rows.forEach((row, index) => console.log(`${row.name} | ${row.need} | ${row.funds} | ${gaps[index]}`));
  console.log(`Réserve de service non attribuée et disponible hors fonds clients | ${reserve}`);
  console.log(`Réserve de frais sur chaîne hors loyer | ${feeReserve} | cible du relais ${feeReserveTarget} | versement possible ${refill}`);
  console.log(`Déficit de capital après affectation éventuelle de la réserve au fonctionnement | ${capitalGap}`);
  console.log(`Déficit sur les comptes payeurs avant toute affectation | ${gaps[0] + operatingGap}`);
  console.log('Saisir des soldes distincts, provenant du protocole ou de tiers. Affecter la réserve de service ou exécuter le versement de la réserve de frais avant de compter ces fonds sur le compte payeur.');
  if (!deploymentFees) console.log('Renseigner une provision positive de frais de mise en service avec --deployment-fees.');
  // One signature per 1,000-byte write, eight signatures to create buffers and deploy,
  // nine for the example era, two for the operator buffer and one to activate the fee reserve.
  const exampleDeploymentFees = (BigInt(Math.ceil(ZK / 1_000)) + BigInt(Math.ceil(VER / 1_000)) + 20n) * 5_000n;
  if (deploymentFees > 0n && deploymentFees < exampleDeploymentFees) {
    console.log(`Provision de lancement inférieure au scénario indicatif de ${exampleDeploymentFees} lamports (écritures de 1000 octets, 5000 par signature). Le contrôle utilise votre provision déclarée. Vérifier les messages de la CLI.`);
  }
  const ready = gaps.every(gap => gap === 0n) && deploymentFees > 0n;
  console.log(ready ? 'Première opération couverte selon les montants déclarés.' : 'Financement de la première opération incomplet.');
  if (values.check && !ready) process.exitCode = 1;
}
