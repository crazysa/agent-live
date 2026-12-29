export type Status =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'idle'
  | 'done'
  | 'failed'
  | 'stopped'

/** One thing an agent did or is doing. `endedAt` is absent while it runs. */
export type Action = {
  id: string
  doing: string
  did: string
  at: number
  endedAt?: number
  isFailed?: boolean
}

/** One agent below the main one: a Claude subagent, a Codex run, or a Codex run's own subagent. */
export type Loop = {
  id: string
  parentId?: string
  source: 'claude' | 'codex'
  name: string
  task: string
  status: Status
  note?: string
  startedAt: number
  endedAt?: number
  tokens?: number
  model?: string
  toolCount: number
  actions: Action[]
}

/** One background process the session started. */
export type Job = {
  id: string
  kind: 'shell' | 'monitor' | 'workflow'
  title: string
  command?: string
  status: Status
  startedAt: number
  endedAt?: number
  ownerId?: string
  note?: string
  lastLine?: string
  outputPath?: string
  /** Shown as a Codex agent instead, so the process list leaves it out. */
  isCodex?: boolean
  /** The Codex run whose output this process writes. */
  loopId?: string
  /** Its end was worked out from its absence, so a later notice may correct it. */
  isInferred?: boolean
}

export type Step = {
  id: string
  text: string
  doing?: string
  status: 'pending' | 'active' | 'done'
}

export type Happening = {
  id: string
  at: number
  text: string
  tone: 'info' | 'good' | 'bad'
}

export type Main = {
  status: 'working' | 'waiting' | 'background' | 'idle'
  waitingFor?: string
  request?: string
  requestAt: number
  isTurn: boolean
  startedAt?: number
  endedAt?: number
  toolCount: number
  actions: Action[]
}

export type Board = {
  main: Main
  agents: Loop[]
  jobs: Job[]
  steps: Step[]
  happenings: Happening[]
  /** When this copy was written, on the session's clock. */
  at: number
}

export type Filter = 'request' | 'live' | 'all'

declare module 'claude-code' {
  interface PluginState {
    'agent-live': {
      board: Shaped<Board>
      filter: Filter
      open: string[]
      beat: number
      isClosed: boolean
    }
  }
}
