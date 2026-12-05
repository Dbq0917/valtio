import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { proxy } from 'valtio'
import { persist } from 'valtio/utils'

const settle = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

const fireStorageEvent = (key: string | null, newValue: string | null) => {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
}

const readStored = (name: string) => {
  const raw = localStorage.getItem(name)
  return raw === null ? null : JSON.parse(raw)
}

describe('persist', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('persists state changes to storage', async () => {
    const state = proxy({ count: 0 })
    persist(state, { name: 'inventory' })

    state.count = 5
    await settle()

    expect(readStored('inventory')).toEqual({
      state: { count: 5 },
      version: 0,
    })
  })

  it('restores the stored state when opened again', async () => {
    localStorage.setItem(
      'inventory',
      JSON.stringify({ state: { count: 7, text: 'hello' }, version: 0 }),
    )

    const state = proxy({ count: 0, text: '' })
    persist(state, { name: 'inventory' })
    await settle()

    expect(state.count).toBe(7)
    expect(state.text).toBe('hello')
  })

  it('syncs state across tabs through storage events', async () => {
    const stateA = proxy({ count: 0 })
    const stateB = proxy({ count: 0 })
    persist(stateA, { name: 'inventory' })
    persist(stateB, { name: 'inventory' })
    await settle()

    stateA.count = 3
    await settle()

    fireStorageEvent('inventory', localStorage.getItem('inventory'))
    await settle()

    expect(stateB.count).toBe(3)
  })

  it('does not let a late save overwrite values recorded first', async () => {
    const stateA = proxy({ counts: { item1: 0, item2: 0 } })
    const stateB = proxy({ counts: { item1: 0, item2: 0 } })
    persist(stateA, { name: 'inventory' })
    persist(stateB, { name: 'inventory' })
    await settle()

    // Device A records item1 first.
    stateA.counts.item1 = 5
    await settle()

    // Device B still holds a stale snapshot (item1: 0) and saves later.
    stateB.counts.item2 = 3
    await settle()

    expect(readStored('inventory').state.counts).toEqual({
      item1: 5,
      item2: 3,
    })

    // A picks up B's count without losing its own.
    fireStorageEvent('inventory', localStorage.getItem('inventory'))
    await settle()
    expect(stateA.counts).toEqual({ item1: 5, item2: 3 })
  })

  it('discards stored values with an incompatible version', async () => {
    localStorage.setItem(
      'inventory',
      JSON.stringify({ state: { count: 99 }, version: 0 }),
    )

    const state = proxy({ count: 1 })
    persist(state, { name: 'inventory', version: 1 })
    await settle()

    expect(state.count).toBe(1)
  })

  it('migrates stored values from an older version', async () => {
    localStorage.setItem(
      'inventory',
      JSON.stringify({ state: { total: 4 }, version: 0 }),
    )

    const state = proxy({ count: 0 })
    persist(state, {
      name: 'inventory',
      version: 1,
      migrate: (persisted, version) => {
        expect(version).toBe(0)
        return { count: (persisted as { total: number }).total * 2 }
      },
    })
    await settle()

    expect(state.count).toBe(8)
  })

  it('ignores stored values that cannot be parsed', async () => {
    localStorage.setItem('inventory', '{not json')

    const state = proxy({ count: 2 })
    persist(state, { name: 'inventory' })
    await settle()

    expect(state.count).toBe(2)
  })

  it('keeps the page alive when storage is full', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError')
    })

    const state = proxy({ count: 0 })
    persist(state, { name: 'inventory' })
    await settle()

    expect(() => {
      state.count = 10
    }).not.toThrow()
    await settle()

    expect(state.count).toBe(10)
  })

  it('stops persisting after the stored entry is removed', async () => {
    const state = proxy({ count: 0 })
    persist(state, { name: 'inventory' })
    await settle()

    state.count = 1
    await settle()
    expect(readStored('inventory')).not.toBeNull()

    // The session expired and the entry was cleared.
    localStorage.removeItem('inventory')
    fireStorageEvent('inventory', null)
    await settle()

    // The stale in-memory draft must not be written back.
    state.count = 2
    await settle()
    expect(localStorage.getItem('inventory')).toBeNull()
  })

  it('stops persisting after dispose', async () => {
    const state = proxy({ count: 0 })
    const dispose = persist(state, { name: 'inventory' })
    await settle()

    dispose()
    state.count = 1
    await settle()

    expect(localStorage.getItem('inventory')).toBeNull()
  })

  it('only persists the parts picked by partialize', async () => {
    const state = proxy({ count: 0, skipped: 'secret' })
    persist(state, {
      name: 'inventory',
      partialize: (s) => ({ count: s.count }),
    })
    await settle()

    state.count = 4
    await settle()

    expect(readStored('inventory')).toEqual({
      state: { count: 4 },
      version: 0,
    })
  })
})
