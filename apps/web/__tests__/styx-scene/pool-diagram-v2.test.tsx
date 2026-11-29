import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import PoolDiagram from '@/app/_styx/PoolDiagram';
import PoolDiagramV2 from '@/app/_styx/PoolDiagramV2';
import HomeHow from '@/app/_home/HomeHow';
import StyxFooter from '@/app/_styx/StyxFooter';
import { createV2Motion, CYCLE, LIT_COUNT, NOTE_COUNT, V2_STILL } from '@/app/_styx/poolV2/frame';
import { BIRTH, DOORS, OUT_CHANNEL, RECEIVER } from '@/app/_styx/poolV2/shape';
import { DISC, POOL } from '@/app/_styx/veil/pool';
import { setNoteState } from '@/app/_styx/scene/noteState';

/**
 * The v2 pool diagram, "the crowd and the split" (founder storyboard 2026-10-04), and the home How it works behind
 * the switch.
 */

let getContext: MockInstance;
beforeEach(() => {
  getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext') as unknown as MockInstance;
});
afterEach(() => {
  getContext.mockRestore();
  vi.unstubAllEnvs();
  setNoteState('v2-test', { shielding: false, holding: false });
});

const d = en.v2.diagram;
const inCrowd = (p: { x: number; y: number }) => Math.hypot(p.x - POOL.cx, p.y - POOL.cy) < POOL.r;

describe('PoolDiagramV2', () => {
  it('names the three deposit doors, the receiver and the split, with one limits line under the drawing', () => {
    const { container } = render(<PoolDiagramV2 />);
    const art = screen.getByRole('img', { name: d.aria });
    for (const text of [d.depositNote, d.payTitle, d.payNote, d.which, d.change, ...d.depositAmounts.split('\n')]) {
      expect(within(art).getByText(text)).toBeInTheDocument();
    }
    expect(within(art).getAllByText(d.depositTitle)).toHaveLength(3);
    // The captions and the "what the drawing does not show" note were removed on 2026-10-08 (spizz/landing-tweaks);
    // one short limits line came back on 2026-10-20 (founder), in the devnet line's style, outside the drawing.
    expect(container.querySelector('.styx-pool-among, .styx-pool-receiver')).toBeNull();
    const captions = container.querySelectorAll('figcaption');
    expect(captions).toHaveLength(1);
    const limits = screen.getByTestId('pool-limits');
    expect(limits).toBe(captions[0]);
    expect(limits.textContent).toBe(`${d.limitsTag}${d.limits}`);
    expect(limits.className).toContain('styx-app-hero-warn');
    expect(limits.closest('[role="img"]')).toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });

  it('has several deposit boxes, each with its own channel into the disc, and one channel down to the receiver', () => {
    const { container } = render(<PoolDiagramV2 />);
    expect(container.querySelectorAll('[data-deposit] rect.styx-pool-box')).toHaveLength(3);
    expect(DOORS).toHaveLength(3);
    for (const door of DOORS) {
      const bottom = door.channel[door.channel.length - 1];
      // The channel starts under its box and its last cell touches the disc.
      expect(door.channel[0].y).toBe(door.box.y + door.box.height);
      expect(bottom.y + bottom.height).toBeGreaterThanOrEqual(DISC.top);
      expect(door.path[1][1]).toBeGreaterThanOrEqual(DISC.top);
    }
    expect(OUT_CHANNEL.y).toBe(DISC.bottom);
    expect(RECEIVER.y).toBe(OUT_CHANNEL.y + OUT_CHANNEL.height);
    expect(container.querySelectorAll('rect.styx-pool-water')).toHaveLength(DOORS.flatMap((door) => door.channel).length + 1);
  });

  it('draws no number on any note: the only digits are the deposits\' public amounts', () => {
    const { container } = render(<PoolDiagramV2 />);
    const svg = container.querySelector('svg[role="img"]')!.cloneNode(true) as SVGSVGElement;
    expect(svg.getAttribute('aria-label')).not.toMatch(/\d/);
    // What moves is a second, silent layer: no words in it at all.
    const live = container.querySelector('svg.styx-pool-live')!;
    expect(live.getAttribute('aria-hidden')).toBe('true');
    expect(live.textContent).toBe('');
    expect(live.getAttribute('viewBox')).toBe(svg.getAttribute('viewBox'));
    // Every note is the same square: one size, no label.
    const notes = [...live.querySelectorAll('rect[data-note]')];
    expect(notes.length).toBe(NOTE_COUNT + 1);
    expect(new Set(notes.map((n) => `${n.getAttribute('width')}x${n.getAttribute('height')}`)).size).toBe(1);
    for (const note of notes) expect(note.textContent).toBe('');
    for (const amount of svg.querySelectorAll('.styx-pool-box-amount')) amount.remove();
    expect(svg.textContent).not.toMatch(/\d/);
  });

  it('follows the note-state blur signal', () => {
    const { container } = render(<PoolDiagramV2 />);
    const figure = container.querySelector('figure')!;
    expect(figure.getAttribute('data-notes')).toBe('clear');
    act(() => setNoteState('v2-test', { shielding: false, holding: true }));
    expect(figure.getAttribute('data-notes')).toBe('blur');
    act(() => setNoteState('v2-test', { shielding: false, holding: false }));
    expect(figure.getAttribute('data-notes')).toBe('clear');
  });

  it('keeps the v1 machinery: shared NTSC worker, blur fade, busy hold, on-screen only, a still under reduced motion, DPR 2', () => {
    const src = readFileSync(path.resolve(__dirname, '../../app/_styx/PoolDiagramV2.tsx'), 'utf8');
    for (const re of [/onNoteBlur\(/, /createBlurMix\(/, /drawFiltered\(share\)/, /import\("\.\/scene\/ntsc\/start"\)/, /onSceneHold\(/, /IntersectionObserver/, /if \(reduced\.matches\) return render\(V2_STILL\)/, /MAX_PIXEL_RATIO = 2/, /sceneBudget\("diagram"\)/]) {
      expect(src, String(re)).toMatch(re);
    }
  });
});

describe('the v2 motion: the crowd and the split', () => {
  it('the reduced-motion still shows the lit crowd and both outgoing paths, the same on every call', () => {
    const f = createV2Motion().frameAt(V2_STILL);
    expect(f.lit).toHaveLength(LIT_COUNT);
    for (const lit of f.lit) expect(lit.opacity).toBe(1);
    // The sealed note on its way down the out channel, the change on its curl back.
    expect(f.paid.opacity).toBe(1);
    expect(f.paid.point[1]).toBeGreaterThan(DISC.bottom);
    expect(f.paid.point[1]).toBeLessThan(RECEIVER.y);
    expect(f.change.opacity).toBe(1);
    expect(f.change.point[1]).toBeLessThan(f.paid.point[1]);
    expect(createV2Motion().frameAt(V2_STILL)).toEqual(createV2Motion().frameAt(V2_STILL));
  });

  it('over three cycles: deposits come down every door, several notes light at once, the paid note reaches the receiver, the change returns gray', () => {
    const m = createV2Motion();
    const seen = { doors: new Set<number>(), maxLit: 0, received: 0, changeBack: 0 };
    for (let at = 0; at < 3 * CYCLE; at += 0.05) {
      const f = m.frameAt(at);
      const { deposits, change } = m.roles();
      deposits.forEach((note, door) => {
        if (f.notes[note].opacity > 0.5 && f.notes[note].y < DISC.top) seen.doors.add(door);
      });
      seen.maxLit = Math.max(seen.maxLit, f.lit.filter((l) => l.opacity === 1).length);
      if (f.paid.opacity > 0.5 && f.paid.point[1] > RECEIVER.y - 10) seen.received++;
      if (f.change.opacity > 0 && inCrowd(f.notes[change])) seen.changeBack++;
      // Every note not marked is the same gray: no amount shows in a colour.
      expect(new Set(f.notes.filter((n) => n.marked === 0).map((n) => n.fill)).size).toBeLessThanOrEqual(1);
      m.step(0.05);
    }
    expect([...seen.doors].sort()).toEqual([0, 1, 2]);
    expect(seen.maxLit).toBeGreaterThanOrEqual(3);
    expect(seen.received).toBeGreaterThan(0);
    expect(seen.changeBack).toBeGreaterThan(0);
    // By the end of a cycle the change is one more gray note in the crowd.
    const end = createV2Motion();
    const settled = end.frameAt(CYCLE - 0.3).notes[end.roles().change];
    expect(settled.marked).toBe(0);
    expect(settled.opacity).toBe(1);
  });

  it('no particle reads as the one spent: every lit note stays in the crowd, visible, through the payment and to the end of the cycle', () => {
    const m = createV2Motion();
    for (let cycle = 0; cycle < 4; cycle++) {
      const { lit, deposits, change } = m.roles();
      expect(new Set(lit).size).toBe(LIT_COUNT);
      expect(lit).not.toContain(change);
      const start = cycle * CYCLE;
      // Where the payment is born, no lit note stands beside it.
      const born = m.frameAt(start + 6.0);
      for (const i of lit) expect(Math.hypot(born.notes[i].x - BIRTH[0], born.notes[i].y - BIRTH[1])).toBeGreaterThan(40);
      for (let at = start + 4.5; at < start + CYCLE; at += 0.1) {
        const f = m.frameAt(at);
        for (const i of lit) {
          expect(f.notes[i].opacity).toBe(1);
          expect(f.notes[i].inside).toBe(1);
          expect(inCrowd(f.notes[i])).toBe(true);
        }
      }
      // The four that make room at the next cycle's start are none of this cycle's lit notes.
      m.step(CYCLE);
      const next = m.roles();
      for (const i of [...next.deposits, next.change]) expect(lit).not.toContain(i);
      expect(new Set([...deposits, change]).size).toBe(4);
    }
  });
});

describe('the home How it works and the switch', () => {
  it('the public beta shows the original equal-value exchange and distinguishes it from the measured payment', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { container } = render(<HomeHow />);
    const text = container.textContent!;
    for (const k of ['how1', 'how2', 'how3'] as const) expect(text, k).toContain(en.v2site.envelopes[k]);
    const graphic = screen.getByRole('img', { name: en.v2site.envelopes.diagramAria });
    expect(within(graphic).getByText(en.landing.poolNewTitle)).toBeInTheDocument();
    expect(within(graphic).getByText(en.v2site.envelopes.olderNote)).toBeInTheDocument();
    expect(container.querySelector('figcaption')).toHaveTextContent(en.v2site.envelopes.caption);
    expect(screen.queryByRole('img', { name: d.aria })).toBeNull();
    expect(text).not.toContain(d.change);
  });

  it('ON: the diagram words carry no banned property word (founder 2026-10-04)', () => {
    // The captions under the drawing (v2.diagram.among, receiver, limits2) were removed on 2026-10-08
    // (spizz/landing-tweaks). The limits line is back since 2026-10-20 (founder), one sentence: timing and amount on a
    // quiet pool (founder point 82, sends leave at once) and the IP this site sees (point 74).
    expect(en.v2.diagram.limits).toMatch(/quiet pool.*timing and amount.*give it away.*this site sees your IP address/);
    expect(fr.v2.diagram.limits).toMatch(/pool calme.*l’heure et le montant.*trahir.*ce site voit votre adresse IP/);
    expect(en.v2.diagram.limitsTag).toBe('Limits');
    expect(fr.v2.diagram.limitsTag).toBe('Limites');
    for (const dict of [en, fr]) {
      for (const [k, v] of Object.entries(dict.v2.diagram)) expect(v, k).not.toMatch(/\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
    }
  });

  it('ON: neither the hero line nor the footer carries the code status', () => {
    for (const dict of [en, fr]) expect(dict.v2.hero.desc4).not.toMatch(/2026-10-02|KYC/);
    // Nor the older-note exchange, which v2 no longer has (founder 2026-10-04).
    // founder 2026-10-17: a plainer hero, devnet and test SOL said in the same breath
    expect(en.v2.hero.desc4).toBe('Try it now on Solana devnet, with test SOL. Your keys stay on your device.');
    expect(fr.v2.hero.desc4).toBe('Essayez-le maintenant sur Solana devnet, avec du SOL de test. Vos clés restent sur votre appareil.');
    for (const dict of [en, fr]) expect(dict.v2.hero.desc4).not.toMatch(/exchange|échange|older note|note ancienne/i);
    // The footer's code-status line (v2.footer.codeNote) was removed on 2026-10-08 (spizz/landing-tweaks).
    expect(render(<StyxFooter />).container.querySelector('[data-testid="footer-code-note"]')).toBeNull();
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    expect(render(<StyxFooter />).container.querySelector('[data-testid="footer-code-note"]')).toBeNull();
  });

  it('ON: the three points say it simply, with no word on audits or on the code being private (founder 2026-10-04)', () => {
    // Shortened 2026-10-08 (spizz/landing-tweaks), same facts.
    expect(fr.v2.landing.how1).toBe('Chaque dépôt et chaque paiement sont publics. Quel dépôt a payé, et combien, c’est ce que Styx est conçu pour cacher.');
    expect(fr.v2.landing.how3).toBe('Vérifié par Solana : un programme on-chain contrôle chaque preuve en entier. Ni comité, ni enclave.');
    // the post-quantum claim scoped to what uses it: the records of a payment to a Styx address (docs essentials, 2026-10-07)
    expect(en.v2.landing.how2).toBe('STARK proofs made on your device, with no secret setup. A payment to a Styx address is sealed for its recipient with ML-KEM-768 and X25519, a hybrid pair, post-quantum through ML-KEM-768.');
    // X25519 is not post-quantum: the pair is hybrid, post-quantum through ML-KEM-768 (founder 2026-10-20)
    expect(fr.v2.landing.how2).toBe('Des preuves STARK calculées sur votre appareil, sans setup secret. Un paiement vers une adresse Styx est scellé pour son destinataire avec ML-KEM-768 et X25519, une paire hybride, post-quantique grâce à ML-KEM-768.');
    for (const dict of [en, fr]) expect(dict.v2.landing.how2).not.toMatch(/a post-quantum pair|une paire post-quantique/);
    for (const dict of [en, fr]) {
      for (const k of ['how1', 'how2', 'how3'] as const) expect(dict.v2.landing[k], k).not.toMatch(/audit|privé|private|2026/i);
    }
  });

  it('the footer brand line: one sentence with the switch on, today\'s line with it off', () => {
    const off = render(<StyxFooter />).container.querySelector('.styx-footer-brand-line')!;
    expect(off.textContent).toBe(en.footer.brandLine);
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const on = render(<StyxFooter />).container.querySelector('.styx-footer-brand-line')!;
    expect(on.textContent).toBe('Private payments on Solana.');
    expect(fr.v2.footer.brandLine).toBe('Paiements privés sur Solana.');
  });

  it('OFF: today\'s home, the v1 points and the v1 diagram, with no exchange block', () => {
    const { container } = render(<HomeHow />);
    expect(screen.getByRole('img', { name: en.landing.poolAria })).toBeInTheDocument();
    for (const k of ['how1', 'how2', 'how3'] as const) {
      expect(container.textContent).toContain(en.landing[k]);
    }
    // The older-note exchange admission left the v1 landing on 2026-10-02 (spizz/landing-tweaks).
    expect(container.querySelector('.styx-landing-exchange')).toBeNull();
    expect(screen.queryByRole('img', { name: d.aria })).toBeNull();
    // The figure HomeHow renders with the switch off is exactly the v1 PoolDiagram.
    const figure = container.querySelector('figure.styx-pool')!;
    expect(figure.hasAttribute('data-variant')).toBe(false);
    const alone = render(<PoolDiagram />).container.querySelector('figure.styx-pool')!;
    expect(figure.outerHTML).toBe(alone.outerHTML);
  });
});
