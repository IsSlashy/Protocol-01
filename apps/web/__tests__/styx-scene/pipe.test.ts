// Ported from the front end Spizz made for Styx (styx-fe, commit 1369253, src/scene/ntsc/pipe.test.ts).
// Only the import paths changed.
import { describe, expect, it } from 'vitest'
import { createNtscPipe, type NtscReply, type NtscRequest, type WorkerPort } from '@/app/_styx/scene/ntsc/pipe'

function fakeWorker() {
  const sent: NtscRequest[] = []
  const port: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      sent.push(message)
    },
  }
  const reply = (data: NtscReply) => port.onmessage?.({ data } as MessageEvent<NtscReply>)
  return { port, sent, reply }
}

function setup() {
  const worker = fakeWorker()
  const shown: NtscRequest[] = []
  const errors: string[] = []
  const pipe = createNtscPipe(worker.port, (frame) => shown.push(frame), (message) => errors.push(message))
  const sendAt = (now: number) => pipe.send(pipe.buffer(16), 2, 2, now)
  return { ...worker, pipe, shown, errors, sendAt }
}

describe('createNtscPipe', () => {
  it('keeps one frame in flight at a time', () => {
    const { pipe, sent, reply, sendAt } = setup()
    expect(pipe.wants(0)).toBe(true)
    sendAt(0)
    expect(pipe.wants(100)).toBe(false)
    reply(sent[0])
    expect(pipe.wants(100)).toBe(true)
  })

  it('paces captures to NTSC’s 30 frames per second', () => {
    const { pipe, sent, reply, sendAt } = setup()
    sendAt(1000)
    reply(sent[0])
    expect(pipe.wants(1016)).toBe(false) // one 60 Hz tick later
    expect(pipe.wants(1033)).toBe(true) // two ticks later
  })

  it('lets a still frame skip the pacing but not the frame in flight', () => {
    const { pipe, sent, reply, sendAt } = setup()
    sendAt(1000)
    expect(pipe.wants(1001, true)).toBe(false)
    reply(sent[0])
    expect(pipe.wants(1001, true)).toBe(true)
  })

  it('numbers frames so the noise and interlacing move', () => {
    const { sent, reply, sendAt } = setup()
    sendAt(0)
    reply(sent[0])
    sendAt(100)
    expect(sent.map((frame) => frame.frame)).toEqual([0, 1])
  })

  it('shows each filtered frame and reuses its buffer for the next capture', () => {
    const { pipe, sent, reply, shown, sendAt } = setup()
    sendAt(0)
    const filtered = { ...sent[0], pixels: new ArrayBuffer(16) }
    reply(filtered)
    expect(shown).toEqual([filtered])
    expect(pipe.buffer(16)).toBe(filtered.pixels)
    expect(pipe.buffer(16)).not.toBe(filtered.pixels) // handed out once
    expect(pipe.buffer(64).byteLength).toBe(64) // a new size gets a new buffer
  })

  it('stops for good when the worker reports an error', () => {
    const { pipe, sent, reply, errors, sendAt } = setup()
    sendAt(0)
    reply({ error: 'WebAssembly.instantiate(): Compiling failed' })
    expect(errors).toEqual(['WebAssembly.instantiate(): Compiling failed'])
    expect(pipe.failed).toBe(true)
    expect(pipe.wants(10_000, true)).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('stops for good when the worker itself fails to load', () => {
    const { port, pipe, errors } = setup()
    port.onerror?.({ message: 'Failed to fetch worker script' } as ErrorEvent)
    expect(errors).toEqual(['Failed to fetch worker script'])
    expect(pipe.wants(0)).toBe(false)
  })
})
