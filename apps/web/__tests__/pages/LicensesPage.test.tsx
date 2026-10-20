import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import LicensesPage from '@/app/licenses/page';
import {
  PROJECT_LICENSE_TEXT,
  MIT_LICENSE_TEXT_BEFORE_POLYFORM,
  NTSC_RS_LICENSE_TEXT,
} from '@/app/licenses/licenseText';
import { IN_MONOREPO } from '../monorepo';

/**
 * /licenses, after the relicense of 2026-09-22 and the closing of the code on
 * 2026-10-02.
 *
 * The project's own code moved from MIT to the PolyForm Strict License 1.0.0,
 * and on 2026-10-02 its repositories were made private. The page states only
 * facts: the code is private since that date, and versions published before it
 * remain under the licenses they were published under. Licensing questions are
 * for the founder's lawyer, so the page carries no reading of what a licence
 * permits. Three facts about the texts must also stay true:
 *
 *  1. The licence it prints is the file in the repository, byte for byte. A
 *     paraphrase presented as a licence is a misrepresentation (the page once
 *     printed an abridged MIT text), so the constants are compared with the
 *     files themselves, not with a copy of them.
 *  2. What was already published under MIT stays MIT: every commit before the
 *     one that replaced the MIT LICENSE with PolyForm Strict, and every npm
 *     version published before 2026-09-22. A licence already granted cannot be
 *     withdrawn, so the page must say so and must not present the repository as
 *     MIT any more. The boundary is that relicensing commit, not a pinned hash:
 *     a pinned hash went stale once already (beaa87ba was named as the last MIT
 *     commit, and 74f3e7c5 was then pushed under MIT on top of it).
 *  3. /LICENSE is the upstream PolyForm Strict 1.0.0 text preceded only by
 *     "Required Notice:" lines. Explanatory prose inside the licence file makes
 *     the licence ambiguous, and so does claiming a restriction the licence
 *     does not contain ("production deployment needs a licence": PolyForm
 *     Strict permits any noncommercial purpose, including a noncommercial
 *     organisation running the software in production).
 *
 * The third-party table is not this suite's business beyond "it is still
 * there": those rows repeat each dependency's own licence.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');

/* sha256 of PolyForm-Strict-1.0.0.md at tag 1.0.0 of
   github.com/polyformproject/polyform-licenses. */
const UPSTREAM_POLYFORM_STRICT_SHA256 =
  '9eb48619fbc193ab7bb327b090cfcc703000265b83e670f81f231d0b1c43c56e';

function repoFile(name: string): string {
  return readFileSync(path.join(REPO_ROOT, name), 'utf8');
}

function pageText(): string {
  return document.body.textContent ?? '';
}

function splitNotices(text: string): { notices: string[]; body: string } {
  const cut = text.indexOf('\n\n');
  return { notices: text.slice(0, cut).split('\n'), body: text.slice(cut + 2) };
}

describe('/licenses: the licence texts are the files, verbatim', () => {
  it('prints /LICENSE byte for byte', () => {
    expect(PROJECT_LICENSE_TEXT).toBe(repoFile('LICENSE'));
  });

  it('/LICENSE is PolyForm Strict 1.0.0 with Volta Team as the required notice', () => {
    expect(PROJECT_LICENSE_TEXT.startsWith(
      'Required Notice: Copyright (c) 2025-2026 Volta Team',
    )).toBe(true);
    expect(PROJECT_LICENSE_TEXT).toContain('# PolyForm Strict License 1.0.0');
    expect(PROJECT_LICENSE_TEXT).toContain('<https://polyformproject.org/licenses/strict/1.0.0>');
  });

  it('/LICENSE is only Required Notice lines, a blank line, then the upstream text unchanged', () => {
    const { notices, body } = splitNotices(PROJECT_LICENSE_TEXT);
    for (const line of notices) expect(line.startsWith('Required Notice: ')).toBe(true);
    expect(body.startsWith('# PolyForm Strict License 1.0.0\n')).toBe(true);
    expect(createHash('sha256').update(body, 'utf8').digest('hex')).toBe(
      UPSTREAM_POLYFORM_STRICT_SHA256,
    );
  });

  it('/LICENSE carries the MIT fact as a Required Notice, tied to the relicensing commit', () => {
    const notices = splitNotices(PROJECT_LICENSE_TEXT).notices.join('\n');
    expect(notices).toMatch(
      /^Required Notice: .*before the commit that replaced .*MIT License.*are available under the MIT License/m,
    );
    expect(notices).toContain('LICENSE-MIT-BEFORE-POLYFORM');
    expect(notices).not.toMatch(/beaa87ba/);
  });

  it('/LICENSE claims no restriction PolyForm Strict does not contain', () => {
    expect(PROJECT_LICENSE_TEXT).not.toMatch(/production/i);
  });

  // The extraction carries four of the packages; the count is the monorepo's.
  it.skipIf(!IN_MONOREPO)('every packages/*/LICENSE is the root /LICENSE, byte for byte', () => {
    const pkgs = readdirSync(path.join(REPO_ROOT, 'packages')).filter((d) =>
      existsSync(path.join(REPO_ROOT, 'packages', d, 'LICENSE')),
    );
    // 15 until 2026-09-23, when eight packages nothing used were deleted
    // (arcium-sdk, privacy-toolkit, react-native-zk, specter-js, ui,
    // whitelist-sdk, zk-sdk, zkspl-sdk); seven until 2026-10-16, when the v1
    // SDKs privacy-sdk, specter-sdk and p01-js were retired. Four packages
    // carry a LICENSE today.
    expect(pkgs.length).toBeGreaterThanOrEqual(4);
    for (const d of pkgs) {
      expect(repoFile(path.join('packages', d, 'LICENSE')), d).toBe(PROJECT_LICENSE_TEXT);
    }
  });

  // LICENSE-MIT-BEFORE-POLYFORM is at the monorepo root only.
  it.skipIf(!IN_MONOREPO)('prints the MIT text that still covers every commit before the relicense, byte for byte', () => {
    const history = repoFile('LICENSE-MIT-BEFORE-POLYFORM');
    expect(history.endsWith(MIT_LICENSE_TEXT_BEFORE_POLYFORM)).toBe(true);
    expect(MIT_LICENSE_TEXT_BEFORE_POLYFORM.startsWith('MIT License\n')).toBe(true);
    // The header names the relicensing commit as the boundary, not a hash.
    expect(history).toMatch(/before the commit that replaced/);
    expect(history).not.toMatch(/beaa87ba/);
  });
});

describe('/licenses: what the page says', () => {
  it('says the code has been private since 2026-10-02', () => {
    render(<LicensesPage />);
    expect(screen.getByText(/Code: private since 2026-10-02/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'The code is private.' })).toBeInTheDocument();
    expect(pageText()).toMatch(/has been private since 2026-10-02/);
  });

  it('says versions published before that date keep the licenses they were published under', () => {
    render(<LicensesPage />);
    const text = pageText();
    expect(text).toMatch(/Versions published before that date remain under the licenses they were published under/);
    // MIT before the relicense, the LICENSE file (PolyForm Strict) after it.
    expect(text).toMatch(/the MIT License for every commit before the one that replaced the MIT License/);
    expect(text).toMatch(/the license of the LICENSE file, the PolyForm Strict License 1\.0\.0/);
    expect(screen.getByText('PolyForm Strict License 1.0.0 · /LICENSE')).toBeInTheDocument();
  });

  it('no longer presents the code as readable, as MIT or as open source', () => {
    const { container } = render(<LicensesPage />);
    const text = pageText();
    expect(text).not.toMatch(/This repository: MIT/);
    expect(text).not.toMatch(/This repository is MIT/);
    expect(text).not.toMatch(/redistribute freely/i);
    expect(text).not.toMatch(/open source/i);
    expect(text).not.toMatch(/source[-\s]available/i);
    expect(text).not.toMatch(/read the code|View source/i);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.filter((h) => /github\.com\/IsSlashy/i.test(h))).toEqual([]);
  });

  it('adds no reading of what the licences permit (an open item for the lawyer)', () => {
    const { container } = render(<LicensesPage />);
    // The page's own words only: the verbatim licence texts in <pre> say
    // "noncommercial" themselves, and they are quoted, not read.
    const prose = [...container.querySelectorAll('p, h1, h2, h3, span')]
      .filter((el) => !el.closest('pre'))
      .map((el) => el.textContent ?? '')
      .join('\n');
    expect(prose).toMatch(/has been private since 2026-10-02/);
    const text = prose;
    expect(text).not.toMatch(/noncommercial/i);
    expect(text).not.toMatch(/written license from Volta Team/);
    expect(text).not.toMatch(/not withdrawn/);
  });

  it('says plainly that the MIT copies stay MIT', () => {
    render(<LicensesPage />);
    expect(screen.getByText('MIT License · every commit before the relicense')).toBeInTheDocument();
    expect(pageText()).toMatch(/remain under the licenses they were published under: the MIT License/);
  });

  it('puts the MIT boundary at the relicensing commit, not at a pinned hash', () => {
    render(<LicensesPage />);
    const text = pageText();
    // beaa87ba was not the last commit published under MIT (74f3e7c5 was
    // pushed on top of it the same evening), so naming it as the boundary put
    // MIT-licensed code under PolyForm.
    expect(text).not.toMatch(/beaa87ba/);
    expect(text).toMatch(/before the one that replaced the MIT License/);
  });


  it('keeps the third-party table', () => {
    render(<LicensesPage />);
    expect(screen.getByText('winterfell')).toBeInTheDocument();
    // circom / snarkjs left the table on 2026-09-23 with the last root
    // devDependencies and Groth16 test scripts that installed them.
    expect(screen.queryByText('circom / snarkjs')).toBeNull();
  });
});

/**
 * ntsc-rs, since 2026-09-29: the landing's NTSC filter is ntsc-rs compiled to
 * WebAssembly (public/styx/ntsc.wasm, from the front end Spizz made for Styx).
 * It is used under MIT, whose one condition is that its notice goes with it, so
 * the notice is printed on this page and served beside the module, and both are
 * the upstream LICENSE-MIT byte for byte: sha256 below, of LICENSE-MIT at
 * ntsc-rs commit 0878459707800a6e8c128c6d212a58bf9cb89632 (the commit the
 * module was built from), fetched 2026-09-30.
 */
const UPSTREAM_NTSC_RS_LICENSE_MIT_SHA256 =
  'b6c8817f23d31f18786de34b7ff5ec9abb34e1cd0fac56608689dd36afcdfc82';

describe('/licenses: the ntsc-rs notice travels with the module', () => {
  it('prints the upstream MIT text of ntsc-rs, byte for byte', () => {
    expect(createHash('sha256').update(NTSC_RS_LICENSE_TEXT, 'utf8').digest('hex')).toBe(
      UPSTREAM_NTSC_RS_LICENSE_MIT_SHA256,
    );
    const { container } = render(<LicensesPage />);
    const notice = container.querySelector('#ntsc-rs code');
    expect(notice?.textContent).toBe(NTSC_RS_LICENSE_TEXT);
    expect(NTSC_RS_LICENSE_TEXT).toMatch(/^Copyright © valadaptive$/m);
  });

  it('lists ntsc-rs in the third-party table, under the licence it is used under', () => {
    render(<LicensesPage />);
    expect(
      screen.getByText("ntsc-rs (the landing's picture filter, /styx/ntsc.wasm)"),
    ).toBeInTheDocument();
    expect(screen.getByText('MIT (offered as MIT OR ISC OR Apache-2.0)')).toBeInTheDocument();
  });

  it('serves the same notice beside the module', () => {
    const web = path.resolve(__dirname, '../..');
    expect(existsSync(path.join(web, 'public/styx/ntsc.wasm'))).toBe(true);
    const served = readFileSync(path.join(web, 'public/styx/third-party-notices.txt'), 'utf8');
    expect(served).toContain(NTSC_RS_LICENSE_TEXT);
    expect(served).toContain('0878459707800a6e8c128c6d212a58bf9cb89632');
  });
});
