import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-live',
  component: 'Pane',
  requestId: 'agent-live',
  props: {
    title: 'Agents live', isFocused: false, bodyColumns: 60, placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 }, view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

type Agent = Record<string, unknown>

/** What stands for the engine: its clock, its files, its agents. */
function engine(on: On, world: { files?: Record<string, string>; agents?: Agent[] } = {}) {
  const files = world.files ?? {}
  const clock = mock.clock(on, { now: Date.now() })
  mock.env(on, { HOME: '/home/me' })
  on('session.id', () => ({ value: 'S1' }))
  on('command.register', () => ({ value: { command: 'agent-live' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: (world.agents ?? []) as never }))
  on('fs.list', (_, e) => {
    const root = `${(e as { path?: string }).path}/`
    const names = new Set(Object.keys(files).filter(path => path.startsWith(root)).map(path => path.slice(root.length).split('/')[0]!))

    return { value: [...names].map(name => ({ name, kind: 'directory', size: 0, mtimeMs: 0, isLink: false })) as never }
  })
  on('fs.stat', (_, e) => {
    const text = files[(e as { path: string }).path]
    if (text === undefined) return { deny: 'ENOENT' }

    return { value: { kind: 'file', size: new TextEncoder().encode(text).length, mtimeMs: text.length, isLink: false, version: 1 } as never }
  })
  on('fs.read', (_, e) => {
    const { path, offset = 0, length } = e as { path: string; offset?: number; length?: number }
    const bytes = new TextEncoder().encode(files[path] ?? '')

    return { value: new TextDecoder().decode(bytes.slice(offset, length === undefined ? undefined : offset + length)) as never }
  })

  return { clock, files }
}

const start = { cwd: '/w', surface: 'desktop', isInteractive: true } as const

for (const surface of SURFACES) {
  test(`${surface}: a subagent, a command in the background and the main agent show`, async ($, on) => {
    const agents: Agent[] = []
    const { clock } = engine(on, { agents })
    on('prompt.submit', (_, e) => ({ text: e.text }) as never)
    on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }) as never)
    on('agent.spawn', () => ({ model: 'm', agentId: 'a1' }))

    await $.session.start(start)
    await $.prompt.submit({ text: 'Fix the parser', wait: false, origin: { kind: 'composer' } } as never)
    await $.turn.start({ text: 'Fix the parser', turnId: 't' })
    await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true })
    await $.agent.spawn({ prompt: 'look', description: 'Find auth code', subagentType: 'Explore' } as never)
    agents.push({ id: 'a1', type: 'Explore', description: 'Find auth code', status: 'running', label: 'Find auth code', startTime: Date.now(), tokenCount: 5000 })
    await clock.advance(1500)

    const ui = await $.ui.mount({ ...PANE, surface })
    const inside = surface === 'terminal' || surface === 'desktop' ? { in: 'board' } : {}
    const has = async (text: RegExp) => (await ui.find({ type: 'Text', text, ...inside })) !== undefined
    const settle = async () => {
      await clock.advance(200)
      if ('in' in inside) await (ui as unknown as { advance: (ms: number) => Promise<void> }).advance(200)
    }
    for (const words of [/Main agent/, /Working/, /Fix the parser/, /Explore/, /Find auth code/, /Start the dev server/, /Background processes/, /Thinking/])
      expect([String(words), await has(words)]).toEqual([String(words), true])

    // Its details open and close by a press.
    expect(await has(/5k tokens/)).toBe(false)
    await ui.press({ key: 'open:a1' })
    await settle()
    expect(await has(/5k tokens/)).toBe(true)

    // A filter leaves only what runs.
    await ui.press({ key: 'filter:live' })
    await settle()
    expect(await has(/Find auth code/)).toBe(true)
    await ui.unmount()
  })
}

test('the pane moves in the desktop app, rests on request, and has a small form', async ($, on) => {
  const { clock } = engine(on, { agents: [{ id: 'a1', type: 'Explore', description: 'Look', status: 'running', label: 'Look', startTime: Date.now() - 65_000, tokenCount: 0 }] })
  await $.session.start(start)
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Svg' })).toBeDefined()
  await ui.advance(1000)
  expect((await ui.find({ type: 'Text', text: /^1m 0\ds$/, in: 'board' }))).toBeDefined()
  await ui.setMotionReduced(true)
  await ui.advance(2000)
  expect(await ui.find({ type: 'Text', text: /Explore/, in: 'board' })).toBeDefined()
  await ui.unmount()

  const small = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' })
  expect(await small.find({ type: 'Text', text: /1 running/, in: 'board' })).toBeDefined()
  expect(await small.find({ type: 'Svg' })).toBeUndefined()
  await small.unmount()
})

test('a Codex plugin job shows under the agent that handed it over, and outlives it', async ($, on) => {
  const agents: Agent[] = [{ id: 'a1', type: 'codex:codex-rescue', description: 'Rescue the build', status: 'running', label: 'x', startTime: Date.now(), tokenCount: 1 }]
  const { clock, files } = engine(on, { agents })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'queued', stderr: '', interrupted: false } }) as never)
  await $.session.start(start)
  await clock.advance(1100)
  await $.tool.call({ tool: 'Bash', command: 'node "/p/scripts/codex-companion.mjs" task --background "fix"', agentId: 'a1' } as never)

  const log = '/data/task-1.log'
  const now = new Date().toISOString()
  const job = { id: 'task-1', sessionId: 'S1', status: 'running', phase: 'editing', kindLabel: 'rescue', summary: 'Fix the build', createdAt: now, startedAt: now, logFile: log }
  const state = '/home/me/.claude/plugins/data/codex-openai-codex/state/w-1/state.json'
  files[state] = JSON.stringify({ jobs: [job, { ...job, id: 'other', sessionId: 'S2', summary: 'Another session' }] })
  files[log] = `[${now}] Starting subagent Newton via collaboration tool: spawnAgent.\n[${now}] Running command: npm test\n`
  Object.assign(agents[0]!, { status: 'completed' })
  await clock.advance(6500)

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const has = async (text: RegExp) => (await ui.find({ type: 'Text', text })) !== undefined
  for (const words of [/Rescue job/, /^Codex$/, /Fix the build/, /Newton/, /Running npm test/, /Waiting on background work/])
    expect([String(words), await has(words)]).toEqual([String(words), true])
  expect(await has(/Another session/)).toBe(false)

  files[state] = JSON.stringify({ jobs: [{ ...job, status: 'completed', phase: 'done', completedAt: new Date().toISOString(), pad: 'xxxxxxxx' }] })
  await clock.advance(6500)
  expect(await has(/Codex Rescue job finished/)).toBe(true)
  await ui.unmount()
})

test('codex exec --json in the background is followed as it writes, and not listed twice', async ($, on) => {
  const { clock, files } = engine(on)
  const out = '/tasks/b7.output'
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b7', backgroundOutputPath: out } }) as never)
  await $.session.start(start)
  await $.tool.call({ tool: 'Bash', command: 'codex exec --json "add tests"', description: 'Codex adds tests', run_in_background: true })
  files[out] = `{"type":"thread.started","thread_id":"T"}\n{"type":"item.started","item":{"id":"i","type":"command_execution","command":"ls","status":"in_progress"}}\n{"type":"item.comp`
  await clock.advance(2500)
  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  const has = async (text: RegExp) => (await ui.find({ type: 'Text', text })) !== undefined
  expect([await has(/Exec run/), await has(/Running ls/), await has(/Background processes/)]).toEqual([true, true, false])
  await $.session.append({
    message: { type: 'user', content: [{ type: 'text', text: '<task-notification><task-id>b7</task-id><status>completed</status><summary>(exit code 0)</summary></task-notification>' }] },
    door: 'queue', origin: { kind: 'engine' }, uuid: 'u',
  } as never)
  await clock.advance(2500)
  expect(await has(/Codex Exec run finished/)).toBe(true)
  await ui.unmount()
})

test('a tool call keeps its own answer and its own failure', async ($, on) => {
  engine(on)
  on('tool.call', { tool: 'Read' }, () => ({ result: { ok: 1 } }) as never)
  on('tool.call', { tool: 'Bash' }, () => ({ deny: 'no' }))
  await $.session.start(start)
  expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).result).toEqual({ ok: 1 })
  expect((await $.tool.call({ tool: 'Bash', command: 'x' })).deny).toBe('no')
})
