import { useEffect } from 'react'
import { setSceneHold } from './busy'

/**
 * Holds the page's animated grounds still while `held` is true, and releases them when it turns false or the
 * component unmounts. Read-only for the caller: it publishes a flag the caller already has and returns nothing.
 */
export function useSceneHold(held: boolean, reason = 'pay-app'): void {
  useEffect(() => {
    setSceneHold(reason, held)
  }, [held, reason])
  useEffect(() => () => setSceneHold(reason, false), [reason])
}
