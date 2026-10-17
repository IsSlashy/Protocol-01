import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StyxFrame, StyxLoader, StyxMountOptions, StyxOutcome, StyxSendOptions } from '../../../../packages/styx-sdk/styx';

/**
 * @styx-cash/sdk 2.1.0, publishable (team lead 2026-10-18): its types name exactly what the loader exports and reads,
 * its styx.js is the very file styx.cash serves (the README's integrity hash), and its package lists only files that
 * exist. A change to the loader that forgets the types, the hash or the hosted copy fails here.
 */

const DIR = path.resolve(__dirname, '../../../../packages/styx-sdk');
const JS = readFileSync(path.join(DIR, 'styx.js'), 'utf8');
const DTS = readFileSync(path.join(DIR, 'styx.d.ts'), 'utf8');
const README = readFileSync(path.join(DIR, 'README.md'), 'utf8');
const PKG = JSON.parse(readFileSync(path.join(DIR, 'package.json'), 'utf8')) as Record<string, unknown>;
const loader = createRequire(import.meta.url)(path.join(DIR, 'styx.js')) as Record<string, unknown>;
const set = (xs: Iterable<string>) => [...new Set(xs)].sort();
/** the members of one interface of the d.ts */
const members = (name: string) => {
  const m = new RegExp(`export interface ${name}(?: extends [^{]+)? \\{([\\s\\S]*?)\\n\\}`).exec(DTS);
  if (!m) throw new Error(`no interface ${name}`);
  return [...m[1].matchAll(/^ {2}(\w+)\??[(:]/gm)].map((x) => x[1]);
};

/** what styx.cash served at /embed/v2/styx.js on 2026-10-18 (11,455 bytes): the README pins this hash */
const SERVED_SRI = 'sha384-YWAYXzMo8whQfNbI8L7GLMTJ7s3r5n6eHP6+dnT0CL57TrgB6hPnmbseOOoAYqHo';

describe('@styx-cash/sdk: the types match the loader', () => {
  it('the d.ts declares exactly the functions the loader exports', () => {
    const declared = [...DTS.matchAll(/^export declare function (\w+)\(/gm)].map((m) => m[1]);
    expect(set(declared)).toEqual(set(Object.keys(loader)));
    expect(set(members('StyxLoader'))).toEqual(set(Object.keys(loader)));
  });

  it('a frame handle: the d.ts names exactly the methods the loader puts on it', () => {
    const put = [...JS.matchAll(/\bout\.(\w+) = function/g)].map((m) => m[1]);
    expect(set(members('StyxFrame'))).toEqual(set(put));
  });

  it('the options: the d.ts names exactly the keys the loader reads', () => {
    const read = [...JS.matchAll(/\boptions\.(\w+)/g)].map((m) => m[1]);
    const typed = ['StyxFrameOptions', 'StyxPayLinkOptions', 'StyxSendOptions', 'StyxMountOptions'].flatMap(members);
    expect(set(typed)).toEqual(set(read));
  });

  it('the statuses: the loader passes on its own list and "closed", the d.ts names the same', () => {
    const list = /var STATUSES = \[([^\]]+)\]/.exec(JS)![1].match(/"(\w+)"/g)!.map((s) => s.replace(/"/g, ''));
    const typed = /export type StyxStatus = ([^;]+);/.exec(DTS)![1].match(/"(\w+)"/g)!.map((s) => s.replace(/"/g, ''));
    expect(set(typed)).toEqual(set([...list, 'closed']));
  });

  it('the types compile against a use of the loader (tsc web checks this file)', () => {
    const use = (s: StyxLoader, el: Element): Promise<StyxOutcome> => {
      const f: StyxFrame = s.payLink({ integrator: 'loofta', amount: '0.25', container: el });
      f.setAmount?.('0.3');
      const o: StyxSendOptions = { integrator: 'loofta', amount: 0.25, to: 'x' };
      const m: StyxMountOptions = { integrator: 'loofta', amount: '1', onStatus: (x) => void x.status };
      s.mount(el, m).destroy();
      void s.send(o);
      return f;
    };
    expect(typeof use).toBe('function');
  });
});

describe('@styx-cash/sdk: the package is the file styx.cash serves', () => {
  it('styx.js is byte for byte the hosted loader: the README integrity hash, its size, the public copy', () => {
    const sri = `sha384-${createHash('sha384').update(readFileSync(path.join(DIR, 'styx.js'))).digest('base64')}`;
    expect(sri).toBe(SERVED_SRI);
    expect(Buffer.byteLength(JS)).toBe(11_455);
    expect(readFileSync(path.resolve(__dirname, '../../public/embed/v2/styx.js'), 'utf8')).toBe(JS);
    expect(README).toContain(`integrity="${SERVED_SRI}"`);
    expect(JS.startsWith(`/*! Styx SDK loader ${PKG.version}.`)).toBe(true);
  });

  it('publishable: not private, every listed file exists, the types and main are listed, the licence is the repository one', () => {
    expect(PKG.private).toBeUndefined();
    expect(PKG.name).toBe('@styx-cash/sdk');
    expect(PKG.version).toBe('2.1.0');
    expect(String(PKG.description)).not.toMatch(/not published|private\)/i);
    const files = PKG.files as string[];
    for (const f of files) expect(existsSync(path.join(DIR, f)), f).toBe(true);
    expect(files).toEqual(expect.arrayContaining([PKG.main as string, PKG.types as string, 'README.md', 'LICENSE']));
    expect(readFileSync(path.join(DIR, 'LICENSE'), 'utf8')).toBe(readFileSync(path.resolve(DIR, '../../LICENSE'), 'utf8'));
  });

  it('the README: the npm line, the origin rule, and nothing internal', () => {
    expect(README).toContain('npm i @styx-cash/sdk');
    expect(README).toMatch(/exact origins/);
    expect(README).toContain('`script-src`');
    expect(README).toContain('`frame-src`');
    for (const bad of [/[A-Z]:\\/, /apps\/web/, /packages\//, /lib\/embed/, /\.env/, /Protocol-01/, /localhost/, /private: true/, /sk_|api[-_]?key|BEGIN [A-Z ]*PRIVATE/i]) {
      expect(README, String(bad)).not.toMatch(bad);
    }
  });
});
