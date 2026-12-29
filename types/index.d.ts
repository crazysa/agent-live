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
  /** The file its job writes its log to, where one is known. */
  logPath?: string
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
  /** The one whose page is open, kept while newer ones push the rest out. */
  pinned?: string
  /** How many the list was not even sent, for want of room. */
  unlisted?: { agents: number; jobs: number }
  /** When this copy was written, on the session's clock. */
  at: number
}

export type Filter = 'request' | 'live' | 'all'

/** One entry of a page's log: what an agent was told or said, or a step it took. */
export type Entry = {
  id: string
  kind: 'asked' | 'said' | 'step'
  text: string
  status?: 'running' | 'done' | 'failed'
  /** The command, path or arguments behind a step. */
  input?: string
  /** The start of what came back. */
  output?: string
  at?: number
  endedAt?: number
}

/** The details and the log of one subagent or process, read while its page is open. */
export type Page = {
  /** Whose it is; empty while the list shows. */
  id: string
  isLong: boolean
  isLoading: boolean
  /** The whole task or command. */
  ask?: string
  entries: Entry[]
  /** The newest lines of raw output, oldest first. */
  lines: string[]
  /** More came before what is held here. */
  isCut: boolean
  path?: string
  /** Why there is no log, or what it lacks. */
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    'agent-live': {
      board: Shaped<Board>
      filter: Filter
      open: string[]
      beat: number
      isClosed: boolean
      page: Shaped<Page>
    }
  }
}
