import type { Board, Loop, Status } from '../types'
import { agentRows, hasEnded, isLive, jobRows } from './model'

const WIDTH = 360
const MAX_NODES = 7
const MAX_CHILDREN = 3

type Shape = 'circle' | 'hexagon' | 'square'

type Node = {
  id: string
  label: string
  shape: Shape
  status: Status
  x: number
  y: number
  r: number
  from?: { x: number; y: number; r: number }
}

const FILL: Record<Status, string> = {
  queued: '#d97706',
  running: '#3b82f6',
  waiting: '#d97706',
  idle: '#94a3b8',
  done: '#22a06b',
  failed: '#e5484d',
  stopped: '#94a3b8',
}

function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function cut(text: string, max: number): string {
  const letters = Array.from(text)

  return letters.length > max ? `${letters.slice(0, Math.max(1, max - 1)).join('')}…` : text
}

function outline(shape: Shape, x: number, y: number, r: number): string {
  if (shape === 'circle') return `<circle cx="${x}" cy="${y}" r="${r}"/>`
  if (shape === 'square') return `<rect x="${x - r}" y="${y - r}" width="${r * 2}" height="${r * 2}" rx="${r * 0.35}"/>`
  const points = [0, 1, 2, 3, 4, 5]
    .map(side => {
      const angle = (Math.PI / 3) * side - Math.PI / 2

      return `${(x + r * 1.1 * Math.cos(angle)).toFixed(1)},${(y + r * 1.1 * Math.sin(angle)).toFixed(1)}`
    })
    .join(' ')

  return `<polygon points="${points}"/>`
}

const STYLE = `
text{font:500 10px system-ui,sans-serif;fill:#64748b;text-anchor:middle}
.main{font-size:11px;font-weight:600;text-anchor:start}
.edge{fill:none;stroke:#94a3b8;stroke-width:1.5;opacity:.45}
.flow{fill:none;stroke-width:2;stroke-linecap:round;stroke-dasharray:2 10;animation:flow .9s linear infinite}
.slow{animation-duration:2.6s}
.ring{fill:none;stroke-width:2;transform-box:fill-box;transform-origin:center;opacity:.5;animation:ring 1.8s ease-out infinite}
.fade{animation:fade 2.8s ease-in-out infinite}
.mark{fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.new{transform-box:fill-box;transform-origin:center;animation:pop .45s cubic-bezier(.2,1.4,.4,1)}
.grow{stroke-dasharray:1;stroke-dashoffset:0;animation:grow .5s ease-out}
.draw{stroke-dasharray:1;stroke-dashoffset:0;animation:grow .4s ease-out}
.shake{animation:shake .4s ease-in-out}
@keyframes flow{from{stroke-dashoffset:12}to{stroke-dashoffset:0}}
@keyframes ring{from{transform:scale(1);opacity:.6}to{transform:scale(1.55);opacity:0}}
@keyframes fade{0%,100%{opacity:1}50%{opacity:.45}}
@keyframes pop{from{transform:scale(0)}to{transform:scale(1)}}
@keyframes grow{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}
@keyframes shake{25%{transform:translateX(-3px)}75%{transform:translateX(3px)}}
@media (prefers-color-scheme:dark){text{fill:#a8b3c4}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
`.replace(/\n/g, '')

/** Several agents of the general type would all read the same, so those go by their task. */
function labelOf(loop: Loop): string {
  return loop.name === 'General purpose' && loop.task !== '' ? loop.task : loop.name
}

function layout(board: Board): { nodes: Node[]; hidden: number; height: number } {
  const main: Node = {
    id: 'main',
    label: 'Main agent',
    shape: 'circle',
    status:
      board.main.status === 'working'
        ? 'running'
        : board.main.status === 'idle'
          ? 'idle'
          : 'waiting',
    x: WIDTH / 2,
    y: 26,
    r: 13,
  }
  const rows = agentRows(board, 'request')
  const childrenOf = (loop: Loop) => rows.filter(row => row.loop.parentId === loop.id).map(row => row.loop)
  const top = rows.filter(row => row.depth === 0).map(row => row.loop)
  const jobs = jobRows(board, 'request')
  // What runs comes before what is over, agents before processes.
  const first = [
    ...top.map(loop => ({ id: loop.id, label: labelOf(loop), shape: loop.source === 'codex' ? ('hexagon' as const) : ('circle' as const), status: loop.status, loop })),
    ...jobs.map(job => ({ id: job.id, label: job.title, shape: 'square' as const, status: job.status, loop: undefined })),
  ].sort((a, b) => Number(hasEnded(a.status)) - Number(hasEnded(b.status)))
  const shown = first.slice(0, MAX_NODES)
  const nodes: Node[] = [main]
  const gap = WIDTH / Math.max(1, shown.length)
  let hidden = first.length - shown.length
  let height = shown.length > 0 ? 122 : 52

  shown.forEach((one, index) => {
    const x = Math.round(gap * (index + 0.5))
    const node: Node = {
      id: one.id,
      label: cut(one.label, Math.floor((gap - 6) / 5.6)),
      shape: one.shape,
      status: one.status,
      x,
      y: 88,
      r: 10,
      from: main,
    }
    nodes.push(node)

    const below = one.loop ? childrenOf(one.loop) : []
    const kept = below.slice(0, MAX_CHILDREN)
    hidden += below.length - kept.length

    kept.forEach((loop, at) => {
      const step = Math.min(gap / kept.length, 70)
      height = 178
      nodes.push({
        id: loop.id,
        label: cut(labelOf(loop), Math.floor((step - 4) / 5.6)),
        shape: loop.source === 'codex' ? 'hexagon' : 'circle',
        status: loop.status,
        x: Math.round(x + step * (at - (kept.length - 1) / 2)),
        y: 146,
        r: 8,
        from: node,
      })
    })
  })

  return { nodes, hidden, height }
}

function drawNode(node: Node, isNew: boolean, hasJustEnded: boolean): string {
  const { x, y, r, status } = node
  const fill = FILL[status]
  const body = outline(node.shape, x, y, r)
  const mark =
    status === 'done'
      ? `<path class="mark${hasJustEnded ? ' draw' : ''}" pathLength="1" d="M${x - r * 0.4} ${y + r * 0.05}l${r * 0.3} ${r * 0.32}l${r * 0.55} ${-r * 0.62}"/>`
      : status === 'failed'
        ? `<path class="mark" d="M${x - r * 0.32} ${y - r * 0.32}l${r * 0.64} ${r * 0.64}m0 ${-r * 0.64}l${-r * 0.64} ${r * 0.64}"/>`
        : ''
  const ring = status === 'running' ? `<g class="ring" stroke="${fill}">${body}</g>` : ''
  const classes = [
    isNew ? 'new' : status === 'waiting' || status === 'queued' ? 'fade' : '',
    hasJustEnded && status === 'failed' ? 'shake' : '',
  ]
    .filter(Boolean)
    .join(' ')

  // The main agent's name goes beside it, which leaves the room below to the lines.
  const name =
    node.id === 'main'
      ? `<text class="main" x="${x + r + 12}" y="${y + 4}">${escape(node.label)}</text>`
      : `<text x="${x}" y="${y + r + 16}">${escape(node.label)}</text>`

  return `${ring}<g fill="${fill}"${classes ? ` class="${classes}"` : ''}>${body}${mark}</g>${name}`
}

function drawEdge(node: Node, isNew: boolean): string {
  if (!node.from) return ''
  // The name under a parent sits between it and its children, so an edge starts below it.
  const top = node.from.y + node.from.r + (node.from.y < 40 ? 5 : 21)
  const end = node.y - node.r - 3
  const middle = (top + end) / 2
  const d = `M${node.from.x} ${top}C${node.from.x} ${middle} ${node.x} ${middle} ${node.x} ${end}`
  const flow = isLive(node.status)
    ? `<path class="flow${node.status === 'running' ? '' : ' slow'}" stroke="${FILL[node.status]}" d="${d}"/>`
    : ''

  return `<path class="edge${isNew ? ' grow' : ''}" pathLength="1" d="${d}"/>${flow}`
}

export type MapDrawing = { key: string; source: string; alt: string; height: number; statuses: Record<string, Status> }

/**
 * The agents as a picture. It answers the same drawing until who is there or how they stand changes, so the
 * animation is not started over by every new action; what the last drawing did not have comes in moving.
 */
export function drawMap(board: Board, last: MapDrawing | undefined): MapDrawing {
  const { nodes, hidden, height } = layout(board)
  const key = JSON.stringify([nodes.map(node => [node.id, node.label, node.status, node.x]), hidden])

  if (last?.key === key) {
    return last
  }

  const isNew = (node: Node) => last !== undefined && last.statuses[node.id] === undefined
  const hasJustEnded = (node: Node) => {
    const before = last?.statuses[node.id]

    return before !== undefined && !hasEnded(before) && hasEnded(node.status)
  }
  const more = hidden > 0 ? `<text x="${WIDTH - 24}" y="30">+${hidden} more</text>` : ''
  const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}"><style>${STYLE}</style>${nodes.map(node => drawEdge(node, isNew(node))).join('')}${nodes.map(node => drawNode(node, isNew(node), hasJustEnded(node))).join('')}${more}</svg>`
  const alt = `Map of agents: ${nodes.map(node => `${node.label} ${node.status}`).join(', ')}${hidden > 0 ? `, and ${hidden} more` : ''}`

  return { key, source, alt, height, statuses: Object.fromEntries(nodes.map(node => [node.id, node.status])) }
}
