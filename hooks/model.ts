import type { AgentInfo } from 'claude-code'

import type { Action, Board, Filter, Happening, Job, Loop, Main, Status, Step } from '../types'
import { block } from './text'

const MAX_AGENTS = 40
const MAX_JOBS = 30
const MAX_STEPS = 40
const MAX_HAPPENINGS = 30
const MAX_MAIN_ACTIONS = 12
const MAX_AGENT_ACTIONS = 8

export function emptyBoard(): Board {
  return {
    main: { status: 'idle', requestAt: 0, isTurn: false, toolCount: 0, actions: [] },
    agents: [],
    jobs: [],
    steps: [],
    happenings: [],
    at: 0,
  }
}

// ---------------------------------------------------------------- words

/** One printable line, cut to `max` characters. */
export function clean(value: unknown, max = 90): string {
  const text = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const letters = Array.from(text)

  return letters.length > max ? `${letters.slice(0, max - 1).join('').trimEnd()}…` : text
}

function baseName(path: unknown): string {
  const parts = String(path ?? '').split(/[\\/]/).filter(Boolean)

  return clean(parts[parts.length - 1] ?? path, 48)
}

function hostOf(url: unknown): string {
  return clean(String(url ?? '').replace(/^[a-z]+:\/\//i, '').split('/')[0], 48)
}

function sentence(words: string): string {
  const text = clean(words.replace(/[-_]+/g, ' '), 48)

  return text === '' ? text : text[0]!.toUpperCase() + text.slice(1)
}

/** `codex:codex-rescue` reads as "Codex rescue", `general-purpose` as "General purpose". */
export function agentName(type: string | undefined): string {
  const parts = String(type ?? '').split(':')

  return sentence(parts[parts.length - 1] ?? '') || 'Subagent'
}

type Input = Readonly<Record<string, unknown>>

/** What a tool call is, while it runs and once it is over. */
export function phrase(tool: string, input: Input): { doing: string; did: string } {
  const both = (text: string) => ({ doing: text, did: text })

  switch (tool) {
    case 'Bash':
    case 'PowerShell': {
      if (typeof input.description === 'string' && input.description.trim() !== '') {
        return both(clean(input.description))
      }

      return { doing: `Running ${clean(input.command, 72)}`, did: `Ran ${clean(input.command, 76)}` }
    }
    case 'Read':
      return { doing: `Reading ${baseName(input.file_path)}`, did: `Read ${baseName(input.file_path)}` }
    case 'Edit':
    case 'MultiEdit':
      return { doing: `Editing ${baseName(input.file_path)}`, did: `Edited ${baseName(input.file_path)}` }
    case 'NotebookEdit':
      return { doing: `Editing ${baseName(input.notebook_path)}`, did: `Edited ${baseName(input.notebook_path)}` }
    case 'Write':
      return { doing: `Writing ${baseName(input.file_path)}`, did: `Wrote ${baseName(input.file_path)}` }
    case 'Grep':
    case 'Glob':
      return { doing: `Searching for ${clean(input.pattern, 60)}`, did: `Searched for ${clean(input.pattern, 60)}` }
    case 'WebSearch':
      return { doing: `Searching the web: ${clean(input.query, 60)}`, did: `Searched the web: ${clean(input.query, 60)}` }
    case 'WebFetch':
      return { doing: `Reading ${hostOf(input.url)}`, did: `Read ${hostOf(input.url)}` }
    case 'Agent':
    case 'Task': {
      const task = clean(input.description, 60)

      return input.run_in_background === false
        ? { doing: `Waiting on subagent: ${task}`, did: `Used a subagent: ${task}` }
        : { doing: `Starting subagent: ${task}`, did: `Started subagent: ${task}` }
    }
    case 'Skill':
      return { doing: `Using the ${clean(input.skill, 40)} skill`, did: `Used the ${clean(input.skill, 40)} skill` }
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'TodoWrite':
      return { doing: 'Updating the plan', did: 'Updated the plan' }
    case 'ToolSearch':
      return { doing: 'Loading tools', did: 'Loaded tools' }
    case 'AskUserQuestion':
      return { doing: 'Asking you a question', did: 'Asked you a question' }
    case 'Monitor':
      return { doing: `Watching: ${clean(input.description, 60)}`, did: `Started watching: ${clean(input.description, 56)}` }
    case 'TaskStop':
      return { doing: 'Stopping a background task', did: 'Stopped a background task' }
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
      const name = mcp ? `${clean(mcp[1]!.replace(/_/g, ' '), 30)}: ${clean(mcp[2]!.replace(/_/g, ' '), 40)}` : clean(tool, 48)

      return { doing: `Using ${name}`, did: `Used ${name}` }
    }
  }
}

// ---------------------------------------------------------------- status

export function isLive(status: Status): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

export function hasEnded(status: Status): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped'
}

export function tell(board: Board, text: string, tone: Happening['tone'], now: number): void {
  const last = board.happenings[board.happenings.length - 1]
  const count = Number(last?.id ?? 0) + 1
  board.happenings.push({ id: String(count), at: now, text: clean(text, 110), tone })
  board.happenings.splice(0, Math.max(0, board.happenings.length - MAX_HAPPENINGS))
}

/** Moves an agent to `status`, stamping its end and telling the feed, once per change. */
export function setLoopStatus(board: Board, loop: Loop, status: Status, now: number): void {
  if (loop.status === status) {
    return
  }

  const wasOver = hasEnded(loop.status)
  loop.status = status

  if (!hasEnded(status)) {
    delete loop.endedAt

    return
  }

  if (!wasOver || loop.endedAt === undefined) {
    loop.endedAt = now
  }

  closeActions(loop.actions, now)

  // What an ended Codex run started has ended with it: nothing says so by itself.
  if (loop.source === 'codex') {
    for (const child of board.agents) {
      if (child.parentId === loop.id && child.source === 'codex' && !hasEnded(child.status)) {
        child.status = status === 'done' ? 'done' : 'stopped'
        child.endedAt = now
        closeActions(child.actions, now)
      }
    }
  }

  const who = loop.source === 'codex' && !/codex/i.test(loop.name) ? `Codex ${loop.name}` : loop.name
  const words = { done: 'finished', failed: 'failed', stopped: 'was stopped' } as const
  tell(
    board,
    `${who} ${words[status as 'done' | 'failed' | 'stopped']}${loop.task ? `: ${loop.task}` : ''}`,
    status === 'done' ? 'good' : status === 'failed' ? 'bad' : 'info',
    now,
  )
}

export function closeActions(actions: Action[], now: number): void {
  for (const action of actions) {
    action.endedAt ??= now
  }
}

// ---------------------------------------------------------------- agents

export function findLoop(board: Board, id: string | undefined): Loop | undefined {
  return id === undefined ? undefined : board.agents.find(loop => loop.id === id)
}

export type LoopSeed = Pick<Loop, 'id' | 'name' | 'task'> & Partial<Omit<Loop, 'id' | 'name' | 'task'>>

/** The agent under this id, made when the board has none. */
export function upsertLoop(board: Board, seed: LoopSeed, now: number): Loop {
  const known = findLoop(board, seed.id)

  if (known) {
    known.name = seed.name || known.name
    known.task = seed.task || known.task
    known.parentId = seed.parentId ?? known.parentId
    known.model = seed.model ?? known.model

    return known
  }

  const loop: Loop = {
    source: 'claude',
    status: 'running',
    startedAt: now,
    toolCount: 0,
    actions: [],
    ...seed,
  }
  board.agents.push(loop)

  // The oldest that is over goes first; one that runs is never dropped.
  while (board.agents.length > MAX_AGENTS) {
    const index = board.agents.findIndex(one => hasEnded(one.status) && one.id !== board.pinned)
    if (index < 0) break
    board.agents.splice(index, 1)
  }

  const who = loop.source === 'codex' && !/codex/i.test(loop.name) ? `Codex ${loop.name}` : loop.name
  tell(board, `${who} started${loop.task ? `: ${loop.task}` : ''}`, 'info', loop.startedAt)

  return loop
}

const FROM_ENGINE: Record<AgentInfo['status'], Status> = {
  pending: 'queued',
  running: 'running',
  waiting: 'waiting',
  idle: 'idle',
  completed: 'done',
  failed: 'failed',
  killed: 'stopped',
}

type Listed = Pick<AgentInfo, 'id' | 'type' | 'description' | 'status' | 'label' | 'startTime' | 'tokenCount'> &
  Partial<Pick<AgentInfo, 'name' | 'parentId' | 'model'>>

/** Brings the board level with the engine's own list of agents. */
export function mergeAgents(board: Board, listed: readonly Listed[], now: number): void {
  const seen = new Set<string>()

  for (const info of listed) {
    seen.add(info.id)
    const loop = upsertLoop(
      board,
      {
        id: info.id,
        name: agentName(info.type),
        task: clean(info.description),
        ...(info.parentId === undefined ? {} : { parentId: info.parentId }),
        ...(info.model === undefined ? {} : { model: info.model }),
        startedAt: info.startTime,
      },
      now,
    )
    const status = FROM_ENGINE[info.status]
    // Its report can land a moment before the list says it is over.
    const isStale = !hasEnded(status) && loop.endedAt !== undefined && now - loop.endedAt < 2500

    if (!isStale) {
      setLoopStatus(board, loop, status, now)
    }

    if (info.tokenCount > 0) {
      loop.tokens = info.tokenCount
    }

    const note = clean(info.label)
    if (note !== '' && note !== loop.task) {
      loop.note = note
    }
  }

  // The engine forgets an agent some time after it ended, never while it runs.
  for (const loop of board.agents) {
    if (loop.source === 'claude' && !seen.has(loop.id) && !hasEnded(loop.status) && now - loop.startedAt > 4000) {
      setLoopStatus(board, loop, 'done', now)
    }
  }
}

export function noteReport(
  board: Board,
  agentId: string,
  status: 'completed' | 'failed' | 'stopped',
  now: number,
): void {
  const loop = findLoop(board, agentId)

  if (loop) {
    setLoopStatus(board, loop, status === 'completed' ? 'done' : status, now)
  }
}

// ---------------------------------------------------------------- actions

function trimActions(actions: Action[], max: number): void {
  while (actions.length > max) {
    const index = actions.findIndex(action => action.endedAt !== undefined)
    actions.splice(Math.max(0, index), 1)
  }
}

export function startAction(owner: Main | Loop, action: Action, max?: number): void {
  owner.toolCount += 1
  owner.actions.push(action)
  trimActions(owner.actions, max ?? ('requestAt' in owner ? MAX_MAIN_ACTIONS : MAX_AGENT_ACTIONS))
}

export function endAction(owner: Main | Loop, id: string, now: number, isFailed: boolean): void {
  const action = owner.actions.find(one => one.id === id)

  if (action && action.endedAt === undefined) {
    action.endedAt = now
    if (isFailed) action.isFailed = true
  }
}

export function currentAction(actions: readonly Action[]): Action | undefined {
  return [...actions].reverse().find(action => action.endedAt === undefined)
}

// ---------------------------------------------------------------- background processes

export function startJob(board: Board, job: Job): Job {
  const known = board.jobs.find(one => one.id === job.id)

  if (known) {
    return known
  }

  board.jobs.push(job)

  while (board.jobs.length > MAX_JOBS) {
    const index = board.jobs.findIndex(one => hasEnded(one.status) && one.id !== board.pinned && (!board.pinned || one.loopId !== board.pinned))
    if (index < 0) break
    board.jobs.splice(index, 1)
  }

  if (!job.isCodex) {
    tell(board, `Started in the background: ${job.title}`, 'info', job.startedAt)
  }

  return job
}

export function endJob(board: Board, id: string, status: Status, now: number, note?: string): Job | undefined {
  const job = board.jobs.find(one => one.id === id)

  if (!job || (hasEnded(job.status) && !job.isInferred)) {
    return undefined
  }

  const isCorrection = job.isInferred === true && job.status === status
  job.status = status
  job.endedAt ??= now
  delete job.isInferred
  if (note) job.note = note

  if (!job.isCodex && !isCorrection) {
    const words = { done: 'Finished', failed: 'Failed', stopped: 'Stopped' } as const
    tell(
      board,
      `${words[status as 'done' | 'failed' | 'stopped'] ?? 'Ended'}: ${job.title}${note ? ` (${note})` : ''}`,
      status === 'done' ? 'good' : status === 'failed' ? 'bad' : 'info',
      now,
    )
  }

  return job
}

export type Listing = {
  id: string
  type: string
  status: string
  description: string
  command?: string
  name?: string
}

const KINDS: Record<string, Job['kind']> = { shell: 'shell', monitor: 'monitor', workflow: 'workflow' }

/** Brings the board level with the engine's list of background work, given as each turn ends. */
export function reconcileJobs(board: Board, listed: readonly Listing[], now: number, isWhole: boolean): void {
  const running = new Set(listed.map(one => one.id))

  for (const one of listed) {
    const kind = KINDS[one.type]
    if (kind && !board.jobs.some(job => job.id === one.id)) {
      startJob(board, {
        id: one.id,
        kind,
        title: clean(one.description || one.name || one.command) || 'Background process',
        ...(one.command ? { command: block(one.command, 4000, 80) } : {}),
        status: 'running',
        startedAt: now,
      })
    }
  }

  if (!isWhole) {
    return
  }

  for (const job of board.jobs) {
    if (!hasEnded(job.status) && !running.has(job.id) && now - job.startedAt > 1500) {
      endJob(board, job.id, 'done', now)
      job.isInferred = true
    }
  }
}

export type Notice = { id: string; status: Status; note?: string }

/** The ends told by `<task-notification>` blocks; a monitor's events carry no status and are left out. */
export function readNotices(text: string): Notice[] {
  const notices: Notice[] = []

  for (const [, body = ''] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    // The result an agent wrote may quote anything, so only what precedes it is read.
    const head = body.split('<result>')[0] ?? ''
    const id = /<task-id>([^<]+)<\/task-id>/.exec(head)?.[1]?.trim()
    const word = /<status>([^<]+)<\/status>/.exec(head)?.[1]?.trim()
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(head)?.[1] ?? ''
    const status: Status | undefined =
      word === 'completed'
        ? 'done'
        : word === 'failed'
          ? 'failed'
          : word === 'killed' || word === 'stopped'
            ? 'stopped'
            : undefined

    if (id && status) {
      const code = /exit code (\d+)/.exec(summary)?.[1]
      notices.push({ id, status, ...(code && code !== '0' ? { note: `exit code ${code}` } : {}) })
    }
  }

  return notices
}

// ---------------------------------------------------------------- the plan

const STEP: Record<string, Step['status']> = {
  pending: 'pending',
  in_progress: 'active',
  completed: 'done',
}

/** Follows the agent's own to-do list through the tool calls that change it. */
export function applyPlanCall(board: Board, tool: string, input: Input, result: unknown, now: number): void {
  if (tool === 'TodoWrite' && Array.isArray(input.todos)) {
    board.steps = (input.todos as Input[]).slice(0, MAX_STEPS).map((todo, index) => ({
      id: String(index),
      text: clean(todo.content),
      ...(todo.activeForm ? { doing: clean(todo.activeForm) } : {}),
      status: STEP[String(todo.status)] ?? 'pending',
    }))

    return
  }

  if (tool === 'TaskCreate') {
    const task = (result as { task?: { id?: unknown; subject?: unknown } } | undefined)?.task
    if (task?.id === undefined) return
    const id = String(task.id)
    if (board.steps.some(step => step.id === id)) return
    board.steps.push({
      id,
      text: clean(task.subject ?? input.subject),
      ...(input.activeForm ? { doing: clean(input.activeForm) } : {}),
      status: 'pending',
    })
    board.steps.splice(0, Math.max(0, board.steps.length - MAX_STEPS))

    return
  }

  if (tool === 'TaskUpdate') {
    const id = String(input.taskId)
    if ((result as { success?: boolean } | undefined)?.success === false) return

    if (input.status === 'deleted') {
      board.steps = board.steps.filter(step => step.id !== id)

      return
    }

    const step = board.steps.find(one => one.id === id)
    if (!step) return
    const status = STEP[String(input.status)]
    if (status === 'done' && step.status !== 'done') tell(board, `Step done: ${step.text}`, 'good', now)
    if (status) step.status = status
    if (input.subject) step.text = clean(input.subject)
    if (input.activeForm) step.doing = clean(input.activeForm)
  }
}

// ---------------------------------------------------------------- the main agent

const WAITING: Record<string, string> = {
  'permission prompt': 'Waiting for your permission',
  'input needed': 'Waiting for your answer',
  'dialog open': 'Waiting on an open dialog',
}

export function startRequest(board: Board, text: string, now: number): void {
  if (board.steps.every(step => step.status === 'done')) {
    board.steps = []
  }

  board.main.request = clean(text, 220)
  board.main.requestAt = now
}

export function startMainTurn(board: Board, now: number): void {
  board.main.isTurn = true
  board.main.startedAt = now
  delete board.main.endedAt
}

export function endMainTurn(board: Board, now: number): void {
  board.main.isTurn = false
  board.main.endedAt = now
  closeActions(board.main.actions, now)
}

export function settleMain(board: Board, state: { status: string; waitingFor?: string }): void {
  const { main } = board
  const hasWork =
    board.agents.some(loop => isLive(loop.status)) || board.jobs.some(job => isLive(job.status))

  delete main.waitingFor

  if (state.status === 'waiting') {
    main.status = 'waiting'
    main.waitingFor = WAITING[state.waitingFor ?? ''] ?? 'Waiting for you'
  } else if (main.isTurn) {
    main.status = 'working'
  } else if (hasWork) {
    main.status = 'background'
  } else {
    main.status = state.status === 'busy' ? 'working' : 'idle'
  }
}

// ---------------------------------------------------------------- what the pane lists

function isShown(
  item: { status: Status; startedAt: number; endedAt?: number },
  filter: Filter,
  since: number,
): boolean {
  if (filter === 'all' || !hasEnded(item.status)) {
    return filter !== 'live' || item.status !== 'idle'
  }

  return filter === 'request' && (item.endedAt ?? item.startedAt) >= since
}

export type Row = { loop: Loop; depth: number }

/** The agents as a tree: what runs first, then what ended last; a parent stays while a child shows. */
export function agentRows(board: Board, filter: Filter): Row[] {
  const { agents } = board
  const ids = new Set(agents.map(loop => loop.id))
  const childrenOf = (id: string | undefined) =>
    agents.filter(loop =>
      id === undefined ? loop.parentId === undefined || !ids.has(loop.parentId) : loop.parentId === id,
    )
  const order = (a: Loop, b: Loop) =>
    Number(hasEnded(a.status)) - Number(hasEnded(b.status)) ||
    (hasEnded(a.status) ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : a.startedAt - b.startedAt)
  const visited = new Set<string>()

  const walk = (loop: Loop, depth: number): Row[] => {
    if (visited.has(loop.id)) return []
    visited.add(loop.id)
    const below = childrenOf(loop.id)
      .sort(order)
      .flatMap(child => walk(child, depth + 1))

    return below.length > 0 || isShown(loop, filter, board.main.requestAt) ? [{ loop, depth }, ...below] : []
  }

  return childrenOf(undefined)
    .sort(order)
    .flatMap(loop => walk(loop, 0))
}

export function jobRows(board: Board, filter: Filter): Job[] {
  return board.jobs
    .filter(job => !job.isCodex && isShown(job, filter, board.main.requestAt))
    .sort(
      (a, b) =>
        Number(hasEnded(a.status)) - Number(hasEnded(b.status)) ||
        (hasEnded(a.status) ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : a.startedAt - b.startedAt),
    )
}

export type Tally = { running: number; waiting: number; done: number; failed: number; stopped: number }

export function tally(items: readonly { status: Status }[]): Tally {
  const count = (...among: Status[]) => items.filter(item => among.includes(item.status)).length

  return {
    running: count('running'),
    waiting: count('waiting', 'queued', 'idle'),
    done: count('done'),
    failed: count('failed'),
    stopped: count('stopped'),
  }
}

export function tallyText(counts: Tally): string {
  return [
    counts.running && `${counts.running} running`,
    counts.waiting && `${counts.waiting} waiting`,
    counts.done && `${counts.done} done`,
    counts.failed && `${counts.failed} failed`,
    counts.stopped && `${counts.stopped} stopped`,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const two = (n: number) => String(n).padStart(2, '0')

  if (hours > 0) return `${hours}h ${two(minutes % 60)}m`

  return minutes > 0 ? `${minutes}m ${two(seconds % 60)}s` : `${seconds}s`
}

export function tokenText(tokens: number): string {
  if (tokens < 1000) return `${tokens} tokens`
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k tokens`

  return `${(tokens / 1_000_000).toFixed(1)}M tokens`
}
