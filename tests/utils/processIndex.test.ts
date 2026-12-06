import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProcessIndex,
  compareProcessOrder,
  createProcessIndex,
  parseLegacyProcesses,
} from 'valtio/utils'
import type { ProcessIndexChange, ProcessRecord } from 'valtio/utils'

const seedRecords = (count: number): ProcessRecord[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `p${index}`,
    order: index,
    title: `工序 ${index + 1}`,
    start: index,
    duration: 1,
  }))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ProcessIndex ordering', () => {
  it('keeps records sorted by order and defaults missing sequence to position', () => {
    const index = new ProcessIndex([
      { id: 'a', order: 2 },
      { id: 'b', order: 0 },
      { id: 'c', order: 1 },
    ])

    expect(index.list().map((record) => record.id)).toEqual(['b', 'c', 'a'])
    expect(index.at(0)?.id).toBe('b')
    expect(index.positionOf('c')).toBe(1)
    expect(index.has('missing')).toBe(false)
  })

  it('inserts a new process with one incremental splice instead of sorting all', () => {
    const index = new ProcessIndex(seedRecords(5))
    const sortSpy = vi.spyOn(Array.prototype, 'sort')

    const inserted = index.add({ id: 'mid', order: 2 })

    expect(inserted.id).toBe('mid')
    expect(index.list().map((record) => record.id)).toEqual([
      'p0',
      'p1',
      'mid',
      'p2',
      'p3',
      'p4',
    ])
    expect(sortSpy).not.toHaveBeenCalled()
    sortSpy.mockRestore()
  })

  it('appends a process without an explicit order after the current last rank', () => {
    const index = createProcessIndex(seedRecords(3))
    const added = index.add({ id: 'last', title: '新增工序' })

    expect(added.order).toBe(3)
    expect(index.list().at(-1)?.id).toBe('last')
  })

  it('updates schedule fields without touching the ordered array reference', () => {
    const index = new ProcessIndex(seedRecords(7))
    const arrayReference = index.list()

    const updated = index.update('p6', { start: 11 })

    expect(updated?.start).toBe(11)
    expect(index.list()).toBe(arrayReference)
    expect(index.positionOf('p6')).toBe(6)
  })

  it('moves a process by changing its order incrementally', () => {
    const index = new ProcessIndex(seedRecords(5))
    const sortSpy = vi.spyOn(Array.prototype, 'sort')

    index.update('p4', { order: 1 })

    expect(index.list().map((record) => record.id)).toEqual([
      'p0',
      'p4',
      'p1',
      'p2',
      'p3',
    ])
    expect(sortSpy).not.toHaveBeenCalled()
    sortSpy.mockRestore()
  })

  it('moves a process to an explicit array position and removes processes', () => {
    const index = new ProcessIndex(seedRecords(4))

    index.moveToIndex('p3', 1)
    expect(index.list().map((record) => record.id)).toEqual([
      'p0',
      'p3',
      'p1',
      'p2',
    ])

    const removed = index.remove('p1')
    expect(removed?.id).toBe('p1')
    expect(index.list().map((record) => record.id)).toEqual(['p0', 'p3', 'p2'])
    expect(index.get('p1')).toBeUndefined()
    expect(index.remove('nope')).toBeUndefined()
    expect(index.update('nope', { start: 1 })).toBeUndefined()
  })

  it('emits one change event per mutation and supports unsubscribing', () => {
    const index = new ProcessIndex()
    const events: ProcessIndexChange[] = []
    const unsubscribe = index.subscribe((change) => events.push(change))

    index.add({ id: 'a', order: 0 })
    index.update('a', { start: 2 })
    index.update('a', { order: 5 })
    index.remove('a')

    expect(events.map((event) => event.type)).toEqual([
      'add',
      'update',
      'reorder',
      'remove',
    ])
    expect(events[0]?.revision).toBe(1)
    expect(events.at(-1)?.revision).toBe(4)

    unsubscribe()
    index.add({ id: 'b', order: 0 })
    expect(events).toHaveLength(4)
  })

  it('round-trips a plain snapshot and can adopt a remote revision', () => {
    const index = new ProcessIndex(seedRecords(3))
    const snapshot = index.snapshot()

    expect(snapshot.processes).toHaveLength(3)
    snapshot.processes[0]!.title = 'mutated copy'
    expect(index.get('p0')?.title).toBe('工序 1')

    const remote = new ProcessIndex()
    remote.load(
      { revision: 9, processes: [{ id: 'remote', order: 0 }] },
      { revision: 9 },
    )
    expect(remote.revision).toBe(9)
    expect(remote.list().map((record) => record.id)).toEqual(['remote'])
  })

  it('exports a stable comparator', () => {
    expect(
      compareProcessOrder({ id: 'a', order: 2 }, { id: 'b', order: 1 }),
    ).toBe(1)
  })
})

describe('parseLegacyProcesses', () => {
  it('recovers every row from prefix-flattened keys with default orders', () => {
    const legacy: Record<string, unknown> = {}
    for (let i = 0; i < 12; i += 1) {
      legacy[`p${i}_id`] = `L${i + 1}`
      legacy[`p${i}_name`] = `旧工序 ${i + 1}`
      legacy[`p${i}_startDay`] = i + 1
      legacy[`p${i}_duration`] = 2
    }

    const rows = parseLegacyProcesses(legacy)

    expect(rows).toHaveLength(12)
    expect(rows.map((row) => row.id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `L${i + 1}`),
    )
    expect(rows.map((row) => row.order)).toEqual(
      Array.from({ length: 12 }, (_, i) => i),
    )
    expect(rows[1]?.title).toBe('旧工序 2')
    expect(rows[11]?.start).toBe(12)
    expect(rows[11]?.duration).toBe(2)
  })

  it('reads columnar flat arrays and zips them by position', () => {
    const rows = parseLegacyProcesses({
      ids: ['C1', 'C2', 'C3'],
      titles: ['下料', '车削', '检验'],
      starts: [0, 1, 2],
      durations: [1, 1, 2],
    })

    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      id: 'C1',
      order: 0,
      title: '下料',
      start: 0,
      duration: 1,
    })
    expect(rows[2]).toMatchObject({
      id: 'C3',
      order: 2,
      title: '检验',
      duration: 2,
    })
  })

  it('parses a delimiter table with a header and numeric-string cells', () => {
    const rows = parseLegacyProcesses(
      'id,title,start,duration\nP1,切割,1,2\nP2,焊接,3,1\n',
    )

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: 'P1',
      title: '切割',
      start: 1,
      duration: 2,
    })
    expect(rows[1]).toMatchObject({
      id: 'P2',
      title: '焊接',
      start: 3,
      duration: 1,
    })
  })

  it('parses header-less pipe rows and quoted cells', () => {
    const rows = parseLegacyProcesses(['A|切割线|1|2', 'B|"焊接,工位"|3|1'])

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      id: 'A',
      title: '切割线',
      start: 1,
      duration: 2,
    })
    expect(rows[1]?.title).toBe('焊接,工位')
  })

  it('parses array-of-arrays rows and keyed maps', () => {
    const positional = parseLegacyProcesses([
      ['X1', '装配', 5, 3],
      ['X2', '测试', 8, 1],
    ])
    expect(positional[0]).toMatchObject({
      id: 'X1',
      title: '装配',
      start: 5,
      duration: 3,
    })

    const keyed = parseLegacyProcesses({
      P1: { title: '切割', start: 1 },
      P2: { title: '焊接', start: 2 },
    })
    expect(keyed.map((row) => row.id)).toEqual(['P1', 'P2'])
    expect(keyed[1]?.title).toBe('焊接')
  })

  it('unwraps old envelopes and assigns defaults when order is missing', () => {
    const rows = parseLegacyProcesses({
      version: 1,
      processes: {
        '0': ['A', '切割'],
        '1': ['B', '焊接'],
      },
    })

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.order)).toEqual([0, 1])

    const missingOrder = parseLegacyProcesses([
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
    ])
    expect(missingOrder.map((row) => row.order)).toEqual([0, 1, 2])
  })

  it('keeps duplicate ids unique and never throws on garbage input', () => {
    const rows = parseLegacyProcesses({
      p0_id: 'dup',
      p0_name: '一',
      p1_id: 'dup',
      p1_name: '二',
    })
    expect(rows.map((row) => row.id)).toEqual(['dup', 'dup-2'])

    expect(parseLegacyProcesses(null)).toEqual([])
    expect(parseLegacyProcesses(undefined)).toEqual([])
    expect(parseLegacyProcesses('')).toEqual([])
    expect(parseLegacyProcesses(42)).toEqual([])
    expect(parseLegacyProcesses([null, undefined, 42])).toEqual([])
  })
})

describe('ProcessIndex scale', () => {
  it('handles 800 processes with incremental operations and no full sort', () => {
    const index = new ProcessIndex()
    index.load(seedRecords(800))

    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    const startedAt = performance.now()

    for (let i = 0; i < 200; i += 1) {
      index.update(`p${i}`, { start: i % 7 })
    }
    for (let i = 0; i < 100; i += 1) {
      index.add({ id: `new-${i}`, order: Math.floor(Math.random() * 900) })
    }
    for (let i = 0; i < 50; i += 1) {
      index.update(`p${i * 3}`, { order: 2000 + i })
    }

    const elapsed = performance.now() - startedAt
    const orders = index.list().map((record) => record.order)
    const sorted = orders.every(
      (order, i) => i === 0 || (orders[i - 1] ?? 0) <= order,
    )

    expect(index.size).toBe(900)
    expect(sorted).toBe(true)
    expect(sortSpy).not.toHaveBeenCalled()
    expect(elapsed).toBeLessThan(2000)
    sortSpy.mockRestore()
  })
})
