import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { proxy, useSnapshot } from 'valtio'
import { subscribeSelector } from 'valtio/utils'

const advance = () => vi.advanceTimersByTimeAsync(0)

describe('subscribeSelector', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should notify with the next and previous selected values', async () => {
    const state = proxy({ count: 0, label: 'a' })
    const listener = vi.fn()

    const unsubscribe = subscribeSelector(state, (snap) => snap.count, listener)

    state.count = 1
    await advance()

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith(1, 0)

    // An unrelated root change does not touch the selected primitive.
    state.label = 'b'
    await advance()
    expect(listener).toHaveBeenCalledTimes(1)

    // Assigning the same primitive is a no-op at the proxy layer.
    state.count = 1
    await advance()
    expect(listener).toHaveBeenCalledTimes(1)

    unsubscribe()
  })

  it('should coalesce several writes in one operation into one notification', async () => {
    const state = proxy({ card: { title: 'old', value: 0 } })
    const listener = vi.fn()

    subscribeSelector(
      state,
      (snap) => ({ title: snap.card.title, value: snap.card.value }),
      listener,
    )

    state.card.title = 'new'
    state.card.value = 1
    await advance()

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith(
      { title: 'new', value: 1 },
      { title: 'old', value: 0 },
    )

    // A second operation is delivered once more with the latest content.
    state.card.value = 2
    await advance()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenLastCalledWith(
      { title: 'new', value: 2 },
      { title: 'new', value: 1 },
    )
  })

  it('should not notify when a refetched object has identical content', async () => {
    const state = proxy({
      card: {
        title: '值班卡',
        tags: ['告警', '在线'],
        meta: { updatedAt: 't0', score: 1 },
      },
    })
    const listener = vi.fn()

    subscribeSelector(state, (snap) => snap.card, listener)

    for (let index = 0; index < 5; index += 1) {
      // Every fetch allocates a brand-new payload object with equal content.
      state.card = {
        title: '值班卡',
        tags: ['告警', '在线'],
        meta: { updatedAt: 't0', score: 1 },
      }
      await advance()
    }

    expect(listener).not.toHaveBeenCalled()

    // A real content change is still delivered exactly once.
    state.card.meta.score = 2
    await advance()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ meta: { updatedAt: 't0', score: 2 } }),
      expect.objectContaining({ meta: { updatedAt: 't0', score: 1 } }),
    )
  })

  it('should support reference equality through the isEqual option', async () => {
    const state = proxy({ card: { title: 'same' } })
    const deepListener = vi.fn()
    const referenceListener = vi.fn()

    subscribeSelector(state, (snap) => snap.card, deepListener)
    subscribeSelector(state, (snap) => snap.card, referenceListener, {
      isEqual: Object.is,
    })

    state.card = { title: 'same' }
    await advance()

    expect(deepListener).not.toHaveBeenCalled()
    expect(referenceListener).toHaveBeenCalledTimes(1)
  })

  it('should notify only the card whose slice changed across dozens of cards', async () => {
    const cardCount = 40
    const dashboard = proxy({
      cards: Array.from({ length: cardCount }, (_, index) => ({
        id: index,
        title: `card-${index}`,
        value: 0,
        payload: { items: [1, 2], note: 'ok' },
      })),
    })

    const listeners = Array.from({ length: cardCount }, () => vi.fn())
    const unsubscribes = dashboard.cards.map((_, index) =>
      subscribeSelector(
        dashboard,
        (snap) => snap.cards[index]!,
        listeners[index]!,
      ),
    )

    dashboard.cards[7]!.value = 1
    await advance()

    expect(listeners[7]).toHaveBeenCalledTimes(1)
    expect(listeners[7]).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 7, value: 1 }),
      expect.objectContaining({ id: 7, value: 0 }),
    )
    expect(listeners.map((listener) => listener.mock.calls.length)).toEqual(
      Array.from({ length: cardCount }, (_, index) => (index === 7 ? 1 : 0)),
    )

    // Repeated equal-content refetches of the active card stay silent.
    for (let round = 0; round < 3; round += 1) {
      dashboard.cards[7] = {
        id: 7,
        title: 'card-7',
        value: 1,
        payload: { items: [1, 2], note: 'ok' },
      }
      await advance()
    }
    expect(listeners[7]).toHaveBeenCalledTimes(1)

    // Another card changes and only its listener fires.
    dashboard.cards[20]!.payload.note = 'updated'
    await advance()
    expect(listeners[20]).toHaveBeenCalledTimes(1)
    expect(listeners[7]).toHaveBeenCalledTimes(1)

    unsubscribes.forEach((unsubscribe) => unsubscribe())
  })

  it('should stop immediately after unsubscribe, even with a pending batch', async () => {
    const state = proxy({ count: 0 })
    const listener = vi.fn()

    const unsubscribe = subscribeSelector(state, (snap) => snap.count, listener)

    state.count = 1
    unsubscribe()
    await advance()

    expect(listener).not.toHaveBeenCalled()

    state.count = 2
    await advance()
    expect(listener).not.toHaveBeenCalled()
  })

  it('should not carry results from one store into a freshly created store', async () => {
    const createPageState = () => proxy({ card: { title: 'page', value: 0 } })

    const pageA = createPageState()
    const listenerA = vi.fn()
    const unsubscribeA = subscribeSelector(
      pageA,
      (snap) => snap.card,
      listenerA,
    )

    pageA.card.value = 1
    await advance()
    expect(listenerA).toHaveBeenCalledTimes(1)
    expect(listenerA).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: 1 }),
      expect.objectContaining({ value: 0 }),
    )
    unsubscribeA()

    // A brand-new page opens with its own state of the same shape.
    const pageB = createPageState()
    const listenerB = vi.fn()
    const unsubscribeB = subscribeSelector(
      pageB,
      (snap) => snap.card,
      listenerB,
    )

    // The new subscription establishes its own baseline and emits nothing.
    expect(listenerB).not.toHaveBeenCalled()

    // Its initial content is value 0, so writing 0 is not a change.
    pageB.card.value = 0
    await advance()
    expect(listenerB).not.toHaveBeenCalled()

    pageB.card.value = 2
    await advance()
    expect(listenerB).toHaveBeenCalledTimes(1)
    // The previous value comes from page B's own baseline, never page A's 1.
    expect(listenerB).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: 2 }),
      expect.objectContaining({ value: 0 }),
    )

    // Page A is torn down and can no longer notify its old listener.
    pageA.card.value = 99
    await advance()
    expect(listenerA).toHaveBeenCalledTimes(1)

    unsubscribeB()
    pageB.card.value = 3
    await advance()
    expect(listenerB).toHaveBeenCalledTimes(1)
  })

  it('should compare dates, maps and sets by content', async () => {
    const state = proxy({
      card: {
        when: new Date('2026-01-01T00:00:00Z'),
        tags: new Set(['a', 'b']),
        scores: new Map([
          ['x', 1],
          ['y', 2],
        ]),
      },
    })
    const listener = vi.fn()

    subscribeSelector(state, (snap) => snap.card, listener)

    state.card = {
      when: new Date('2026-01-01T00:00:00Z'),
      tags: new Set(['b', 'a']),
      scores: new Map([
        ['y', 2],
        ['x', 1],
      ]),
    }
    await advance()
    expect(listener).not.toHaveBeenCalled()

    state.card.when = new Date('2026-02-01T00:00:00Z')
    await advance()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('should compare cyclic payloads without infinite recursion', async () => {
    type Node = { name: string; self?: Node }
    const cyclic: Node = { name: 'cycle' }
    cyclic.self = cyclic
    const state = proxy({ card: cyclic })
    const listener = vi.fn()

    subscribeSelector(state, (snap) => snap.card, listener)

    const replacement: Node = { name: 'cycle' }
    replacement.self = replacement
    state.card = replacement
    await advance()

    expect(listener).not.toHaveBeenCalled()

    const changed: Node = { name: 'changed' }
    changed.self = changed
    state.card = changed
    await advance()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('should deliver synchronously with the sync option', () => {
    const state = proxy({ count1: 0, count2: 0 })
    const listener = vi.fn()

    subscribeSelector(
      state,
      (snap) => ({ a: snap.count1, b: snap.count2 }),
      listener,
      {
        sync: true,
      },
    )

    state.count1 += 1
    expect(listener).toHaveBeenCalledTimes(1)
    state.count2 += 1
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('subscribeSelector with useSnapshot dashboard cards', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    warnSpy.mockRestore()
    vi.useRealTimers()
  })

  it('renders only the changed card and never warns on equal refetches', async () => {
    const cardCount = 40
    const dashboard = proxy({
      cards: Array.from({ length: cardCount }, (_, index) => ({
        id: index,
        title: `card-${index}`,
        value: 0,
        updatedAt: 't0',
        tags: ['a', 'b'],
      })),
    })

    const renderCounts: number[] = new Array(cardCount).fill(0)
    const Card = ({ index }: { index: number }) => {
      const snap = useSnapshot(dashboard)
      renderCounts[index] = (renderCounts[index] ?? 0) + 1
      const card = snap.cards[index]!
      return (
        <div data-testid={`card-${index}`}>
          {card.title}:{card.value}:{card.updatedAt}:{card.tags.join(',')}
        </div>
      )
    }

    const { unmount } = render(
      <>
        {Array.from({ length: cardCount }, (_, index) => (
          <Card key={index} index={index} />
        ))}
      </>,
    )

    expect(renderCounts.every((count) => count === 1)).toBe(true)

    dashboard.cards[3]!.value = 1
    await act(() => advance())
    expect(renderCounts[3]).toBe(2)
    expect(renderCounts.filter((count) => count === 1)).toHaveLength(
      cardCount - 1,
    )

    // One operation mutating the same card several times -> one extra render.
    dashboard.cards[3]!.value = 2
    dashboard.cards[3]!.updatedAt = 't1'
    dashboard.cards[3]!.tags = ['a', 'b', 'c']
    await act(() => advance())
    expect(renderCounts[3]).toBe(3)

    // Equal-content refetch payloads allocated anew on every fetch.
    for (let round = 0; round < 5; round += 1) {
      dashboard.cards[3] = {
        id: 3,
        title: 'card-3',
        value: 2,
        updatedAt: 't1',
        tags: ['a', 'b', 'c'],
      }
      await act(() => advance())
    }
    expect(renderCounts[3]).toBe(3)

    // The subscription warning loop (e.g. uncached getSnapshot) never appears.
    const repeatedWarnings = [
      ...errorSpy.mock.calls,
      ...warnSpy.mock.calls,
    ].filter((call) => String(call[0]).includes('getSnapshot should be cached'))
    expect(repeatedWarnings).toHaveLength(0)
    expect(errorSpy).not.toHaveBeenCalled()

    unmount()
    const rendersAfterUnmount = renderCounts[3] ?? 0
    dashboard.cards[3]!.value = 99
    await act(() => advance())
    expect(renderCounts[3]).toBe(rendersAfterUnmount)
  })
})
