import type { Board, Entry, Job, Loop, Page, Status } from '../types'
import { agentFacts, BLUE, COLOR, GLYPH, KIND, WORD, type Kit } from './draw'
import { clock, hasEnded, isLive } from './model'

export type PageView = {
  board: Board
  page: Page
  now: number
  onBack: () => void
  onMore: () => void
  /** Absent where there is no conversation to open. */
  onView?: () => unknown
  onCopy: (title: string, surface: never) => unknown
}

/** How much shows before `Show earlier`: about what a pane holds, so the newest is in sight. */
const SHORT_ENTRIES = 12
const SHORT_LINES = 30

const MARK: Record<NonNullable<Entry['status']>, { glyph: string; color: string }> = {
  running: { glyph: '●', color: BLUE },
  done: { glyph: '✓', color: 'success' },
  failed: { glyph: '✕', color: 'error' },
}

function timeOfDay(at: number | undefined): string {
  if (at === undefined) return ''
  const date = new Date(at)

  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':')
}

/** Whether text may take more than `rows` rows of a narrow pane. */
function isTall(text: string | undefined, rows: number): boolean {
  return text !== undefined && text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 40)), 0) > rows
}

type LineProps = { kit: Kit; entry: Entry; now: number; isOver: boolean; hasTimes: boolean; isLong: boolean; isAnswer: boolean }

function EntryLine({ kit, entry, now, isOver, hasTimes, isLong, isAnswer }: LineProps) {
  const { Box, Text } = kit
  // A step with no answer when its agent ended was cut off with it.
  const isCutOff = isOver && entry.status === 'running'
  const mark = entry.status && !isCutOff ? MARK[entry.status] : { glyph: isCutOff ? '■' : '·', color: 'inactive' }
  const length =
    entry.at === undefined || isCutOff || (entry.endedAt === undefined && entry.status !== 'running')
      ? 0
      : (entry.endedAt ?? now) - entry.at
  const isStep = entry.kind === 'step'
  // What a step's title already says in full is not said again under it.
  const input = entry.input !== undefined && entry.text.endsWith(entry.input) ? undefined : entry.input

  return (
    <Box gap="sm">
      {hasTimes ? (
        <Box width={9} flexShrink={0}>
          <Text dimColor size="footnote" tabular>
            {timeOfDay(entry.at)}
          </Text>
        </Box>
      ) : null}
      <Box width={2} flexShrink={0}>
        <Text color={mark.color}>{entry.kind === 'asked' ? '›' : mark.glyph}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
        <Text
          size="footnote"
          {...(entry.kind === 'said' && entry.status === 'failed' ? { color: 'error' } : {})}
          {...(isStep ? { wrap: 'truncate-end' as const } : { maxLines: isLong || isAnswer ? 60 : 6 })}
        >
          {entry.text}
        </Text>
        {input ? (
          <Text size="footnote" mono dimColor maxLines={isLong ? 10 : 2}>
            {input}
          </Text>
        ) : null}
        {entry.output ? (
          <Text size="footnote" mono maxLines={isLong ? 40 : 3} {...(entry.status === 'failed' ? { color: 'error' } : { dimColor: true })}>
            {entry.output}
          </Text>
        ) : null}
      </Box>
      <Box flexShrink={0}>
        <Text dimColor size="footnote" tabular>
          {length >= 1000 ? clock(length) : ''}
        </Text>
      </Box>
    </Box>
  )
}

function processFacts(board: Board, job: Job): string {
  const owner = board.agents.find(loop => loop.id === job.ownerId)

  return [job.note, `started by ${owner?.name ?? 'the main agent'}`].filter(Boolean).join(' · ')
}

type Item = { name: string; badge?: string; title: string; status: Status; startedAt: number; endedAt?: number; facts: string }

function itemOf(board: Board, id: string): Item | undefined {
  const loop: Loop | undefined = board.agents.find(one => one.id === id)
  if (loop) {
    const parent = board.agents.find(one => one.id === loop.parentId)

    return {
      name: loop.name,
      ...(loop.source === 'codex' ? { badge: 'Codex' } : {}),
      title: loop.task,
      status: loop.status,
      startedAt: loop.startedAt,
      ...(loop.endedAt === undefined ? {} : { endedAt: loop.endedAt }),
      facts: [...agentFacts(loop), `started by ${parent?.name ?? 'the main agent'}`].join(' · '),
    }
  }
  const job = board.jobs.find(one => one.id === id)

  return job && { name: KIND[job.kind], title: job.title, status: job.status, startedAt: job.startedAt, ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }), facts: processFacts(board, job) }
}

/** One subagent or process on a page of its own: what it was asked, how it stands, and its log. */
export function drawPage(kit: Kit, view: PageView) {
  const { Box, Text, Button } = kit
  const { board, page, now } = view
  const item = itemOf(board, page.id)
  const back = (
    <Button key="back" plain onPress={view.onBack}>
      ← Back
    </Button>
  )

  if (!item) {
    return (
      <Box flexDirection="column" gap={1}>
        <Box>{back}</Box>
        <Text dimColor>This one is no longer listed.</Text>
      </Box>
    )
  }

  const { status } = item
  const isOver = hasEnded(status)
  const entries = page.isLong ? page.entries : page.entries.slice(-SHORT_ENTRIES)
  const lines = page.isLong ? page.lines : page.lines.slice(-SHORT_LINES)
  const hidden = page.entries.length - entries.length + page.lines.length - lines.length
  const isClipped =
    isTall(page.ask, 6) || entries.some(entry => isTall(entry.text, 6) || isTall(entry.input, 2) || isTall(entry.output, 3))
  const isEmpty = entries.length === 0 && lines.length === 0
  const hasTimes = entries.some(entry => entry.at !== undefined)
  const title = [item.name, item.title].filter(Boolean).join(' · ')
  const isCommand = board.jobs.some(job => (job.id === page.id || job.loopId === page.id) && job.command !== undefined)

  return (
    <Box flexDirection="column" gap={1}>
      <Box justifyContent="space-between" gap="sm">
        {back}
        <Box gap="sm" flexShrink={0}>
          <Text color={COLOR[status]}>{`${GLYPH[status]} ${WORD[status]}`}</Text>
          <Text dimColor tabular>
            {clock((item.endedAt ?? now) - item.startedAt)}
          </Text>
        </Box>
      </Box>
      <Box flexDirection="column">
        <Box gap="sm">
          <Text weight="semibold">{item.name}</Text>
          {item.badge ? (
            <Text color="merged" size="footnote">
              {item.badge}
            </Text>
          ) : null}
        </Box>
        {item.title ? <Text>{item.title}</Text> : null}
        <Text dimColor size="footnote">
          {item.facts}
        </Text>
      </Box>
      <Box gap="sm" flexWrap="wrap">
        {view.onView ? <Button key="view" label="Open full conversation" onPress={() => view.onView!() as never} /> : null}
        {isEmpty ? null : (
          <Button key="copy" label="Copy log" onPress={press => view.onCopy(title, press.surface as never) as never} />
        )}
      </Box>
      {page.ask && page.ask !== item.title ? (
        <Box flexDirection="column">
          <Text weight="semibold">{isCommand ? 'Command' : 'Task'}</Text>
          <Text size="footnote" mono={isCommand} maxLines={page.isLong ? 80 : 6}>
            {page.ask}
          </Text>
        </Box>
      ) : null}
      <Box flexDirection="column">
        <Text weight="semibold">Log</Text>
        {page.path ? (
          <Text dimColor size="footnote" mono wrap="truncate-middle">
            {page.path}
          </Text>
        ) : null}
        {page.note ? (
          <Text dimColor size="footnote">
            {page.note}
          </Text>
        ) : null}
        {hidden > 0 || isClipped || page.isLong ? (
          <Box>
            <Button key="more" plain dimColor onPress={view.onMore}>
              {page.isLong ? 'Show less' : hidden > 0 ? `Show ${hidden} earlier` : 'Show in full'}
            </Button>
          </Box>
        ) : null}
        {page.isCut && (page.isLong || hidden === 0) ? (
          <Text dimColor size="footnote">
            {page.path ? 'What came before is in the file.' : 'What came before is in the full conversation.'}
          </Text>
        ) : null}
        {entries.map((entry, index) => (
          <EntryLine
            kit={kit}
            entry={entry}
            now={now}
            isOver={isOver}
            hasTimes={hasTimes}
            isLong={page.isLong}
            // The last words of one that is over are its answer, shown whole.
            isAnswer={isOver && index === entries.length - 1}
          />
        ))}
        {lines.length > 0 ? (
          <Text size="footnote" mono>
            {lines.join('\n')}
          </Text>
        ) : null}
        {isEmpty && !page.note ? (
          <Text dimColor size="footnote">
            {page.isLoading ? 'Reading the log' : isLive(status) ? 'Nothing written yet.' : 'It wrote nothing.'}
          </Text>
        ) : null}
      </Box>
    </Box>
  )
}
