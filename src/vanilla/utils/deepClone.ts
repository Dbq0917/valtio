import { unstable_getInternalStates } from '../../vanilla.ts'

const isObject = (x: unknown): x is object =>
  typeof x === 'object' && x !== null

let defaultRefSet: WeakSet<object> | undefined
const getDefaultRefSet = (): WeakSet<object> => {
  if (!defaultRefSet) {
    defaultRefSet = unstable_getInternalStates().refSet
  }
  return defaultRefSet
}

const isProxyMapLike = (x: object): boolean =>
  Symbol.toStringTag in x && x[Symbol.toStringTag] === 'Map'

const isProxySetLike = (x: object): boolean =>
  Symbol.toStringTag in x && x[Symbol.toStringTag] === 'Set'

/**
 * Creates a deep clone of an object, maintaining proxy behavior for Maps and Sets
 */
export function deepClone<T>(
  obj: T,
  getRefSet: () => WeakSet<object> = getDefaultRefSet,
): T {
  const visited = new WeakMap<object, unknown>()

  const clone = (value: unknown): unknown => {
    if (!isObject(value) || getRefSet().has(value)) {
      return value
    }

    // Register the new container before descending so circular references and
    // shared nodes resolve to the same clone instead of looping or duplicating.
    const existing = visited.get(value)
    if (existing) {
      return existing
    }

    // Maps (native or proxyMap) keep their entries and stay mutable.
    if (value instanceof Map || isProxyMapLike(value)) {
      const map = new Map<unknown, unknown>()
      visited.set(value, map)
      for (const [key, entryValue] of value as Iterable<[unknown, unknown]>) {
        map.set(clone(key), clone(entryValue))
      }
      return map
    }

    // Sets (native or proxySet) keep their elements and stay mutable.
    if (value instanceof Set || isProxySetLike(value)) {
      const set = new Set<unknown>()
      visited.set(value, set)
      for (const element of value as Iterable<unknown>) {
        set.add(clone(element))
      }
      return set
    }

    const baseObject: object = Array.isArray(value)
      ? []
      : Object.create(Object.getPrototypeOf(value))
    visited.set(value, baseObject)

    Reflect.ownKeys(value).forEach((key) => {
      ;(baseObject as Record<PropertyKey, unknown>)[key] = clone(
        (value as Record<PropertyKey, unknown>)[key],
      )
    })
    return baseObject
  }

  return clone(obj) as T
}
