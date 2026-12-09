import { formatQuotedPrompt, parseQuotedPrompt } from './store.js'

const WIDTH = 330
const HEIGHT = 260
const integer = (value, fallback) => Number.isFinite(value) ? Math.round(value) : fallback
const getBody = (bodies, key) => bodies instanceof Map ? bodies.get(key) : bodies?.[key]

export function exportWorkspaceToObsidianCanvas(workspace, bodiesByKey = {}) {
  const nodes = []
  const edges = []
  const cardsByThread = new Map()
  const lookup = new Map()
  const edgesByPair = new Set()
  const threads = workspace.threads ?? []
  function messageText(thread, message) {
    if (!message) return ''
    const body = getBody(bodiesByKey, thread.id + ':' + message.sourceSeq)
    return (typeof body === 'string' ? body : body?.text) ?? message.text ?? ''
  }
  for (const [row, thread] of threads.entries()) {
    const cards = []
    for (const message of thread.messages ?? []) {
      if (message.kind === 'user') {
        const body = messageText(thread, message)
        const parsed = parseQuotedPrompt(body)
        cards.push({ seq: message.sourceSeq, replyToSeq: message.replyToSeq, detached: message.detached,
          quotes: message.quotes ?? (message.quote ? [message.quote] : parsed?.quotes), question: parsed?.text ?? body, answer: '' })
      } else if (message.kind === 'assistant' && cards.length) cards.at(-1).answer = messageText(thread, message)
    }
    if (!cards.length && !thread.geminiSessionId) cards.push({ seq: 'empty', question: thread.title, answer: '' })
    cardsByThread.set(thread.id, cards)
    const previousBySeq = new Map()
    const occupiedByColumn = new Map()
    for (const [index, card] of cards.entries()) {
      if (!card.detached) card.parent = previousBySeq.get(card.replyToSeq) ?? cards[index - 1]
      const col = card.parent ? card.parent.column + 1 : 0
      card.column = col
      previousBySeq.set(card.seq, card)
      const laneY = integer(thread.position?.y, 82 + 310 * row)
      const usedRows = occupiedByColumn.get(col) ?? new Set()
      let y = card.parent?.naturalY ?? laneY
      while (usedRows.has(y)) y += 310
      usedRows.add(y)
      occupiedByColumn.set(col, usedRows)
      card.naturalY = y
      const id = thread.id + ':turn:' + card.seq
      const position = workspace.cardPositions?.[id]
      card.node = {
        id, type: 'text', x: integer(position?.x, integer(thread.position?.x, 86) + 365 * col),
        y: integer(position?.y, y),
        width: integer(position?.width, WIDTH), height: integer(position?.height, HEIGHT),
        text: '## 问题\n\n' + formatQuotedPrompt(card.question, card.quotes ?? []) + (card.answer ? '\n\n## Gemini 回复\n\n' + card.answer : ''),
      }
      if (/^(?:#[a-f0-9]{6}|[1-6])$/i.test(thread.topicColor ?? '')) card.node.color = thread.topicColor
      nodes.push(card.node)
      lookup.set(thread.id + ':' + card.seq, card.node)
    }
  }
  function addEdge(from, to, merge = false, custom = null) {
    if (!from || !to || from.id === to.id) return
    const id = custom ? 'custom:' + custom.id : from.id + '>' + to.id
    if (edgesByPair.has(id)) return
    edgesByPair.add(id)
    const rightward = from.x + from.width / 2 <= to.x + to.width / 2
    const edge = { id, fromNode: from.id, fromSide: rightward ? 'right' : 'left', toNode: to.id, toSide: rightward ? 'left' : 'right', toEnd: 'arrow', color: '#3478f6' }
    // JSON Canvas 1.0 has no line-style field. Keep merge links distinguishable in Obsidian by label.
    if (merge) edge.label = '合流'
    if (custom?.label) edge.label = custom.label
    edges.push(edge)
  }
  for (const thread of threads) {
    const cards = cardsByThread.get(thread.id)
    if (!cards.length) continue
    for (const card of cards) addEdge(card.parent?.node, card.node)
    if (thread.parentId) addEdge(lookup.get(thread.parentId + ':' + thread.parentSeq) ?? cardsByThread.get(thread.parentId)?.at(-1)?.node, cards[0].node)
    for (const parent of thread.extraParents ?? []) addEdge(lookup.get(parent.threadId + ':' + parent.seq), cards[0].node, true)
  }
  for (const edge of workspace.customEdges ?? []) {
    addEdge(lookup.get(edge.fromThreadId + ':' + edge.fromSeq), lookup.get(edge.toThreadId + ':' + edge.toSeq), false, edge)
  }
  return { nodes, edges }
}
