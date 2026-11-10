/**
 * The page side of the prover worker (src/prover/client.ts workerBackend; run2 threads repair, 2026-11-10): a worker
 * that fails, or that announced a threaded attempt and does not answer by the page's deadline, is terminated; the
 * waiting requests are sent once more to a fresh worker ordered to prove single-thread; a second failure rejects them.
 * A single-thread proof has no deadline. The deadline is a constant, not a function of the request.
 */
import { describe, expect, it, vi } from 'vitest';
import { workerBackend, type ProveRequest } from '../src/prover/client.js';
import { THREADED_PAGE_DEADLINE_MS } from '../src/prover/runtime.js';

class FakeWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  posted: Record<string, unknown>[] = [];
  terminated = 0;
  postMessage(m: Record<string, unknown>) { this.posted.push(m); }
  terminate() { this.terminated++; }
  say(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
  fail() { this.onerror?.({ preventDefault() {} } as unknown as ErrorEvent); }
  garble() { this.onmessageerror?.({} as MessageEvent); }
}

function setup(threadedDeadlineMs?: number) {
  const made: FakeWorker[] = [];
  const backend = workerBackend(() => {
    const w = new FakeWorker();
    made.push(w);
    return w as unknown as Worker;
  }, threadedDeadlineMs === undefined ? {} : { threadedDeadlineMs });
  return { made, backend };
}

const req = (first = 7): ProveRequest => ({ witness: new Uint8Array([first, 2]), statement: new Uint8Array([1]), deployment: new Uint8Array([2]), submitter: new Uint8Array([3]) });
const settled = async (p: Promise<unknown>) => {
  let state = 'pending';
  p.then(() => { state = 'ok'; }, () => { state = 'rejected'; });
  await new Promise((r) => setTimeout(r, 0));
  return state;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the page side of the prover worker', () => {
  it('one worker, the four fields of the request and nothing else, the answer by id', async () => {
    const { made, backend } = setup();
    const extra = { ...req(5), secret: 'not for the worker' } as ProveRequest;
    const a = backend.prove(extra);
    const b = backend.prove(req(6));
    expect(made).toHaveLength(1);
    expect(made[0]!.posted.map((m) => Object.keys(m).sort())).toEqual([
      ['deployment', 'id', 'statement', 'submitter', 'witness'],
      ['deployment', 'id', 'statement', 'submitter', 'witness'],
    ]);
    expect(made[0]!.posted.map((m) => m.id)).toEqual([1, 2]);
    made[0]!.say({ id: 2, proof: new Uint8Array([22]) });
    made[0]!.say({ id: 1, error: 'witness refused' });
    expect([...(await b)]).toEqual([22]);
    await expect(a).rejects.toThrow('witness refused');
    made[0]!.say({ id: 9, proof: new Uint8Array([1]) }); // an unknown id is ignored
    made[0]!.say(undefined);
  });

  it('a worker that fails: terminated, the waiting requests sent once more to a fresh worker, single-thread', async () => {
    const { made, backend } = setup();
    const a = backend.prove(req(5));
    const b = backend.prove(req(6));
    made[0]!.fail();
    expect(made[0]!.terminated).toBe(1);
    expect(made[0]!.onmessage).toBeNull();
    expect(made).toHaveLength(2);
    expect(made[1]!.posted).toEqual([
      { id: 1, ...req(5), single: true },
      { id: 2, ...req(6), single: true },
    ]);
    expect(await settled(a)).toBe('pending');
    made[1]!.say({ id: 1, proof: new Uint8Array([11]) });
    made[1]!.say({ id: 2, proof: new Uint8Array([12]) });
    expect([...(await a)]).toEqual([11]);
    expect([...(await b)]).toEqual([12]);
    // every later request goes single-thread too
    const c = backend.prove(req(7));
    expect(made).toHaveLength(2);
    expect(made[1]!.posted.at(-1)).toMatchObject({ id: 3, single: true });
    made[1]!.say({ id: 3, proof: new Uint8Array([13]) });
    await c;
  });

  it('a second worker that fails: the waiting requests are rejected; a later request starts a new single-thread worker', async () => {
    const { made, backend } = setup();
    const a = backend.prove(req());
    made[0]!.fail();
    made[1]!.fail();
    await expect(a).rejects.toThrow('prover: the worker failed');
    expect(made[1]!.terminated).toBe(1);
    expect(made).toHaveLength(2);
    const b = backend.prove(req(8));
    expect(made).toHaveLength(3);
    expect(made[2]!.posted).toEqual([{ id: 2, ...req(8), single: true }]);
    made[2]!.say({ id: 2, proof: new Uint8Array([1]) });
    await b;
  });

  it('a message that cannot be read ends the worker the same way', async () => {
    const { made, backend } = setup();
    const a = backend.prove(req());
    made[0]!.garble();
    expect(made[0]!.terminated).toBe(1);
    expect(made[1]!.posted).toEqual([{ id: 1, ...req(), single: true }]);
    made[1]!.garble();
    await expect(a).rejects.toThrow('prover: a worker message could not be read');
  });

  it('an event of a worker already replaced changes nothing', async () => {
    const { made, backend } = setup();
    const a = backend.prove(req());
    const old = made[0]!;
    const { onerror, onmessage } = old;
    old.fail();
    onerror!({ preventDefault() {} } as unknown as ErrorEvent);
    onmessage!({ data: { id: 1, proof: new Uint8Array([66]) } } as MessageEvent);
    expect(made).toHaveLength(2);
    expect(await settled(a)).toBe('pending');
    made[1]!.say({ id: 1, proof: new Uint8Array([1]) });
    expect([...(await a)]).toEqual([1]);
  });

  it('a threaded attempt not answered by the deadline: the worker is terminated and the request proved single-thread', async () => {
    const { made, backend } = setup(40);
    const a = backend.prove(req(5));
    const b = backend.prove(req(6)); // queued behind it in the worker, not announced yet
    made[0]!.say({ id: 1, threaded: true });
    made[0]!.say({ id: 1, threaded: true }); // a second notice does not move the deadline
    expect(await settled(a)).toBe('pending');
    expect(made[0]!.terminated).toBe(0);
    await sleep(80);
    expect(made[0]!.terminated).toBe(1);
    expect(made).toHaveLength(2);
    expect(made[1]!.posted).toEqual([
      { id: 1, ...req(5), single: true },
      { id: 2, ...req(6), single: true },
    ]);
    made[1]!.say({ id: 1, proof: new Uint8Array([11]) });
    made[1]!.say({ id: 2, proof: new Uint8Array([12]) });
    expect([...(await a)]).toEqual([11]);
    expect([...(await b)]).toEqual([12]);
    await sleep(80); // no deadline is left armed
    expect(made[1]!.terminated).toBe(0);
  });

  it('a threaded attempt answered in time: the deadline is disarmed', async () => {
    const { made, backend } = setup(40);
    const a = backend.prove(req());
    made[0]!.say({ id: 1, threaded: true });
    made[0]!.say({ id: 1, proof: new Uint8Array([9]) });
    expect([...(await a)]).toEqual([9]);
    await sleep(80);
    expect(made[0]!.terminated).toBe(0);
    expect(made).toHaveLength(1);
  });

  it('a threaded attempt that answers an error in time: rejected, the worker kept', async () => {
    const { made, backend } = setup(40);
    const a = backend.prove(req());
    made[0]!.say({ id: 1, threaded: true });
    made[0]!.say({ id: 1, error: 'witness refused' });
    await expect(a).rejects.toThrow('witness refused');
    await sleep(80);
    expect(made[0]!.terminated).toBe(0);
  });

  it('a single-thread proof has no deadline, however long it takes', async () => {
    const { made, backend } = setup(20);
    const a = backend.prove(req());
    await sleep(80);
    expect(made[0]!.terminated).toBe(0);
    expect(await settled(a)).toBe('pending');
    made[0]!.say({ id: 1, proof: new Uint8Array([1]) });
    await a;
  });

  it('the shipped deadline is the constant of runtime.ts, to the millisecond', () => {
    expect(THREADED_PAGE_DEADLINE_MS).toBe(165_000);
    vi.useFakeTimers();
    try {
      const { made, backend } = setup();
      void backend.prove(req()).catch(() => {});
      made[0]!.say({ id: 1, threaded: true });
      vi.advanceTimersByTime(THREADED_PAGE_DEADLINE_MS - 1);
      expect(made[0]!.terminated).toBe(0);
      vi.advanceTimersByTime(1);
      expect(made[0]!.terminated).toBe(1);
      expect(made).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a worker that cannot be started rejects the request, and the next request tries again', async () => {
    let n = 0;
    const w = new FakeWorker();
    const backend = workerBackend(() => {
      n++;
      if (n === 1) throw new Error('worker script blocked');
      return w as unknown as Worker;
    });
    await expect(backend.prove(req())).rejects.toThrow('worker script blocked');
    const b = backend.prove(req());
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0]).not.toHaveProperty('single');
    w.say({ id: 2, proof: new Uint8Array([1]) });
    await b;
  });

  it('a restart whose fresh worker cannot be started rejects the waiting requests', async () => {
    let n = 0;
    const first = new FakeWorker();
    const backend = workerBackend(() => {
      n++;
      if (n === 2) throw new Error('worker script blocked');
      return (n === 1 ? first : new FakeWorker()) as unknown as Worker;
    });
    const a = backend.prove(req());
    first.fail();
    await expect(a).rejects.toThrow('worker script blocked');
  });
});
