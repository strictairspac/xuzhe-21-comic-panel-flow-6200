import { evaluate } from './analysis'
import { scenarios } from './controls'
import type { Item, Parameters } from '../core/types'

/**
 * 交替试读领域模型。
 *
 * 两个版别对应同一分格底稿上的两种横向演算方向：
 * - left  左起发行样张（逐行从左读，scenarios[0]）
 * - right 右起小册版（逐行从右读，scenarios[1]，trialNeedle 来源）
 *
 * 已读进度以分格编号（Item.id）为唯一接续键；名称相同但编号不同的格
 * 不会被当作同一分格，在换版后仍为待读。切版是两阶段事务：
 * prepare 只登记未确认的切版意图（session.edition / session.pending
 * 保持最后确认值），commit 才原子切换版别与待读格；中断后重载可凭
 * 持久化的 tx 恢复，重试走同一套确定性归约，且不会重复登记已读。
 */

export type TrialEditionId = 'left' | 'right'

export interface TrialCell {
  /** 分格编号，跨版别接续进度的唯一键 */
  code: string
  /** 分格名称（仅用于展示与同名提示，不参与身份匹配） */
  name: string
  /** 该版演算顺序中的位次，从 1 起 */
  rank: number
}

export interface TrialEdition {
  id: TrialEditionId
  /** 版别短名，如「左起版」 */
  shortLabel: string
  /** 方案名，如「左起发行样张」 */
  title: string
  /** 阅读方向文案 */
  direction: string
  parameters: Parameters
  /** 演算首行结论，如「随铃声入巷起读 · 6 格」 */
  headline: string
  /** 按该版读序排列的分格 */
  order: TrialCell[]
  /** 完整演算结果（供分格图复用） */
  result: ReturnType<typeof evaluate>
}

export interface ReadMark {
  code: string
  name: string
  /** 登记已读时所处的确认版别 */
  edition: TrialEditionId
  at: string
}

export interface NameClash {
  /** 新版中同名异号、仍待读的格 */
  code: string
  name: string
  /** 已被登记的同名格编号 */
  matchedCode: string
  matchedName: string
}

export interface SwitchPlan {
  from: TrialEditionId
  to: TrialEditionId
  /** 最后确认的待读格编号（旧版游标） */
  anchorCode: string | null
  /** 锚点格在目标版顺序中的对应格（可能为 null） */
  anchor: TrialCell | null
  /** 目标版中同编号且已读、可直接接续的格 */
  carried: TrialCell[]
  /** 同名但编号不同、仍待读的格 */
  nameClash: NameClash[]
  /** 新版顺序中排在锚点之前、尚未读的前置格（需先补读） */
  catchUp: TrialCell[]
  /** 切版后引导游标指向的第一个待读格 */
  nextCode: string | null
}

/** 未确认的切版事务；持久化后可在中断/刷新时恢复 */
export interface SwitchTx {
  id: string
  from: TrialEditionId
  to: TrialEditionId
  startedAt: string
}

/** 一次已确认切版的回执，用于展示本次接续与补读队列 */
export interface SwitchReceipt {
  from: TrialEditionId
  to: TrialEditionId
  at: string
  carried: string[]
  catchUp: string[]
  nameClash: string[]
}

export interface TrialSession {
  schema: 1
  /** 最后确认的版别 */
  edition: TrialEditionId
  /** 最后确认版别下的待读格编号（引导游标） */
  pending: string | null
  /** 以分格编号为键的已读登记（幂等） */
  reads: Record<string, ReadMark>
  /** 已读登记流水：同一编号只追加一次，切版不写入 */
  log: ReadMark[]
  /** 进行中、尚未确认的切版事务 */
  tx: SwitchTx | null
  lastSwitch: SwitchReceipt | null
  updatedAt: string
}

export interface TrialContext {
  editions: TrialEdition[]
  editionById: (id: TrialEditionId) => TrialEdition
  /** 跨版别按编号取任意一格（名称解析用） */
  cellByCode: (code: string) => TrialCell | undefined
}

export const TRIAL_EDITION_DEFS: ReadonlyArray<{ id: TrialEditionId; shortLabel: string; scenarioIndex: number }> = [
  { id: 'left', shortLabel: '左起版', scenarioIndex: 0 },
  { id: 'right', shortLabel: '右起版', scenarioIndex: 1 },
]

export function isTrialEditionId(value: unknown): value is TrialEditionId {
  return value === 'left' || value === 'right'
}

/** 用当前分格底稿构建左起、右起两版演算顺序 */
export function buildTrialEditions(items: Item[]): TrialEdition[] {
  return TRIAL_EDITION_DEFS.map(def => {
    const scenario = scenarios[def.scenarioIndex]
    const parameters: Parameters = { ...scenario.values }
    const result = evaluate(items, parameters)
    const order: TrialCell[] = result.plot.marks
      .map(mark => ({ code: mark.group ?? mark.label, name: mark.label, rank: Number(mark.value) }))
      .filter(cell => Boolean(cell.code))
      .sort((a, b) => a.rank - b.rank)
    return {
      id: def.id,
      shortLabel: def.shortLabel,
      title: scenario.name,
      direction: String(parameters.direction ?? ''),
      parameters,
      headline: result.headline,
      order,
      result,
    }
  })
}

export function createTrialContext(items: Item[]): TrialContext {
  const editions = buildTrialEditions(items)
  const cellIndex = new Map<string, TrialCell>()
  for (const edition of editions) {
    for (const cell of edition.order) {
      if (!cellIndex.has(cell.code)) cellIndex.set(cell.code, cell)
    }
  }
  return {
    editions,
    editionById: id => editions.find(edition => edition.id === id) ?? editions[0],
    cellByCode: code => cellIndex.get(code),
  }
}

export function createTrialSession(now: string = new Date().toISOString()): TrialSession {
  return { schema: 1, edition: 'left', pending: null, reads: {}, log: [], tx: null, lastSwitch: null, updatedAt: now }
}

function asMark(value: unknown): ReadMark | null {
  if (!value || typeof value !== 'object') return null
  const mark = value as Partial<ReadMark>
  if (typeof mark.code !== 'string' || typeof mark.name !== 'string' || !isTrialEditionId(mark.edition)) return null
  return { code: mark.code, name: mark.name, edition: mark.edition, at: typeof mark.at === 'string' ? mark.at : '' }
}

/** 从浏览器存储恢复试读会话；脏数据/旧形状回落到全新会话 */
export function normalizeTrialSession(raw: unknown): TrialSession {
  if (!raw || typeof raw !== 'object') return createTrialSession()
  const data = raw as Partial<TrialSession>
  if (data.schema !== 1 || !isTrialEditionId(data.edition)) return createTrialSession()

  const reads: Record<string, ReadMark> = {}
  if (data.reads && typeof data.reads === 'object') {
    for (const [code, value] of Object.entries(data.reads)) {
      const mark = asMark(value)
      if (mark && mark.code === code) reads[code] = mark
    }
  }
  const log = Array.isArray(data.log)
    ? data.log.map(asMark).filter((mark): mark is ReadMark => mark !== null)
    : []

  let tx: SwitchTx | null = null
  if (data.tx && typeof data.tx === 'object') {
    const candidate = data.tx as Partial<SwitchTx>
    if (isTrialEditionId(candidate.from) && isTrialEditionId(candidate.to) && typeof candidate.startedAt === 'string') {
      tx = {
        id: typeof candidate.id === 'string' && candidate.id ? candidate.id : 'recovered-switch',
        from: candidate.from,
        to: candidate.to,
        startedAt: candidate.startedAt,
      }
    }
  }

  let lastSwitch: SwitchReceipt | null = null
  if (data.lastSwitch && typeof data.lastSwitch === 'object') {
    const receipt = data.lastSwitch as Partial<SwitchReceipt>
    if (isTrialEditionId(receipt.from) && isTrialEditionId(receipt.to)) {
      lastSwitch = {
        from: receipt.from,
        to: receipt.to,
        at: typeof receipt.at === 'string' ? receipt.at : '',
        carried: Array.isArray(receipt.carried) ? receipt.carried.filter((code): code is string => typeof code === 'string') : [],
        catchUp: Array.isArray(receipt.catchUp) ? receipt.catchUp.filter((code): code is string => typeof code === 'string') : [],
        nameClash: Array.isArray(receipt.nameClash) ? receipt.nameClash.filter((code): code is string => typeof code === 'string') : [],
      }
    }
  }

  return {
    schema: 1,
    edition: data.edition,
    pending: typeof data.pending === 'string' && data.pending ? data.pending : null,
    reads,
    log,
    tx,
    lastSwitch,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '',
  }
}

/** 某版顺序中第一个尚未登记已读的格 */
export function firstUnread(order: TrialCell[], reads: Record<string, ReadMark>): TrialCell | null {
  return order.find(cell => !reads[cell.code]) ?? null
}

/**
 * 计算换版计划。锚点是旧版最后确认的待读格；目标版顺序中排在锚点
 * 之前且未读的格即「漏读的前置格」，需先补读。已读同编号格全部
 * 直接接续跳过；同名异号格单列，不接续。
 */
export function computeSwitchPlan(ctx: TrialContext, session: TrialSession, to: TrialEditionId): SwitchPlan {
  const fromEdition = ctx.editionById(session.edition)
  const toEdition = ctx.editionById(to)
  const readCodes = new Set(Object.keys(session.reads))

  const anchorFrom = session.pending ? fromEdition.order.find(cell => cell.code === session.pending) ?? null : null
  const anchorTargetIndex = anchorFrom ? toEdition.order.findIndex(cell => cell.code === anchorFrom.code) : -1
  const anchor = anchorTargetIndex >= 0 ? toEdition.order[anchorTargetIndex] : anchorFrom

  const carried = toEdition.order.filter(cell => readCodes.has(cell.code))

  const nameClash: NameClash[] = []
  for (const cell of toEdition.order) {
    if (readCodes.has(cell.code)) continue
    const matched = Object.values(session.reads).find(mark => mark.name === cell.name && mark.code !== cell.code)
    if (matched) {
      nameClash.push({ code: cell.code, name: cell.name, matchedCode: matched.code, matchedName: matched.name })
    }
  }

  const catchUp = anchorTargetIndex > 0
    ? toEdition.order.slice(0, anchorTargetIndex).filter(cell => !readCodes.has(cell.code))
    : []

  const next = firstUnread(toEdition.order, session.reads)

  return {
    from: session.edition,
    to,
    anchorCode: anchorFrom?.code ?? null,
    anchor,
    carried,
    nameClash,
    catchUp,
    nextCode: next?.code ?? null,
  }
}

export interface MarkResult {
  session: TrialSession
  /** true 表示该编号此前已登记，本次为幂等空操作 */
  duplicated: boolean
}

/** 登记某格已读；同一编号重复登记不会追加流水或改变进度 */
export function markCellRead(session: TrialSession, ctx: TrialContext, code: string, at: string): MarkResult {
  const existing = session.reads[code]
  if (existing) return { session, duplicated: true }

  const activeEdition = ctx.editionById(session.edition)
  const cell = activeEdition.order.find(item => item.code === code) ?? ctx.cellByCode(code)
  if (!cell) return { session, duplicated: true }

  const mark: ReadMark = { code: cell.code, name: cell.name, edition: session.edition, at }
  const reads = { ...session.reads, [cell.code]: mark }
  const pendingCell = firstUnread(activeEdition.order, reads)

  return {
    duplicated: false,
    session: {
      ...session,
      reads,
      log: [...session.log, mark],
      pending: pendingCell?.code ?? null,
      updatedAt: at,
    },
  }
}

/** 发起切版：仅持久化未确认事务，确认版别与待读格保持不变 */
export function prepareSwitch(session: TrialSession, to: TrialEditionId, at: string, id: string): TrialSession {
  if (to === session.edition) return session
  const tx: SwitchTx = { id, from: session.edition, to, startedAt: at }
  return { ...session, tx, updatedAt: at }
}

/** 取消未确认切版，回到最后确认的版别 */
export function cancelSwitch(session: TrialSession, at: string = new Date().toISOString()): TrialSession {
  if (!session.tx) return session
  return { ...session, tx: null, updatedAt: at }
}

/**
 * 确认（或中断后重试）切版：按当前已读集合重新计算计划并原子提交。
 * 本函数只改版别/游标/回执与事务状态，绝不写入已读登记，因此重试
 * 不会重复登记已读；事务提交后再次调用为无操作。
 */
export function commitSwitch(session: TrialSession, ctx: TrialContext, at: string): TrialSession {
  if (!session.tx) return session
  const to = session.tx.to
  const plan = computeSwitchPlan(ctx, session, to)
  const targetEdition = ctx.editionById(to)
  const pendingCell = firstUnread(targetEdition.order, session.reads)
  const receipt: SwitchReceipt = {
    from: session.edition,
    to,
    at,
    carried: plan.carried.map(cell => cell.code),
    catchUp: plan.catchUp.map(cell => cell.code),
    nameClash: plan.nameClash.map(item => item.code),
  }
  return {
    ...session,
    edition: to,
    pending: pendingCell?.code ?? null,
    tx: null,
    lastSwitch: receipt,
    updatedAt: at,
  }
}

/** 中断恢复后的「重试切版」：等价于重新计算并提交原事务 */
export function retrySwitch(session: TrialSession, ctx: TrialContext, at: string): TrialSession {
  return commitSwitch(session, ctx, at)
}

export function makeTrialId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return 'trial-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}
