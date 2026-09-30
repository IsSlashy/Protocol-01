import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * One NTSC worker for the whole page (app/_styx/scene/ntsc/start.ts). The
 * landing runs two filtered pictures, the scene and the pool diagram; each
 * used to start a worker and an instance of the module of its own. They now
 * share one, on channels, and a failure of it is final for both.
 */

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: Record<string, unknown>[] = [];
  terminated = false;
  constructor(
    public url: URL,
    public options: WorkerOptions,
  ) {
    FakeWorker.instances.push(this);
  }
  postMessage(message: Record<string, unknown>) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: Record<string, unknown>) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

async function freshStart() {
  vi.resetModules();
  return (await import('@/app/_styx/scene/ntsc/start')).startNtsc;
}

const frame = (bytes = 16) => new ArrayBuffer(bytes);

describe('the shared NTSC worker', () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starts one module worker for two pictures and tags each frame with its picture', async () => {
    const startNtsc = await freshStart();
    const scene = startNtsc(vi.fn(), vi.fn());
    const pool = startNtsc(vi.fn(), vi.fn());
    expect(FakeWorker.instances).toHaveLength(1);
    expect(FakeWorker.instances[0].options).toEqual({ type: 'module' });
    scene!.pipe.send(frame(), 2, 2, 0);
    pool!.pipe.send(frame(), 2, 2, 0);
    const channels = FakeWorker.instances[0].posted.map((m) => m.channel);
    expect(new Set(channels).size).toBe(2);
  });

  it('hands each filtered frame back to the picture that sent it, without its channel', async () => {
    const startNtsc = await freshStart();
    const sceneFrames = vi.fn();
    const poolFrames = vi.fn();
    const scene = startNtsc(sceneFrames, vi.fn());
    startNtsc(poolFrames, vi.fn());
    scene!.pipe.send(frame(), 2, 2, 0);
    const worker = FakeWorker.instances[0];
    const sent = worker.posted[0];
    worker.reply({ ...sent });
    expect(sceneFrames).toHaveBeenCalledTimes(1);
    expect(poolFrames).not.toHaveBeenCalled();
    expect(sceneFrames.mock.calls[0][0]).not.toHaveProperty('channel');
  });

  it('frees a picture’s buffer when it closes, and ends the worker with the last one', async () => {
    const startNtsc = await freshStart();
    const scene = startNtsc(vi.fn(), vi.fn());
    const pool = startNtsc(vi.fn(), vi.fn());
    const worker = FakeWorker.instances[0];
    pool!.close();
    expect(worker.posted.at(-1)).toMatchObject({ close: true });
    expect(worker.terminated).toBe(false);
    scene!.close();
    expect(worker.terminated).toBe(true);
    // A picture that comes later starts a new one.
    startNtsc(vi.fn(), vi.fn());
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it('makes a worker failure final for every picture and for any later one', async () => {
    const startNtsc = await freshStart();
    const sceneError = vi.fn();
    const poolError = vi.fn();
    const scene = startNtsc(vi.fn(), sceneError);
    const pool = startNtsc(vi.fn(), poolError);
    FakeWorker.instances[0].onerror?.({ message: 'boom' } as ErrorEvent);
    expect(sceneError).toHaveBeenCalledWith('boom');
    expect(poolError).toHaveBeenCalledWith('boom');
    expect(scene!.pipe.failed).toBe(true);
    expect(pool!.pipe.failed).toBe(true);
    expect(FakeWorker.instances[0].terminated).toBe(true);
    expect(startNtsc(vi.fn(), vi.fn())).toBeNull();
  });

  it('returns null where no worker can start, so the picture shows unfiltered', async () => {
    vi.stubGlobal('Worker', function NoWorker() {
      throw new Error('Worker is not available here');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startNtsc = await freshStart();
    expect(startNtsc(vi.fn(), vi.fn())).toBeNull();
    warn.mockRestore();
  });

  it('paces a phone’s picture at the frame rate it asks for', async () => {
    const startNtsc = await freshStart();
    const pool = startNtsc(vi.fn(), vi.fn(), 15);
    pool!.pipe.send(frame(), 2, 2, 0);
    FakeWorker.instances[0].reply({ ...FakeWorker.instances[0].posted[0] });
    // 15 frames a second: nothing before about 66 ms, then the next one.
    expect(pool!.pipe.wants(40)).toBe(false);
    expect(pool!.pipe.wants(70)).toBe(true);
  });
});
