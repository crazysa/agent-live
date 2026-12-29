import type { ClientElements, Color } from 'claude-code'

import type { Action, Board, Filter, Job, Loop, Main, Status, Step } from '../types'
import { agentRows, clock, currentAction, hasEnded, isLive, jobRows, tally, tallyText, tokenText } from './model'

export type Kit = Pick<ClientElements, 'Box' | 'Text' | 'Button'>

/** How one drawing moves: a still one passes `ms: undefined` and reads the same at rest. */
export type Motion = {
  /** Milliseconds on the drawing's own clock; absent, nothing moves. */
  ms: number | undefined
  /** How long ago this drawing first saw the item, or saw it end; absent, long ago. */
  sinceSeen: (id: string) => number | undefined
  sinceEnded: (id: string) => number | undefined
}

export type View = {
  board: Board
  /** The session's time now, which every age is counted against. */
  now: number
  filter: Filter
  open: readonly string[]
  /** Fine bars need a surface that draws part of a row; the terminal has whole rows only. */
  hasFineRows: boolean
  /** Whether a Button may hold a whole row; where not, the row's name is the Button. */
  hasCards: boolean
  motion: Motion
  onFilter: (filter: Filter) => void
  onToggle: (id: string) => void
  /** Opens the page of one agent or process. */
  onOpen: (id: string) => void
}

export const BLUE = '#3b82f6'
const AMBER = '#d97706'
const REST = '#94a3b8'

export const COLOR: Record<Status, Color> = {
  queued: AMBER,
  running: BLUE,
  waiting: AMBER,
  idle: 'inactive',
  done: 'success',
  failed: 'error',
  stopped: 'inactive',
}

export const GLYPH: Record<Status, string> = {
  queued: '○',
  running: '●',
  waiting: '◐',
  idle: '○',
  done: '✓',
  failed: '✕',
  stopped: '■',
}

export const WORD: Record<Status, string> = {
  queued: 'Waiting to start',
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  done: 'Finished',
  failed: 'Failed',
  stopped: 'Stopped',
}

function mix(from: string, to: string, share: number): string {
  const part = (hex: string, at: number) => parseInt(hex.slice(at, at + 2), 16)
  const blend = (at: number) =>
    Math.round(part(from, at) + (part(to, at) - part(from, at)) * share)
      .toString(16)
      .padStart(2, '0')

  return `#${blend(1)}${blend(3)}${blend(5)}`
}

/** A color that breathes: quickly while something runs, slowly while it waits. */
function breathing(color: string, period: number, ms: number | undefined): string {
  return ms === undefined ? color : mix(color, REST, (1 - Math.cos((ms / period) * Math.PI * 2)) * 0.375)
}

function dotColor(status: Status, motion: Motion): Color {
  if (status === 'running') return breathing(BLUE, 1200, motion.ms)
  if (status === 'waiting' || status === 'queued') return breathing(AMBER, 2800, motion.ms)

  return COLOR[status]
}

const TICK = ['·', '•', '●']

/** The mark of a status; one that has just finished grows into its tick. */
function glyphOf(status: Status, endedFor: number | undefined): string {
  return status === 'done' && endedFor !== undefined && endedFor < 360
    ? TICK[Math.min(TICK.length - 1, Math.floor(endedFor / 120))]!
    : GLYPH[status]
}

function flash(status: Status, endedFor: number | undefined): Color | undefined {
  if (endedFor === undefined || endedFor > 900) return undefined

  return status === 'failed' ? 'diffRemovedDimmed' : status === 'done' ? 'diffAddedDimmed' : undefined
}

/** Cells a row still has to slide in, from three to none. */
function slide(seenFor: number | undefined): number {
  return seenFor === undefined || seenFor > 450 ? 0 : Math.ceil(3 * (1 - seenFor / 450) ** 2)
}

function Heading({ kit, title, note }: { kit: Kit; title: string; note: string }) {
  const { Box, Text } = kit

  return (
    <Box justifyContent="space-between" gap="sm">
      <Text weight="semibold">{title}</Text>
      <Text dimColor size="footnote" tabular wrap="truncate-end">
        {note}
      </Text>
    </Box>
  )
}

function ActionLine({ kit, action, now }: { kit: Kit; action: Action; now: number }) {
  const { Box, Text } = kit
  const isOver = action.endedAt !== undefined
  const length = (action.endedAt ?? now) - action.at

  return (
    <Box gap="sm">
      <Box width={2} flexShrink={0}>
        <Text color={action.isFailed ? 'error' : isOver ? 'success' : BLUE}>
          {action.isFailed ? '✕' : isOver ? '✓' : '●'}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} minWidth={0}>
        <Text dimColor={isOver} size="footnote" wrap="truncate-end">
          {isOver ? action.did : action.doing}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text dimColor size="footnote" tabular>
          {length >= 1000 ? clock(length) : ''}
        </Text>
      </Box>
    </Box>
  )
}

const MAIN_WORD: Record<Main['status'], string> = {
  working: 'Working',
  waiting: 'Waiting for you',
  background: 'Waiting on background work',
  idle: 'Idle',
}

const MAIN_STATUS: Record<Main['status'], Status> = {
  working: 'running',
  waiting: 'waiting',
  background: 'waiting',
  idle: 'idle',
}

function MainCard({ kit, view }: { kit: Kit; view: View }) {
  const { Box, Text } = kit
  const { board, now, motion } = view
  const { main } = board
  const status = MAIN_STATUS[main.status]
  const current = currentAction(main.actions)
  const recent = main.actions.filter(action => action.endedAt !== undefined).slice(-3)
  const isBusy = main.status === 'working' || (main.status === 'waiting' && main.isTurn)
  const elapsed =
    main.startedAt === undefined ? '' : clock((main.isTurn ? now : (main.endedAt ?? now)) - main.startedAt)

  return (
    <Box flexDirection="column">
      <Box gap="sm">
        <Box width={2} flexShrink={0}>
          <Text color={dotColor(status, motion)}>{GLYPH[status]}</Text>
        </Box>
        <Text weight="semibold">Main agent</Text>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text color={COLOR[status]} wrap="truncate-end">
            {main.waitingFor ?? MAIN_WORD[main.status]}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor tabular>
            {elapsed}
          </Text>
        </Box>
      </Box>
      <Box flexDirection="column" paddingLeft={3}>
        {main.request ? (
          <Text dimColor size="footnote" maxLines={2}>
            {main.request}
          </Text>
        ) : null}
        {recent.map(action => (
          <ActionLine kit={kit} action={action} now={now} />
        ))}
        {current ? (
          <ActionLine kit={kit} action={current} now={now} />
        ) : isBusy ? (
          <Box gap="sm">
            <Box width={2} flexShrink={0}>
              <Text color={dotColor('running', motion)}>●</Text>
            </Box>
            <Text size="footnote">Thinking</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

const STEP_LOOK: Record<Step['status'], { glyph: string; color: Color }> = {
  done: { glyph: '✓', color: 'success' },
  active: { glyph: '●', color: BLUE },
  pending: { glyph: '○', color: 'inactive' },
}

const MAX_STEPS_SHOWN = 8

/** The steps around the one under way, when there are more than fit. */
function stepsAround(steps: readonly Step[]): readonly Step[] {
  if (steps.length <= MAX_STEPS_SHOWN) return steps
  const next = steps.findIndex(step => step.status !== 'done')
  const from = Math.min(Math.max(0, (next < 0 ? steps.length : next) - 2), steps.length - MAX_STEPS_SHOWN)

  return steps.slice(from, from + MAX_STEPS_SHOWN)
}

function Plan({ kit, view }: { kit: Kit; view: View }) {
  const { Box, Text } = kit
  const { steps } = view.board
  const done = steps.filter(step => step.status === 'done').length
  const shown = stepsAround(steps)

  return (
    <Box flexDirection="column">
      <Heading kit={kit} title="Plan" note={`${done} of ${steps.length} done`} />
      {view.hasFineRows ? (
        <Box height={0.3} width="100%" backgroundColor="promptBorder" marginY="xs">
          <Box height={0.3} width={`${Math.round((done / steps.length) * 100)}%`} backgroundColor="success" />
        </Box>
      ) : null}
      {shown.map(step => (
        <Box gap="sm">
          <Box width={2} flexShrink={0}>
            <Text color={step.status === 'active' ? dotColor('running', view.motion) : STEP_LOOK[step.status].color}>
              {STEP_LOOK[step.status].glyph}
            </Text>
          </Box>
          <Box flexShrink={1} minWidth={0}>
            <Text dimColor={step.status !== 'active'} wrap="truncate-end">
              {step.status === 'active' ? (step.doing ?? step.text) : step.text}
            </Text>
          </Box>
        </Box>
      ))}
      {shown.length < steps.length ? (
        <Text dimColor size="footnote">
          {steps.length - shown.length} more steps not shown
        </Text>
      ) : null}
    </Box>
  )
}

type ItemProps = {
  kit: Kit
  view: View
  id: string
  name: string
  badge?: string
  task: string
  status: Status
  depth: number
  startedAt: number
  endedAt?: number
  /** What it is doing now, on a line of its own. */
  activity?: string
  details: unknown
}

function Item(props: ItemProps) {
  const { kit, view, status, depth } = props
  const { Box, Text, Button } = kit
  const { motion, now } = view
  const endedFor = motion.sinceEnded(props.id)
  const isOpen = view.open.includes(props.id)
  const background = flash(status, endedFor)
  const open = () => view.onOpen(props.id)
  const name = (
    <Text weight="semibold" dimColor={hasEnded(status)}>
      {props.name}
    </Text>
  )
  const mark = (
    <Box width={2} flexShrink={0}>
      <Text color={dotColor(status, motion)}>{glyphOf(status, endedFor)}</Text>
    </Box>
  )

  return (
    <Box
      flexDirection="column"
      paddingLeft={depth * 2 + slide(motion.sinceSeen(props.id))}
      {...(background === undefined ? {} : { backgroundColor: background })}
    >
      <Box gap="sm">
        {view.hasCards ? (
          <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
            <Button key={`page:${props.id}`} plain label={`Open ${props.name}`} onPress={open}>
              <Box gap="sm" width="100%">
                {mark}
                <Text wrap="truncate-end">
                  {name}
                  {props.badge ? <Text color="merged">{`  ${props.badge}`}</Text> : null}
                  <Text dimColor>{`  ${props.task}`}</Text>
                </Text>
              </Box>
            </Button>
          </Box>
        ) : (
          [
            mark,
            <Button key={`page:${props.id}`} plain onPress={open}>
              {name}
            </Button>,
            props.badge ? (
              <Text color="merged" size="footnote">
                {props.badge}
              </Text>
            ) : null,
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text dimColor wrap="truncate-end">
                {props.task}
              </Text>
            </Box>,
          ]
        )}
        <Box flexShrink={0}>
          <Text dimColor tabular>
            {clock((props.endedAt ?? now) - props.startedAt)}
          </Text>
        </Box>
        <Button
          key={`open:${props.id}`}
          plain
          dimColor
          label={`${isOpen ? 'Hide' : 'Show'} details of ${props.name}`}
          onPress={() => view.onToggle(props.id)}
        >
          {isOpen ? '▾' : '▸'}
        </Button>
      </Box>
      {props.activity && !isOpen ? (
        <Box paddingLeft={3}>
          <Text size="footnote" dimColor wrap="truncate-end">
            {props.activity}
          </Text>
        </Box>
      ) : null}
      {isOpen ? (
        <Box flexDirection="column" paddingLeft={3}>
          {props.details as never}
        </Box>
      ) : null}
    </Box>
  )
}

function agentActivity(loop: Loop): string | undefined {
  if (!isLive(loop.status)) return loop.status === 'failed' ? loop.note : undefined
  const now = currentAction(loop.actions)?.doing
  if (loop.status !== 'running') return loop.note ? `${WORD[loop.status]} · ${loop.note}` : WORD[loop.status]
  if (loop.source === 'codex' && now && loop.note) return `${loop.note} · ${now}`

  return now ?? loop.note ?? (loop.source === 'claude' ? 'Thinking' : 'Running')
}

export function agentFacts(loop: Loop): string[] {
  return [
    loop.toolCount > 0 && `${loop.toolCount} action${loop.toolCount === 1 ? '' : 's'}`,
    loop.tokens !== undefined && tokenText(loop.tokens),
    loop.model?.replace(/^claude-/, ''),
  ].filter((fact): fact is string => Boolean(fact))
}

function AgentItem({ kit, view, loop, depth }: { kit: Kit; view: View; loop: Loop; depth: number }) {
  const { Text } = kit
  const facts = [WORD[loop.status], ...agentFacts(loop)]
  const activity = agentActivity(loop)

  return (
    <Item
      kit={kit}
      view={view}
      id={loop.id}
      name={loop.name}
      {...(loop.source === 'codex' ? { badge: 'Codex' } : {})}
      task={loop.task}
      status={loop.status}
      depth={depth}
      startedAt={loop.startedAt}
      {...(loop.endedAt === undefined ? {} : { endedAt: loop.endedAt })}
      {...(activity === undefined ? {} : { activity })}
      details={[
        <Text size="footnote" dimColor>
          {facts.join(' · ')}
        </Text>,
        loop.task ? <Text size="footnote">{loop.task}</Text> : null,
        loop.note ? (
          <Text size="footnote" dimColor maxLines={3}>
            {loop.note}
          </Text>
        ) : null,
        ...loop.actions.map(action => <ActionLine kit={kit} action={action} now={view.now} />),
      ]}
    />
  )
}

export const KIND: Record<Job['kind'], string> = { shell: 'Command', monitor: 'Monitor', workflow: 'Workflow' }

function JobItem({ kit, view, job }: { kit: Kit; view: View; job: Job }) {
  const { Text } = kit
  const owner = view.board.agents.find(loop => loop.id === job.ownerId)
  const activity = isLive(job.status) ? job.lastLine : job.note

  return (
    <Item
      kit={kit}
      view={view}
      id={job.id}
      name={KIND[job.kind]}
      task={job.title}
      status={job.status}
      depth={0}
      startedAt={job.startedAt}
      {...(job.endedAt === undefined ? {} : { endedAt: job.endedAt })}
      {...(activity ? { activity } : {})}
      details={[
        <Text size="footnote" dimColor>
          {[WORD[job.status], job.note, `started by ${owner?.name ?? 'the main agent'}`].filter(Boolean).join(' · ')}
        </Text>,
        job.command ? (
          <Text size="footnote" mono maxLines={3}>
            {job.command}
          </Text>
        ) : null,
        job.lastLine ? (
          <Text size="footnote" dimColor mono maxLines={2}>
            {job.lastLine}
          </Text>
        ) : null,
      ]}
    />
  )
}

const FILTERS: readonly { id: Filter; label: string }[] = [
  { id: 'request', label: 'This request' },
  { id: 'live', label: 'Live only' },
  { id: 'all', label: 'All' },
]

const EMPTY: Record<Filter, string> = {
  request: 'No subagents or background processes for this request yet.',
  live: 'Nothing is running below the main agent.',
  all: 'No subagents or background processes in this session yet.',
}

const HAPPENING: Record<Board['happenings'][number]['tone'], Color> = {
  info: 'inactive',
  good: 'success',
  bad: 'error',
}

function ago(ms: number): string {
  return ms < 5000 ? 'now' : `${clock(ms).split(' ')[0]} ago`
}

// A drawing may take 100,000 characters in all, and a full row takes over a thousand.
const MAX_AGENT_ROWS = 40
const MAX_JOB_ROWS = 20

/** The first rows that fit, an open one taking the room of `openCost`. */
function fitting<T>(rows: readonly T[], idOf: (row: T) => string, open: readonly string[], room: number, openCost: number): T[] {
  let left = room

  return rows.filter(row => (left -= open.includes(idOf(row)) ? openCost : 1) >= 0)
}

function More({ kit, count }: { kit: Kit; count: number }) {
  const { Text } = kit

  return count > 0 ? (
    <Text dimColor size="footnote">
      {`${count} more not shown`}
    </Text>
  ) : null
}

export function drawBoard(kit: Kit, view: View) {
  const { Box, Text, Button } = kit
  const { board, filter, now } = view
  const agents = agentRows(board, filter)
  const jobs = jobRows(board, filter)
  const shownAgents = fitting(agents, row => row.loop.id, view.open, MAX_AGENT_ROWS, 6)
  const shownJobs = fitting(jobs, job => job.id, view.open, MAX_JOB_ROWS, 2)
  const recent = [...board.happenings].sort((a, b) => b.at - a.at).slice(0, 5)

  return (
    <Box flexDirection="column" gap={1}>
      <MainCard kit={kit} view={view} />
      {board.steps.length > 0 ? <Plan kit={kit} view={view} /> : null}
      <Box gap="sm" flexWrap="wrap">
        {FILTERS.map(({ id, label }) => (
          <Button key={`filter:${id}`} plain dimColor={id !== filter} label={label} onPress={() => view.onFilter(id)} />
        ))}
      </Box>
      {agents.length > 0 ? (
        <Box flexDirection="column">
          <Heading kit={kit} title="Subagents" note={tallyText(tally(agents.map(row => row.loop)))} />
          {shownAgents.map(row => (
            <AgentItem kit={kit} view={view} loop={row.loop} depth={row.depth} />
          ))}
          <More kit={kit} count={agents.length - shownAgents.length + (board.unlisted?.agents ?? 0)} />
        </Box>
      ) : null}
      {jobs.length > 0 ? (
        <Box flexDirection="column">
          <Heading kit={kit} title="Background processes" note={tallyText(tally(jobs))} />
          {shownJobs.map(job => (
            <JobItem kit={kit} view={view} job={job} />
          ))}
          <More kit={kit} count={jobs.length - shownJobs.length + (board.unlisted?.jobs ?? 0)} />
        </Box>
      ) : null}
      {agents.length === 0 && jobs.length === 0 ? <Text dimColor>{EMPTY[filter]}</Text> : null}
      {recent.length > 0 ? (
        <Box flexDirection="column">
          <Heading kit={kit} title="Recent" note="" />
          {recent.map(one => (
            <Box gap="sm">
              <Box width={2} flexShrink={0}>
                <Text color={HAPPENING[one.tone]}>•</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                <Text size="footnote" dimColor wrap="truncate-end">
                  {one.text}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text size="footnote" dimColor tabular>
                  {ago(now - one.at)}
                </Text>
              </Box>
            </Box>
          ))}
        </Box>
      ) : null}
    </Box>
  )
}

/** The small form of a minimized pane: what the main agent does, and how much runs below it. */
export function drawGlance(kit: Kit, view: Pick<View, 'board' | 'motion'>) {
  const { Box, Text } = kit
  const { board, motion } = view
  const { main } = board
  const below = tallyText({
    ...tally([...board.agents, ...board.jobs.filter(job => !job.isCodex)].filter(item => isLive(item.status))),
    done: 0,
    failed: 0,
    stopped: 0,
  })

  return (
    <Box flexDirection="column">
      <Box gap="sm">
        <Text color={dotColor(MAIN_STATUS[main.status], motion)}>{GLYPH[MAIN_STATUS[main.status]]}</Text>
        <Text weight="semibold" wrap="truncate-end">
          {main.waitingFor ?? MAIN_WORD[main.status]}
        </Text>
      </Box>
      <Text dimColor size="footnote" wrap="truncate-end">
        {below || currentAction(main.actions)?.doing || 'Nothing running below it'}
      </Text>
    </Box>
  )
}

/** Whether anything on the board still moves, so a drawing knows when to rest. */
export function isBoardLive(board: Board): boolean {
  return (
    board.main.status !== 'idle' ||
    board.agents.some(loop => isLive(loop.status)) ||
    board.jobs.some(job => isLive(job.status))
  )
}
