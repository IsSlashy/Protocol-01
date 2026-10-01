/**
 * The note-state signal: the page's pictures go soft while this page's Styx wallet has a note in it.
 *
 * WHAT IT MEANS (founder, 2026-09-30). The NTSC blur and grain is not a setting: it says something. It is ON while a
 * shield is in progress and as long as the wallet the app has open holds at least one unspent note; it is OFF, the
 * scene clear, with no wallet, with no note, and again once the last note is spent. It applies wherever the scene or
 * the river shows: the scene through the ntsc-rs filter (engine.ts, PoolDiagram.tsx) and, where that filter does not
 * run (a phone, a lean device, a failed worker), through a CSS blur with a light static noise (styx-scene.css).
 *
 * WHERE IT COMES FROM. Only from the app's own panel state, read-only: PoolPanel publishes what it already keeps (its
 * `shielding` flag and its list of unspent notes) through `useNoteState`, the way PayApp publishes its busy flag
 * through `useSceneHold` (busy.ts). Nothing here reads the wallet, a key, the chain or a store. A page with no app on
 * it cannot know the state without keys or a signature, so nothing publishes there and its pictures stay clear.
 *
 * WHAT IT NEVER DOES. No network call, no storage write (nothing in any storage says "this browser holds notes"), no
 * attribute on the document, no log. It is a boolean in this module's memory, gone with the page.
 */

type Listener = (blurred: boolean) => void

/** The sources with a shield in flight, and the sources holding at least one unspent note. */
const shielding = new Set<string>()
const holding = new Set<string>()
const listeners = new Set<Listener>()

/** How long the pictures take to go soft or clear again: within the 600 to 900 ms the founder asked for. */
export const NOTE_BLUR_MS = 750

/** Whether the pictures should be soft right now: a shield in progress, or a note held. */
export function isNoteBlur(): boolean {
  return shielding.size > 0 || holding.size > 0
}

/** What one source knows: whether it has a shield in flight, and whether it holds an unspent note. */
export interface NoteState {
  shielding: boolean
  holding: boolean
}

/** Records what `source` knows (its own flags replace its earlier ones) and tells every listener if the result moved. */
export function setNoteState(source: string, state: NoteState): void {
  const before = isNoteBlur()
  if (state.shielding) shielding.add(source)
  else shielding.delete(source)
  if (state.holding) holding.add(source)
  else holding.delete(source)
  const after = isNoteBlur()
  if (before === after) return
  for (const listener of [...listeners]) listener(after)
}

/** Hears every change between clear and soft. Returns the unsubscribe. */
export function onNoteBlur(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * The share of the blur on screen, eased toward the signal over NOTE_BLUR_MS, for a picture that draws its own frames
 * (the scene, the pool). `aim` sets where it goes; `at(now)` reads it on a frame; `jump` puts it there at once, for a
 * picture that is not animating (held, off screen, reduced motion), which shows the new state as a still.
 */
export function createBlurMix(blurred: boolean, duration = NOTE_BLUR_MS) {
  let target = blurred ? 1 : 0
  let from = target
  let startedAt = 0

  function valueAt(now: number) {
    if (from === target) return target
    const t = Math.min(1, Math.max(0, (now - startedAt) / duration))
    return from + (target - from) * ease(t)
  }

  return {
    /** Where the blur is heading: 1 soft, 0 clear. */
    get target() {
      return target
    },
    /** The share at `now`, 0 to 1. */
    at(now: number) {
      const value = valueAt(now)
      if (value === target) from = target
      return value
    },
    /** Whether it is still on its way at `now`. */
    moving(now: number) {
      return valueAt(now) !== target
    },
    /** Starts toward `blurred` from wherever it stands at `now`. */
    aim(next: boolean, now: number) {
      const goal = next ? 1 : 0
      if (goal === target) return
      from = valueAt(now)
      target = goal
      startedAt = now
    },
    /** Goes straight to `blurred`. */
    jump(next: boolean) {
      target = next ? 1 : 0
      from = target
    },
  }
}

export type BlurMix = ReturnType<typeof createBlurMix>

function ease(t: number) {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
}

/*
 * Development only, for the screenshots and checks the redesign asks for (the scene with the blur on and off, without
 * a funded devnet wallet): from the console, `__styxNotes.set(true)` turns the signal on as a held note would, and
 * `__styxNotes.set(false)` turns it off. `next build` replaces NODE_ENV, so none of this is in the production bundle.
 */
if (process.env.NODE_ENV !== 'production' && typeof window !== 'undefined') {
  ;(window as unknown as { __styxNotes?: unknown }).__styxNotes = {
    set: (on: boolean) => setNoteState('console', { shielding: false, holding: on }),
    isBlurred: isNoteBlur,
  }
}
