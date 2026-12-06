import { proxy } from '../../vanilla.ts'
import {
  ProcessIndex,
  compareProcessOrder,
  parseLegacyProcesses,
} from './processIndex.ts'
import type {
  AddProcessOptions,
  ProcessIndexChange,
  ProcessIndexListener,
  ProcessRecord,
  ProcessRecordInput,
  ProcessRecordPatch,
} from './processIndex.ts'

/**
 * ProcessBoard
 *
 * Reactive scheduling snapshot built on top of the framework-agnostic
 * {@link ProcessIndex}.
 *
 * - One board keeps the ordered process index as a valtio proxy array, so
 *   React (`useSnapshot(board.state)`) and vanilla subscribers see
 *   fine-grained updates without a full page rebuild.
 * - The whole snapshot is persisted as a versioned envelope and rehydrated
 *   synchronously, so refreshing or navigating between pages picks up where
 *   the board left off.
 * - `storage` events sync other windows/monitors. Envelopes carry a monotonic
 *   revision: a late event from a stale screen is rejected instead of
 *   overwriting the newest position. A flush re-reads the committed envelope
 *   and merges record-level changes when another client wrote first.
 * - Legacy flat writings are recognized during hydration and migrated to the
 *   normalized index; missing sequence values get positional defaults.
 * - Storage failures (quota exceeded, ...) are caught and reported; the
 *   in-memory board keeps working and the canvas never goes blank.
 */

export const PROCESS_BOARD_KIND = 'valtio-process-board' as const
export const PROCESS_BOARD_FORMAT_VERSION = 1 as const

export interface ProcessBoardStorage {
  getItem: (name: string) => string | null
  setItem: (name: string, value: string) => void
  removeItem: (name: string) => void
}

export interface ProcessSnapshotEnvelope {
  kind: typeof PROCESS_BOARD_KIND
  formatVersion: typeof PROCESS_BOARD_FORMAT_VERSION
  /** Monotonic document revision; higher revisions win sync. */
  revision: number
  /** Unique id of the board instance that wrote the envelope. */
  writerId: string
  savedAt: number
  processes: ProcessRecord[]
  deletedIds: string[]
}

export interface ProcessBoardState {
  revision: number
  writerId: string
  processes: ProcessRecord[]
  /** Whether the last storage write succeeded. */
  storageReady: boolean
  /** Human-readable storage error when persistence is degraded. */
  storageError: string | null
}

export interface ProcessBoardOptions {
  /** Storage key for the snapshot. */
  name: string
  /** String key/value storage. Defaults to the global localStorage. */
  storage?: ProcessBoardStorage
  /** Override the per-instance writer id (tests). */
  writerId?: string
  /** Clock used for timestamps (tests). */
  now?: () => number
  /** Attach the window `storage` sync listener. Defaults to true in a browser. */
  sync?: boolean
  /** Called when a persistence write fails; the board stays usable. */
  onStorageError?: (error: unknown) => void
  /** Seed records used when no stored snapshot exists. */
  initialProcesses?: readonly ProcessRecord[]
}

export interface MoveProcessTarget {
  /** Move to an explicit array position. */
  index?: number
  /** Move by sequence rank (the record's `order` is updated). */
  order?: number
}

export interface ProcessBoard {
  readonly state: ProcessBoardState
  readonly index: ProcessIndex
  readonly name: string
  readonly writerId: string
  addProcess: (
    input: ProcessRecordInput,
    options?: AddProcessOptions,
  ) => ProcessRecord
  updateProcess: (
    id: string,
    patch: ProcessRecordPatch,
  ) => ProcessRecord | undefined
  moveProcess: (
    id: string,
    target: MoveProcessTarget,
  ) => ProcessRecord | undefined
  removeProcess: (id: string) => ProcessRecord | undefined
  loadProcesses: (processes: readonly ProcessRecord[]) => void
  /** Imports a legacy flat payload; returns the number of recovered rows. */
  importLegacy: (data: unknown) => number
  list: () => readonly ProcessRecord[]
  getProcess: (id: string) => ProcessRecord | undefined
  subscribeChanges: (listener: ProcessIndexListener) => () => void
  /** Writes the current snapshot to storage immediately. */
  flush: () => void
  dispose: () => void
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null)

const isEnvelope = (value: unknown): value is ProcessSnapshotEnvelope =>
  isPlainRecord(value) &&
  value.kind === PROCESS_BOARD_KIND &&
  Array.isArray(value.processes)

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const createDefaultStorage = (): ProcessBoardStorage => ({
  getItem(name: string): string | null {
    try {
      return globalThis.localStorage.getItem(name)
    } catch {
      return null
    }
  },
  setItem(name: string, value: string): void {
    globalThis.localStorage.setItem(name, value)
  },
  removeItem(name: string): void {
    globalThis.localStorage.removeItem(name)
  },
})

/** In-memory string storage for Node usage and tests. */
export function createMemoryProcessStorage(
  initial?: Record<string, string>,
): ProcessBoardStorage {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    getItem(name: string): string | null {
      return store.get(name) ?? null
    },
    setItem(name: string, value: string): void {
      store.set(name, value)
    },
    removeItem(name: string): void {
      store.delete(name)
    },
  }
}

const createWriterId = (): string =>
  `writer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/**
 * Creates a reactive scheduling board backed by a {@link ProcessIndex}.
 *
 * @example
 * import { createProcessBoard } from 'valtio/utils'
 *
 * const board = createProcessBoard({ name: 'production-schedule' })
 * board.addProcess({ id: 'cutting', order: 0, title: '切割' })
 * board.updateProcess('cutting', { start: 2 })
 */
export function createProcessBoard(options: ProcessBoardOptions): ProcessBoard {
  const { name } = options
  const storage: ProcessBoardStorage = options.storage ?? createDefaultStorage()
  const writerId = options.writerId ?? createWriterId()
  const now: () => number = options.now ?? (() => Date.now())
  const syncEnabled =
    options.sync ??
    (typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function')

  const state = proxy<ProcessBoardState>({
    revision: 0,
    writerId,
    processes: [],
    storageReady: true,
    storageError: null,
  })
  const index = new ProcessIndex(state.processes)

  let tombstones = new Set<string>()
  // Monotonic revision of the document last synced with storage (hydrated,
  // adopted from a remote event, or written by this board).
  let docRevision = 0
  let disposed = false
  let quiet = false
  let flushQueued = false

  const readRaw = (): string | null => {
    try {
      return storage.getItem(name)
    } catch {
      return null
    }
  }

  const readEnvelope = (): ProcessSnapshotEnvelope | null => {
    const raw = readRaw()
    if (raw === null) {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      return isEnvelope(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  const adoptRecords = (
    records: readonly ProcessRecord[],
    revision: number,
    deletedIds: readonly string[] = [],
  ): void => {
    tombstones = new Set(deletedIds)
    const visible = records.filter((record) => !tombstones.has(record.id))
    quiet = true
    try {
      index.load(visible, { revision })
    } finally {
      quiet = false
    }
    state.revision = index.revision
    docRevision = revision
  }

  // Hydrate synchronously so the first render already shows the saved board.
  const storedEnvelope = readEnvelope()
  if (storedEnvelope) {
    adoptRecords(
      storedEnvelope.processes,
      storedEnvelope.revision,
      storedEnvelope.deletedIds ?? [],
    )
  } else {
    const raw = readRaw()
    if (raw !== null) {
      let parsed: unknown = raw
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = raw
      }
      const legacyRows = parseLegacyProcesses(parsed)
      if (legacyRows.length > 0) {
        quiet = true
        try {
          index.load(legacyRows)
        } finally {
          quiet = false
        }
        state.revision = index.revision
      } else if (
        options.initialProcesses &&
        options.initialProcesses.length > 0
      ) {
        index.load(options.initialProcesses)
      }
    } else if (
      options.initialProcesses &&
      options.initialProcesses.length > 0
    ) {
      index.load(options.initialProcesses)
    }
  }

  const mergeRemote = (remote: ProcessSnapshotEnvelope): void => {
    const mergedTombstones = new Set<string>([
      ...tombstones,
      ...(remote.deletedIds ?? []),
    ])
    const merged = new Map<string, ProcessRecord>()
    for (const record of index.snapshot().processes) {
      if (!mergedTombstones.has(record.id)) {
        merged.set(record.id, { ...record })
      }
    }
    for (const record of remote.processes) {
      if (mergedTombstones.has(record.id)) {
        continue
      }
      const local = merged.get(record.id)
      if (!local) {
        merged.set(record.id, { ...record })
        continue
      }
      const localUpdated =
        typeof local.updatedAt === 'number' ? local.updatedAt : -1
      const remoteUpdated =
        typeof record.updatedAt === 'number' ? record.updatedAt : -1
      if (remoteUpdated > localUpdated) {
        merged.set(record.id, { ...record })
      }
    }
    tombstones = mergedTombstones
    const records = [...merged.values()].sort(compareProcessOrder)
    quiet = true
    try {
      index.load(records, {
        revision: Math.max(index.revision, remote.revision),
      })
    } finally {
      quiet = false
    }
    state.revision = index.revision
  }

  const flushNow = (): void => {
    if (disposed) {
      return
    }
    let committed: ProcessSnapshotEnvelope | null = null
    try {
      committed = readEnvelope()
    } catch {
      committed = null
    }
    // Another client committed a newer document while we had pending edits:
    // merge instead of overwriting it with our stale whole snapshot.
    if (
      committed &&
      committed.writerId !== writerId &&
      committed.revision > docRevision
    ) {
      mergeRemote(committed)
    }
    const revision = Math.max(docRevision, committed?.revision ?? 0) + 1
    const envelope: ProcessSnapshotEnvelope = {
      kind: PROCESS_BOARD_KIND,
      formatVersion: PROCESS_BOARD_FORMAT_VERSION,
      revision,
      writerId,
      savedAt: now(),
      processes: index.snapshot().processes,
      deletedIds: [...tombstones],
    }
    try {
      storage.setItem(name, JSON.stringify(envelope))
      docRevision = revision
      state.storageReady = true
      state.storageError = null
    } catch (error) {
      // Quota exceeded or a broken storage: keep the in-memory board alive.
      state.storageReady = false
      state.storageError = errorMessage(error)
      options.onStorageError?.(error)
    }
  }

  const scheduleFlush = (): void => {
    if (flushQueued || disposed) {
      return
    }
    flushQueued = true
    queueMicrotask(() => {
      flushQueued = false
      flushNow()
    })
  }

  const handleIndexChange = (_change: ProcessIndexChange): void => {
    if (quiet) {
      return
    }
    state.revision = index.revision
    scheduleFlush()
  }
  const unsubscribeIndex = index.subscribe(handleIndexChange)

  const handleStorageEvent = (event: StorageEvent): void => {
    if (disposed) {
      return
    }
    if (event.key !== null && event.key !== name) {
      return
    }
    if (event.newValue === null) {
      // The entry was removed externally. Keep rendering from memory; the
      // next local edit recreates the entry.
      docRevision = 0
      return
    }
    let eventEnvelope: ProcessSnapshotEnvelope | null = null
    try {
      const parsed: unknown = JSON.parse(event.newValue)
      eventEnvelope = isEnvelope(parsed) ? parsed : null
    } catch {
      eventEnvelope = null
    }
    if (!eventEnvelope || eventEnvelope.writerId === writerId) {
      return
    }
    // Re-read the committed value so a delayed event carrying an old payload
    // cannot drag the board back to a stale position.
    const committed = readEnvelope()
    const candidate =
      committed && committed.revision >= eventEnvelope.revision
        ? committed
        : eventEnvelope
    if (candidate.writerId === writerId) {
      return
    }
    if (candidate.revision <= docRevision) {
      return
    }
    adoptRecords(
      candidate.processes,
      candidate.revision,
      candidate.deletedIds ?? [],
    )
  }

  if (syncEnabled) {
    window.addEventListener('storage', handleStorageEvent)
  }

  // A legacy payload found during hydration still needs to be rewritten in
  // the new envelope format.
  if (index.revision > 0 && readEnvelope() === null) {
    scheduleFlush()
  }

  const addProcess: ProcessBoard['addProcess'] = (input, addOptions) => {
    const stamped: ProcessRecordInput =
      input.updatedAt === undefined ? { ...input, updatedAt: now() } : input
    return index.add(stamped, addOptions)
  }

  const updateProcess: ProcessBoard['updateProcess'] = (id, patch) =>
    index.update(id, { ...patch, updatedAt: now() })

  const moveProcess: ProcessBoard['moveProcess'] = (id, target) => {
    if (target.index !== undefined) {
      return index.moveToIndex(id, target.index)
    }
    if (target.order !== undefined) {
      return index.update(id, { order: target.order, updatedAt: now() })
    }
    return index.get(id)
  }

  const removeProcess: ProcessBoard['removeProcess'] = (id) => {
    const removed = index.remove(id)
    if (removed) {
      tombstones.add(id)
    }
    return removed
  }

  const loadProcesses: ProcessBoard['loadProcesses'] = (processes) => {
    tombstones = new Set<string>()
    index.load(processes)
  }

  const importLegacy: ProcessBoard['importLegacy'] = (data) => {
    const rows = parseLegacyProcesses(data)
    if (rows.length === 0) {
      return 0
    }
    tombstones = new Set<string>()
    quiet = true
    try {
      index.load(rows)
    } finally {
      quiet = false
    }
    state.revision = index.revision
    scheduleFlush()
    return rows.length
  }

  const dispose: ProcessBoard['dispose'] = () => {
    if (disposed) {
      return
    }
    disposed = true
    flushQueued = false
    unsubscribeIndex()
    if (syncEnabled) {
      window.removeEventListener('storage', handleStorageEvent)
    }
    flushNow()
  }

  const board: ProcessBoard = {
    state,
    index,
    name,
    writerId,
    addProcess,
    updateProcess,
    moveProcess,
    removeProcess,
    loadProcesses,
    importLegacy,
    list: () => index.list(),
    getProcess: (id) => index.get(id),
    subscribeChanges: (listener) => index.subscribe(listener),
    flush: flushNow,
    dispose,
  }
  return board
}

let sharedBoard: ProcessBoard | undefined

/**
 * Returns the process board shared by every page of the app. The first call
 * creates it with the given options; later calls return the same instance,
 * which is what lets navigation between pages keep one snapshot.
 */
export function getProcessBoard(
  options: ProcessBoardOptions = { name: 'valtio-process-board' },
): ProcessBoard {
  if (!sharedBoard) {
    sharedBoard = createProcessBoard(options)
  }
  return sharedBoard
}

/** Disposes and forgets the shared board (tests and HMR). */
export function disposeSharedProcessBoard(): void {
  sharedBoard?.dispose()
  sharedBoard = undefined
}
