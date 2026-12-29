import { describe, expect, test } from 'claude-code/testing'

import { isCodexExec, isCodexPlugin, mergeCodexJob, newReader, readExecLine, readLogLine, wholeLines } from '../hooks/codex'
import { drawMap } from '../hooks/map'
import {
  agentRows, clean, clock, emptyBoard, endJob, findLoop, jobRows, mergeAgents, noteReport, phrase, readNotices,
  reconcileJobs, settleMain, startJob, startMainTurn, endMainTurn, startRequest, applyPlanCall, upsertLoop,
} from '../hooks/model'

const listed = (over: object) => ({
  id: 'a1', type: 'Explore', description: 'Find auth code', status: 'running' as const, label: 'Find auth code',
  startTime: 1000, tokenCount: 0, ...over,
})

describe('agents', () => {
  test('follow the engine list from start to end, telling each change once', () => {
    const board = emptyBoard()
    mergeAgents(board, [listed({})], 1000)
    mergeAgents(board, [listed({ status: 'waiting', tokenCount: 41000 })], 2000)
    expect(board.agents[0]!.status).toBe('waiting')
    expect(board.agents[0]!.tokens).toBe(41000)
    noteReport(board, 'a1', 'completed', 3000)
    // The list can lag the report by a moment: that must not bring the agent back.
    mergeAgents(board, [listed({ status: 'running' })], 3500)
    expect(board.agents[0]!.status).toBe('done')
    mergeAgents(board, [listed({ status: 'completed' })], 4500)
    expect(board.agents[0]!.endedAt).toBe(3000)
    expect(board.happenings.map(one => one.text)).toEqual([
      'Explore started: Find auth code', 'Explore finished: Find auth code',
    ])
  })

  test('one that is resumed runs again, and one the engine forgot is over', () => {
    const board = emptyBoard()
    mergeAgents(board, [listed({ status: 'completed' })], 1000)
    mergeAgents(board, [listed({ status: 'running' })], 9000)
    expect(board.agents[0]!.status).toBe('running')
    expect(board.agents[0]!.endedAt).toBeUndefined()
    mergeAgents(board, [], 20_000)
    expect(board.agents[0]!.status).toBe('done')
  })

  test('a finished parent stays while its child runs', () => {
    const board = emptyBoard()
    mergeAgents(board, [listed({}), listed({ id: 'a2', parentId: 'a1' })], 1000)
    noteReport(board, 'a1', 'completed', 2000)
    expect(agentRows(board, 'live').map(row => [row.loop.id, row.depth])).toEqual([['a1', 0], ['a2', 1]])
    noteReport(board, 'a2', 'failed', 2500)
    expect(agentRows(board, 'live')).toEqual([])
    startRequest(board, 'next', 5000)
    expect(agentRows(board, 'request')).toEqual([])
    expect(agentRows(board, 'all').length).toBe(2)
  })
})

describe('background processes', () => {
  const job = { id: 'b1', kind: 'shell' as const, title: 'Dev server', status: 'running' as const, startedAt: 0 }

  test('end by their notice, with the exit code of a failure', () => {
    const text = `<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command "x" failed with exit code 2</summary>\n</task-notification>`
    expect(readNotices(text)).toEqual([{ id: 'b1', status: 'failed', note: 'exit code 2' }])
    // What an agent wrote in its result is not read as a notice of its own.
    expect(readNotices('<task-notification><task-id>a</task-id><result><status>failed</status></result></task-notification>')).toEqual([])
  })

  test('gone from the list are over, and a later notice corrects how', () => {
    const board = emptyBoard()
    startJob(board, { ...job })
    reconcileJobs(board, [], 5000, true)
    expect(board.jobs[0]!.status).toBe('done')
    endJob(board, 'b1', 'failed', 5100, 'exit code 1')
    expect(board.jobs[0]!.status).toBe('failed')
    expect(endJob(board, 'b1', 'done', 5200)).toBeUndefined()
  })

  test('one only the list knows of is added', () => {
    const board = emptyBoard()
    reconcileJobs(board, [
      { id: 'x', type: 'shell', status: 'running', description: 'Build' },
      { id: 'y', type: 'subagent', status: 'running', description: 'Not a process' },
    ], 100, true)
    expect(jobRows(board, 'live').map(one => one.title)).toEqual(['Build'])
  })
})

test('the main agent waits on what runs below it once its own turn is over', () => {
  const board = emptyBoard()
  startMainTurn(board, 0)
  settleMain(board, { status: 'busy' })
  expect(board.main.status).toBe('working')
  settleMain(board, { status: 'waiting', waitingFor: 'permission prompt' })
  expect(board.main.waitingFor).toBe('Waiting for your permission')
  endMainTurn(board, 10)
  startJob(board, { id: 'b', kind: 'shell', title: 'x', status: 'running', startedAt: 0 })
  settleMain(board, { status: 'idle' })
  expect(board.main.status).toBe('background')
  endJob(board, 'b', 'done', 20)
  settleMain(board, { status: 'idle' })
  expect(board.main.status).toBe('idle')
})

test('the plan follows the to-do tools', () => {
  const board = emptyBoard()
  applyPlanCall(board, 'TaskCreate', { subject: 'Read code' }, { task: { id: '1', subject: 'Read code' } }, 0)
  applyPlanCall(board, 'TaskCreate', { subject: 'Test', activeForm: 'Testing' }, { task: { id: '2', subject: 'Test' } }, 0)
  applyPlanCall(board, 'TaskUpdate', { taskId: '1', status: 'completed' }, { success: true }, 0)
  applyPlanCall(board, 'TaskUpdate', { taskId: '2', status: 'in_progress' }, { success: true }, 0)
  expect(board.steps.map(step => step.status)).toEqual(['done', 'active'])
  startRequest(board, 'more', 1)
  expect(board.steps.length).toBe(2)
  applyPlanCall(board, 'TaskUpdate', { taskId: '2', status: 'completed' }, { success: true }, 0)
  startRequest(board, 'something new', 2)
  expect(board.steps).toEqual([])
})

test('words and times', () => {
  expect(phrase('Edit', { file_path: '/a/b/parser.ts' }).did).toBe('Edited parser.ts')
  expect(phrase('mcp__claude_ai__search_threads', {}).doing).toBe('Using claude ai: search threads')
  expect(clean('a\u001b[31mred\u001b[0m\n b')).toBe('ared b')
  expect(clean('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`)
  expect(clock(59_000)).toBe('59s')
  expect(clock(64_000)).toBe('1m 04s')
  expect(clock(3_660_000)).toBe('1h 01m')
})

describe('Codex', () => {
  test('commands that start it are told from those that only name it', () => {
    for (const yes of [
      'codex exec "fix it"', 'cd app && codex exec --json "x"', 'codex --model o4 exec "x"', 'npx @openai/codex exec x',
      'codex -c a=b --full-auto exec "x"', 'timeout 60 codex e hi', '/usr/local/bin/codex exec hi',
    ]) expect([yes, isCodexExec(yes)]).toEqual([yes, true])
    for (const no of ['codex --version', 'cat codex.md', 'grep codex exec.ts', 'ls ~/.codex/exec', 'codex login', 'git log --grep codex'])
      expect([no, isCodexExec(no)]).toEqual([no, false])
    expect(isCodexPlugin('node "/p/scripts/codex-companion.mjs" task --write "x"')).toBe(true)
    expect(isCodexPlugin('node "/p/scripts/codex-companion.mjs" status --json')).toBe(false)
  })

  test('exec events become actions, steps and subagents', () => {
    const board = emptyBoard()
    const run = upsertLoop(board, { id: 'r', source: 'codex', name: 'Exec run', task: 't' }, 0)
    const reader = newReader()
    const say = (event: object, now: number) => readExecLine(board, run, reader, JSON.stringify(event), now)
    say({ type: 'thread.started', thread_id: 'T' }, 1)
    say({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: "bash -lc 'npm test'", status: 'in_progress' } }, 2)
    expect(run.actions[0]!.doing).toBe('Running npm test')
    say({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'npm test', exit_code: 1, status: 'failed' } }, 3)
    expect(run.actions[0]!.isFailed).toBe(true)
    say({ type: 'item.completed', item: { id: 'i2', type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'T', receiver_thread_ids: ['K1'], prompt: 'Check the docs', agents_states: { K1: { status: 'running', message: null } }, status: 'completed' } }, 4)
    const child = findLoop(board, 'r/K1')!
    expect([child.status, child.task, child.parentId]).toEqual(['running', 'Check the docs', 'r'])
    say({ type: 'item.completed', item: { id: 'i3', type: 'collab_tool_call', tool: 'wait', receiver_thread_ids: ['K1'], agents_states: { K1: { status: 'completed', message: 'Docs fine' } }, status: 'completed' } }, 5)
    expect([child.status, child.note]).toEqual(['done', 'Docs fine'])
    say({ type: 'item.updated', item: { id: 'i4', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }] } }, 6)
    expect(run.note).toBe('1 of 2 steps done')
    say({ type: 'turn.completed', usage: { input_tokens: 900, output_tokens: 100 } }, 7)
    expect(run.tokens).toBe(1000)
    readExecLine(board, run, reader, 'not json {', 8)
  })

  test('the plugin log does not end a subagent when only its spawn call completed', () => {
    const board = emptyBoard()
    const job = mergeCodexJob(board, { id: 'task-1', status: 'running', phase: 'editing', kindLabel: 'rescue', summary: 'Fix it', startedAt: '2026-01-01T00:00:00Z' }, 'a1', 0)
    const reader = newReader()
    const say = (text: string) => readLogLine(board, job, reader, `[2026-01-01T00:00:05Z] ${text}`)
    say('Starting subagent Newton via collaboration tool: spawnAgent.')
    say('Subagent Newton completed.')
    const child = findLoop(board, 'codex:task-1/Newton')!
    expect(child.status).toBe('running')
    say('Subagent Newton: Looking at the parser')
    expect(child.note).toBe('Looking at the parser')
    say('Running command: npm test')
    expect(job.actions[0]!.doing).toBe('Running npm test')
    say('Command completed: npm test (exit 0)')
    expect(job.actions[0]!.endedAt).toBeDefined()
    say('Starting subagent Newton via collaboration tool: wait.')
    say('Subagent Newton completed.')
    expect(child.status).toBe('done')
    say('Starting subagent Ada via collaboration tool: spawnAgent.')
    mergeCodexJob(board, { id: 'task-1', status: 'completed', completedAt: '2026-01-01T00:01:00Z' }, 'a1', 0)
    expect(findLoop(board, 'codex:task-1/Ada')!.status).toBe('done')
    expect([job.name, job.task, job.parentId, job.status]).toEqual(['Rescue job', 'Fix it', 'a1', 'done'])
  })

  test('a line still being written waits for its end', () => {
    expect(wholeLines('é one\ntwo\nthr')).toEqual({ lines: ['é one', 'two'], bytes: 11 })
    expect(wholeLines('half')).toEqual({ lines: [], bytes: 0 })
  })
})

test('the map is redrawn only when who is there or how they stand changes', () => {
  const board = emptyBoard()
  const first = drawMap(board, undefined)
  board.main.toolCount = 9
  expect(drawMap(board, first)).toBe(first)
  mergeAgents(board, [listed({ type: 'a<b>&"c' })], 1000)
  const second = drawMap(board, first)
  expect(second.source.includes('class="new"')).toBe(true)
  expect(second.source.includes('<b>')).toBe(false)
  noteReport(board, 'a1', 'completed', 2000)
  const third = drawMap(board, second)
  expect(third.source.includes('mark draw')).toBe(true)
  expect(third.source.includes('class="new"')).toBe(false)
})
