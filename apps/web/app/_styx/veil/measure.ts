import type { VeilAnchor } from './veil'

/*
 * Where the page's text actually lands, for the veil to cover it. Ported from the landing of the front end Spizz made
 * for Styx (styx-fe, src/landing/Landing.tsx), where these lived inline.
 */

/** How far the cover runs on past the end of each text line, in line heights. */
const LINE_TAIL = 1.5

/**
 * The boxes of the text inside an element, one per line with a short tail, so a short line doesn't demand cover all
 * the way across, but the cover doesn't stop dead at its last letter either. Elements inside it (a button, a chip)
 * come back as their own boxes. Empty where the browser cannot measure a range (a test DOM).
 */
export function lineBoxes(element: Element | null): DOMRect[] {
  if (!element || typeof document.createRange !== 'function') return []
  const range = document.createRange()
  range.selectNodeContents(element)
  if (typeof range.getClientRects !== 'function') return []
  return Array.from(range.getClientRects())
    .filter((rect) => rect.width > 0 && rect.height > 0)
    .map((rect) => new DOMRect(rect.left, rect.top, rect.width + rect.height * LINE_TAIL, rect.height))
}

/** A box as fractions of the first screen, which is what the veil's shape is laid out on. */
export function toAnchor(rect: DOMRect, stage: DOMRect): VeilAnchor {
  return {
    x: (rect.left - stage.left) / stage.width,
    y: (rect.top - stage.top) / stage.height,
    width: rect.width / stage.width,
    height: rect.height / stage.height,
  }
}

/** Grows a box by a margin given in fractions of the first screen (the ferryman's clearing: he also bobs). */
export function grow(box: VeilAnchor, x: number, y: number): VeilAnchor {
  return { x: box.x - x, y: box.y - y, width: box.width + 2 * x, height: box.height + 2 * y }
}
