import type { SessionMessage } from 'claude-code'

import type { Entry, Page } from '../types'
import { itemWords, type Item } from './codex'
import { phrase } from './model'
import { block, cut, printable, uncolored } from './text'

// A drawing may take 100,000 characters in all, markup included, so a page holds the newest part of a log.
const MAX_ENTRIES = 50
const MAX_ENTRY_SIZE = 26_000
const MAX_LINES = 200
const MAX_LINE_SIZE = 24_000
const MAX_KEPT = 150

/** What has been read so far of one agent's or one process's log. */
export type Log = {
  ask?: string
  entries: Entry[]
  lines: string[]
  isCut: boolean
  /** The last message read, which the next look reads on from. */
  after?: string
  /** What each step still under way is called once it is over. */
  did: Map<string, string>
  path?: string
  note?: string
}

export type Times = ReadonlyMap<string, { at: number; endedAt?: number }>

export function newLog(): Log {
  return { entries: [], lines: [], isCut: false, did: new Map() }
}

// ---------------------------------------------------------------- raw output

/** The newest lines of a command's output, as a terminal would have left them. */
export function outputLines(text: string): { lines: string[]; isCut: boolean } {
  const raw = text.trimEnd().split('\n')
  const all = raw
    .slice(-MAX_LINES)
    // A progress bar writes over its own line: the last writing stands.
    .map(line => cut(printable(uncolored(line).split('\r').filter(Boolean).pop() ?? ''), 400).trimEnd())
  while (all.length > 0 && all[all.length - 1] === '') all.pop()

  const lines: string[] = []
  let size = 0

  for (const line of [...all].reverse()) {
    size += JSON.stringify(line).length
    if (size > MAX_LINE_SIZE) break
    lines.unshift(line)
  }

  return { lines, isCut: raw.length > MAX_LINES || lines.length < all.length }
}

// ---------------------------------------------------------------- a subagent's conversation

function inputOf(tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  const main =
    tool === 'Grep' || tool === 'Glob'
      ? [input.pattern, input.path].filter(Boolean).join('  in  ')
      : (input.command ?? input.file_path ?? input.notebook_path ?? input.url ?? input.query ?? input.prompt)
  const text = typeof main === 'string' ? main : Object.keys(input).length > 0 ? JSON.stringify(input) : ''

  return block(text, 800, 10) || undefined
}

function endStep(log: Log, id: string, text: string, isError: boolean, times: Times): void {
  const step = log.entries.find(entry => entry.id === id)
  if (!step) return
  const { at, endedAt } = times.get(id) ?? {}
  const output = block(text, 800, 8)
  step.status = isError ? 'failed' : 'done'
  step.text = log.did.get(id) ?? step.text
  log.did.delete(id)
  if (output) step.output = output
  if (at !== undefined) step.at = at
  if (endedAt !== undefined) step.endedAt = endedAt
}

/** What a message says, without what the engine put in it for the model alone. */
function spoken(message: SessionMessage): string {
  return message.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
}

/** Reads messages of an agent's conversation into its log; one read before changes nothing. */
export function addMessages(log: Log, messages: readonly SessionMessage[], times: Times): void {
  const known = new Set(log.entries.map(entry => entry.id))
  const [first] = messages

  if (log.ask === undefined && first?.role === 'user') {
    log.ask = block(spoken(first), 4000, 80)
    if (first.uuid !== undefined) known.add(first.uuid)
  }

  if (messages.length > MAX_KEPT) log.isCut = true

  // A result among the rows passed over may still end a step held from before.
  for (const message of messages.slice(0, -MAX_KEPT)) {
    for (const result of message.toolResults ?? []) {
      endStep(log, result.tool_use_id, result.text, result.isError, times)
    }
  }

  // Cleaning text is slow here, and what would be dropped at once is not worth it.
  for (const message of messages.slice(-MAX_KEPT)) {
    if (message.uuid !== undefined) log.after = message.uuid

    for (const result of message.toolResults ?? []) {
      endStep(log, result.tool_use_id, result.text, result.isError, times)
    }

    const id = message.uuid ?? `message-${log.entries.length}`
    const words = known.has(id) ? '' : spoken(message)

    if (words !== '') {
      known.add(id)
      log.entries.push({ id, kind: message.role === 'user' ? 'asked' : 'said', text: block(words, 3000, 60) })
    }

    for (const use of message.toolUses) {
      if (known.has(use.tool_use_id)) continue
      known.add(use.tool_use_id)
      const { doing, did } = phrase(use.tool, use.input)
      const input = inputOf(use.tool, use.input)
      const at = times.get(use.tool_use_id)?.at
      log.did.set(use.tool_use_id, did)
      log.entries.push({
        id: use.tool_use_id,
        kind: 'step',
        text: doing,
        status: 'running',
        ...(input === undefined ? {} : { input }),
        ...(at === undefined ? {} : { at }),
      })
      if (use.text !== undefined) endStep(log, use.tool_use_id, use.text, use.isError === true, times)
    }
  }

  if (log.entries.length > MAX_KEPT) {
    log.entries.splice(0, log.entries.length - MAX_KEPT)
    log.isCut = true
  }
}

// ---------------------------------------------------------------- Codex

function codexInput(item: Item): string | undefined {
  const text = Array.isArray(item.changes)
    ? item.changes.map(change => String((change as { path?: unknown })?.path ?? '')).join('\n')
    : typeof item.command === 'string'
      ? item.command
      : item.arguments
        ? JSON.stringify(item.arguments)
        : item.prompt

  return block(text, 800, 10) || undefined
}

/** What Codex's own subagents answered to a call that concerns them. */
function answersOf(item: Item): string {
  const states = Object.values((item.agents_states ?? {}) as Record<string, { message?: string | null } | null>)

  return states.flatMap(state => state?.message ?? []).join('\n')
}

/** The steps told by `codex exec --json`; undefined when the text holds no such event. */
export function codexExecEntries(text: string): Entry[] | undefined {
  const entries = new Map<string, Entry>()
  let isEvents = false

  for (const line of text.split('\n').slice(-MAX_KEPT * 2)) {
    let event: { type?: unknown; item?: Item; error?: { message?: string }; message?: string }

    try {
      event = JSON.parse(line)
    } catch {
      continue
    }

    if (typeof event?.type !== 'string' || !/^(?:thread|turn|item)\.|^error$/.test(event.type)) continue
    isEvents = true
    const { item } = event

    if (event.type === 'turn.failed' || event.type === 'error') {
      const words = block(event.error?.message ?? event.message, 800, 10)
      if (words) entries.set(`error-${entries.size}`, { id: `error-${entries.size}`, kind: 'said', text: words, status: 'failed' })
    }

    if (!item?.id) continue

    if (item.type === 'agent_message') {
      entries.set(item.id, { id: item.id, kind: 'said', text: block(item.text, 3000, 60) })
      continue
    }

    const collab = item.type === 'collab_tool_call' ? `Subagent: ${block(item.tool, 40, 1).replace(/_/g, ' ')}` : undefined
    const words = collab ? { doing: collab, did: collab } : itemWords(item)
    if (!words) continue
    const isOver = event.type === 'item.completed'
    const input = codexInput(item)
    const output = block(collab ? answersOf(item) : item.aggregated_output, 800, 8)
    entries.set(item.id, {
      id: item.id,
      kind: 'step',
      text: isOver ? words.did : words.doing,
      status: !isOver ? 'running' : item.status === 'failed' || item.status === 'declined' ? 'failed' : 'done',
      ...(input === undefined ? {} : { input }),
      ...(output === '' ? {} : { output }),
    })
  }

  return isEvents ? [...entries.values()] : undefined
}

/** The log of a job of OpenAI's plugin: stamped lines, each with the block under it. */
export function codexLogEntries(text: string): Entry[] {
  const entries: Entry[] = []
  const bodies: string[][] = []

  for (const line of text.split('\n')) {
    const stamped = /^\[([^\]]+)\]\s*(.*)$/.exec(line)
    const at = stamped ? Date.parse(stamped[1]!) : NaN

    if (Number.isFinite(at)) {
      entries.push({ id: String(entries.length), kind: 'step', text: block(stamped![2], 400, 1), at })
      bodies.push([])
    } else {
      bodies[bodies.length - 1]?.push(line)
    }
  }

  return entries.map((entry, index) => {
    const output = block(bodies[index]!.join('\n'), 3000, 40)

    return output === '' ? entry : { ...entry, output }
  })
}

// ---------------------------------------------------------------- the page

export const NO_PAGE: Page = { id: '', isLong: false, isLoading: false, entries: [], lines: [], isCut: false }

/** The part of a log a page holds: its newest entries, as many as fit. */
export function pageOf(id: string, log: Log): Page {
  const entries: Entry[] = []
  let size = 0

  for (const entry of log.entries.slice(-MAX_ENTRIES).reverse()) {
    size += JSON.stringify(entry).length
    if (size > MAX_ENTRY_SIZE && entries.length > 0) break
    entries.unshift({ ...entry })
  }

  return {
    id,
    isLong: false,
    isLoading: false,
    entries,
    lines: log.lines,
    isCut: log.isCut || entries.length < log.entries.length,
    ...(log.ask ? { ask: log.ask } : {}),
    ...(log.path ? { path: log.path } : {}),
    ...(log.note ? { note: log.note } : {}),
  }
}

const MARK: Record<NonNullable<Entry['status']>, string> = { running: '●', done: '✓', failed: '✕' }

/** A log as text to paste. */
export function pageText(title: string, log: Pick<Page, 'ask' | 'entries' | 'lines'>): string {
  const indent = (text: string) => text.replace(/^/gm, '    ')
  const parts = log.entries.map(entry =>
    entry.kind === 'step'
      ? [
          `${entry.status ? `${MARK[entry.status]} ` : ''}${entry.text}`,
          ...[entry.input, entry.output].filter(part => part !== undefined).map(indent),
        ].join('\n')
      : entry.text,
  )

  return `${[title, log.ask, ...parts, log.lines.join('\n')].filter(Boolean).join('\n\n')}\n`
}
