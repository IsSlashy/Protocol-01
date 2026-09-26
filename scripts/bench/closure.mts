/**
 * The measured-path closure of each live flow: the repository files the timed
 * process loads, so a run can record their hashes and say which modified
 * tracked files were on the measured path (and which were not).
 *
 * The walk is syntactic (the TypeScript parser, no type checking). It follows
 * static imports, `export ... from`, `import('...')` with a literal specifier,
 * `require('...')` and `new URL('<relative>', import.meta.url)`; it does NOT
 * follow `import type`, `export type`, or an import whose every named binding
 * is `type` (the transpiler drops those). A value import that is used only as a
 * type is still followed, so the closure is a superset of what the process
 * really loads: it can list a file that is not loaded, never miss one that is
 * reached by a literal specifier.
 *
 * Resolution, as vitest (product flows) and tsx (stark-pipeline) resolve them:
 * - relative specifiers: the exact file, then .ts .tsx .mts .mjs .js (and a
 *   .js/.mjs specifier naming a .ts/.mts source), then <dir>/index.*;
 * - '@/' is the apps/web alias of apps/web/vitest.pool.config.mts;
 * - workspace packages (@protocol-01/*) through their package.json "exports"
 *   (conditions import, module, node, default) to the file Node loads, e.g.
 *   packages/stark-prover/dist/wasm-loader.mjs, listed even when missing;
 * - node_modules packages are recorded by name (versions in closureSnapshot),
 *   never walked; node builtins are ignored.
 * A relative specifier that resolves to nothing is listed as written, so its
 * hash reads MISSING.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

import ts from 'typescript';

export type MeasuredFlow = 'deposit' | 'withdrawal' | 'subscription' | 'purchase' | 'stark-pipeline';

const POOL = 'apps/web/lib/privacy/pool';

/** The timed entry of each flow (the file run.mts hands to vitest or tsx). */
export const FLOW_ENTRIES: Record<MeasuredFlow, string> = {
  deposit: `${POOL}/liveDevnetShield.test.ts`,
  withdrawal: `${POOL}/liveDevnetUnshieldV4.test.ts`,
  subscription: `${POOL}/liveDevnetSubscribeV4.test.ts`,
  purchase: `${POOL}/liveNoteInExchange.test.ts`,
  'stark-pipeline': 'packages/stark-prover/scripts/live-timing.ts',
};

/** Loaded by vitest for every product flow (run.mts passes the bench config). */
const PRODUCT_HARNESS = [
  'scripts/bench/flows/stamp.setup.ts',
  'scripts/bench/flows/vitest.bench.config.mts',
  'apps/web/vitest.pool.config.mts',
];

/** Read at run time by path, not imported: the stark-pipeline wasm prover. */
const STARK_PIPELINE_RUNTIME_READS = [
  'packages/stark-prover/wasm/p01_stark.js',
  'packages/stark-prover/wasm/p01_stark_bg.wasm',
];

const WALKABLE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx']);
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js'];
const CONDITIONS = new Set(['import', 'module', 'node', 'default']);

const toPosix = (p: string): string => p.split(path.sep).join('/').replace(/\\/g, '/');

function isFile(abs: string): boolean {
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}

function isBuiltin(spec: string): boolean {
  if (spec.startsWith('node:')) return true;
  return builtinModules.includes(spec.split('/')[0]);
}

function packageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** A relative/aliased target: the file, a source for a .js name, or an index. */
function resolveFile(abs: string): string {
  if (isFile(abs)) return abs;
  for (const ext of EXTENSIONS) if (isFile(abs + ext)) return abs + ext;
  const m = /\.(m?)js$/.exec(abs);
  if (m) {
    const base = abs.slice(0, -m[0].length);
    for (const ext of m[1] ? ['.mts'] : ['.ts', '.tsx']) if (isFile(base + ext)) return base + ext;
  }
  for (const ext of EXTENSIONS) if (isFile(path.join(abs, 'index' + ext))) return path.join(abs, 'index' + ext);
  return abs;
}

type WorkspacePackage = { dir: string; json: Record<string, unknown> };

function workspacePackages(repoRoot: string): Map<string, WorkspacePackage> {
  const out = new Map<string, WorkspacePackage>();
  const root = path.join(repoRoot, 'packages');
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const n of names) {
    const pj = path.join(root, n, 'package.json');
    if (!isFile(pj)) continue;
    try {
      const json = JSON.parse(readFileSync(pj, 'utf8')) as Record<string, unknown>;
      if (typeof json.name === 'string') out.set(json.name, { dir: path.join(root, n), json });
    } catch {
      /* not a package */
    }
  }
  return out;
}

function pickTarget(t: unknown): string | null {
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) {
    for (const x of t) {
      const r = pickTarget(x);
      if (r) return r;
    }
    return null;
  }
  if (t && typeof t === 'object') {
    for (const [k, v] of Object.entries(t as Record<string, unknown>)) {
      if (!CONDITIONS.has(k)) continue;
      const r = pickTarget(v);
      if (r) return r;
    }
  }
  return null;
}

/** The file Node loads for `@scope/pkg[/sub]` of a workspace package. */
function resolveWorkspace(pkg: WorkspacePackage, spec: string, name: string): string {
  const sub = spec === name ? '.' : '.' + spec.slice(name.length);
  const exp = pkg.json.exports as unknown;
  if (exp !== undefined) {
    let target: string | null = null;
    if (typeof exp === 'string' || Array.isArray(exp)) {
      if (sub === '.') target = pickTarget(exp);
    } else if (exp && typeof exp === 'object') {
      const map = exp as Record<string, unknown>;
      const keyed = Object.keys(map).some((k) => k.startsWith('.'));
      if (!keyed) {
        if (sub === '.') target = pickTarget(map);
      } else if (sub in map) {
        target = pickTarget(map[sub]);
      } else {
        for (const [k, v] of Object.entries(map)) {
          const star = k.indexOf('*');
          if (star < 0) continue;
          const pre = k.slice(0, star);
          const post = k.slice(star + 1);
          if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
            const t = pickTarget(v);
            if (t) target = t.replace('*', sub.slice(pre.length, sub.length - post.length));
            break;
          }
        }
      }
    }
    return path.join(pkg.dir, target ?? sub);
  }
  if (sub !== '.') return resolveFile(path.join(pkg.dir, sub));
  const main = (pkg.json.module ?? pkg.json.main ?? 'index.js') as string;
  return resolveFile(path.join(pkg.dir, main));
}

function scriptKind(file: string): ts.ScriptKind {
  const ext = path.extname(file);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function literal(n: ts.Node | undefined): string | null {
  if (!n) return null;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  return null;
}

function isImportMetaUrl(n: ts.Node | undefined): boolean {
  return (
    !!n &&
    ts.isPropertyAccessExpression(n) &&
    n.name.text === 'url' &&
    ts.isMetaProperty(n.expression) &&
    n.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  );
}

/** The module specifiers a file loads at run time (see the header for the rules). */
export function runtimeSpecifiers(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind(fileName));
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause;
      const typeOnly =
        !!c &&
        (c.isTypeOnly ||
          (!c.name &&
            !!c.namedBindings &&
            ts.isNamedImports(c.namedBindings) &&
            c.namedBindings.elements.length > 0 &&
            c.namedBindings.elements.every((e) => e.isTypeOnly)));
      const s = literal(n.moduleSpecifier);
      if (s && !typeOnly) out.push(s);
      return;
    }
    if (ts.isExportDeclaration(n)) {
      const typeOnly =
        n.isTypeOnly ||
        (!!n.exportClause &&
          ts.isNamedExports(n.exportClause) &&
          n.exportClause.elements.length > 0 &&
          n.exportClause.elements.every((e) => e.isTypeOnly));
      const s = literal(n.moduleSpecifier);
      if (s && !typeOnly) out.push(s);
      return;
    }
    if (ts.isImportEqualsDeclaration(n)) {
      if (!n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference)) {
        const s = literal(n.moduleReference.expression);
        if (s) out.push(s);
      }
      return;
    }
    if (ts.isCallExpression(n)) {
      const isDynamicImport = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      if (isDynamicImport || isRequire) {
        const s = literal(n.arguments[0]);
        if (s) out.push(s);
      }
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'URL') {
      const s = literal(n.arguments?.[0]);
      if (s && (s.startsWith('./') || s.startsWith('../')) && isImportMetaUrl(n.arguments?.[1])) out.push(s);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

interface ClosureWalk {
  files: string[];
  packages: string[];
  /** package name -> absolute directory of the earliest walked file that imports it. */
  importers: Map<string, string>;
}

function walk(entries: string[], repoRoot: string): ClosureWalk {
  const root = path.resolve(repoRoot);
  const ws = workspacePackages(root);
  const seen = new Set<string>();
  const packages = new Set<string>();
  const importers = new Map<string, string>();
  const queue = entries.map((e) => path.resolve(root, e));
  while (queue.length) {
    const abs = queue.shift()!;
    const rel = toPosix(path.relative(root, abs));
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!WALKABLE.has(path.extname(abs)) || !isFile(abs)) continue;
    const dir = path.dirname(abs);
    for (const raw of runtimeSpecifiers(readFileSync(abs, 'utf8'), abs)) {
      const spec = raw.replace(/[?#].*$/, '');
      if (!spec) continue;
      if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
        queue.push(resolveFile(path.resolve(dir, spec)));
      } else if (spec.startsWith('@/')) {
        queue.push(resolveFile(path.join(root, 'apps', 'web', spec.slice(2))));
      } else if (path.isAbsolute(spec)) {
        queue.push(resolveFile(spec));
      } else if (isBuiltin(spec)) {
        continue;
      } else {
        const name = packageName(spec);
        const w = ws.get(name);
        if (w) {
          queue.push(resolveWorkspace(w, spec, name));
        } else {
          packages.add(name);
          if (!importers.has(name)) importers.set(name, dir);
        }
      }
    }
  }
  return { files: [...seen].sort(), packages: [...packages].sort(), importers };
}

/** The closure of arbitrary entries (repo-relative), for tests and tools. */
export function importClosure(entries: string[], repoRoot: string): { files: string[]; packages: string[] } {
  const r = walk(entries, repoRoot);
  return { files: r.files, packages: r.packages };
}

function flowEntries(flow: MeasuredFlow): string[] {
  const entry = FLOW_ENTRIES[flow];
  if (!entry) throw new Error(`closure: unknown flow ${String(flow)}`);
  return flow === 'stark-pipeline' ? [entry] : [entry, ...PRODUCT_HARNESS];
}

function flowWalk(flow: MeasuredFlow, repoRoot: string): ClosureWalk {
  const r = walk(flowEntries(flow), repoRoot);
  if (flow === 'stark-pipeline') {
    r.files = [...new Set([...r.files, ...STARK_PIPELINE_RUNTIME_READS])].sort();
  }
  return r;
}

/** Repo-relative POSIX paths, sorted: every file the flow's timed process loads. */
export function measuredClosure(flow: MeasuredFlow, repoRoot: string): string[] {
  return flowWalk(flow, repoRoot).files;
}

/** sha256 hex of each file's bytes; 'MISSING' when the file is absent. */
export function hashFiles(paths: string[], repoRoot: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const abs = path.resolve(repoRoot, p);
    out[p] = isFile(abs) ? createHash('sha256').update(readFileSync(abs)).digest('hex') : 'MISSING';
  }
  return out;
}

/** The version a package resolves to from `fromDir`, walking up to the repo root. */
function packageVersion(name: string, fromDir: string, repoRoot: string): string {
  const root = path.resolve(repoRoot);
  let dir = path.resolve(fromDir);
  for (;;) {
    const pj = path.join(dir, 'node_modules', ...name.split('/'), 'package.json');
    if (existsSync(pj)) {
      try {
        const v = (JSON.parse(readFileSync(pj, 'utf8')) as { version?: unknown }).version;
        return typeof v === 'string' ? v : 'UNKNOWN';
      } catch {
        return 'UNKNOWN';
      }
    }
    const up = path.dirname(dir);
    if (dir === root || up === dir || path.relative(root, up).startsWith('..')) break;
    dir = up;
  }
  return 'MISSING';
}

/**
 * Hashes of the closure, the lockfile hash, and the version of each
 * node_modules package the closure imports (resolved from the importing file's
 * directory, which is apps/web or packages/stark-prover for these flows).
 */
export function closureSnapshot(
  flow: MeasuredFlow,
  repoRoot: string,
): { files: Record<string, string>; lockfile_sha256: string; packages: Record<string, string> } {
  const r = flowWalk(flow, repoRoot);
  const base = path.resolve(repoRoot, flow === 'stark-pipeline' ? 'packages/stark-prover' : 'apps/web');
  const packages: Record<string, string> = {};
  for (const name of r.packages) {
    let v = packageVersion(name, r.importers.get(name) ?? base, repoRoot);
    if (v === 'MISSING') v = packageVersion(name, base, repoRoot);
    packages[name] = v;
  }
  return {
    files: hashFiles(r.files, repoRoot),
    lockfile_sha256: hashFiles(['pnpm-lock.yaml'], repoRoot)['pnpm-lock.yaml'],
    packages,
  };
}

/** Paths whose hash differs, or that exist on one side only; sorted. */
export function changedBetween(a: Record<string, string>, b: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]).sort();
}

function porcelainPaths(line: string): string[] {
  const m = /^[ MTADRCU?!]{2} (.+)$/.exec(line) ?? /^[MTADRCU?!]{1,2}\s+(.+)$/.exec(line.trimStart());
  if (!m) return [];
  const unquote = (s: string): string => toPosix(s.trim().replace(/^"(.*)"$/, '$1'));
  return m[1].split(' -> ').map(unquote).filter(Boolean);
}

/**
 * The closure files named by `git status --porcelain` lines (' M x', 'M  x',
 * ' D x', '?? x', 'R  a -> b': both names count), sorted.
 */
export function modifiedOnPath(closureFiles: string[], porcelainLines: string[]): string[] {
  const onPath = new Set(closureFiles);
  const hit = new Set<string>();
  for (const line of porcelainLines) {
    for (const p of porcelainPaths(line)) if (onPath.has(p)) hit.add(p);
  }
  return [...hit].sort();
}
