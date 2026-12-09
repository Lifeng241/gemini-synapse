const text = value => typeof value === 'string' ? value.trim() : ''
const OMITTED = '…（已截断）'

function clip(value, limit) {
  if (value.length <= limit) return value
  if (limit < OMITTED.length + 4) return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
  const available = limit - OMITTED.length
  const head = Math.ceil(available * .7)
  return value.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + OMITTED + value.slice(-(available - head)).replace(/^[\uDC00-\uDFFF]/, '')
}

function turnText(card) {
  const question = text(card.question ?? card.user)
  const answer = text(card.answer?.text ?? card.answer ?? card.assistant)
  return '问：' + question + '\n答：' + (answer || '（暂无回复）')
}

function withQuestion(intro, question, maxChars, renderContext) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 100) throw new RangeError('提示词预算不足')
  const label = '\n\n[新问题]\n'
  const value = text(question)
  if (!value) throw new Error('请输入问题')
  const tail = label + value
  const available = maxChars - intro.length - tail.length
  if (available < 0) throw new RangeError('新问题超过提示词字符预算')
  return intro + renderContext(available) + tail
}

export function buildBranchPrompt({ lineageTurns = [], userQuestion, maxChars = 12000 }) {
  return withQuestion('请参考以下按时间排列的对话上下文，并回答最后的新问题。', userQuestion, maxChars, budget => {
    const blocks = lineageTurns.map((card, i) => '\n\n[轮次 ' + (i + 1) + (i === lineageTurns.length - 1 ? ' · 分支起点' : '') + ']\n' + turnText(card))
    const kept = []
    let remaining = budget
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].length <= remaining) {
        kept.unshift(blocks[i])
        remaining -= blocks[i].length
        continue
      }
      const note = '\n\n（更早的轮次已省略）'
      if (kept.length === 0 || remaining >= 100) kept.unshift(clip(blocks[i], remaining))
      else if (remaining >= note.length) kept.unshift(note)
      break
    }
    return kept.join('')
  })
}

export function buildMergePrompt({ parentCards, userQuestion, maxChars = 12000 }) {
  if (!Array.isArray(parentCards) || parentCards.length < 2) throw new Error('请至少选择两个来源节点')
  return withQuestion('请综合以下来源，并回答最后的新问题。', userQuestion, maxChars, budget => {
    const labels = parentCards.map((card, i) => '\n\n[来源节点 ' + (i + 1) + ': ' + (clip(text(card.title).replace(/[\r\n\[\]]/g, ' '), 72) || '对话') + ']\n')
    let remaining = budget - labels.reduce((sum, label) => sum + label.length, 0)
    if (remaining < parentCards.length * 8) throw new RangeError('提示词预算不足以容纳所有来源节点')
    const contents = parentCards.map(turnText)
    const sizes = []
    for (const { value, index } of contents.map((value, index) => ({ value, index })).sort((a, b) => a.value.length - b.value.length)) {
      sizes[index] = Math.min(value.length, Math.floor(remaining / (contents.length - sizes.filter(size => size !== undefined).length)))
      remaining -= sizes[index]
    }
    return contents.map((value, i) => labels[i] + clip(value, sizes[i])).join('')
  })
}

export function normalizeExtraParents(existing = [], additions = [], selfThreadId, threadMap) {
  const get = id => threadMap?.get ? threadMap.get(id) : Object.hasOwn(threadMap ?? {}, id) ? threadMap[id] : undefined
  const self = get(selfThreadId)
  const result = []
  const keys = new Set()
  const safeSources = new Map()
  function validSource(id) {
    if (safeSources.has(id)) return safeSources.get(id)
    const visited = new Set()
    const stack = [id]
    let valid = Boolean(get(id))
    while (valid && stack.length) {
      const current = stack.pop()
      if (current === selfThreadId) { valid = false; break }
      if (visited.has(current)) continue
      visited.add(current)
      const node = get(current)
      if (node?.parentId) stack.push(node.parentId)
      for (const parent of node?.extraParents ?? []) if (parent?.threadId) stack.push(parent.threadId)
    }
    safeSources.set(id, valid)
    return valid
  }
  for (const parent of [...existing, ...additions]) {
    const { threadId, seq } = parent ?? {}
    if (typeof threadId !== 'string' || !Number.isSafeInteger(seq) || (seq < 0 && !get(threadId)?.messages?.some(message => message.kind === 'user' && message.sourceSeq === seq)) || !validSource(threadId)) continue
    if (threadId === self?.parentId && seq === self.parentSeq) continue
    const key = JSON.stringify([threadId, seq])
    if (!keys.has(key)) { keys.add(key); result.push({ threadId, seq }) }
  }
  return result
}
