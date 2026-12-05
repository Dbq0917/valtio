import { snapshot, subscribe } from '../../vanilla.ts'
import type { Snapshot } from '../../vanilla.ts'

const isObjectLike = (value: unknown): value is object =>
  typeof value === 'object' && value !== null

/**
 * Structural equality for selected snapshot content.
 *
 * Unlike `Object.is`, two separately allocated objects with the same content
 * compare equal, so a refetched payload that happens to be a brand-new object
 * does not trigger a notification or a re-render. Cycles are handled by
 * tracking object pairs currently being compared.
 */
function deepEqual(
  previous: unknown,
  next: unknown,
  seen?: WeakMap<object, object>,
): boolean {
  if (Object.is(previous, next)) {
    return true
  }
  if (!isObjectLike(previous) || !isObjectLike(next)) {
    return false
  }
  if (previous instanceof Date && next instanceof Date) {
    return previous.getTime() === next.getTime()
  }
  if (previous instanceof RegExp && next instanceof RegExp) {
    return previous.source === next.source && previous.flags === next.flags
  }
  if (previous instanceof Map && next instanceof Map) {
    if (previous.size !== next.size) {
      return false
    }
    for (const [previousKey, previousValue] of previous) {
      let matched = false
      for (const [nextKey, nextValue] of next) {
        if (
          deepEqual(previousKey, nextKey, seen) &&
          deepEqual(previousValue, nextValue, seen)
        ) {
          matched = true
          break
        }
      }
      if (!matched) {
        return false
      }
    }
    return true
  }
  if (previous instanceof Set && next instanceof Set) {
    if (previous.size !== next.size) {
      return false
    }
    for (const previousValue of previous) {
      let matched = false
      for (const nextValue of next) {
        if (deepEqual(previousValue, nextValue, seen)) {
          matched = true
          break
        }
      }
      if (!matched) {
        return false
      }
    }
    return true
  }
  if (Array.isArray(previous) && Array.isArray(next)) {
    if (previous.length !== next.length) {
      return false
    }
    for (let index = 0; index < previous.length; index += 1) {
      if (!deepEqual(previous[index], next[index], seen)) {
        return false
      }
    }
    return true
  }
  if (seen === undefined) {
    seen = new WeakMap<object, object>()
  }
  const activePair = seen.get(previous)
  if (activePair !== undefined) {
    return activePair === next
  }
  seen.set(previous, next)
  try {
    const previousKeys = Object.keys(previous)
    const nextKeys = Object.keys(next)
    if (previousKeys.length !== nextKeys.length) {
      return false
    }
    for (const key of previousKeys) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) {
        return false
      }
      if (
        !deepEqual(
          (previous as Record<string, unknown>)[key],
          (next as Record<string, unknown>)[key],
          seen,
        )
      ) {
        return false
      }
    }
    return true
  } finally {
    seen.delete(previous)
  }
}

/**
 * Options for {@link subscribeSelector}.
 */
export interface SubscribeSelectorOptions<S> {
  /**
   * Compares the previously selected value with the next one.
   *
   * Defaults to structural deep equality, so a newly allocated object with
   * identical content (for example a refetched card payload) is treated as
   * unchanged and does not notify. Pass `Object.is` to opt into reference
   * equality instead.
   */
  isEqual?: ((previous: S, next: S) => boolean) | undefined
  /**
   * Deliver a notification for every mutation instead of coalescing all
   * synchronous writes of one operation into a single notification.
   *
   * Defaults to `false`, matching the batching behavior of `subscribe()`.
   */
  sync?: boolean | undefined
}

/**
 * Listener invoked whenever the selected content changes.
 *
 * @param nextValue The newly selected value.
 * @param previousValue The previously selected value, starting from the
 *   selection captured at subscription time.
 */
export type SubscribeSelectorListener<S> = (
  nextValue: S,
  previousValue: S,
) => void

/**
 * Subscribes to a selected slice of a valtio proxy with content equality.
 *
 * This is the card data line for dashboards with many independent cards:
 * each card subscribes with a selector that picks only its own slice, so a
 * change to one card never notifies the others. All writes performed inside
 * one synchronous operation are coalesced into a single notification, and
 * the selected values are compared with `isEqual` (deep equality by
 * default), which means a fresh object carrying the same content does not
 * trigger the listener. The returned unsubscribe function tears down the
 * underlying subscription immediately; every piece of bookkeeping lives in
 * the returned closure, so separate stores never share cached results.
 *
 * The selector runs against a {@link snapshot} of the proxy, which provides
 * structural sharing for untouched subtrees.
 *
 * @example
 * import { subscribeSelector } from 'valtio/utils'
 *
 * const unsubscribe = subscribeSelector(
 *   dashboard,
 *   (snap) => snap.cards[cardId],
 *   (card) => renderCard(card),
 * )
 *
 * // On page leave / card unmount:
 * unsubscribe()
 */
export function subscribeSelector<T extends object, S>(
  proxyObject: T,
  selector: (snapshotValue: Snapshot<T>) => S,
  listener: SubscribeSelectorListener<S>,
  options?: SubscribeSelectorOptions<S>,
): () => void {
  const isEqual =
    options?.isEqual ??
    ((previous: S, next: S): boolean => deepEqual(previous, next))
  const notifyInSync = options?.sync ?? false

  let active = true
  // Establish the equality baseline without emitting an initial notification,
  // matching the convention of subscribe() and subscribeKey().
  let previousValue: S = selector(snapshot(proxyObject))

  const checkSelection = () => {
    if (!active) {
      return
    }
    const nextValue = selector(snapshot(proxyObject))
    if (isEqual(previousValue, nextValue)) {
      return
    }
    const lastValue = previousValue
    previousValue = nextValue
    listener(nextValue, lastValue)
  }

  const unsubscribe = subscribe(proxyObject, checkSelection, notifyInSync)

  return () => {
    active = false
    unsubscribe()
  }
}
