import { useEffect, useSyncExternalStore } from 'react'
import { isNoteBlur, onNoteBlur, setNoteState } from './noteState'

/**
 * Publishes what the caller already knows about its notes (a shield in flight, an unspent note held) to the note-state
 * signal (noteState.ts), and withdraws it when the caller unmounts, so a wallet that disconnects leaves the pictures
 * clear. Read-only for the caller: it hands over two flags it already has and gets nothing back.
 */
export function useNoteState(source: string, shielding: boolean, holding: boolean): void {
  useEffect(() => {
    setNoteState(source, { shielding, holding })
  }, [source, shielding, holding])
  useEffect(() => () => setNoteState(source, { shielding: false, holding: false }), [source])
}

/** Whether the pictures should be soft right now, for a component that marks its own box (the CSS blur). */
export function useNoteBlur(): boolean {
  return useSyncExternalStore(onNoteBlur, isNoteBlur, serverClear)
}

/** The server knows nothing about a visitor's notes: the first render is always clear. */
function serverClear() {
  return false
}
