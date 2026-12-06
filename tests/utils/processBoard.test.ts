import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { snapshot, subscribe } from 'valtio'
import {
  PROCESS_BOARD_KIND,
  createMemoryProcessStorage,
  createProcessBoard,
  disposeSharedProcessBoard,
  getProcessBoard,
} from 'valtio/utils'
import type {
  ProcessBoard,
  ProcessBoardStorage,
  ProcessSnapshotEnvelope,
} from 'valtio/utils'

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const fireStorageEvent = (key: string, newValue: string | null): void => {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
}

const readEnvelope = (name: string): ProcessSnapshotEnvelope =>
  JSON.parse(localStorage.getItem(name) as string) as ProcessSnapshotEnvelope

const makeEnvelope = (
  revision: number,
  writerId: string,
  processes: ProcessSnapshotEnvelope['processes'],
  savedAt = 1000,
): ProcessSnapshotEnvelope => ({
  kind: PROCESS_BOARD_KIND,
  formatVersion: 1,
  revision,
  writerId,
  savedAt,
  processes,
  deletedIds: [],
})

describe('createProcessBoard', () => {
  const boards: ProcessBoard[] = []

  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    boards.forEach((board) => board.dispose())
    boards.length = 0
    disposeSharedProcessBoard()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  const createBoard = (
    options: Parameters<typeof createProcessBoard>[0],
  ): ProcessBoard => {
    const board = createProcessBoard(options)
    boards.push(board)
    return board
  }

  it('keeps the first six adjustments and the moved seventh after leaving and returning', async () => {
    const key = 'schedule-cross-page'
    const firstPage = createBoard({ name: key, writerId: 'page-one' })

    for (let i = 1; i <= 6; i += 1) {
      firstPage.addProcess({
        id: `p${i}`,
        order: i - 1,
        title: `工序${i}`,
        start: i,
      })
    }
    firstPage.addProcess({ id: 'p7', order: 6, title: '第七道', start: 9 })
    // The seventh process is pushed two days later; the first six are tuned too.
    firstPage.updateProcess('p7', { start: 11 })
    for (let i = 1; i <= 6; i += 1) {
      firstPage.updateProcess(`p${i}`, { start: i + 10 })
    }
    await settle()

    expect(readEnvelope(key).kind).toBe(PROCESS_BOARD_KIND)
    firstPage.dispose()

    // Coming back from the inventory page (or refreshing the whole page)
    // opens a fresh board over the same snapshot.
    const returnedPage = createBoard({ name: key, writerId: 'page-two' })

    expect(returnedPage.list()).toHaveLength(7)
    expect(returnedPage.getProcess('p7')?.start).toBe(11)
    for (let i = 1; i <= 6; i += 1) {
      expect(returnedPage.getProcess(`p${i}`)?.start).toBe(i + 10)
    }
    expect(returnedPage.list().map((record) => record.id)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
      'p6',
      'p7',
    ])
  })

  it('syncs two monitors through storage events and never lets a late old event roll back the new position', async () => {
    const key = 'schedule-two-monitors'
    const monitorA = createBoard({ name: key, writerId: 'monitor-A' })
    const monitorB = createBoard({ name: key, writerId: 'monitor-B' })
    await settle()

    monitorA.addProcess({ id: 'a1', order: 0, title: '老位置' })
    await settle()
    const firstEnvelope = readEnvelope(key)

    // The write lands on the other monitor.
    fireStorageEvent(key, localStorage.getItem(key))
    await settle()
    expect(monitorB.getProcess('a1')?.title).toBe('老位置')

    // Monitor A drags the bar to the end and adds another process.
    monitorA.updateProcess('a1', { title: '拖到末尾', start: 800 })
    monitorA.addProcess({ id: 'a2', order: 1 })
    await settle()
    expect(readEnvelope(key).processes.map((record) => record.id)).toEqual([
      'a1',
      'a2',
    ])

    // The stale monitor's delayed event carrying the old snapshot arrives.
    fireStorageEvent(key, JSON.stringify(firstEnvelope))
    await settle()

    expect(monitorB.getProcess('a1')?.title).toBe('拖到末尾')
    expect(monitorB.getProcess('a1')?.start).toBe(800)
    expect(monitorB.getProcess('a2')).toBeDefined()
  })

  it('rejects a stale event whose revision is not newer than the synced document', async () => {
    const storage = createMemoryProcessStorage()
    const board = createBoard({
      name: 'stale-guard',
      storage,
      writerId: 'monitor-C',
    })
    board.addProcess({ id: 'c1', order: 0, title: 'C 的新位置' })
    await settle()
    expect(JSON.parse(storage.getItem('stale-guard') as string).writerId).toBe(
      'monitor-C',
    )

    // Simulate an old screen emitting an older envelope while storage holds it.
    const stale = makeEnvelope(1, 'old-screen', [
      { id: 'old', order: 0, title: '老位置' },
    ])
    storage.setItem('stale-guard', JSON.stringify(stale))
    fireStorageEvent('stale-guard', JSON.stringify(stale))

    expect(board.list().map((record) => record.id)).toEqual(['c1'])
    expect(board.getProcess('c1')?.title).toBe('C 的新位置')
  })

  it('merges a stale board flush with a newer remote document instead of overwriting it', async () => {
    const storage = createMemoryProcessStorage()
    const clock = 1000

    const remoteRoundOne = makeEnvelope(
      7,
      'monitor-A',
      [
        { id: 'p1', order: 0, title: '远程位置', start: 1, updatedAt: 600 },
        { id: 'fromA', order: 1, title: 'A 新增', updatedAt: 600 },
      ],
      900,
    )
    storage.setItem('merge-key', JSON.stringify(remoteRoundOne))

    const boardB = createBoard({
      name: 'merge-key',
      storage,
      writerId: 'monitor-B',
      now: () => clock,
    })
    expect(boardB.getProcess('fromA')?.id).toBe('fromA')

    // B edits p1 with a later clock timestamp.
    boardB.updateProcess('p1', { title: 'B 的新位置', start: 99 })

    // Before B's coalesced flush runs, A commits an even newer document that
    // also adds a third process.
    const remoteRoundTwo = makeEnvelope(
      8,
      'monitor-A',
      [
        { id: 'p1', order: 0, title: '远程又改', start: 5, updatedAt: 900 },
        { id: 'fromA', order: 1, title: 'A 新增', updatedAt: 900 },
        { id: 'a3', order: 2, title: 'A 第三道', updatedAt: 900 },
      ],
      950,
    )
    storage.setItem('merge-key', JSON.stringify(remoteRoundTwo))

    await settle()

    const merged = JSON.parse(
      storage.getItem('merge-key') as string,
    ) as ProcessSnapshotEnvelope
    expect(merged.writerId).toBe('monitor-B')
    expect(merged.processes.map((record) => record.id)).toEqual([
      'p1',
      'fromA',
      'a3',
    ])
    const mergedP1 = merged.processes.find((record) => record.id === 'p1')
    expect(mergedP1?.title).toBe('B 的新位置')
    expect(mergedP1?.start).toBe(99)
    expect(boardB.getProcess('a3')?.id).toBe('a3')
    expect(boardB.getProcess('p1')?.title).toBe('B 的新位置')
  })

  it('keeps the canvas usable when storage is full (quota exceeded)', async () => {
    const failingStorage: ProcessBoardStorage = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException(
          'The quota has been exceeded',
          'QuotaExceededError',
        )
      },
      removeItem: () => undefined,
    }
    const onStorageError = vi.fn()
    const board = createBoard({
      name: 'quota-key',
      storage: failingStorage,
      onStorageError,
    })

    expect(() =>
      board.addProcess({ id: 'q1', order: 0, title: '配额满了也要排' }),
    ).not.toThrow()
    expect(board.list()).toHaveLength(1)

    await settle()
    expect(board.state.storageReady).toBe(false)
    expect(board.state.storageError).toContain('quota')
    expect(onStorageError).toHaveBeenCalled()
    expect(onStorageError.mock.calls[0]?.[0]).toBeInstanceOf(DOMException)

    board.updateProcess('q1', { start: 3 })
    expect(board.getProcess('q1')?.start).toBe(3)
    board.removeProcess('q1')
    expect(board.list()).toHaveLength(0)
  })

  it('recognizes legacy flat data stored under the key and migrates it', async () => {
    const key = 'legacy-prefixed'
    const legacy: Record<string, unknown> = {}
    for (let i = 0; i < 6; i += 1) {
      legacy[`p${i}_id`] = `L${i + 1}`
      legacy[`p${i}_name`] = `旧工序 ${i + 1}`
      legacy[`p${i}_startDay`] = i + 1
    }
    localStorage.setItem(key, JSON.stringify(legacy))

    const board = createBoard({ name: key })

    expect(board.list()).toHaveLength(6)
    expect(board.getProcess('L1')?.order).toBe(0)
    expect(board.getProcess('L6')?.order).toBe(5)
    expect(board.getProcess('L2')?.title).toBe('旧工序 2')

    await settle()
    const rewritten = readEnvelope(key)
    expect(rewritten.kind).toBe(PROCESS_BOARD_KIND)
    expect(rewritten.processes).toHaveLength(6)
  })

  it('reads a plain delimiter blob left by the old engine', () => {
    const key = 'legacy-text'
    localStorage.setItem(key, 'id,title,start\nD1,切割,1\nD2,焊接,2\n')

    const board = createBoard({ name: key })

    expect(board.list().map((record) => record.id)).toEqual(['D1', 'D2'])
    expect(board.getProcess('D1')?.title).toBe('切割')
    expect(board.getProcess('D2')?.start).toBe(2)
  })

  it('imports legacy data through the board action and emits an index load event', async () => {
    const storage = createMemoryProcessStorage()
    const board = createBoard({ name: 'import-legacy', storage })
    const changes: string[] = []
    const unsubscribe = board.subscribeChanges((change) =>
      changes.push(change.type),
    )

    const recovered = board.importLegacy({
      p0_id: 'I1',
      p0_name: '旧工序甲',
      p1_id: 'I2',
      p1_name: '旧工序乙',
    })

    expect(recovered).toBe(2)
    expect(board.list().map((record) => record.id)).toEqual(['I1', 'I2'])
    expect(changes).toContain('load')

    await settle()
    const stored = JSON.parse(
      storage.getItem('import-legacy') as string,
    ) as ProcessSnapshotEnvelope
    expect(stored.kind).toBe(PROCESS_BOARD_KIND)
    expect(stored.processes.map((record) => record.id)).toEqual(['I1', 'I2'])
    unsubscribe()
  })

  it('shares one singleton board across page modules', () => {
    const first = getProcessBoard({ name: 'singleton-board' })
    const second = getProcessBoard({ name: 'a-different-page-key' })

    expect(first).toBe(second)
    first.addProcess({ id: 'shared', order: 0 })
    expect(second.getProcess('shared')?.id).toBe('shared')
  })

  it('notifies valtio subscribers for granular updates', async () => {
    const board = createBoard({ name: 'reactivity' })
    board.loadProcesses([
      { id: 'r1', order: 0, title: 'R1' },
      { id: 'r2', order: 1, title: 'R2' },
    ])
    await settle()

    const listener = vi.fn()
    const unsubscribe = subscribe(board.state, listener)
    board.updateProcess('r1', { start: 7 })
    await settle()

    expect(listener).toHaveBeenCalled()
    expect(snapshot(board.state).processes[0]?.start).toBe(7)
    unsubscribe()
  })

  it('removes the storage listener on dispose', () => {
    const key = 'dispose-key'
    const board = createBoard({ name: key })
    board.addProcess({ id: 'd1', order: 0 })
    board.dispose()

    fireStorageEvent(
      key,
      JSON.stringify(makeEnvelope(99, 'stranger', [{ id: 'x', order: 0 }])),
    )

    expect(board.list().map((record) => record.id)).toEqual(['d1'])
  })

  it('stays fast and incremental with 800 processes through the reactive board', async () => {
    const storage = createMemoryProcessStorage()
    const board = createBoard({ name: 'scale-board', storage, sync: false })
    board.loadProcesses(
      Array.from({ length: 800 }, (_, index) => ({
        id: `p${index}`,
        order: index,
        title: `工序 ${index + 1}`,
      })),
    )
    await settle()

    const startedAt = performance.now()
    for (let i = 0; i < 200; i += 1) {
      board.updateProcess(`p${i}`, { start: i % 7 })
    }
    for (let i = 0; i < 100; i += 1) {
      board.addProcess({
        id: `new-${i}`,
        order: Math.floor(Math.random() * 900),
      })
    }
    const elapsed = performance.now() - startedAt

    expect(board.list()).toHaveLength(900)
    const orders = board.list().map((record) => record.order)
    expect(
      orders.every(
        (order, index) => index === 0 || (orders[index - 1] ?? 0) <= order,
      ),
    ).toBe(true)
    expect(elapsed).toBeLessThan(2000)

    await settle()
    const persisted = JSON.parse(
      storage.getItem('scale-board') as string,
    ) as ProcessSnapshotEnvelope
    expect(persisted.processes).toHaveLength(900)
  })
})
