/** A frame on its way to or back from the ntsc-rs worker: RGBA pixels, rows bottom-up as WebGL reads them. */
export interface NtscRequest {
  pixels: ArrayBuffer
  width: number
  height: number
  /** Advances the effect's noise and interlaced field. */
  frame: number
}
export type NtscReply = NtscRequest | { error: string }

/** The part of a Worker the pipe uses, so tests can stand in for it. */
export interface WorkerPort {
  postMessage(message: NtscRequest, transfer: Transferable[]): void
  onmessage: ((event: MessageEvent<NtscReply>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
}

/** NTSC's frame rate, with a little slack so a 60 Hz display reliably captures every other tick. */
const NTSC_FPS = 30
const PACING_SLACK_MS = 3

/**
 * Paces frames through the ntsc-rs worker: one in flight at a time and at most 30 per second, so a slow device drops
 * filtered frames instead of queueing them. Each buffer comes back with its filtered frame and is reused for the next
 * capture. Any worker failure is final; the caller then shows the scene unfiltered.
 */
export function createNtscPipe(
  worker: WorkerPort,
  onFrame: (frame: NtscRequest) => void,
  onError: (message: string) => void,
  /** At most this many frames a second; phones pass fewer, so the filter holds less of a small CPU. */
  fps = NTSC_FPS,
) {
  const frameInterval = 1000 / Math.min(NTSC_FPS, Math.max(1, fps))
  let inFlight = false
  let failed = false
  let lastSent = -Infinity
  let frameNumber = 0
  let spare: ArrayBuffer | null = null

  function fail(message: string) {
    failed = true
    onError(message)
  }

  worker.onmessage = ({ data }) => {
    inFlight = false
    if ('error' in data) return fail(data.error)
    onFrame(data)
    spare = data.pixels
  }
  worker.onerror = (event) => fail(event.message)

  return {
    get failed() {
      return failed
    },
    /** Whether to capture and send a frame now. `still` skips the pacing, for a one-off still frame. */
    wants(now: number, still = false) {
      return !failed && !inFlight && (still || now - lastSent >= frameInterval - PACING_SLACK_MS)
    },
    /** A buffer of `bytes` to capture into: the last filtered frame's, when it fits. */
    buffer(bytes: number) {
      const buffer = spare?.byteLength === bytes ? spare : new ArrayBuffer(bytes)
      spare = null
      return buffer
    },
    send(pixels: ArrayBuffer, width: number, height: number, now: number) {
      inFlight = true
      lastSent = now
      worker.postMessage({ pixels, width, height, frame: frameNumber++ }, [pixels])
    },
  }
}

export type NtscPipe = ReturnType<typeof createNtscPipe>
