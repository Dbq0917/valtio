import { describe, expect, it } from 'vitest'
import { proxy } from 'valtio'
import { deepClone, proxyMap, proxySet } from 'valtio/utils'

describe('deepClone', () => {
  // Basic data types
  it('should handle primitive values', () => {
    expect(deepClone(42)).toBe(42)
    expect(deepClone('hello')).toBe('hello')
    expect(deepClone(true)).toBe(true)
    expect(deepClone(null)).toBe(null)
    expect(deepClone(undefined)).toBe(undefined)
  })

  it('should clone plain objects', () => {
    const original = { a: 1, b: 'string', c: true }
    const cloned = deepClone(original)

    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original) // Different reference
  })

  it('should clone nested objects', () => {
    const original = {
      a: 1,
      b: {
        c: 'string',
        d: {
          e: true,
        },
      },
    }
    const cloned = deepClone(original)

    expect(cloned).toEqual(original)
    expect(cloned.b).not.toBe(original.b) // Different reference for nested objects
    expect(cloned.b.d).not.toBe(original.b.d)
  })

  it('should clone arrays', () => {
    const original = [1, 2, [3, 4, [5, 6]]]
    const cloned = deepClone(original)

    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
    expect(cloned[2]).not.toBe(original[2])
  })

  // Valtio specific tests
  it('should clone proxy objects', () => {
    const original = proxy({ a: 1, b: 2 })
    const cloned = deepClone(original)

    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
  })

  it('should clone Maps and Sets by their original type and keep them mutable', () => {
    const original = {
      edges: new Map<string, number>([
        ['a', 1],
        ['b', 2],
      ]),
      selection: new Set<string>(['a', 'b']),
      proxyEdges: proxyMap<string, number>([['c', 3]]),
      proxySelection: proxySet<string>(['c']),
    }
    const cloned = deepClone(original)

    expect(cloned.edges).toBeInstanceOf(Map)
    expect(cloned.selection).toBeInstanceOf(Set)
    expect(cloned.proxyEdges).toBeInstanceOf(Map)
    expect(cloned.proxySelection).toBeInstanceOf(Set)
    expect(cloned).not.toBe(original)

    // Methods survive the clone (regression: get is not a function)
    expect(cloned.edges.get('a')).toBe(1)
    expect(cloned.selection.has('b')).toBe(true)
    expect(cloned.proxyEdges.get('c')).toBe(3)
    expect(cloned.proxySelection.has('c')).toBe(true)

    // Cloned containers can still be mutated
    cloned.edges.set('d', 4)
    cloned.selection.add('e')
    cloned.proxyEdges.set('f', 5)
    cloned.proxySelection.add('g')
    expect(cloned.edges.get('d')).toBe(4)
    expect(cloned.selection.has('e')).toBe(true)
    expect(cloned.proxyEdges.get('f')).toBe(5)
    expect(cloned.proxySelection.has('g')).toBe(true)
    expect(original.edges.has('d')).toBe(false)
  })

  it('should deep-visit Map keys and values through the same traversal', () => {
    const key = { id: 'key' }
    const value = { id: 'value' }
    const original = {
      edges: new Map<object, object>([[key, value]]),
    }
    const cloned = deepClone(original)
    const [clonedKey, clonedValue] = [...cloned.edges.entries()][0]!

    expect(clonedKey).not.toBe(key)
    expect(clonedValue).not.toBe(value)
    expect(cloned.edges.get(clonedKey)).toBe(clonedValue)
  })

  it('should handle circular references without looping and back-link to the clone', () => {
    const parent: any = { name: 'parent' }
    const child: any = { name: 'child' }
    parent.child = child
    child.parent = parent

    const cloned = deepClone(parent)

    expect(cloned).not.toBe(parent)
    expect(cloned.child).not.toBe(child)
    expect(cloned.child.parent).toBe(cloned)
    expect(cloned.child.parent.child.parent).toBe(cloned)
  })

  it('should resolve circular references through Maps and Sets', () => {
    const node: any = { name: 'node' }
    node.edges = new Map<string, any>([['self', node]])
    node.selection = new Set<any>([node])

    const cloned = deepClone(node)

    expect(cloned.edges.get('self')).toBe(cloned)
    expect(cloned.selection.has(cloned)).toBe(true)
  })

  it('should keep a shared node as a single clone instead of duplicating it', () => {
    const shared = { id: 123 }
    const original = {
      edges: new Map<string, object>([['node', shared]]),
      selection: new Set<object>([shared]),
      left: { child: shared },
      right: { child: shared },
    }

    const cloned = deepClone(original)

    expect(cloned.left.child).toBe(cloned.right.child)
    expect(cloned.edges.get('node')).toBe(cloned.left.child)
    expect(cloned.selection.has(cloned.left.child)).toBe(true)
  })
})
