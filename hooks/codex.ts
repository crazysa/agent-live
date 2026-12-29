import type { Board, Loop, Status } from '../types'
import { clean, currentAction, endAction, findLoop, hasEnded, setLoopStatus, startAction, upsertLoop } from './model'

/** Whether a shell command starts a Codex run by itself (`codex exec`, `npx @openai/codex exec`). */
export function isCodexExec(command: string): boolean {
  return /(?:^|[\s;&|("'`/])(?:codex|@openai\/codex(?:@[\w.-]+)?)(?:\s+-{1,2}[\w-]+(?:[= ](?:"[^"]*"|'[^']*'|[^\s-][^\s]*))?)*\s+(?:exec|e|review)(?=\s|$)/.test(
    command,
  )
}

/** Whether a shell command hands work to OpenAI's Codex plugin for Claude Code. */
export function isCodexPlugin(command: string): boolean {
  return /codex-companion\.mjs["']?\s+(?:task|review|adversarial-review)(?=\s|$)/.test(command)
}

/** How far one Codex output file has been read. */
export type Reader = {
  offset: number
  isJson: boolean
  /** The plugin log's last collaboration call, which says what its end means. */
  collab?: string
  lineNumber: number
}

export function newReader(): Reader {
  return { offset: 0, isJson: false, lineNumber: 0 }
}

/** Splits off the whole lines of what was read; `bytes` is what they take in the file. */
export function wholeLines(text: string): { lines: string[]; bytes: number } {
  const end = text.lastIndexOf('\n') + 1

  return {
    lines: text.slice(0, end).split('\n').filter(line => line.trim() !== ''),
    bytes: new TextEncoder().encode(text.slice(0, end)).length,
  }
}

function shellWords(command: unknown): string {
  const text = Array.isArray(command) ? command.join(' ') : String(command ?? '')
  const inner = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"]?)([\s\S]*)\1$/.exec(text.trim())

  return clean(inner?.[2] ?? text, 72)
}

function ensureChild(board: Board, parent: Loop, key: string, name: string | undefined, now: number): Loop {
  const id = `${parent.id}/${key}`
  const known = findLoop(board, id)

  if (known) {
    return known
  }

  const count = board.agents.filter(loop => loop.parentId === parent.id).length + 1

  return upsertLoop(
    board,
    { id, parentId: parent.id, source: 'codex', name: name ?? `Subagent ${count}`, task: '', startedAt: now },
    now,
  )
}

// ---------------------------------------------------------------- `codex exec --json`

export type Item = Readonly<Record<string, unknown>> & { id?: string; type?: string; status?: string }

const CHILD: Record<string, Status> = {
  pending_init: 'queued',
  running: 'running',
  interrupted: 'stopped',
  completed: 'done',
  errored: 'failed',
  shutdown: 'done',
  not_found: 'done',
}

export function itemWords(item: Item): { doing: string; did: string } | undefined {
  switch (item.type) {
    case 'command_execution':
      return { doing: `Running ${shellWords(item.command)}`, did: `Ran ${shellWords(item.command)}` }
    case 'file_change': {
      const count = Array.isArray(item.changes) ? item.changes.length : 1
      const words = `${count} file${count === 1 ? '' : 's'}`

      return { doing: `Editing ${words}`, did: `Edited ${words}` }
    }
    case 'mcp_tool_call': {
      const name = clean(`${item.server}: ${item.tool}`, 60)

      return { doing: `Using ${name}`, did: `Used ${name}` }
    }
    case 'web_search':
      return { doing: `Searching the web: ${clean(item.query, 60)}`, did: `Searched the web: ${clean(item.query, 60)}` }
    case 'tool_call':
      return { doing: `Using ${clean(item.tool, 48)}`, did: `Used ${clean(item.tool, 48)}` }
    default:
      return undefined
  }
}

function readCollab(board: Board, loop: Loop, item: Item, now: number): void {
  const states = (item.agents_states ?? {}) as Record<string, { status?: string; message?: string | null }>
  const ids = new Set([...((item.receiver_thread_ids as string[] | undefined) ?? []), ...Object.keys(states)])

  for (const thread of ids) {
    const child = ensureChild(board, loop, thread, undefined, now)

    if (item.tool === 'spawn_agent' && item.prompt && child.task === '') {
      child.task = clean(item.prompt)
    }

    const state = states[thread]
    const status = CHILD[state?.status ?? '']
    if (status) setLoopStatus(board, child, status, now)
    if (state?.message) child.note = clean(state.message)
  }
}

/** Reads one line of `codex exec --json` into the run it belongs to. */
export function readExecLine(board: Board, loop: Loop, reader: Reader, line: string, now: number): void {
  let event: { type?: string; item?: Item; usage?: Record<string, number>; error?: { message?: string }; message?: string }

  try {
    event = JSON.parse(line)
  } catch {
    return
  }

  if (typeof event !== 'object' || event === null || typeof event.type !== 'string') {
    return
  }

  reader.isJson = true
  const { item } = event

  if (event.type === 'turn.completed' && event.usage) {
    loop.tokens = (loop.tokens ?? 0) + (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0)
  } else if (event.type === 'turn.failed' || event.type === 'error') {
    loop.note = clean(event.error?.message ?? event.message)
  }

  if (!item?.id) {
    return
  }

  if (item.type === 'collab_tool_call') {
    readCollab(board, loop, item, now)

    return
  }

  if (item.type === 'todo_list' && Array.isArray(item.items)) {
    const items = item.items as { completed?: boolean }[]
    loop.note = `${items.filter(one => one.completed).length} of ${items.length} steps done`

    return
  }

  if (item.type === 'agent_message') {
    loop.note = clean(item.text)

    return
  }

  const words = itemWords(item)
  if (!words) return
  const id = `${loop.id}#${item.id}`

  if (!loop.actions.some(action => action.id === id)) {
    startAction(loop, { id, ...words, at: now })
  }

  if (event.type === 'item.completed') {
    endAction(loop, id, now, item.status === 'failed' || item.status === 'declined')
  }
}

// ---------------------------------------------------------------- the plugin's jobs

export type CodexJob = {
  id: string
  status?: string
  phase?: string | null
  kindLabel?: string
  title?: string
  summary?: string
  sessionId?: string
  workspaceRoot?: string
  createdAt?: string
  startedAt?: string
  completedAt?: string
  logFile?: string | null
  errorMessage?: string
}

const JOB: Record<string, Status> = {
  queued: 'queued',
  running: 'running',
  completed: 'done',
  failed: 'failed',
  cancelled: 'stopped',
}

export function codexJobId(id: string): string {
  return `codex:${id}`
}

export function readJobs(text: string): CodexJob[] {
  const parsed = JSON.parse(text) as { jobs?: unknown }

  return Array.isArray(parsed.jobs) ? parsed.jobs.filter(job => typeof job?.id === 'string') : []
}

export function mergeCodexJob(board: Board, job: CodexJob, ownerId: string | undefined, now: number): Loop {
  const label = clean(job.kindLabel, 30)
  const isKnown = findLoop(board, codexJobId(job.id)) !== undefined
  const loop = upsertLoop(
    board,
    {
      id: codexJobId(job.id),
      ...(ownerId === undefined ? {} : { parentId: ownerId }),
      source: 'codex',
      name: label ? `${label.slice(0, 1).toUpperCase()}${label.slice(1).replace(/-/g, ' ')} job` : isKnown ? '' : 'Job',
      task: clean(job.summary ?? job.title),
      startedAt: Date.parse(job.startedAt ?? job.createdAt ?? '') || now,
    },
    now,
  )
  const status = JOB[job.status ?? '']

  if (job.phase && !hasEnded(status ?? 'running')) {
    loop.note = clean(job.phase.slice(0, 1).toUpperCase() + job.phase.slice(1), 40)
  } else if (job.errorMessage) {
    loop.note = clean(job.errorMessage)
  } else if (status === 'done') {
    delete loop.note
  }

  if (status) {
    setLoopStatus(board, loop, status, Date.parse(job.completedAt ?? '') || now)
  }

  return loop
}

/**
 * Reads one line of a plugin job's log. The log names Codex's own subagents and what they say, but never
 * their end: "Subagent X completed." is the end of the call that named X. So X is over only when that call
 * was a wait for X alone or a close; otherwise it ends with its job.
 */
export function readLogLine(board: Board, loop: Loop, reader: Reader, line: string): void {
  const stamped = /^\[([^\]]+)\]\s*(.*)$/.exec(line)
  if (!stamped) return
  const at = Date.parse(stamped[1]!)
  if (!Number.isFinite(at)) return
  const text = stamped[2]!.trim()
  reader.lineNumber += 1
  const id = `${loop.id}#${reader.lineNumber}`

  const start = (doing: string, did: string) => startAction(loop, { id, doing, did, at })
  const finish = (isFailed: boolean) => {
    const running = currentAction(loop.actions)
    if (running) endAction(loop, running.id, at, isFailed)
  }

  let found: RegExpExecArray | null

  if ((found = /^Starting subagent (.+) via collaboration tool: (\w+)\.$/.exec(text))) {
    reader.collab = found[2]!
    for (const name of found[1]!.split(', ')) ensureChild(board, loop, name, clean(name, 40), at)
  } else if ((found = /^Starting collaboration tool: (\w+)\.$/.exec(text))) {
    reader.collab = found[1]!
  } else if ((found = /^Subagent (.+) (completed|failed|interrupted|inProgress)\.$/.exec(text))) {
    const names = found[1]!.split(', ')
    const isOver = /^close/i.test(reader.collab ?? '') || (/^wait/i.test(reader.collab ?? '') && names.length === 1)
    for (const name of names) {
      const child = ensureChild(board, loop, name, clean(name, 40), at)
      if (isOver && found[2] === 'completed') setLoopStatus(board, child, 'done', at)
    }
  } else if ((found = /^Subagent (.+?)(?: reasoning)?: (.*)$/.exec(text))) {
    ensureChild(board, loop, found[1]!, clean(found[1], 40), at).note = clean(found[2])
  } else if ((found = /^Running command: (.*)$/.exec(text))) {
    start(`Running ${shellWords(found[1])}`, `Ran ${shellWords(found[1])}`)
  } else if ((found = /^Command (\w+): .*\(exit (\S+)\)$/.exec(text))) {
    finish(found[1] !== 'completed' || (found[2] !== '0' && found[2] !== '?'))
  } else if ((found = /^Applying (\d+) file change/.exec(text))) {
    const words = `${found[1]} file${found[1] === '1' ? '' : 's'}`
    start(`Editing ${words}`, `Edited ${words}`)
  } else if ((found = /^File changes (\w+)\.$/.exec(text))) {
    finish(found[1] !== 'completed')
  } else if ((found = /^(?:Calling|Running tool:) (.+)\.$/.exec(text))) {
    start(`Using ${clean(found[1], 60)}`, `Used ${clean(found[1], 60)}`)
  } else if ((found = /^Tool .+ (\w+)\.$/.exec(text))) {
    finish(found[1] !== 'completed')
  } else if ((found = /^Searching: (.*)$/.exec(text))) {
    start(`Searching the web: ${clean(found[1], 60)}`, `Searched the web: ${clean(found[1], 60)}`)
    finish(false)
  }
}
