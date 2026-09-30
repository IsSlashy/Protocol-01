/**
 * The page's animated grounds hold still while the app works.
 *
 * WHY. The prover runs in a worker and in WebAssembly, and the landing's scene and the /app ground run on the same
 * machine: a WebGL river, a video texture, an NTSC filter in its own worker. None of that may take a frame, a core or
 * the GPU from a proof. So anything the app is busy with (a shield, a withdrawal, a subscription, an import) holds
 * every scene on its last frame until it is done, and the scenes read this store on every frame they would draw.
 *
 * WHAT IT TOUCHES. Nothing in the app. PayApp publishes the busy flag it already keeps for its tab bar (busyTabs),
 * through `useSceneHold`, and that is the whole link: no transaction, hook, effect or disabled condition of the app
 * reads anything back from here. It also marks the document (`data-styx-hold` on <html>) so the CSS motion of the
 * chrome (the gleam, the sweeps) pauses with the scenes.
 */

type Listener = (held: boolean) => void

const reasons = new Set<string>()
const listeners = new Set<Listener>()
/** Development only (see the end of this file): a measurement that wants the scenes running through a proof. */
let ignoreApp = false

/** Whether any part of the page has asked the scenes to hold still. */
export function isSceneHeld(): boolean {
  return reasons.size > 0
}

/** Holds the scenes (`held` true) or releases this reason's hold. Several reasons can hold at once. */
export function setSceneHold(reason: string, held: boolean): void {
  if (ignoreApp && reason === 'pay-app') return
  const before = reasons.size > 0
  if (held) reasons.add(reason)
  else reasons.delete(reason)
  const after = reasons.size > 0
  if (before === after) return
  if (typeof document !== 'undefined') document.documentElement.toggleAttribute('data-styx-hold', after)
  for (const listener of [...listeners]) listener(after)
}

/** Hears every change between held and free. Returns the unsubscribe. */
export function onSceneHold(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/*
 * Development only, for the measurement the redesign's gate asks for (a proof's
 * time on /app with the ground running and with it held): from the console,
 * `__styxScene.hold(true)` holds every scene, and `__styxScene.ignoreApp(true)`
 * keeps them running through a proof. `next build` replaces NODE_ENV, so none
 * of this is in the production bundle.
 */
if (process.env.NODE_ENV !== 'production' && typeof window !== 'undefined') {
  ;(window as unknown as { __styxScene?: unknown }).__styxScene = {
    hold: (held: boolean) => setSceneHold('console', held),
    ignoreApp: (on: boolean) => {
      // Release the app's hold first: once ignored, its releases are ignored too.
      if (on) setSceneHold('pay-app', false)
      ignoreApp = on
    },
    isHeld: isSceneHeld,
  }
}
