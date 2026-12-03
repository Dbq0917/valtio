import { proxy, unstable_getInternalStates } from '../../vanilla.ts'
import { isProxyMap, proxyMap } from './proxyMap.ts'
import { isProxySet, proxySet } from './proxySet.ts'

const isObject = (x: unknown): x is object =>
  typeof x === 'object' && x !== null

let defaultRefSet: WeakSet<object> | undefined
const getDefaultRefSet = (): WeakSet<object> => {
  if (!defaultRefSet) {
    defaultRefSet = unstable_getInternalStates().refSet
  }
  return defaultRefSet
}

const cloneContainer = <T extends object>(src: T): T => {
  return (
    Array.isArray(src) ? [] : Object.create(Object.getPrototypeOf(src))
  ) as T
}

/**
 * Deeply proxies an input while normalizing Maps/Sets into proxyMap/proxySet.
 * - Values in refSet or primitives are returned as-is.
 * - Map/proxyMap and Set/proxySet are wrapped first, then filled with the
 *   deep-visited keys/values so circular references point back to the proxy.
 * - Arrays/objects are rebuilt recursively and wrapped with proxy().
 * - Every visited node is registered before descending, so shared nodes are
 *   never duplicated and circular references resolve to the same proxy.
 */
export function unstable_deepProxy<T>(
  obj: T,
  getRefSet: () => WeakSet<object> = getDefaultRefSet,
): T {
  const memo = new WeakMap<object, unknown>()

  const visit = (value: unknown) => {
    if (!isObject(value) || getRefSet().has(value)) return value

    // Reuse the proxy created for a previously visited node so shared nodes
    // stay shared and circular references point back to the same proxy.
    const hit = memo.get(value)
    if (hit) return hit

    // Normalize Sets: deep-visit each element before wrapping
    if (value instanceof Set || isProxySet(value as object)) {
      const input = value as Iterable<unknown>
      const target = proxySet()
      memo.set(value, target)
      const items: unknown[] = []
      for (const el of input) {
        items.push(visit(el))
      }
      for (const el of items) {
        target.add(el)
      }
      return target
    }

    // Normalize Maps: deep-visit keys and values before wrapping
    if (value instanceof Map || isProxyMap(value as object)) {
      const input = value as Iterable<[unknown, unknown]>
      const target = proxyMap()
      memo.set(value, target)
      const entries: [unknown, unknown][] = []
      for (const [k, v] of input) {
        entries.push([visit(k), visit(v)])
      }
      for (const [k, v] of entries) {
        target.set(k, v)
      }
      return target
    }

    const target = cloneContainer(value)
    // Register before descending; back-references resolve to this target and
    // valtio's proxyCache normalizes them to the same proxy during proxy().
    memo.set(value, target)

    for (const key of Reflect.ownKeys(value)) {
      const desc = Reflect.getOwnPropertyDescriptor(value, key)
      if (!desc) continue // type guard to make sure we can access metadata
      if ('value' in desc) {
        const next = visit((value as Record<PropertyKey, unknown>)[key])
        Object.defineProperty(target, key, { ...desc, value: next })
      } else {
        Object.defineProperty(target, key, desc)
      }
    }

    const proxied = proxy(target)
    return proxied
  }

  return visit(obj) as T
}
