import { snapshot, subscribe } from '../../vanilla.ts'
import { deepClone } from './deepClone.ts'

type Path = readonly (string | symbol)[]

export type StorageValue<S> = {
  state: S
  version?: number | undefined
}

export interface PersistStorage<S> {
  getItem: (
    name: string,
  ) => StorageValue<S> | null | Promise<StorageValue<S> | null>
  setItem: (name: string, value: StorageValue<S>) => unknown
  removeItem: (name: string) => unknown
}

export type PersistOptions<S, PersistedState = S> = {
  /**
   * The storage key to persist the state under.
   */
  name: string
  /**
   * The storage to use. Defaults to localStorage (JSON serialized).
   */
  storage?: PersistStorage<PersistedState> | undefined
  /**
   * Custom serializer for the default localStorage adapter.
   * Defaults to JSON.stringify.
   */
  serialize?: ((value: StorageValue<PersistedState>) => string) | undefined
  /**
   * Custom deserializer for the default localStorage adapter.
   * Defaults to JSON.parse.
   */
  deserialize?: ((str: string) => StorageValue<PersistedState>) | undefined
  /**
   * The current version of the persisted shape. Stored values with a
   * different version are migrated with `migrate` when provided,
   * otherwise they are discarded.
   */
  version?: number | undefined
  /**
   * Migrates a stored state written by an older version.
   */
  migrate?:
    | ((
        persistedState: unknown,
        version: number,
      ) => PersistedState | Promise<PersistedState>)
    | undefined
  /**
   * Merges a persisted state into the current state.
   * Defaults to a deep merge where the persisted state wins.
   */
  merge?: ((persistedState: unknown, currentState: S) => S) | undefined
  /**
   * Picks the parts of the state that should be persisted.
   * Defaults to persisting the whole state.
   */
  partialize?: ((state: S) => PersistedState) | undefined
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null)

const deepMerge = <T>(current: T, persisted: unknown): T => {
  if (isPlainObject(current) && isPlainObject(persisted)) {
    const merged: Record<string, unknown> = { ...current }
    Object.keys(persisted).forEach((key) => {
      merged[key] = deepMerge(current[key], persisted[key])
    })
    return merged as T
  }
  return (persisted === undefined ? current : persisted) as T
}

const getPath = (obj: unknown, path: Path) => {
  let value = obj
  for (const key of path) {
    if (value === null || typeof value !== 'object') {
      return undefined
    }
    value = (value as Record<string | symbol, unknown>)[key]
  }
  return value
}

const setPath = (
  obj: Record<string | symbol, unknown>,
  path: Path,
  value: unknown,
) => {
  let target = obj
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i] as string | symbol
    const next = target[key]
    if (next === null || typeof next !== 'object') {
      target[key] = {}
    }
    target = target[key] as Record<string | symbol, unknown>
  }
  target[path[path.length - 1] as string | symbol] = value
}

const collectChangedPaths = (
  prev: unknown,
  next: unknown,
  path: Path,
  out: Path[],
) => {
  if (Object.is(prev, next)) {
    return
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
    keys.forEach((key) => {
      collectChangedPaths(prev[key], next[key], [...path, key], out)
    })
    return
  }
  out.push(path)
}

const applyToState = (target: Record<string, unknown>, source: unknown) => {
  if (!isPlainObject(source)) {
    return
  }
  Object.keys(source).forEach((key) => {
    const sourceValue = (source as Record<string, unknown>)[key]
    const targetValue = target[key]
    if (isPlainObject(sourceValue) && isPlainObject(targetValue)) {
      applyToState(targetValue, sourceValue)
    } else {
      target[key] = deepClone(sourceValue)
    }
  })
}

const createJSONStorage = <S>(
  getStorage: () => Storage,
  serialize: (value: StorageValue<S>) => string,
  deserialize: (str: string) => StorageValue<S>,
): PersistStorage<S> => ({
  getItem: (name) => {
    const str = getStorage().getItem(name)
    return str === null ? null : deserialize(str)
  },
  setItem: (name, value) => {
    getStorage().setItem(name, serialize(value))
  },
  removeItem: (name) => {
    getStorage().removeItem(name)
  },
})

/**
 * persist
 *
 * The persist utility keeps a proxy state in sync with a storage
 * (localStorage by default).
 *
 * - The stored state is applied back when the state is created again,
 *   so reopening the page picks up where it left off.
 * - `storage` events keep other tabs (or devices sharing the storage)
 *   in sync.
 * - Writes only patch the changed paths into the latest stored value,
 *   so a late save does not overwrite what another tab recorded first.
 * - Stored values whose version does not match are migrated with
 *   `migrate` or discarded.
 * - Storage failures (e.g. quota exceeded) are swallowed and never
 *   break the page.
 * - When the stored entry is removed externally (e.g. the session
 *   expired), persisting stops so the stale draft is not written back.
 *
 * @example
 * import { proxy } from 'valtio'
 * import { persist } from 'valtio/utils'
 *
 * const state = proxy({ count: 0 })
 * const dispose = persist(state, { name: 'my-count' })
 */
export function persist<T extends object, PersistedState = T>(
  proxyObject: T,
  options: PersistOptions<T, PersistedState>,
): () => void {
  const {
    name,
    version = 0,
    migrate,
    merge = (persistedState, currentState: T) =>
      deepMerge(currentState, persistedState),
    partialize = (state: T) => state as unknown as PersistedState,
  } = options
  const serialize = options.serialize || JSON.stringify
  const deserialize = options.deserialize || JSON.parse
  const storage =
    options.storage ||
    createJSONStorage<PersistedState>(
      () => localStorage,
      serialize,
      deserialize,
    )

  let persisting = true
  let lastSnapshot = snapshot(proxyObject)
  let pendingPaths: Path[] = []
  let writeQueue: Promise<void> = Promise.resolve()

  const resolveStored = async (
    stored: StorageValue<PersistedState> | null,
  ): Promise<PersistedState | undefined> => {
    if (!stored || typeof stored !== 'object' || !('state' in stored)) {
      return undefined
    }
    if ((stored.version ?? 0) !== version) {
      if (!migrate) {
        return undefined
      }
      return migrate(stored.state, stored.version ?? 0)
    }
    return stored.state
  }

  const hydrate = async () => {
    let stored: StorageValue<PersistedState> | null = null
    try {
      stored = await storage.getItem(name)
    } catch {
      return
    }
    let persistedState: PersistedState | undefined
    try {
      persistedState = await resolveStored(stored)
    } catch {
      return
    }
    if (persistedState === undefined || !persisting) {
      return
    }
    applyToState(
      proxyObject as unknown as Record<string, unknown>,
      merge(persistedState, proxyObject),
    )
  }

  const flush = async () => {
    const paths = pendingPaths
    pendingPaths = []
    if (!paths.length || !persisting) {
      return
    }
    try {
      const partialized = partialize(lastSnapshot as unknown as T)
      let stateToStore: unknown
      let stored: StorageValue<PersistedState> | null = null
      try {
        stored = await storage.getItem(name)
      } catch {
        stored = null
      }
      const storedState =
        stored &&
        typeof stored === 'object' &&
        'state' in stored &&
        (stored.version ?? 0) === version
          ? stored.state
          : undefined
      if (storedState === undefined) {
        stateToStore = partialized
      } else {
        // Patch only the changed paths into the latest stored state so
        // values recorded by other tabs are not overwritten.
        const base = deepClone(storedState) as Record<string | symbol, unknown>
        paths.forEach((path) => {
          if (path.length) {
            setPath(base, path, deepClone(getPath(lastSnapshot, path)))
          }
        })
        stateToStore = base
      }
      await storage.setItem(name, {
        state: stateToStore as PersistedState,
        version,
      })
    } catch {
      // Storage failures (quota exceeded, serialization errors, ...)
      // must never break the page.
    }
  }

  const scheduleWrite = () => {
    if (!persisting) {
      return
    }
    const nextSnapshot = snapshot(proxyObject)
    const changedPaths: Path[] = []
    collectChangedPaths(lastSnapshot, nextSnapshot, [], changedPaths)
    lastSnapshot = nextSnapshot
    if (!changedPaths.length) {
      return
    }
    pendingPaths = pendingPaths.concat(changedPaths)
    writeQueue = writeQueue.then(flush, flush)
  }

  const onStorageEvent = (event: StorageEvent) => {
    if (!persisting || (event.key !== null && event.key !== name)) {
      return
    }
    if (event.newValue === null) {
      // The entry was removed externally (e.g. the session expired):
      // stop persisting so the stale draft is not written back.
      dispose()
      return
    }
    void (async () => {
      let persistedState: PersistedState | undefined
      try {
        persistedState = await resolveStored(deserialize(event.newValue!))
      } catch {
        return
      }
      if (persistedState === undefined || !persisting) {
        return
      }
      applyToState(
        proxyObject as unknown as Record<string, unknown>,
        merge(persistedState, proxyObject),
      )
    })()
  }

  const unsubscribe = subscribe(proxyObject, scheduleWrite)
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', onStorageEvent)
  }
  const dispose = () => {
    if (!persisting) {
      return
    }
    persisting = false
    pendingPaths = []
    unsubscribe()
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('storage', onStorageEvent)
    }
  }

  void hydrate()

  return dispose
}
