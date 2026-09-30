/**
 * Runs ntsc-rs (compiled to /styx/ntsc.wasm, see public/styx/third-party-notices.txt) off the main thread. Each
 * message is a captured frame from one of the page's pictures, tagged with its channel, sent back with NTSC artifacts
 * applied, or an `{ error }` if the module can't run here. Each channel keeps its own frame buffer in the module's
 * memory, so two pictures of different sizes never make the other reallocate.
 */
import type { NtscReply } from './pipe'
import type { ChannelMessage } from './start'

interface NtscExports {
  memory: WebAssembly.Memory
  alloc_frame(bytes: number): number
  free_frame(pointer: number, bytes: number): void
  process(pointer: number, width: number, height: number, frame: number, scale: number): void
}

/** Served from public/, so the site build needs neither Rust nor a bundler rule for the module. */
const WASM_URL = '/styx/ntsc.wasm'

/** ntsc-rs sizes its effects for 480-line video; the short side of our frame is its scanline count. */
const REFERENCE_LINES = 480

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ChannelMessage>) => void) | null
  postMessage(message: NtscReply & { channel: number }, transfer?: Transferable[]): void
}

const ntsc = fetch(WASM_URL)
  .then((response) => {
    if (!response.ok) throw new Error(`ntsc.wasm: HTTP ${response.status}`)
    return response.arrayBuffer()
  })
  .then((bytes) => WebAssembly.instantiate(bytes, {}))
  .then(({ instance }) => instance.exports as unknown as NtscExports)

const frames = new Map<number, { pointer: number; bytes: number }>()

scope.onmessage = async ({ data }) => {
  const { channel } = data
  if ('close' in data) {
    const frame = frames.get(channel)
    frames.delete(channel)
    if (frame?.pointer) {
      try {
        ;(await ntsc).free_frame(frame.pointer, frame.bytes)
      } catch {
        // The module never loaded, so there is nothing to free.
      }
    }
    return
  }
  try {
    const wasm = await ntsc
    const { width, height } = data
    const bytes = width * height * 4
    let frame = frames.get(channel)
    if (!frame || frame.bytes !== bytes) {
      if (frame?.pointer) wasm.free_frame(frame.pointer, frame.bytes)
      frame = { pointer: wasm.alloc_frame(bytes), bytes }
      frames.set(channel, frame)
    }
    const pixels = new Uint8Array(data.pixels)
    // WebGL reads rows bottom-up; ntsc-rs wants scanlines top-down (its fields and head-switching depend on it).
    copyRowsFlipped(pixels, new Uint8Array(wasm.memory.buffer, frame.pointer, bytes), width * 4)
    wasm.process(frame.pointer, width, height, data.frame, Math.min(width, height) / REFERENCE_LINES)
    // A fresh view: the module's memory may have grown (and moved) while processing.
    copyRowsFlipped(new Uint8Array(wasm.memory.buffer, frame.pointer, bytes), pixels, width * 4)
    scope.postMessage(data, [data.pixels])
  } catch (error) {
    scope.postMessage({ channel, error: String(error) })
  }
}

function copyRowsFlipped(from: Uint8Array, to: Uint8Array, rowBytes: number) {
  const rows = from.length / rowBytes
  for (let row = 0; row < rows; row++) {
    to.set(from.subarray(row * rowBytes, (row + 1) * rowBytes), (rows - 1 - row) * rowBytes)
  }
}
