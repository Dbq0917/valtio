/**
 * ProcessIndex
 *
 * Framework-agnostic ordered index for a line of processes (工序).
 *
 * The index keeps one canonical, order-maintained array of process records
 * plus an id lookup. Every structural change is a single incremental
 * splice / map update: adding a process never sorts or rebuilds the whole
 * snapshot, so a board with hundreds of processes stays cheap.
 *
 * The module has no dependency on valtio or the DOM, so the exact same
 * index can be shared by a browser board and a Node backend. Pass a plain
 * array for backend use, or a valtio proxy array (for example
 * `board.state.processes`) for reactive frontend use: all mutations go
 * through the array that was handed in.
 */

export interface ProcessRecord {
  /** Stable identifier of the process. */
  id: string
  /** Zero-based sequence rank; smaller values come first on the process line. */
  order: number
  /** Process name (工序名称). */
  title?: string
  /** Scheduled start, as a day offset or an epoch/ISO value. */
  start?: number | string
  /** Planned duration in the same unit as `start`. */
  duration?: number
  /** Last modification timestamp used for cross-client merge. */
  updatedAt?: number
  /** Any extra schedule fields carried by the domain model. */
  [key: string]: unknown
}

export type ProcessRecordInput = {
  id?: string
  order?: number
  title?: string
  start?: number | string
  duration?: number
  updatedAt?: number
  [key: string]: unknown
}

export type ProcessRecordPatch = {
  order?: number
  title?: string
  start?: number | string
  duration?: number
  updatedAt?: number
  [key: string]: unknown
}

export interface AddProcessOptions {
  /** Explicit insertion position in the ordered array. */
  at?: number
}

export type ProcessIndexChangeType =
  | 'add'
  | 'update'
  | 'remove'
  | 'reorder'
  | 'load'

export interface ProcessIndexChange {
  type: ProcessIndexChangeType
  id?: string
  /** Monotonic revision of the index after the change. */
  revision: number
  /** Position of the affected record in the ordered array (-1 for bulk load). */
  index: number
  record?: ProcessRecord
  previous?: ProcessRecord
}

export type ProcessIndexListener = (change: ProcessIndexChange) => void

export interface ProcessIndexSnapshot {
  revision: number
  processes: ProcessRecord[]
}

export interface LoadOptions {
  /** Revision to adopt, e.g. the revision of a synced envelope. */
  revision?: number
}

const ID_ALIASES = [
  'id',
  'processid',
  'processcode',
  'code',
  'key',
  'pid',
  'gongxuhao',
  '编号',
  '工序号',
]
const ORDER_ALIASES = [
  'order',
  'seq',
  'sequence',
  'sort',
  'sortorder',
  'index',
  'rank',
  'orderindex',
  '次序',
  '顺序',
  '序号',
]
const TITLE_ALIASES = [
  'title',
  'name',
  'processname',
  'label',
  'gongxumingcheng',
  '工序名称',
  '工序',
  '名称',
]
const START_ALIASES = [
  'start',
  'startday',
  'startdate',
  'begin',
  'beginday',
  'day',
  'date',
  'starttime',
  '开始',
  '开始日期',
  '开工',
]
const DURATION_ALIASES = [
  'duration',
  'durationdays',
  'days',
  'length',
  'workdays',
  '工期',
  '持续',
  '时长',
]

const ENVELOPE_KEYS = [
  'processes',
  'processList',
  'processlist',
  'list',
  'rows',
  'records',
  'items',
  'data',
  'snapshot',
]

const DELIMITERS = ['\t', '|', ';', '；', ',', '，', '、']

let fallbackIdCounter = 0

const normalizeKey = (key: string): string =>
  key.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '')

const aliasMatches = (
  normalizedKey: string,
  aliases: readonly string[],
): boolean =>
  aliases.some((alias) => {
    const normalizedAlias = normalizeKey(alias)
    return (
      normalizedKey === normalizedAlias ||
      normalizedKey === `${normalizedAlias}s`
    )
  })

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null)

const coerceNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '' && Number.isFinite(Number(trimmed))) {
      return Number(trimmed)
    }
  }
  return undefined
}

const pickAliasedField = (
  record: Record<string, unknown>,
  aliases: readonly string[],
): unknown => {
  const normalizedAliases = new Set(aliases.map(normalizeKey))
  for (const [key, value] of Object.entries(record)) {
    if (normalizedAliases.has(normalizeKey(key))) {
      return value
    }
  }
  return undefined
}

/**
 * Comparator that orders records by their sequence rank. Ties keep the
 * incoming order because insertion is stable.
 */
export function compareProcessOrder(
  a: ProcessRecord,
  b: ProcessRecord,
): number {
  return a.order - b.order
}

const uniqueId = (base: string, used: Set<string>): string => {
  let id = base
  let suffix = 2
  while (used.has(id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  used.add(id)
  return id
}

const splitDelimitedLine = (line: string): string[] => {
  let delimiter = ','
  let bestCount = 0
  for (const candidate of DELIMITERS) {
    const count = line.split(candidate).length - 1
    if (count > bestCount) {
      bestCount = count
      delimiter = candidate
    }
  }
  return line
    .split(delimiter)
    .map((cell) => cell.trim().replace(/^["']|["']$/g, ''))
}

const ALL_FIELD_ALIASES = [
  ...ID_ALIASES,
  ...ORDER_ALIASES,
  ...TITLE_ALIASES,
  ...START_ALIASES,
  ...DURATION_ALIASES,
]

const isHeaderRow = (cells: readonly string[]): boolean =>
  cells.length > 1 &&
  cells.some((cell) => aliasMatches(normalizeKey(cell), ALL_FIELD_ALIASES)) &&
  cells.some((cell) => Number.isNaN(Number(cell.trim())))

/**
 * Turns one legacy row (object, array, delimited string, ...) into a
 * normalized record. `position` is the zero-based source position used as
 * the default sequence when the old data did not carry an order.
 */
export function normalizeProcessRecord(
  raw: unknown,
  position: number,
  idHint?: string,
): ProcessRecord | null {
  if (raw === null || raw === undefined) {
    return null
  }

  if (typeof raw === 'string') {
    const cells = splitDelimitedLine(raw)
    if (cells.length === 1 && cells[0] === '') {
      return null
    }
    return normalizeProcessRecord(cells, position, idHint)
  }

  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return null
    }
    const [idCell, titleCell, startCell, durationCell] = raw
    const record: ProcessRecord = {
      id:
        (typeof idCell === 'string' || typeof idCell === 'number'
          ? String(idCell)
          : undefined) ??
        idHint ??
        `legacy-${position + 1}`,
      order: typeof idCell === 'number' ? idCell : position,
    }
    if (typeof titleCell === 'string' || typeof titleCell === 'number') {
      record.title = String(titleCell)
    }
    if (startCell !== undefined && startCell !== null) {
      const startNumber = coerceNumber(startCell)
      record.start = startNumber ?? String(startCell)
    }
    const duration = coerceNumber(durationCell)
    if (duration !== undefined) {
      record.duration = duration
    }
    return record
  }

  if (!isPlainRecord(raw)) {
    return null
  }

  const idValue = pickAliasedField(raw, ID_ALIASES)
  const orderValue = pickAliasedField(raw, ORDER_ALIASES)
  const titleValue = pickAliasedField(raw, TITLE_ALIASES)
  const startValue = pickAliasedField(raw, START_ALIASES)
  const durationValue = pickAliasedField(raw, DURATION_ALIASES)

  const id =
    (typeof idValue === 'string' && idValue.trim() !== ''
      ? idValue.trim()
      : typeof idValue === 'number'
        ? String(idValue)
        : undefined) ??
    idHint ??
    `legacy-${position + 1}`

  const order = coerceNumber(orderValue) ?? position

  const record: ProcessRecord = { id, order }
  if (typeof titleValue === 'string' && titleValue.trim() !== '') {
    record.title = titleValue.trim()
  } else if (typeof titleValue === 'number') {
    record.title = String(titleValue)
  }
  if (startValue !== undefined && startValue !== null) {
    const startNumber = coerceNumber(startValue)
    record.start = startNumber ?? String(startValue)
  }
  const duration = coerceNumber(durationValue)
  if (duration !== undefined) {
    record.duration = duration
  }
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeKey(key)
    const isKnownAlias = new Set([
      ...ID_ALIASES,
      ...ORDER_ALIASES,
      ...TITLE_ALIASES,
      ...START_ALIASES,
      ...DURATION_ALIASES,
    ]).has(normalized)
    if (!isKnownAlias) {
      record[key] = value
    }
  }
  return record
}

const parseDelimitedTable = (text: string): ProcessRecord[] => {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) {
    return []
  }
  const rows = lines.map(splitDelimitedLine)
  if (isHeaderRow(rows[0] ?? [])) {
    const header = rows[0] ?? []
    const columnField = new Map<
      number,
      'id' | 'order' | 'title' | 'start' | 'duration'
    >()
    header.forEach((cell, column) => {
      const normalized = normalizeKey(cell)
      if (aliasMatches(normalized, ID_ALIASES)) {
        columnField.set(column, 'id')
      } else if (aliasMatches(normalized, ORDER_ALIASES)) {
        columnField.set(column, 'order')
      } else if (aliasMatches(normalized, TITLE_ALIASES)) {
        columnField.set(column, 'title')
      } else if (aliasMatches(normalized, START_ALIASES)) {
        columnField.set(column, 'start')
      } else if (aliasMatches(normalized, DURATION_ALIASES)) {
        columnField.set(column, 'duration')
      }
    })
    return rows.slice(1).map((cells, position) => {
      const record: ProcessRecord = {
        id: `legacy-${position + 1}`,
        order: position,
      }
      columnField.forEach((field, column) => {
        const cell = cells[column]
        if (cell === undefined) {
          return
        }
        if (field === 'id') {
          record.id = cell
        } else if (field === 'order') {
          record.order = coerceNumber(cell) ?? position
        } else if (field === 'title') {
          record.title = cell
        } else if (field === 'start') {
          record.start = coerceNumber(cell) ?? cell
        } else if (field === 'duration') {
          const duration = coerceNumber(cell)
          if (duration !== undefined) {
            record.duration = duration
          }
        }
      })
      return record
    })
  }
  return rows
    .map((cells, position) => normalizeProcessRecord(cells, position))
    .filter((record): record is ProcessRecord => record !== null)
}

const parseColumnar = (
  record: Record<string, unknown>,
): ProcessRecord[] | null => {
  const columns = new Map<string, unknown[]>()
  for (const [key, value] of Object.entries(record)) {
    if (
      Array.isArray(value) &&
      value.every(
        (cell) => cell === null || ['string', 'number'].includes(typeof cell),
      )
    ) {
      columns.set(normalizeKey(key), value)
    }
  }
  const findColumn = (aliases: readonly string[]): unknown[] | undefined => {
    for (const [key, column] of columns) {
      if (aliasMatches(key, aliases)) {
        return column
      }
    }
    return undefined
  }
  const idColumn = findColumn(ID_ALIASES)
  const titleColumn = findColumn(TITLE_ALIASES)
  const orderColumn = findColumn(ORDER_ALIASES)
  const startColumn = findColumn(START_ALIASES)
  const durationColumn = findColumn(DURATION_ALIASES)
  const length =
    idColumn?.length ??
    titleColumn?.length ??
    orderColumn?.length ??
    startColumn?.length ??
    durationColumn?.length ??
    0
  if (length === 0 || columns.size < 2) {
    return null
  }
  const rows: ProcessRecord[] = []
  for (let i = 0; i < length; i += 1) {
    const idCell = idColumn?.[i]
    const titleCell = titleColumn?.[i]
    const orderCell = orderColumn?.[i]
    const startCell = startColumn?.[i]
    const durationCell = durationColumn?.[i]
    const row: ProcessRecord = {
      id:
        (typeof idCell === 'string' && idCell.trim() !== ''
          ? idCell
          : undefined) ??
        (typeof idCell === 'number' ? String(idCell) : undefined) ??
        `legacy-${i + 1}`,
      order: coerceNumber(orderCell) ?? i,
    }
    if (typeof titleCell === 'string') {
      row.title = titleCell
    }
    if (startCell !== undefined && startCell !== null) {
      row.start = coerceNumber(startCell) ?? String(startCell)
    }
    const duration = coerceNumber(durationCell)
    if (duration !== undefined) {
      row.duration = duration
    }
    rows.push(row)
  }
  return rows
}

interface PrefixGroup {
  prefix: string
  index: number
  fields: Record<string, unknown>
}

const parsePrefixedFlat = (
  record: Record<string, unknown>,
): ProcessRecord[] | null => {
  const groups = new Map<number, PrefixGroup>()
  for (const [key, value] of Object.entries(record)) {
    const match = /^(.+?)(\d+)(.*)$/.exec(key)
    if (!match) {
      continue
    }
    const rawPrefix = match[1] ?? ''
    const digits = match[2] ?? '0'
    const rawSuffix = match[3] ?? ''
    const groupIndex = Number(digits)
    const prefix = rawPrefix.replace(/[_\-\s]+$/, '').toLowerCase()
    const suffix = rawSuffix.replace(/^[_\-\s]+/, '')
    if (!suffix) {
      continue
    }
    const existing = groups.get(groupIndex)
    if (existing && existing.prefix !== prefix) {
      continue
    }
    const group: PrefixGroup = existing ?? {
      prefix,
      index: groupIndex,
      fields: {},
    }
    group.fields[suffix] = value
    groups.set(groupIndex, group)
  }
  const byPrefix = new Map<string, PrefixGroup[]>()
  for (const group of groups.values()) {
    const list = byPrefix.get(group.prefix) ?? []
    list.push(group)
    byPrefix.set(group.prefix, list)
  }
  let best: PrefixGroup[] | null = null
  for (const list of byPrefix.values()) {
    const recognizable = list.filter((group) =>
      Object.keys(group.fields).some((field) =>
        aliasMatches(normalizeKey(field), ALL_FIELD_ALIASES),
      ),
    )
    if (
      recognizable.length >= 2 &&
      (!best || recognizable.length > best.length)
    ) {
      best = recognizable
    }
  }
  if (!best) {
    return null
  }
  return best
    .sort((a, b) => a.index - b.index)
    .map((group, position) =>
      normalizeProcessRecord(
        group.fields,
        position,
        `legacy-${group.index + 1}`,
      ),
    )
    .filter((row): row is ProcessRecord => row !== null)
}

const parseKeyedMap = (record: Record<string, unknown>): ProcessRecord[] => {
  const rows: (ProcessRecord | null)[] = []
  let position = 0
  for (const [key, value] of Object.entries(record)) {
    if (isPlainRecord(value)) {
      rows.push(normalizeProcessRecord({ id: key, ...value }, position, key))
    } else if (Array.isArray(value) || typeof value === 'string') {
      rows.push(normalizeProcessRecord(value, position, key))
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      rows.push(
        normalizeProcessRecord(
          { id: key, title: String(value) },
          position,
          key,
        ),
      )
    }
    position += 1
  }
  return rows.filter((row): row is ProcessRecord => row !== null)
}

const finalizeLegacyRows = (rows: ProcessRecord[]): ProcessRecord[] => {
  const usedIds = new Set<string>()
  const indexed = rows.map((row, sourceIndex) => ({ row, sourceIndex }))
  indexed.sort((a, b) => {
    const orderA = Number.isFinite(a.row.order) ? a.row.order : a.sourceIndex
    const orderB = Number.isFinite(b.row.order) ? b.row.order : b.sourceIndex
    if (orderA !== orderB) {
      return orderA - orderB
    }
    return a.sourceIndex - b.sourceIndex
  })
  return indexed.map(({ row, sourceIndex }) => ({
    ...row,
    order: Number.isFinite(row.order) ? row.order : sourceIndex,
    id: uniqueId(row.id || `legacy-${sourceIndex + 1}`, usedIds),
  }))
}

/**
 * Recognizes the flat writings produced by the old scheduling engine and
 * turns them into normalized process records.
 *
 * Supported legacy shapes include arrays of rows, delimiter-encoded tables,
 * keyed maps, columnar flat objects, and prefix-flattened keys such as
 * `p0_name` / `process_3_startDay`. Missing sequence values default to the
 * source position. Malformed entries are skipped instead of aborting the
 * whole import, so a truncated old file still recovers every row it contains.
 */
export function parseLegacyProcesses(input: unknown): ProcessRecord[] {
  if (input === null || input === undefined) {
    return []
  }

  if (typeof input === 'string') {
    return finalizeLegacyRows(parseDelimitedTable(input))
  }

  if (Array.isArray(input)) {
    if (input.length === 0) {
      return []
    }
    if (input.every((item) => typeof item === 'string')) {
      return finalizeLegacyRows(parseDelimitedTable(input.join('\n')))
    }
    const rows = input
      .map((item, position) => normalizeProcessRecord(item, position))
      .filter((row): row is ProcessRecord => row !== null)
    return finalizeLegacyRows(rows)
  }

  if (!isPlainRecord(input)) {
    return []
  }

  for (const key of ENVELOPE_KEYS) {
    const nested: unknown = input[key]
    if (nested !== undefined && nested !== input) {
      const parsed = parseLegacyProcesses(nested)
      if (parsed.length > 0) {
        return parsed
      }
    }
  }

  const columnar = parseColumnar(input)
  if (columnar && columnar.length > 0) {
    return finalizeLegacyRows(columnar)
  }

  const prefixed = parsePrefixedFlat(input)
  if (prefixed && prefixed.length > 0) {
    return finalizeLegacyRows(prefixed)
  }

  const keyed = parseKeyedMap(input)
  if (keyed.length > 0) {
    return finalizeLegacyRows(keyed)
  }

  const single = normalizeProcessRecord(input, 0)
  return single ? finalizeLegacyRows([single]) : []
}

/**
 * Incremental ordered index of process records.
 *
 * The array passed to the constructor is the index itself. It may be a plain
 * array (Node backend) or a valtio proxy array (frontend); all mutations are
 * performed with array splice/assignment so reactive wrappers observe them.
 */
export class ProcessIndex {
  private readonly items: ProcessRecord[]
  private readonly byId = new Map<string, ProcessRecord>()
  private readonly listeners = new Set<ProcessIndexListener>()
  private revisionValue = 0

  constructor(items: ProcessRecord[] = []) {
    this.items = items
    this.items.sort(compareProcessOrder)
    this.rebuildIdIndex()
  }

  get revision(): number {
    return this.revisionValue
  }

  get size(): number {
    return this.items.length
  }

  /** The canonical order-maintained process array. */
  list(): readonly ProcessRecord[] {
    return this.items
  }

  get(id: string): ProcessRecord | undefined {
    return this.byId.get(id)
  }

  at(position: number): ProcessRecord | undefined {
    return this.items[position]
  }

  has(id: string): boolean {
    return this.byId.has(id)
  }

  positionOf(id: string): number {
    return this.items.findIndex((record) => record.id === id)
  }

  subscribe(listener: ProcessIndexListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Adds one process with a single incremental insertion. */
  add(input: ProcessRecordInput, options?: AddProcessOptions): ProcessRecord {
    const record = this.normalizeInput(input)
    let position: number
    if (options?.at !== undefined) {
      position = Math.max(0, Math.min(options.at, this.items.length))
    } else {
      position = this.findOrderInsertIndex(record.order)
    }
    this.items.splice(position, 0, record)
    const stored = this.items[position] as ProcessRecord
    this.byId.set(stored.id, stored)
    this.revisionValue += 1
    this.emit({
      type: 'add',
      id: stored.id,
      revision: this.revisionValue,
      index: position,
      record: stored,
    })
    return stored
  }

  /** Updates fields of one process; an `order` change moves it incrementally. */
  update(id: string, patch: ProcessRecordPatch): ProcessRecord | undefined {
    const current = this.byId.get(id)
    if (!current) {
      return undefined
    }
    const orderChanged =
      patch.order !== undefined && patch.order !== current.order
    for (const key of Object.keys(patch)) {
      if (key === 'id') {
        continue
      }
      ;(current as Record<string, unknown>)[key] = (
        patch as Record<string, unknown>
      )[key]
    }
    if (orderChanged && patch.order !== undefined) {
      const from = this.positionOf(id)
      if (from >= 0) {
        this.items.splice(from, 1)
      }
      const to = this.findOrderInsertIndex(current.order)
      this.items.splice(to, 0, current)
      this.byId.set(id, current)
      this.revisionValue += 1
      this.emit({
        type: 'reorder',
        id,
        revision: this.revisionValue,
        index: to,
        record: current,
      })
      return current
    }
    this.revisionValue += 1
    this.emit({
      type: 'update',
      id,
      revision: this.revisionValue,
      index: this.positionOf(id),
      record: current,
    })
    return current
  }

  /** Moves a process to an explicit array position (row reordering). */
  moveToIndex(id: string, targetIndex: number): ProcessRecord | undefined {
    const current = this.byId.get(id)
    if (!current) {
      return undefined
    }
    const from = this.positionOf(id)
    if (from < 0) {
      return undefined
    }
    this.items.splice(from, 1)
    const to = Math.max(0, Math.min(targetIndex, this.items.length))
    this.items.splice(to, 0, current)
    this.revisionValue += 1
    this.emit({
      type: 'reorder',
      id,
      revision: this.revisionValue,
      index: to,
      record: current,
    })
    return current
  }

  remove(id: string): ProcessRecord | undefined {
    const current = this.byId.get(id)
    if (!current) {
      return undefined
    }
    const position = this.positionOf(id)
    if (position >= 0) {
      this.items.splice(position, 1)
    }
    this.byId.delete(id)
    this.revisionValue += 1
    this.emit({
      type: 'remove',
      id,
      revision: this.revisionValue,
      index: position,
      previous: current,
    })
    return current
  }

  /**
   * Bulk-replaces the index. This is the only full rebuild path and is meant
   * for initial load, legacy migration, and synced snapshots — never for
   * adding a single process.
   */
  load(
    input: readonly ProcessRecord[] | ProcessIndexSnapshot,
    options?: LoadOptions,
  ): void {
    const records: readonly ProcessRecord[] = Array.isArray(input)
      ? (input as readonly ProcessRecord[])
      : (input as ProcessIndexSnapshot).processes
    const normalized = records
      .map((record, position) => this.ensureRecord(record, position))
      .sort(compareProcessOrder)
    const usedIds = new Set<string>()
    for (const record of normalized) {
      record.id = uniqueId(record.id, usedIds)
    }
    this.items.length = 0
    this.items.push(...normalized)
    this.rebuildIdIndex()
    this.revisionValue = options?.revision ?? this.revisionValue + 1
    this.emit({
      type: 'load',
      revision: this.revisionValue,
      index: -1,
    })
  }

  /** Returns a plain, serializable copy of the ordered index. */
  snapshot(): ProcessIndexSnapshot {
    return {
      revision: this.revisionValue,
      processes: this.items.map((record) => ({ ...record })),
    }
  }

  private normalizeInput(input: ProcessRecordInput): ProcessRecord {
    const usedIds = new Set([...this.byId.keys()])
    const id = uniqueId(
      typeof input.id === 'string' && input.id.trim() !== ''
        ? input.id.trim()
        : `process-${fallbackIdCounter + 1}`,
      usedIds,
    )
    if (!input.id) {
      fallbackIdCounter += 1
    }
    const hasOrder =
      typeof input.order === 'number' && Number.isFinite(input.order)
    const maxOrder = this.items.reduce((max, record) => {
      return typeof record.order === 'number' && Number.isFinite(record.order)
        ? Math.max(max, record.order)
        : max
    }, -1)
    const record: ProcessRecord = {
      ...input,
      id,
      order: hasOrder ? (input.order as number) : maxOrder + 1,
    }
    return record
  }

  private ensureRecord(raw: ProcessRecord, position: number): ProcessRecord {
    const record: ProcessRecord = { ...raw }
    if (typeof record.id !== 'string' || record.id.trim() === '') {
      record.id = `loaded-${position + 1}`
    }
    if (typeof record.order !== 'number' || !Number.isFinite(record.order)) {
      record.order = position
    }
    return record
  }

  private findOrderInsertIndex(order: number): number {
    for (let i = 0; i < this.items.length; i += 1) {
      const current = this.items[i]
      if (current && order <= current.order) {
        return i
      }
    }
    return this.items.length
  }

  private rebuildIdIndex(): void {
    this.byId.clear()
    this.items.forEach((record) => {
      this.byId.set(record.id, record)
    })
  }

  private emit(change: ProcessIndexChange): void {
    this.listeners.forEach((listener) => {
      listener(change)
    })
  }
}

/** Creates a standalone index backed by a plain array. */
export function createProcessIndex(
  initial?: readonly ProcessRecord[],
): ProcessIndex {
  return new ProcessIndex(initial ? [...initial] : [])
}
