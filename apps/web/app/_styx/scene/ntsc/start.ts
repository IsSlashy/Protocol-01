import { createNtscPipe, type NtscPipe, type NtscReply, type NtscRequest, type WorkerPort } from './pipe'

export interface Ntsc {
  pipe: NtscPipe
  /** Stops this picture's filtering. The shared worker ends when the last picture using it closes. */
  close(): void
}

/** What goes over the wire: a frame, or a channel closing, tagged with the picture it belongs to. */
export type ChannelMessage = (NtscRequest & { channel: number }) | { channel: number; close: true }
type ChannelReply = NtscReply & { channel: number }

/**
 * One ntsc-rs worker for the whole page, however many pictures run through it (the landing's scene and its pool
 * diagram). Each picture gets a channel of its own: its frames are tagged with it, the worker keeps a frame buffer
 * per channel, and replies come back to the picture that sent them. A failure of the worker is final for everyone:
 * every open picture hears of it and shows itself unfiltered, and no later picture starts a new worker.
 */
interface SharedWorker {
  worker: Worker
  ports: Map<number, WorkerPort>
}

let shared: SharedWorker | null = null
let failedForGood = false
let nextChannel = 1

function failAll(message: string) {
  failedForGood = true
  const current = shared
  shared = null
  if (!current) return
  current.worker.terminate()
  for (const port of current.ports.values()) port.onerror?.({ message } as ErrorEvent)
}

function sharedWorker(): SharedWorker {
  if (shared) return shared
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  const ports = new Map<number, WorkerPort>()
  worker.onmessage = ({ data }: MessageEvent<ChannelReply>) => {
    const { channel, ...reply } = data
    ports.get(channel)?.onmessage?.({ data: reply as NtscReply } as MessageEvent<NtscReply>)
  }
  worker.onerror = (event) => failAll(event.message || 'the NTSC worker failed')
  shared = { worker, ports }
  return shared
}

/**
 * Starts filtering a picture through ntsc-rs. Filtered frames come back through `onFrame`; `onError` hears of any
 * failure, after which the pipe stays failed. Returns null if a worker can't start here at all (no Worker, a blocked
 * module worker, or an earlier failure). Either way the caller then shows its picture unfiltered.
 */
export function startNtsc(
  onFrame: (frame: NtscRequest) => void,
  onError: (message: string) => void,
  fps?: number,
): Ntsc | null {
  if (failedForGood) return null
  let host: SharedWorker
  try {
    host = sharedWorker()
  } catch (error) {
    failedForGood = true
    console.warn('NTSC filter unavailable, showing the picture unfiltered:', error)
    return null
  }
  const channel = nextChannel++
  const port: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer) {
      host.worker.postMessage({ ...message, channel } satisfies ChannelMessage, transfer)
    },
  }
  host.ports.set(channel, port)
  const pipe = createNtscPipe(port, onFrame, onError, fps)
  let closed = false
  return {
    pipe,
    close() {
      if (closed) return
      closed = true
      port.onmessage = null
      port.onerror = null
      if (shared !== host) return
      host.ports.delete(channel)
      host.worker.postMessage({ channel, close: true } satisfies ChannelMessage)
      if (host.ports.size === 0) {
        host.worker.terminate()
        shared = null
      }
    },
  }
}
