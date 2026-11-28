import { resolve } from 'node:path'

/** A reopened project waits for retired tabs' final writes and resource claims. */
const retiring = new Map<string, Promise<void>>()

export function retireProject(root: string | null, completion: Promise<void>) {
  if (!root) return completion
  const key = resolve(root)
  const prior = retiring.get(key)
  const pending = Promise.allSettled([prior, completion]).then(() => undefined)
  retiring.set(key, pending)
  void pending.then(() => {
    if (retiring.get(key) === pending) retiring.delete(key)
  })
  return pending
}

/** Whether a closed project is still saving its chat and letting go of what it held. */
export function projectsClosing() {
  return retiring.size > 0
}

export function waitForRetiredProject(root: string) {
  return retiring.get(resolve(root)) ?? Promise.resolve()
}
