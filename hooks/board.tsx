import type { ClientSurface } from 'claude-code'

import type { Board, Filter } from '../types'
import { drawBoard, drawGlance, isBoardLive, type Motion } from './draw'
import { hasEnded } from './model'

export type LiveBoardProps = {
  board: Board
  hasFineRows: boolean
  isGlance: boolean
  /** What was chosen before a page was opened, for the list to come back to. */
  filter: Filter
  open: string[]
}

/** What the list tells the plugin as a row is pressed. */
export type Opened = { page: string; filter: Filter; open: string[] }

/** What one drawing remembers: when it first saw each item, and saw it end, on its own clock. */
type Memory = {
  seen: Record<string, number>
  ended: Record<string, number>
  isPrimed: boolean
  /** The viewer's clock less the session's, taken as each new copy arrives. */
  skew: number
  lastAt: number
  isLive: boolean
  changedAt: number
  frames: number
}

type Local = { memory: Memory; filter: Filter; open: string[] }

const FRAME = 100

const LONG_AGO = 0

/** Notes what is new in this copy of the board. The first copy is no news: nothing slides in for it. */
function remember(memory: Memory, board: Board, now: number): void {
  if (board.at !== memory.lastAt) {
    memory.lastAt = board.at
    memory.skew = now - board.at
    memory.changedAt = now
  }

  for (const item of [...board.agents, ...board.jobs]) {
    memory.seen[item.id] ??= memory.isPrimed ? now : LONG_AGO

    if (hasEnded(item.status)) {
      memory.ended[item.id] ??= memory.isPrimed ? now : LONG_AGO
    } else {
      delete memory.ended[item.id]
    }
  }

  memory.isPrimed = true
  memory.isLive = isBoardLive(board)
}

export default function LiveBoard(props: LiveBoardProps, surface: ClientSurface<Local>) {
  const now = Date.now()
  const local: Local = surface.state ?? {
    memory: {
      seen: {},
      ended: {},
      isPrimed: false,
      skew: 0,
      lastAt: -1,
      isLive: false,
      changedAt: now,
      frames: 0,
    },
    filter: props.filter,
    open: props.open,
  }
  const { memory } = local

  if (surface.state === undefined) {
    surface.setState(local)
    surface.every(FRAME, () => {
      const state = surface.state
      if (!state) return
      const isSettling = Date.now() - state.memory.changedAt < 1500
      // Ten frames a second while something moves and somebody looks, one a second for the timers, and one in five at rest.
      const isSmooth = (state.memory.isLive || isSettling) && surface.isWindowFocused && !surface.isMotionReduced
      const pace = isSmooth ? 1 : state.memory.isLive ? 10 : 50
      state.memory.frames += 1
      if (state.memory.frames % pace === 0) surface.setState({ ...state })
    })
  }

  remember(memory, props.board, now)

  const since = (at: number | undefined) => (at === undefined || at === LONG_AGO ? undefined : now - at)
  const motion: Motion = surface.isMotionReduced
    ? { ms: undefined, sinceSeen: () => undefined, sinceEnded: () => undefined }
    : { ms: now, sinceSeen: id => since(memory.seen[id]), sinceEnded: id => since(memory.ended[id]) }

  if (props.isGlance) {
    return drawGlance(surface.elements, { board: props.board, motion })
  }

  const change = (next: Partial<Local>) => surface.setState({ ...(surface.state ?? local), ...next })

  return drawBoard(surface.elements, {
    board: props.board,
    now: now - memory.skew,
    filter: local.filter,
    open: local.open,
    hasFineRows: props.hasFineRows,
    hasCards: true,
    motion,
    onFilter: filter => change({ filter }),
    onToggle: id =>
      change({ open: local.open.includes(id) ? local.open.filter(one => one !== id) : [...local.open, id] }),
    onOpen: id => surface.post({ page: id, filter: local.filter, open: local.open } satisfies Opened),
  })
}
