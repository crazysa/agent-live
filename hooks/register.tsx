import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Action, Board, Entry, Filter, Job, Loop } from '../types'
import type { Opened } from './board'
import {
  codexJobId,
  isCodexExec,
  isCodexPlugin,
  mergeCodexJob,
  newReader,
  readExecLine,
  readJobs,
  readLogLine,
  wholeLines,
  type CodexJob,
  type Reader,
} from './codex'
import { drawBoard, drawGlance, isBoardLive, type Kit, type Motion } from './draw'
import { addMessages, codexExecEntries, codexLogEntries, newLog, NO_PAGE, outputLines, pageOf, pageText, type Log } from './log'
import { drawMap, type MapDrawing } from './map'
import {
  agentName,
  applyPlanCall,
  clean,
  currentAction,
  emptyBoard,
  endAction,
  endJob,
  endMainTurn,
  findLoop,
  hasEnded,
  mergeAgents,
  noteReport,
  phrase,
  readNotices,
  reconcileJobs,
  setLoopStatus,
  settleMain,
  startAction,
  startJob,
  startMainTurn,
  startRequest,
  upsertLoop,
  type Listing,
} from './model'
import { drawPage } from './page'
import { block } from './text'

const PANE = 'agent-live'
const TITLE = 'Agents live'

// Change the tag when a field of the board changes: it declines what an earlier version stored.
const boardAtom = atom({ plugin: 'agent-live', key: 'board' } as const, emptyBoard(), { shape: 'board-2' })
const filterAtom = atom({ plugin: 'agent-live', key: 'filter' } as const, 'request')
const openAtom = atom({ plugin: 'agent-live', key: 'open' } as const, [])
const beatAtom = atom({ plugin: 'agent-live', key: 'beat' } as const, 0)
const isClosedAtom = atom({ plugin: 'agent-live', key: 'isClosed' } as const, false)
const pageAtom = atom({ plugin: 'agent-live', key: 'page' } as const, NO_PAGE, { shape: 'page-1' })

// The board every hook writes to. `$.state` gets a copy a few times a second at most, and drawings read that.
let board: Board = emptyBoard()
let session: { status: string; waitingFor?: string } = { status: 'idle' }
let sessionId = ''
let cwd = ''
let loadedAt = Date.now()
let isWritePending = false
let written = ''
let isTicking = false
let ticks = 0
let stillDrawnAt = 0
let map: MapDrawing | undefined

/** Runs what follows the session without ever getting in its way: a slip here must not fail a tool call. */
function safely(work: () => void): void {
  try {
    work()
  } catch {
    // The board misses one change; the next look at the engine's list repairs it.
  }
}

async function write($: EngineInterface): Promise<void> {
  settleMain(board, session)
  const text = JSON.stringify({ ...board, at: 0 })
  if (text === written) return
  written = text
  const copy = { ...(JSON.parse(text) as Board), at: Date.now() }
  await update($, boardAtom, () => copy)
}

/** Puts the board on screen, folding a burst of changes into one write. */
function sync($: EngineInterface): void {
  if (isWritePending) return
  isWritePending = true
  $.clock.after(120, async () => {
    isWritePending = false
    await write($).catch(() => {
      written = ''
    })
  })
}

// ---------------------------------------------------------------- Codex

type Tail = { path: string; reader: Reader }

const tails = new Map<string, Tail>()
/** The calls that handed work to the plugin, so its job is shown under the agent that made it. */
type HandOver = { callId: string; agentId?: string; at: number; jobId?: string; isClaimed?: boolean }

let handOvers: HandOver[] = []
let jobFiles: string[] = []
const jobVersions = new Map<string, number>()

const MAX_READ = 512 * 1024

/** Reads what a file gained since the last look, whole lines alone. */
async function readTail($: EngineInterface, tail: Tail): Promise<string[]> {
  const stat = await $.fs.stat(tail.path).catch(() => undefined)
  if (!stat) return []
  if (stat.size < tail.reader.offset) tail.reader.offset = 0
  if (stat.size === tail.reader.offset) return []
  const length = Math.min(MAX_READ, stat.size - tail.reader.offset)
  const text = await $.fs.read(tail.path, { offset: tail.reader.offset, length }).catch(() => '')
  const { lines, bytes } = wholeLines(text)
  // A line longer than one read would hold the reader for good: step over it.
  tail.reader.offset += bytes === 0 && length === MAX_READ ? length : bytes

  return lines
}

async function listNames($: EngineInterface, path: string): Promise<string[]> {
  const entries = await $.fs.list(path).catch(() => [])

  return entries.map(entry => entry.name)
}

/** Where OpenAI's plugin keeps its jobs: a folder per workspace, in its own data folder or the temp folder. */
async function findJobFiles($: EngineInterface): Promise<string[]> {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`
  const temp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/+$/, '')
  const plugins = (await listNames($, `${config}/plugins/data`)).filter(name => /^codex\b/i.test(name))
  const roots = [...plugins.map(name => `${config}/plugins/data/${name}/state`), `${temp}/codex-companion`]
  const files: string[] = []

  for (const root of roots) {
    for (const name of await listNames($, root)) files.push(`${root}/${name}/state.json`)
  }

  return files
}

function isOurs(job: CodexJob): boolean {
  if (job.sessionId !== undefined) return job.sessionId === sessionId

  return job.workspaceRoot === cwd && Date.parse(job.createdAt ?? '') >= loadedAt
}

function ownerOf(job: CodexJob): string | undefined {
  const known = findLoop(board, codexJobId(job.id))
  if (known) return known.parentId
  const createdAt = Date.parse(job.createdAt ?? '')
  const call = handOvers.findLast(one => !one.isClaimed && one.at <= createdAt + 1000)
  if (!call) return undefined
  call.isClaimed = true
  // Until its job is found, a hand-over in the background stays listed as the plain process it is.
  const process = board.jobs.find(one => one.id === call.jobId)
  if (process) process.isCodex = true

  return call.agentId
}

async function pollCodexPlugin($: EngineInterface): Promise<void> {
  if (jobFiles.length === 0 ? ticks % 5 === 1 || handOvers.some(call => !call.isClaimed) : ticks % 30 === 1) {
    jobFiles = await findJobFiles($)
  }

  for (const file of jobFiles) {
    const stat = await $.fs.stat(file).catch(() => undefined)
    if (!stat || jobVersions.get(file) === stat.mtimeMs) continue

    try {
      // A file caught half written does not parse; its version is left unread, so the next look tries again.
      const jobs = readJobs(await $.fs.read(file))
      jobVersions.set(file, stat.mtimeMs)

      for (const job of jobs.filter(isOurs).reverse()) {
        const loop = mergeCodexJob(board, job, ownerOf(job), Date.now())
        if (job.logFile) loop.logPath = job.logFile
        if (job.logFile && !tails.has(loop.id)) tails.set(loop.id, { path: job.logFile, reader: newReader() })
      }
    } catch {
      // Read again at the next look.
    }
  }

  for (const [id, tail] of tails) {
    if (!id.startsWith('codex:')) continue
    const loop = findLoop(board, id)
    const isOver = !loop || hasEnded(loop.status)
    const lines = await readTail($, tail)
    if (loop && !isOver) for (const line of lines) safely(() => readLogLine(board, loop, tail.reader, line))
    if (isOver) tails.delete(id)
  }
}

/** Follows the output of what runs in the background: Codex's events, or a command's last line. */
async function pollOutputs($: EngineInterface): Promise<void> {
  for (const job of board.jobs) {
    const loop = findLoop(board, job.loopId)
    // One look more after the end, for what was written last.
    const isPending = !hasEnded(job.status) || tails.has(job.id) || (loop !== undefined && !hasEnded(loop.status))
    if (!isPending) continue

    if (!job.outputPath) {
      if (loop && hasEnded(job.status)) setLoopStatus(board, loop, job.status, job.endedAt ?? Date.now())
      continue
    }

    const tail = tails.get(job.id) ?? { path: job.outputPath, reader: newReader() }
    tails.set(job.id, tail)
    const lines = await readTail($, tail)

    if (loop) {
      for (const line of lines) safely(() => readExecLine(board, loop, tail.reader, line, Date.now()))
      if (lines.length > 0 && !tail.reader.isJson) loop.note = clean(lines[lines.length - 1])
      if (hasEnded(job.status)) setLoopStatus(board, loop, job.status, job.endedAt ?? Date.now())
    } else if (lines.length > 0) {
      job.lastLine = clean(lines[lines.length - 1], 140)
    }

    if (hasEnded(job.status)) tails.delete(job.id)
  }
}

function execId(callId: string): string {
  return `codex-exec:${callId}`
}

// ---------------------------------------------------------------- the open page

/** The log being read for the open page. Nothing is read for a page nobody has open. */
type Follow = { id: string; log: Log; path?: string; version?: string; isReading: boolean; written: string }

let follow: Follow | undefined

/** When each tool call began and ended: a conversation read back does not say. */
const callTimes = new Map<string, { at: number; endedAt?: number }>()

/** The last Codex runs the agent waited for: their output is in the call's result, not in a file. */
const foreground = new Map<string, { command: string; output: string }>()

const MAX_FOREGROUND = 10
const MAX_CALL_TIMES = 4000
const MAX_CODEX_LOG = 256 * 1024
const MAX_OUTPUT = 64 * 1024

/** The end of a file, from its first whole line; undefined while it has not changed since the last look. */
async function readEnd($: EngineInterface, mine: Follow, path: string, max: number): Promise<string | undefined> {
  const stat = await $.fs.stat(path)
  const version = `${path}:${stat.size}:${stat.mtimeMs}`
  if (version === mine.version || follow !== mine) return undefined
  const offset = Math.max(0, stat.size - max)
  const text = await $.fs.read(path, { offset, length: max })
  mine.version = version
  mine.log.isCut = offset > 0

  return offset > 0 ? text.slice(text.indexOf('\n') + 1) : text
}

/** Where a background task writes when the call that began it did not say: the session's own folder of them. */
async function findOutput($: EngineInterface, id: string): Promise<string | undefined> {
  const isThere = async (path: string) => (await $.fs.stat(path).catch(() => undefined)) !== undefined

  for (const job of board.jobs) {
    const path = job.outputPath?.replace(/[^\\/]+$/, `${id}.output`)
    if (path && (await isThere(path))) return path
  }

  const transcript = (await $.session.info().catch(() => undefined))?.transcriptPath ?? ''
  const project = transcript.split(/[\\/]/).slice(-2)[0]
  if (!project) return undefined
  const roots = new Set([await $.env.get('CLAUDE_CODE_TMPDIR'), '/tmp', (await $.env.get('TMPDIR'))?.replace(/\/+$/, '')])

  for (const root of roots) {
    if (!root) continue
    for (const name of await listNames($, root)) {
      if (!/^claude(?:-\d+)?$/.test(name)) continue
      const path = `${root}/${name}/${project}/${sessionId}/tasks/${id}.output`
      if (await isThere(path)) return path
    }
  }

  return undefined
}

/** The last steps the pane itself saw, for an agent with no log to read. */
function seenSteps(loop: Loop): Entry[] {
  return loop.actions.map(action => ({
    id: action.id,
    kind: 'step',
    text: action.endedAt === undefined ? action.doing : action.did,
    status: action.endedAt === undefined ? 'running' : action.isFailed ? 'failed' : 'done',
    at: action.at,
    ...(action.endedAt === undefined ? {} : { endedAt: action.endedAt }),
  }))
}

async function readConversation($: EngineInterface, mine: Follow, loop: Loop): Promise<void> {
  const { after } = mine.log
  let found = await $.session.messages({ agentId: loop.id, ...(after === undefined ? { last: 4096 } : { after }) })

  // The row read last can go, as in a compaction: then the whole is read again.
  if ('deny' in found && after !== undefined) found = await $.session.messages({ agentId: loop.id, last: 4096 })
  else if (after !== undefined && !('deny' in found)) return addMessages(mine.log, found, callTimes)

  mine.log = newLog()

  if ('deny' in found) {
    mine.log.ask = loop.task
    mine.log.entries = seenSteps(loop)
    mine.log.note = "Its conversation can't be read, so only the last steps seen here show."
  } else {
    addMessages(mine.log, found, callTimes)
  }
}

async function readFile($: EngineInterface, mine: Follow, loop: Loop | undefined): Promise<void> {
  const { log } = mine
  const run = foreground.get(mine.id)

  if (run) {
    log.ask = run.command
    delete log.note
    const { lines, isCut } = outputLines(run.output)
    const entries = codexExecEntries(run.output)
    log.entries = entries ?? []
    log.lines = entries ? [] : lines
    log.isCut = isCut && !entries

    return
  }

  const job = board.jobs.find(one => (loop ? one.loopId === loop.id : one.id === mine.id))
  log.ask = job?.command ?? loop?.task
  mine.path ??= loop?.logPath ?? job?.outputPath ?? (job ? await findOutput($, job.id) : undefined)
  log.path = mine.path
  let text: string | undefined

  try {
    if (!mine.path) throw new Error('no file')
    text = await readEnd($, mine, mine.path, loop ? MAX_CODEX_LOG : MAX_OUTPUT)
    delete log.note
  } catch {
    // A file named but not there yet is looked for again at the next look.
    delete log.path
    delete mine.path
    delete mine.version
    log.entries = loop ? seenSteps(loop) : []
    log.lines = []
    log.note =
      findLoop(board, loop?.parentId)?.source === 'codex'
        ? 'Codex keeps no log of its own for this one: what it was asked and answered is in the log of the run it belongs to.'
        : loop && !job && !hasEnded(loop.status)
          ? 'The agent is waiting for this run, so its log shows once it ends.'
          : 'No log file was found for this one.'
  }

  if (text === undefined) return
  const entries = loop?.logPath ? codexLogEntries(text) : loop ? codexExecEntries(text) : undefined

  if (entries) {
    log.entries = entries
    log.lines = []
  } else {
    const { lines, isCut } = outputLines(text)
    log.entries = []
    log.lines = lines
    log.isCut ||= isCut
  }
}

/** Reads what the open page's log gained and puts it on the page. */
async function readPage($: EngineInterface): Promise<void> {
  const mine = follow
  if (!mine || mine.isReading) return
  mine.isReading = true

  try {
    const loop = findLoop(board, mine.id)
    await (loop?.source === 'claude' ? readConversation($, mine, loop) : readFile($, mine, loop))
  } catch {
    // Read again at the next look.
  }

  // Held until the page is written, so that no older reading lands on a newer one.
  try {
    const next = pageOf(mine.id, mine.log)
    const text = JSON.stringify(next)
    if (follow !== mine || text === mine.written) return
    await update($, pageAtom, page => (follow === mine && page.id === mine.id ? { ...next, isLong: page.isLong } : page))
    mine.written = text
  } finally {
    mine.isReading = false
  }
}

async function openPage($: EngineInterface, id: string): Promise<void> {
  // Nothing is read until the page itself is there, and a slow write gives way to whatever was opened since.
  const mine: Follow = { id, log: newLog(), isReading: true, written: '' }
  follow = mine
  board.pinned = id

  try {
    await update($, pageAtom, page => (follow === mine ? { ...NO_PAGE, id, isLoading: true } : page))
  } finally {
    mine.isReading = false
  }

  await readPage($)
}

async function closePage($: EngineInterface): Promise<void> {
  follow = undefined
  delete board.pinned
  await update($, pageAtom, page => (follow ? page : NO_PAGE))
}

// ---------------------------------------------------------------- the session's heartbeat

async function tick($: EngineInterface): Promise<void> {
  if (isTicking) return
  isTicking = true
  ticks += 1

  try {
    // At rest a look every five seconds is enough: whatever starts next is heard as it starts.
    if (isBoardLive(board) || ticks % 5 === 1) {
      const agents = await $.agent.list()
      safely(() => mergeAgents(board, agents, Date.now()))
      await pollCodexPlugin($)
      await pollOutputs($)
      sync($)
      await readPage($)
    }

    // A page is drawn here, not by the module that keeps its own clock, so its timer moves by this.
    if (follow && isBoardLive(board)) await update($, beatAtom, () => Date.now())

    // A still drawing has no clock of its own, so its timers move by this.
    if (ticks % 5 === 0 && isBoardLive(board) && Date.now() - stillDrawnAt < 20_000) {
      await update($, beatAtom, () => Date.now())
    }
  } catch {
    // Looked at again in a second.
  } finally {
    isTicking = false
  }
}

// ---------------------------------------------------------------- tool calls

type Call = Readonly<Record<string, unknown>> & { tool: string; tool_use_id?: string; agentId?: string }

function ownerLoop(agentId: string | undefined, now: number) {
  return agentId === undefined
    ? board.main
    : (findLoop(board, agentId) ?? upsertLoop(board, { id: agentId, name: 'Subagent', task: '' }, now))
}

function codexTask(call: Call): string {
  if (typeof call.description === 'string' && call.description !== '') return clean(call.description)

  return clean(call.prompt ?? call.command)
}

function beginCall(call: Call, id: string): void {
  const now = Date.now()
  callTimes.set(id, { at: now })
  if (callTimes.size > MAX_CALL_TIMES) callTimes.delete(callTimes.keys().next().value!)
  startAction(ownerLoop(call.agentId, now), { id, ...phrase(call.tool, call), at: now })
  const command = call.tool === 'Bash' ? String(call.command ?? '') : ''

  if (isCodexPlugin(command)) {
    handOvers = [...handOvers, { callId: id, ...(call.agentId ? { agentId: call.agentId } : {}), at: now }].slice(-20)
    // Its job may be the first of this workspace, in a folder not looked in yet.
    jobFiles = []
  } else if (isCodexExec(command) || /^mcp__codex(?:-cli)?__codex/.test(call.tool)) {
    upsertLoop(
      board,
      {
        id: execId(id),
        ...(call.agentId ? { parentId: call.agentId } : {}),
        source: 'codex',
        name: call.tool === 'Bash' ? 'Exec run' : 'Tool run',
        task: codexTask(call),
        startedAt: now,
      },
      now,
    )
  }
}

type Ran = { result?: unknown; deny?: string; isError?: boolean } | undefined

function finishCall(call: Call, id: string, ran: Ran): void {
  const now = Date.now()
  const isFailed = ran === undefined || ran.deny !== undefined || ran.isError === true
  const times = callTimes.get(id)
  if (times) times.endedAt = now
  endAction(ownerLoop(call.agentId, now), id, now, isFailed)
  const result = (ran?.result ?? {}) as Readonly<Record<string, unknown>>

  if (!isFailed) applyPlanCall(board, call.tool, call, result, now)

  const taskId = result.backgroundTaskId ?? (call.tool === 'Monitor' || call.tool === 'Workflow' ? result.taskId : undefined)
  const run = findLoop(board, execId(id))

  if (typeof taskId === 'string') {
    const command = String(call.command ?? '')
    const handOver = handOvers.find(one => one.callId === id)
    if (handOver) handOver.jobId = taskId
    const kind = call.tool === 'Monitor' ? 'monitor' : call.tool === 'Workflow' ? 'workflow' : 'shell'
    const title = clean(call.description ?? result.workflowName ?? call.command) || 'Background process'
    // The call is over as soon as the process is off on its own, which says nothing of how that goes.
    const action = ownerLoop(call.agentId, now).actions.find(one => one.id === id)
    if (action) action.did = `Started in the background: ${title}`
    startJob(board, {
      id: taskId,
      kind,
      title,
      ...(command ? { command: block(command, 4000, 80) } : {}),
      status: 'running',
      startedAt: now,
      ...(call.agentId ? { ownerId: call.agentId } : {}),
      ...(typeof result.backgroundOutputPath === 'string' ? { outputPath: result.backgroundOutputPath } : {}),
      ...(run || handOver?.isClaimed ? { isCodex: true } : {}),
      // From here the run is told by its background task, not by the call that started it.
      ...(run ? { loopId: run.id } : {}),
    })
  } else if (run) {
    const output = String(result.stdout ?? '')
    foreground.set(run.id, { command: block(call.command ?? call.prompt, 4000, 80), output: output.slice(-MAX_CODEX_LOG) })
    const oldest = [...foreground.keys()].find(one => one !== board.pinned)
    if (foreground.size > MAX_FOREGROUND && oldest) foreground.delete(oldest)
    const reader = newReader()
    for (const line of output.split('\n')) readExecLine(board, run, reader, line, now)
    setLoopStatus(board, run, isFailed ? 'failed' : 'done', now)
  }

  if (call.tool === 'TaskStop' && !isFailed && typeof result.task_id === 'string') {
    endJob(board, result.task_id, 'stopped', now)
  }
}

function hearNotices(text: string): void {
  for (const notice of readNotices(text)) {
    endJob(board, notice.id, notice.status, Date.now(), notice.note)
  }
}

/** The newest actions, the one under way among them however long ago it began. */
function lastActions(actions: Action[], count: number): Action[] {
  const last = actions.slice(-count)
  const current = currentAction(actions)

  return current && !last.includes(current) ? [current, ...last.slice(1)] : last
}

/** Four fifths of the rows, those that are over left out first. */
function fewer<T extends Loop | Job>(rows: T[]): T[] {
  const live = rows.filter(one => !hasEnded(one.status))

  return [...live, ...rows.filter(one => hasEnded(one.status))].slice(0, Math.floor(rows.length * 0.8))
}

// The list's module takes 100,000 characters at most.
const MAX_LIST_SIZE = 90_000

/** The board as the list needs it: whole commands show on their page alone, and many busy agents bring fewer actions each. */
function forList(shown: Board): Board {
  const board: Board = { ...shown, jobs: shown.jobs.map(job => (job.command ? { ...job, command: clean(job.command, 200) } : job)) }

  for (const count of [3, 1]) {
    if (JSON.stringify(board).length <= MAX_LIST_SIZE) break
    board.agents = board.agents.map(loop => ({ ...loop, actions: lastActions(loop.actions, count) }))
  }

  // Live ones are never dropped from the board, so there may still be hundreds.
  while (JSON.stringify(board).length > MAX_LIST_SIZE && board.agents.length + board.jobs.length > 0) {
    if (board.agents.length >= board.jobs.length) board.agents = fewer(board.agents)
    else board.jobs = fewer(board.jobs)
  }

  board.unlisted = { agents: shown.agents.length - board.agents.length, jobs: shown.jobs.length - board.jobs.length }

  return board
}

const STILL: Motion = { ms: undefined, sinceSeen: () => undefined, sinceEnded: () => undefined }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    loadedAt = Date.now()
    cwd = e.cwd
    sessionId = await $.session.id()
    // A reload starts this module over, and what it had gathered is still in the session's state.
    const stored = await read($, boardAtom)
    if (stored.at > 0 && board.at === 0 && board.agents.length === 0) {
      board = JSON.parse(JSON.stringify(stored)) as Board
    }

    await $.command.register({
      name: 'agent-live',
      description: 'Show what the main agent, its subagents and background processes are doing',
    })
    $.clock.every(1000, () => tick($))
    const { id } = await read($, pageAtom)
    if (id === '') delete board.pinned
    else void openPage($, id).catch(() => undefined)

    if (!(await read($, isClosedAtom))) {
      void $.ui.open({ id: PANE, title: TITLE })
    }

    return next(e)
  })

  on('command.run', { command: 'agent-live' }, async $ => {
    await update($, isClosedAtom, () => false)
    const opened = await $.ui.open({ id: PANE, title: TITLE })

    return { text: opened.isPlaced ? 'Agents live pane opened.' : `The pane cannot be shown here: ${opened.reason}` }
  })

  // Closed by the person, it stays closed until they ask for it.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    // Closed, nothing is read for it; a reload is no close, and brings the page back. The pane closes even if a write fails.
    await Promise.allSettled([
      e.origin.kind === 'person' && update($, isClosedAtom, () => true),
      e.origin.kind !== 'unload' && closePage($),
    ])

    return next(e)
  })

  on('session.state', ($, e, next) => {
    session = { status: e.status, ...(e.waitingFor ? { waitingFor: e.waitingFor } : {}) }
    sync($)

    return next(e)
  })

  on('prompt.submit', ($, e, next) => {
    safely(() => {
      if (e.origin?.kind === 'task-notification') hearNotices(e.text)
      else if (!e.isMeta && e.text.trim() !== '') startRequest(board, e.text, Date.now())
    })
    sync($)

    return next(e)
  })

  // The end of a background task is queued here the moment it ends, before any turn reads it.
  on('session.append', { door: 'queue' }, ($, e, next) => {
    safely(() => {
      for (const block of e.message.content) {
        if (block.type === 'text') hearNotices(String((block as { text?: unknown }).text ?? ''))
      }
    })
    sync($)

    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      safely(() => startMainTurn(board, Date.now()))
      sync($)
    }

    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      safely(() => endMainTurn(board, Date.now()))
      sync($)
    }

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const { agentId } = started

    if (agentId !== undefined) {
      safely(() => {
        const now = Date.now()
        const loop = upsertLoop(
          board,
          {
            id: agentId,
            name: agentName(e.subagentType),
            task: clean(e.description),
            ...(e.parentAgentId ? { parentId: e.parentAgentId } : {}),
          },
          now,
        )
        if (hasEnded(loop.status)) setLoopStatus(board, loop, 'running', now)
      })
      sync($)
    }

    return started
  })

  on('agent.report', ($, e, next) => {
    safely(() => noteReport(board, e.agentId, e.status, Date.now()))
    sync($)

    return next(e)
  })

  on('classic.Stop', ($, e, next) => {
    safely(() => reconcileJobs(board, (e.background_tasks ?? []) as readonly Listing[], Date.now(), e.background_tasks !== undefined))
    sync($)

    return next(e)
  })

  on('classic.SubagentStop', ($, e, next) => {
    safely(() => reconcileJobs(board, (e.background_tasks ?? []) as readonly Listing[], Date.now(), false))
    sync($)

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const call = e as unknown as Call
    const id = call.tool_use_id ?? `call-${Date.now()}-${Math.random()}`
    safely(() => beginCall(call, id))
    sync($)
    let ran: Ran

    try {
      const answer = await next(e)
      ran = answer as Ran

      return answer
    } finally {
      safely(() => finishCall(call, id, ran))
      sync($)
    }
  })

  // The list a module draws asks for a page this way; the list drawn here asks by itself.
  on('ui.message', async ($, e, next) => {
    const sent = e.data as Partial<Opened> | null

    if (typeof sent?.page === 'string' && sent.page !== '') {
      const { filter, open } = sent
      if (filter) await update($, filterAtom, () => filter)
      if (open) await update($, openAtom, () => open)
      await openPage($, sent.page)
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const board = await read($, boardAtom)
    const shown = forList(board)
    const isGlance = e.props.placement === 'widget'
    const page = await read($, pageAtom)

    if (!isGlance && page.id !== '') {
      const { Box, Text, Button } = $.ui.resolve(e)
      await read($, beatAtom)
      const agent = findLoop(board, page.id)

      return drawPage({ Box, Text, Button } as Kit, {
        board,
        page,
        now: Date.now(),
        onBack: () => closePage($),
        onMore: () => update($, pageAtom, now => ({ ...now, isLong: !now.isLong })),
        ...(agent?.source === 'claude'
          ? {
              onView: async () => {
                const { deny } = await $.ui.view({ agentId: agent.id })
                if (deny) await $.ui.toast(`This conversation can't be opened: ${deny}`)
              },
            }
          : {}),
        onCopy: async (title, surface) => {
          const copied = await $.ui.copy({ text: pageText(title, follow?.id === page.id ? follow.log : page), surface })
          await $.ui.toast(copied.isCopied ? 'Log copied' : `The log was not copied: ${copied.reason}`)
        },
      })
    }

    const chosen = { filter: await read($, filterAtom), open: [...(await read($, openAtom))] }

    if (e.surface === 'terminal') {
      const { Box, Client } = $.ui.resolve(e)

      return (
        <Box flexDirection="column">
          <Client key="board" module="./board.tsx" width="100%" props={{ board: shown, hasFineRows: false, isGlance, ...chosen }} />
        </Box>
      )
    }

    if (!isGlance) map = drawMap(shown, map)

    if (e.surface === 'desktop') {
      const { Box, Client, Svg } = $.ui.resolve(e)

      return (
        <Box flexDirection="column" gap="sm">
          {isGlance || !map ? null : (
            <Box justifyContent="center">
              <Svg source={map.source} alt={map.alt} isInteractive />
            </Box>
          )}
          <Client key="board" module="./board.tsx" width="100%" props={{ board: shown, hasFineRows: true, isGlance, ...chosen }} />
        </Box>
      )
    }

    // The editor and the phones draw no module of ours: the same rows, standing still, renewed every few seconds.
    const { Box, Svg, Text, Button } = $.ui.resolve(e)
    const kit = { Box, Text, Button }
    if (isGlance) return drawGlance(kit, { board: shown, motion: STILL })
    stillDrawnAt = Date.now()
    await read($, beatAtom)

    return (
      <Box flexDirection="column" gap="sm">
        {map ? <Svg source={map.source} alt={map.alt} isInteractive /> : null}
        {drawBoard(kit, {
          board: shown,
          now: Date.now(),
          ...chosen,
          hasFineRows: false,
          hasCards: false,
          motion: STILL,
          onFilter: filter => void update($, filterAtom, () => filter),
          onToggle: id =>
            void update($, openAtom, open => (open.includes(id) ? open.filter(one => one !== id) : [...open, id])),
          onOpen: id => openPage($, id),
        })}
      </Box>
    )
  })
}
