import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board } from '../types'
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
import { drawBoard, drawGlance, isBoardLive, type Motion } from './draw'
import { drawMap, type MapDrawing } from './map'
import {
  agentName,
  applyPlanCall,
  clean,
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

const PANE = 'agent-live'
const TITLE = 'Agents live'

// Change the tag when a field of the board changes: it declines what an earlier version stored.
const boardAtom = atom({ plugin: 'agent-live', key: 'board' } as const, emptyBoard(), { shape: 'board-1' })
const filterAtom = atom({ plugin: 'agent-live', key: 'filter' } as const, 'request')
const openAtom = atom({ plugin: 'agent-live', key: 'open' } as const, [])
const beatAtom = atom({ plugin: 'agent-live', key: 'beat' } as const, 0)
const isClosedAtom = atom({ plugin: 'agent-live', key: 'isClosed' } as const, false)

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
    }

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
      ...(command ? { command: clean(command, 200) } : {}),
      status: 'running',
      startedAt: now,
      ...(call.agentId ? { ownerId: call.agentId } : {}),
      ...(typeof result.backgroundOutputPath === 'string' ? { outputPath: result.backgroundOutputPath } : {}),
      ...(run || handOver?.isClaimed ? { isCodex: true } : {}),
      // From here the run is told by its background task, not by the call that started it.
      ...(run ? { loopId: run.id } : {}),
    })
  } else if (run) {
    const reader = newReader()
    for (const line of String(result.stdout ?? '').split('\n')) readExecLine(board, run, reader, line, now)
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
    if (e.origin.kind === 'person') await update($, isClosedAtom, () => true)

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

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const shown = await read($, boardAtom)
    const isGlance = e.props.placement === 'widget'

    if (e.surface === 'terminal') {
      const { Box, Client } = $.ui.resolve(e)

      return (
        <Box flexDirection="column">
          <Client key="board" module="./board.tsx" width="100%" props={{ board: shown, hasFineRows: false, isGlance }} />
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
          <Client key="board" module="./board.tsx" width="100%" props={{ board: shown, hasFineRows: true, isGlance }} />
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
          filter: await read($, filterAtom),
          open: await read($, openAtom),
          hasFineRows: false,
          motion: STILL,
          onFilter: filter => void update($, filterAtom, () => filter),
          onToggle: id =>
            void update($, openAtom, open => (open.includes(id) ? open.filter(one => one !== id) : [...open, id])),
        })}
      </Box>
    )
  })
}
