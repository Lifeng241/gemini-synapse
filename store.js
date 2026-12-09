import { normalizeExtraParents } from './context-builder.js'

export const DATABASE_NAME = 'gemini-synapse-db'
export const DEFAULT_WORKSPACE = 'gemini'
export const bodyKey = (id, seq) => id + ':' + seq
const clone = value => structuredClone(value)
const now = () => new Date().toISOString()
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }) }
const string = value => typeof value === 'string' ? value : ''
const ident = value => typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value)
const validTurnId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const foldPrompt = value => string(value).replace(/[\s\u200b\u200e\u200f]+/g, ' ').trim()
const comparisonPrompt = value => foldPrompt(string(value).normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"'))
const legacyPrompt = prompt => prompt.replace(/^(?:You said |你说 )/i, '')
// A deleted turn can anchor a partial capture without keeping its prompt in the backup.
function promptFingerprint(prompt) {
  let forward = 2166136261
  let backward = 2166136261
  for (let i = 0; i < prompt.length; i++) {
    forward = Math.imul(forward ^ prompt.charCodeAt(i), 16777619)
    backward = Math.imul(backward ^ prompt.charCodeAt(prompt.length - i - 1), 16777619)
  }
  return prompt.length + ':' + (forward >>> 0).toString(16) + ':' + (backward >>> 0).toString(16)
}
const seq = Number.isSafeInteger
const ALIAS_LIMIT = 8
const fingerprintPattern = /^\d+:[a-f0-9]{1,8}:[a-f0-9]{1,8}$/
const aliases = (values, valid) => [...new Set(Array.isArray(values) ? values.filter(valid) : [])].slice(-ALIAS_LIMIT)
const promptAliases = values => aliases(values, value => typeof value === 'string' && fingerprintPattern.test(value))
const turnIdAliases = values => aliases(values, validTurnId)
const point = value => value && Number.isFinite(value.x) && Number.isFinite(value.y)
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : now()
const validColor = value => typeof value === 'string' && /^(?:#[a-f0-9]{6}|[1-6])$/i.test(value)
const cleanTitle = (value, fallback) => string(value).trim().slice(0, 160) || fallback
const makeWorkspace = (id, title) => ({ id, title, cwd: '', updatedAt: now(), threads: [], archivedIds: [], archivedSessionIds: [], archivedThreads: [], deletedSessionIds: [], customEdges: [], cardPositions: Object.create(null) })
const summary = ({ id, title, cwd, updatedAt, threads }) => ({ id, title, cwd, updatedAt, threadCount: threads.length })

export function geminiIdentity(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.origin !== 'https://gemini.google.com' || url.username || url.password) return null
  const match = /^\/(?:u\/\d+\/)?(?:app\/([a-z0-9_-]+)|gem\/[a-z0-9_-]+\/([a-z0-9_-]+)|notebooks\/([a-z0-9_-]+)(?:\/([a-z0-9_-]+))?)\/?$/i.exec(url.pathname)
  if (!match || /^(?:create|new)$/i.test(match[3] ?? '')) return null
  return { geminiUrl: url.origin + url.pathname.replace(/\/$/, ''), geminiSessionId: match[1] ?? match[2] ?? match[4] ?? match[3] }
}

function makeThread(workspace, input, identity) {
  return {
    id: crypto.randomUUID(), workspaceId: workspace.id, title: cleanTitle(input.title, '新会话'),
    createdAt: now(), updatedAt: now(), position: point(input.position) ? { x: input.position.x, y: input.position.y } : null,
    topicColor: validColor(input.topicColor) ? input.topicColor : null,
    geminiUrl: identity?.geminiUrl ?? null, geminiSessionId: identity?.geminiSessionId ?? null,
    // Retained as projection aliases for the upstream card and Reader renderer.
    dshSessionId: identity?.geminiSessionId ?? null, dshSessionTitle: identity ? cleanTitle(input.title, 'Gemini 对话') : null,
    parentId: null, parentSeq: null, extraParents: [], messages: [], deletedTurns: [], observedAt: 0,
  }
}

function setParents(workspace, thread, input) {
  const all = new Map(workspace.threads.map(item => [item.id, item]))
  all.set(thread.id, thread)
  const parentId = input.parentId ?? input.parentThreadId
  if (parentId != null) {
    const parent = all.get(parentId)
    const selected = input.parentSeq ?? parent?.messages.findLast(message => message.kind === 'user')?.sourceSeq
    if (!parent || !parent.messages.some(message => message.kind === 'user' && message.sourceSeq === selected) ||
      normalizeExtraParents([], [{ threadId: parentId, seq: selected }], thread.id, new Map([...all, [thread.id, { ...thread, parentId: null }]])).length === 0) fail('无效的分支来源或循环引用')
    thread.parentId = parent.id
    thread.parentSeq = selected
  }
  if (input.extraParents !== undefined && !Array.isArray(input.extraParents)) fail('来源节点无效')
  const additions = (input.extraParents ?? []).filter(parent => all.get(parent?.threadId)?.messages.some(message => message.kind === 'user' && message.sourceSeq === parent.seq))
  thread.extraParents = normalizeExtraParents(thread.extraParents, additions, thread.id, all)
}

const quoteHeader = /^>[ \t]*引用[：:][ \t]*$/

export function parseQuotedPrompt(prompt) {
  if (!quoteHeader.test(string(prompt).split(/\r?\n/, 1)[0])) return null
  const lines = prompt.replace(/\r\n/g, '\n').split('\n')
  const quotes = []
  let index = 0
  while (quoteHeader.test(lines[index] ?? '') && /^>/.test(lines[index + 1] ?? '')) {
    index++
    const block = []
    while (/^>/.test(lines[index] ?? '')) block.push(lines[index++].replace(/^>[ \t]?/, ''))
    const quote = block.join('\n').trim()
    if (quote) quotes.push(quote)
    while (index < lines.length && !lines[index].trim()) index++
  }
  return quotes.length ? { text: lines.slice(index).join('\n').trim(), quote: quotes[0], quotes, geminiPrompt: prompt } : null
}

export function formatQuotedPrompt(text, quotes) {
  return [...quotes.map(quote => '> 引用：\n' + quote.split(/\r?\n/).map(line => '> ' + line).join('\n')), text].filter(Boolean).join('\n\n')
}

function quoteMetadata(message) {
  const segments = Array.isArray(message.segments) ? message.segments.flatMap(segment => {
    if (typeof segment?.text !== 'string') return []
    if (segment.type === 'text') return [{ type: 'text', text: segment.text }]
    if (segment.type !== 'quote' || !segment.text.trim()) return []
    const result = { type: 'quote', text: segment.text }
    if (seq(segment.replyToSeq) && segment.replyToSeq < message.sourceSeq) result.replyToSeq = segment.replyToSeq
    return [result]
  }) : []
  const segmentQuotes = segments.filter(segment => segment.type === 'quote')
  const quotes = segmentQuotes.length ? segmentQuotes.map(segment => segment.text)
    : Array.isArray(message.quotes) ? message.quotes.filter(quote => typeof quote === 'string' && quote.trim()) : []
  if (!quotes.length && typeof message.quote === 'string' && message.quote.trim()) quotes.push(message.quote)
  return {
    ...(quotes.length ? { quote: quotes[0], quotes } : {}),
    ...(segments.length ? { segments } : {}),
  }
}

const normalizeQuote = text => foldPrompt(string(text).normalize('NFKC').replace(/[\u200b\u200e\u200f]/g, ''))

async function repairQuotedTurns(tx, thread) {
  let changed = false
  const earlierReplies = []
  const users = new Set()
  const normalizedBodies = new Map()
  for (const message of thread.messages) {
    if (message.kind === 'assistant' && users.has(message.sourceSeq - 1)) earlierReplies.push(message)
    if (message.kind !== 'user') continue
    users.add(message.sourceSeq)
    if (quoteHeader.test(message.text.split(/\r?\n/, 1)[0])) {
      const key = bodyKey(thread.id, message.sourceSeq)
      const body = (await tx.get('bodies', key))?.text ?? message.text
      const parsed = parseQuotedPrompt(body)
      if (parsed) {
        const { text, geminiPrompt } = parsed
        Object.assign(message, quoteMetadata({ ...parsed, ...message, quote: message.quote ?? parsed.quote }), {
          geminiPrompt: message.geminiPrompt ?? geminiPrompt, text: text.slice(0, 1600), length: text.length,
          previewOnly: text.length > 1600, bodyRevision: crypto.randomUUID(),
        })
        await tx.put('bodies', { key, threadId: thread.id, seq: message.sourceSeq, text })
        changed = true
      }
    }
    if (message.detached || seq(message.replyToSeq)) continue
    const quotes = message.quotes?.length ? message.quotes : [message.quote]
    for (const quote of quotes) {
      const needle = normalizeQuote(quote)
      if (!needle) continue
      // Prefer the closest earlier reply when the same text occurs more than once.
      for (let index = earlierReplies.length - 1; index >= 0; index--) {
        const reply = earlierReplies[index]
        if (!normalizedBodies.has(reply.sourceSeq)) {
          const body = await tx.get('bodies', bodyKey(thread.id, reply.sourceSeq))
          normalizedBodies.set(reply.sourceSeq, normalizeQuote(body?.text ?? reply.text))
        }
        if (!normalizedBodies.get(reply.sourceSeq).includes(needle)) continue
        message.replyToSeq = reply.sourceSeq - 1
        changed = true
        break
      }
      if (seq(message.replyToSeq)) break
    }
  }
  return changed
}

async function repairWorkspaceQuotes(tx, workspace) {
  let changed = false
  for (const thread of [...workspace.threads, ...(workspace.archivedThreads ?? [])]) {
    if (await repairQuotedTurns(tx, thread)) changed = true
  }
  if (changed) await saveWorkspace(tx, workspace)
  return workspace
}

async function writeMessages(tx, thread, incoming, { preserveTail = false } = {}) {
  const previous = new Map(thread.messages.map(message => [message.sourceSeq, message]))
  const next = []
  for (const message of incoming) {
    let { sourceSeq, kind, text, pending, turnId, geminiPrompt, replyToSeq } = message
    let { quote, quotes, segments } = message
    const old = previous.get(sourceSeq)
    const detached = kind === 'user' && old?.detached === true
    const key = bodyKey(thread.id, sourceSeq)
    const idHistory = turnIdAliases(old?.turnIdAliases)
    let promptHistory = promptAliases(old?.promptAliases)
    if (kind === 'user' && old && preserveTail) {
      if (turnId && old.turnId && turnId !== old.turnId) {
        if (idHistory.includes(turnId)) turnId = old.turnId
        else idHistory.push(old.turnId)
      }
      promptHistory = promptAliases([...promptHistory, ...promptEvidence(geminiPrompt ?? text).keys])
      const legacyLabel = /^(?:You said |你说 )/i.test(old.text) && !/^(?:You said |你说 )/i.test(text)
      const attachingLaunch = message.boundLaunchId && message.boundLaunchId !== old.boundLaunchId
      if (!attachingLaunch && ((message.preservePrompt && !legacyLabel) || old.quote || old.segments || old.geminiPrompt)) {
        text = (await tx.get('bodies', key))?.text ?? old.text
        geminiPrompt = old.geminiPrompt
        replyToSeq = old.replyToSeq
        quote = old.quote
        quotes = old.quotes
        segments = old.segments
      } else {
        replyToSeq ??= old.replyToSeq
      }
    }
    if (kind === 'assistant' && old?.kind === kind && preserveTail) {
      // A collapsed extract can look terminal. Only explicit terminal/revision
      // evidence can replace a longer completed body.
      if ((!text || text.length < old.length) && !message.revised) {
        text = (await tx.get('bodies', key))?.text ?? old.text
      }
      if (!old.pending && old.length && !message.revised) pending = false
    }
    if (kind === 'user') {
      const parsed = parseQuotedPrompt(geminiPrompt ?? text)
      if (parsed) {
        if (!geminiPrompt || text === geminiPrompt) text = parsed.text
        geminiPrompt ??= parsed.geminiPrompt
        // An explicit launch may already carry quotes and their original inline order.
        quotes ??= quote ? [quote] : parsed.quotes
      }
    }
    const body = old?.kind === kind && old.length === text.length && old.text === text.slice(0, 1600) ? await tx.get('bodies', key) : undefined
    const revision = body?.text === text ? old.bodyRevision : crypto.randomUUID()
    if (body?.text !== text) await tx.put('bodies', { key, threadId: thread.id, seq: sourceSeq, text })
    next.push({ kind, sourceSeq, sourceKind: kind, text: text.slice(0, 1600), length: text.length,
      at: old?.at ?? now(), bodyRevision: revision, pending: Boolean(pending), previewOnly: text.length > 1600,
      ...(kind === 'user' && (turnId || old?.turnId) ? { turnId: turnId ?? old.turnId } : {}),
      ...(kind === 'user' && idHistory.length ? { turnIdAliases: turnIdAliases(idHistory) } : {}),
      ...(kind === 'user' && promptHistory.length ? { promptAliases: promptHistory } : {}),
      ...(kind === 'user' && (message.boundLaunchId ?? old?.boundLaunchId) ? { boundLaunchId: message.boundLaunchId ?? old.boundLaunchId } : {}),
      ...(geminiPrompt ? { geminiPrompt } : {}),
      ...(detached ? { detached: true } : kind === 'user' && seq(replyToSeq) && replyToSeq < sourceSeq ? { replyToSeq } : {}),
      ...(kind === 'user' ? quoteMetadata({ sourceSeq, quote, quotes, segments }) : {}) })
    previous.delete(sourceSeq)
  }
  for (const [number, old] of previous) {
    if (preserveTail) next.push(old)
    else await tx.delete('bodies', bodyKey(thread.id, number))
  }
  next.sort((a, b) => a.sourceSeq - b.sourceSeq)
  thread.messages = next
  await repairQuotedTurns(tx, thread)
}

function fromTurns(turns, generating = false, userQuestion = '', firstIndex = 0) {
  if (!Array.isArray(turns) || turns.length > 10000) fail('对话轮次无效')
  return turns.flatMap((turn, i) => {
    const number = (firstIndex + i) * 2
    const actual = string(turn?.user ?? turn?.question).trim()
    const user = (i === 0 && userQuestion) || actual
    const turnId = validTurnId(turn?.turnId) ? turn.turnId : undefined
    const reply = string(turn?.assistant ?? turn?.answer).trim()
    if (!user) return []
    const pending = generating && i === turns.length - 1
    return [{ kind: 'user', sourceSeq: number, text: user, turnId, geminiPrompt: user !== actual ? actual : undefined }, ...(reply || pending ? [{ kind: 'assistant', sourceSeq: number + 1, text: reply, pending, revised: turn.revised === true }] : [])]
  })
}

function idbResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export function createIndexedDbBackend(factory = globalThis.indexedDB) {
  let opening
  function connect() {
    if (!factory) return Promise.reject(new Error('此浏览器无法使用 IndexedDB'))
    opening ??= new Promise((resolve, reject) => {
      const request = factory.open(DATABASE_NAME, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('workspaces', { keyPath: 'id' })
        request.result.createObjectStore('bodies', { keyPath: 'key' })
      }
      let abandoned = false
      request.onblocked = () => {
        abandoned = true
        reject(new Error('请关闭其他 Gemini 地图后重试数据库升级'))
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        if (abandoned) { db.close(); return }
        db.onversionchange = () => { db.close(); opening = undefined }
        db.onclose = () => { opening = undefined }
        resolve(db)
      }
    }).catch(error => { opening = undefined; throw error })
    return opening
  }
  return async (mode, operation, signal) => {
    signal?.throwIfAborted()
    const db = await connect()
    signal?.throwIfAborted()
    const tx = db.transaction(['workspaces', 'bodies'], mode)
    const complete = new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error ?? signal?.reason ?? new Error('数据库事务已中止'))
    })
    void complete.catch(() => {})
    const abort = () => { try { tx.abort() } catch { /* Already finished. */ } }
    signal?.addEventListener('abort', abort, { once: true })
    const facade = {
      get: (name, key) => idbResult(tx.objectStore(name).get(key)),
      all: name => idbResult(tx.objectStore(name).getAll()),
      put: (name, value) => idbResult(tx.objectStore(name).put(value)),
      delete: (name, key) => idbResult(tx.objectStore(name).delete(key)),
      clear: name => idbResult(tx.objectStore(name).clear()),
    }
    try {
      const result = await operation(facade)
      await complete
      return result
    } catch (error) {
      abort()
      await complete.catch(() => {})
      throw error
    } finally { signal?.removeEventListener('abort', abort) }
  }
}

export function createMemoryBackend() {
  let data = { workspaces: new Map(), bodies: new Map() }
  let queue = Promise.resolve()
  return (mode, operation, signal) => {
    const next = queue.then(async () => {
      signal?.throwIfAborted()
      const snapshot = mode === 'readwrite' ? clone(data) : data
      const result = await operation({
        get: async (name, key) => clone(snapshot[name].get(key)),
        all: async name => clone([...snapshot[name].values()]),
        put: async (name, value) => snapshot[name].set(value.id ?? value.key, clone(value)),
        delete: async (name, key) => snapshot[name].delete(key),
        clear: async name => snapshot[name].clear(),
      })
      signal?.throwIfAborted()
      if (mode === 'readwrite') data = snapshot
      return clone(result)
    })
    queue = next.catch(() => {})
    return next
  }
}

async function findThread(tx, id) {
  for (const workspace of await tx.all('workspaces')) {
    const thread = [...workspace.threads, ...(workspace.archivedThreads ?? [])].find(item => item.id === id)
    if (thread) return { workspace, thread }
  }
  return fail('会话不存在', 404)
}

async function requireWorkspace(tx, id) {
  const workspace = await tx.get('workspaces', id)
  if (!workspace) fail('工作区不存在', 404)
  return workspace
}

async function saveWorkspace(tx, workspace) {
  workspace.updatedAt = new Date(Math.max(Date.now(), (Date.parse(workspace.updatedAt) || 0) + 1)).toISOString()
  await tx.put('workspaces', workspace)
}

async function storedPrompt(tx, thread, message) {
  return message.geminiPrompt ?? (message.previewOnly
    ? (await tx.get('bodies', bodyKey(thread.id, message.sourceSeq)))?.text ?? message.text : message.text)
}

function promptEvidence(raw, message) {
  const prompt = legacyPrompt(comparisonPrompt(raw))
  // Gemini can strip Markdown blockquote markers from the rendered user text.
  // Compare the combined quote and question so repeated clean questions alone don't anchor.
  const unmarked = value => comparisonPrompt(string(value).replace(/^[ \t]*>[ \t]*/gm, ''))
  const quoted = /^[ \t]*(?:>[ \t]*)?引用[：:][ \t]*(?:\r?\n|$)/.test(raw)
  const authored = message?.quotes?.length ? message.quotes : message?.quote ? [message.quote] : []
  const clean = message?.geminiPrompt ? parseQuotedPrompt(raw)?.text ?? message.text : raw
  const normalized = [prompt, ...(quoted ? [unmarked(raw)] : []),
    ...(authored.length ? [unmarked(formatQuotedPrompt(clean, authored))] : [])].filter(Boolean)
  const keys = new Set([...normalized.map(promptFingerprint), ...promptAliases(message?.promptAliases)])
  // Legacy tombstones used whitespace folding without NFKC.
  for (const value of [foldPrompt(raw), legacyPrompt(foldPrompt(raw))]) if (value) keys.add(promptFingerprint(value))
  return { prompt, keys }
}

function uniqueOwners(entries) {
  const owners = new Map()
  for (const [index, ids] of entries) {
    for (const id of new Set(ids)) owners.set(id, owners.has(id) ? null : index)
  }
  return owners
}

function visibleTurns(turns) {
  const ids = uniqueOwners(turns.map((turn, index) => [index, validTurnId(turn?.turnId) ? [turn.turnId] : []]))
  return turns.map((turn, index) => ({ ...turn, turnId: ids.get(turn?.turnId) === index ? turn.turnId : undefined,
    ...promptEvidence(string(turn?.user ?? turn?.question).trim()) }))
}

function promptOverlap(a, b) {
  const plain = value => value.replace(/[\p{P}\p{Z}\p{S}]/gu, '')
  const left = plain(a), right = plain(b)
  if (!left || !right) return false
  const short = left.length < right.length ? left : right
  const long = left.length < right.length ? right : left
  return short === long || (short.length >= 8 && short.length * 1.5 >= long.length && long.includes(short))
}

async function alignCapture(tx, thread, turns, launchIndex) {
  const stored = new Map((thread.deletedTurns ?? []).map(turn => [turn.seq / 2, { deleted: true, keys: new Set(turn.promptKeys) }]))
  await Promise.all(thread.messages.filter(message => message.kind === 'user').map(async message => {
    stored.set(message.sourceSeq / 2, { ...promptEvidence(await storedPrompt(tx, thread, message), message),
      ids: [message.turnId, ...turnIdAliases(message.turnIdAliases)].filter(validTurnId) })
  }))
  if (!stored.size) return { offset: 0, stored, matched: new Map() }

  const replies = new Map(thread.messages.filter(message => message.kind === 'assistant')
    .map(message => [Math.floor(message.sourceSeq / 2), message]))
  const ids = uniqueOwners([...stored].map(([index, entry]) => [index, entry.ids ?? []]))
  const byPrompt = new Map()
  for (const [index, entry] of stored) {
    for (const key of entry.keys) {
      if (!byPrompt.has(key)) byPrompt.set(key, [])
      byPrompt.get(key).push(index)
    }
  }
  // Each visible turn gets one vote per positional hypothesis, even when its
  // wire text, parsed quote and aliases all corroborate the same slot.
  const candidates = new Map()
  for (const [index, turn] of turns.entries()) {
    const exact = new Set()
    for (const key of turn.keys) for (const slot of byPrompt.get(key) ?? []) exact.add(slot)
    const idSlot = ids.get(turn.turnId)
    // A recycled ID must not redirect a turn with an exact prompt elsewhere.
    const trustedId = idSlot != null && (!exact.size || exact.has(idSlot)) ? idSlot : null
    if (trustedId !== null) exact.add(trustedId)
    for (const slot of exact) {
      const offset = slot - index
      let candidate = candidates.get(offset)
      if (!candidate) candidates.set(offset, candidate = { offset, count: 0, ids: 0, replies: 0 })
      candidate.count++
      if (slot === trustedId) candidate.ids++
      const oldReply = replies.get(slot)
      const visibleReply = string(turn.assistant ?? turn.answer).trim()
      if (oldReply && oldReply.length === visibleReply.length && oldReply.text === visibleReply.slice(0, 1600)) candidate.replies++
    }
  }
  const ranked = [...candidates.values()].sort((a, b) => b.count - a.count || b.ids - a.ids || b.replies - a.replies)
  const [best, second] = ranked
  const diagnose = (reason, mismatchedIndices) => ({ diagnostics: { reason, visibleCount: turns.length, storedCount: stored.size, mismatchedIndices } })
  if (!best) return diagnose('no-overlap', turns.map((_, index) => index))
  const { offset } = best
  const matched = new Map()
  const mismatched = []
  for (const [index, turn] of turns.entries()) {
    const slot = index + offset
    const old = stored.get(slot)
    if (!old) continue
    if ([...turn.keys].some(key => old.keys.has(key))) matched.set(index, 'prompt')
    else if (ids.get(turn.turnId) === slot && ![...turn.keys].some(key => byPrompt.has(key))) matched.set(index, 'id')
    else mismatched.push(index)
  }
  if (second?.count === best.count && second.ids === best.ids && second.replies === best.replies) return diagnose('ambiguous-overlap', mismatched)
  for (const index of mismatched) {
    const old = stored.get(index + offset)
    const turn = turns[index]
    if (old.deleted || ids.get(turn.turnId) != null || [...turn.keys].some(key => byPrompt.has(key))) continue
    const sandwiched = matched.has(index - 1) && matched.has(index + 1)
    const neighboring = matched.has(index - 1) || matched.has(index + 1)
    const overlaps = promptOverlap(old.prompt, turns[index].prompt)
    if (sandwiched || (neighboring && (overlaps || index === launchIndex))) matched.set(index, 'drift')
  }
  // A lone prompt should not drag a disjoint window across history.
  const unresolved = mismatched.filter(index => !matched.has(index))
  if (best.count === 1 && !best.ids && unresolved.length) return diagnose('insufficient-overlap', unresolved)
  return { offset, stored, matched }
}

async function syncSession(tx, input) {
  const identity = geminiIdentity(input.geminiUrl ?? input.url)
  if (!identity) fail('会话地址无效')
  if (input.turns.length > 10000) fail('对话轮次无效')
  const recovering = input.manual === true && input.realign === true && input.latestOnly !== true
  const launch = recovering ? undefined : input.launch
  const workspaces = await tx.all('workspaces')
  const requested = workspaces.find(workspace => workspace.id === input.workspaceId)
  if (launch && !requested) fail('分支工作区已不存在', 404)
  const validWorkspace = requested ?? workspaces.find(workspace => workspace.id === DEFAULT_WORKSPACE) ?? makeWorkspace(DEFAULT_WORKSPACE, 'Gemini 工作区')
  const archived = workspaces.some(workspace => workspace.archivedSessionIds.includes(identity.geminiSessionId))
  if (archived) return { archived: true, workspaceId: validWorkspace.id }
  const suppressed = workspaces.filter(workspace => workspace.deletedSessionIds?.includes(identity.geminiSessionId))
  if (suppressed.length && (input.manual !== true || input.latestOnly === true || !input.turns.length)) {
    return { suppressed: true, workspaceId: validWorkspace.id }
  }
  const matchingWorkspace = workspaces.find(workspace => workspace.threads.some(thread => thread.geminiSessionId === identity.geminiSessionId))
  const workspace = launch ? validWorkspace : matchingWorkspace ?? validWorkspace
  if (launch && matchingWorkspace && matchingWorkspace.id !== workspace.id) fail('此 Gemini 会话已收录到其他工作区', 409)
  let thread = workspace.threads.find(thread => thread.geminiSessionId === identity.geminiSessionId)
  const followup = launch?.mode === 'continue' ? launch : null
  if (thread && launch && !followup && thread.launchId && thread.launchId !== launch.id) fail('此 Gemini 会话已关联另一条分支', 409)
  if (thread && await repairQuotedTurns(tx, thread)) await saveWorkspace(tx, workspace)
  const existingThread = thread && JSON.stringify(thread)
  const observedAt = Number.isFinite(input.observedAt) ? input.observedAt : Date.now()
  const latestOnly = input.latestOnly === true && !launch
  if (thread && observedAt < thread.observedAt) return { thread, workspaceId: workspace.id, stale: true }

  const turns = visibleTurns(input.turns)
  const proposedIndex = followup ? followup.visibleIndex ?? followup.turnCount : 0
  const launchPrompt = string(turns[proposedIndex]?.user ?? turns[proposedIndex]?.question).trim()
  const expectedLaunch = launch ? promptEvidence(string(launch.packagedPrompt)).keys : new Set()
  const launchIndex = launchPrompt && launch && (!followup || (
    identity.geminiUrl === followup.targetUrl && Number.isSafeInteger(proposedIndex) && proposedIndex >= 0 &&
    [...turns[proposedIndex].keys].some(key => expectedLaunch.has(key))
  )) ? proposedIndex : -1
  const { offset, matched, stored, diagnostics } = thread ? await alignCapture(tx, thread, turns, launchIndex)
    : { offset: 0, matched: new Map(), stored: new Map() }
  if (offset === undefined) return { workspaceId: workspace.id, unaligned: true, diagnostics }
  if (!thread) {
    if (!turns.length) return { workspaceId: workspace.id }
    thread = makeThread(workspace, { ...input, title: launch?.title || input.title, position: launch?.position }, identity)
    workspace.threads.push(thread)
  }
  if (launchIndex === 0 && !followup) {
    setParents(workspace, thread, launch)
    thread.displayQuestion = string(launch.userQuestion).trim()
    thread.launchId = launch.id
  }

  const start = latestOnly ? Math.max(0, turns.length - 1) : 0
  const storedTail = [...stored.keys()].reduce((max, index) => Math.max(max, index), -Infinity)
  const visibleTail = offset + turns.length - 1
  const generating = input.isGenerating === true && visibleTail >= storedTail
  const launchSeq = (offset + launchIndex) * 2
  const oldLaunchTurn = thread.messages.find(message => message.kind === 'user' && message.sourceSeq === launchSeq)
  // A retry can acknowledge an already-bound turn, but a follow-up may not
  // attach its quote or links to a pre-existing turn just because text repeats.
  // Another tab may capture the new user turn before the sending tab binds it.
  // Use the pre-send durable tail and the verified DOM index to finish binding it.
  const observedBeforeBinding = followup && seq(followup.knownTailSeq) && launchSeq > followup.knownTailSeq &&
    stored.has(followup.knownTailSeq / 2) && followup.visibleIndex === launchIndex &&
    matched.get(launchIndex) === 'prompt' && oldLaunchTurn && !oldLaunchTurn.boundLaunchId
  const canBind = launchIndex >= 0 && (!followup || oldLaunchTurn?.boundLaunchId === launch.id || observedBeforeBinding ||
    (followup.visibleIndex === undefined && !oldLaunchTurn) || offset + launchIndex > storedTail)
  const incoming = []
  let launchApplied = false
  let accept = false
  for (const message of fromTurns(turns.slice(start), generating, offset + start === 0 ? thread.displayQuestion : '', offset + start)) {
    const slot = Math.floor(message.sourceSeq / 2)
    const index = slot - offset
    const evidence = matched.get(index)
    if (message.kind === 'user') {
      const old = stored.get(slot)
      // Tombstones belong to mapped slots. A reused ID elsewhere must never
      // suppress a live turn, and a mismatch at the slot cannot replace it.
      accept = !old || (!old.deleted && Boolean(evidence))
      if (!accept) continue
      message.preservePrompt = evidence === 'prompt' || evidence === 'drift'
      if (canBind && message.sourceSeq === launchSeq) {
        message.text = string(launch.userQuestion).trim() || message.text
        message.geminiPrompt = launchPrompt
        message.quote = launch.quote
        message.quotes = launch.quotes
        message.segments = launch.segments
        message.boundLaunchId = launch.id
        if (followup && thread.messages.some(parent => parent.kind === 'user' && parent.sourceSeq === followup.replyToSeq)) {
          message.replyToSeq = followup.replyToSeq
        }
        launchApplied = true
      }
    }
    if (accept) incoming.push(message)
  }
  if (incoming.length === 0) return { thread: existingThread ? thread : undefined, workspaceId: workspace.id }
  const originalHead = thread.messages.find(message => message.kind === 'user')?.sourceSeq
  if (seq(originalHead) && incoming.some(message => message.kind === 'user' && message.sourceSeq < originalHead)) {
    thread.historyAnchorSeq ??= originalHead
  }
  for (const entry of suppressed) {
    entry.deletedSessionIds = entry.deletedSessionIds.filter(id => id !== identity.geminiSessionId)
    if (entry !== workspace) await saveWorkspace(tx, entry)
  }
  const captured = new Map(incoming.map(message => [message.sourceSeq, message]))
  const emptyPastStreams = new Set()
  for (const message of thread.messages) {
    if (message.kind !== 'assistant' || !message.pending || captured.has(message.sourceSeq)) continue
    // A newer turn also proves that an older stream is no longer active.
    const past = message.sourceSeq < Math.max(storedTail, visibleTail) * 2
    if (past && !message.length) {
      emptyPastStreams.add(message.sourceSeq)
      await tx.delete('bodies', bodyKey(thread.id, message.sourceSeq))
    } else if (past || captured.has(message.sourceSeq - 1)) message.pending = false
  }
  thread.messages = thread.messages.filter(message => !emptyPastStreams.has(message.sourceSeq))
  thread.observedAt = observedAt
  thread.geminiUrl = identity.geminiUrl
  if (!thread.launchId) thread.title = cleanTitle(input.title, thread.title)
  thread.dshSessionTitle = thread.title
  await writeMessages(tx, thread, incoming, { preserveTail: true })
  const old = existingThread ? JSON.parse(existingThread) : null
  const changed = !old || JSON.stringify({ ...old, observedAt }) !== JSON.stringify(thread)
  if (changed || suppressed.includes(workspace)) {
    thread.updatedAt = now()
    await saveWorkspace(tx, workspace)
  } else if (old.observedAt !== observedAt) {
    await tx.put('workspaces', workspace)
  }
  return { thread, workspaceId: workspace.id, launchApplied }
}

const allThreads = workspace => [...workspace.threads, ...(workspace.archivedThreads ?? [])]
function hasCard(thread, number) {
  if (!thread) return false
  if (number === 'empty') return !thread.geminiSessionId && !thread.messages.some(message => message.kind === 'user')
  return seq(number) && thread.messages.some(message => message.kind === 'user' && message.sourceSeq === number)
}
const sameEdge = (a, b) => a.fromThreadId === b.fromThreadId && a.fromSeq === b.fromSeq && a.toThreadId === b.toThreadId && a.toSeq === b.toSeq

function makeCustomEdge(threads, input, id = crypto.randomUUID(), createdAt = now()) {
  const { fromThreadId, fromSeq, toThreadId, toSeq } = input
  if (!hasCard(threads.get(fromThreadId), fromSeq) || !hasCard(threads.get(toThreadId), toSeq)) fail('连线卡片不存在')
  if (fromThreadId === toThreadId && fromSeq === toSeq) fail('不能连接同一张卡片')
  return { id, fromThreadId, fromSeq, toThreadId, toSeq, label: cleanTitle(input.label, ''), createdAt }
}

async function connectCards(tx, workspace, input) {
  const edge = makeCustomEdge(new Map(workspace.threads.map(thread => [thread.id, thread])), input)
  workspace.customEdges ??= []
  const duplicate = workspace.customEdges.find(item => sameEdge(item, edge))
  if (duplicate) return { edge: duplicate }
  workspace.customEdges.push(edge)
  await saveWorkspace(tx, workspace)
  return { edge }
}

async function deleteEdge(tx, workspace, input) {
  const { edgeType, edgeId, fromThreadId, fromSeq, toThreadId, toSeq } = input
  if (edgeType === 'custom') {
    const edges = workspace.customEdges ?? []
    const remaining = edges.filter(edge => edgeId ? edge.id !== edgeId : !sameEdge(edge, input))
    if (edges.length === remaining.length) fail('连线不存在', 404)
    workspace.customEdges = remaining
  } else if (edgeType === 'sequence') {
    const thread = workspace.threads.find(thread => thread.id === toThreadId)
    const turns = thread?.messages.filter(message => message.kind === 'user') ?? []
    const index = turns.findIndex(turn => turn.sourceSeq === toSeq)
    if (fromThreadId !== toThreadId || index <= 0 || turns[index].detached) fail('连线不存在', 404)
    const target = turns[index]
    const parent = turns.find(turn => turn.sourceSeq === target.replyToSeq && turn.sourceSeq < toSeq) ?? turns[index - 1]
    if (parent.sourceSeq !== fromSeq) fail('连线不存在', 404)
    target.detached = true
    delete target.replyToSeq
  } else {
    const child = workspace.threads.find(thread => thread.id === toThreadId)
    if (!child || (child.messages.find(message => message.kind === 'user')?.sourceSeq ?? 'empty') !== toSeq) fail('连线不存在', 404)
    if (edgeType === 'branch' && child.parentId === fromThreadId && child.parentSeq === fromSeq) {
      child.parentId = null
      child.parentSeq = null
    } else if (edgeType === 'mesh') {
      const remaining = child.extraParents.filter(parent => parent.threadId !== fromThreadId || parent.seq !== fromSeq)
      if (remaining.length === child.extraParents.length) fail('连线不存在', 404)
      child.extraParents = remaining
    } else fail('连线不存在', 404)
  }
  await saveWorkspace(tx, workspace)
  return {}
}

function unlinkCards(workspace, threadId, number, replacement = null) {
  const matches = (id, n) => id === threadId && (number === undefined || number === n)
  for (const child of allThreads(workspace)) {
    if (matches(child.parentId, child.parentSeq)) {
      child.parentId = replacement === null ? null : threadId
      child.parentSeq = replacement
    }
    const parents = child.extraParents.filter(parent => !matches(parent.threadId, parent.seq))
    if (replacement !== null && parents.length < child.extraParents.length &&
        !parents.some(parent => parent.threadId === threadId && parent.seq === replacement)) {
      parents.push({ threadId, seq: replacement })
    }
    child.extraParents = parents
  }
  workspace.customEdges = (workspace.customEdges ?? []).filter(edge =>
    !matches(edge.fromThreadId, edge.fromSeq) && !matches(edge.toThreadId, edge.toSeq))
  for (const key of Object.keys(workspace.cardPositions)) {
    if (number === undefined ? key.startsWith(threadId + ':') : key === threadId + ':turn:' + number) delete workspace.cardPositions[key]
  }
}

async function removeTurn(tx, workspace, thread, number, replacement = null) {
  unlinkCards(workspace, thread.id, number, replacement)
  thread.messages = thread.messages.filter(message => message.sourceSeq !== number && message.sourceSeq !== number + 1)
  await tx.delete('bodies', bodyKey(thread.id, number))
  await tx.delete('bodies', bodyKey(thread.id, number + 1))
}

async function deleteThread(tx, workspace, thread) {
  unlinkCards(workspace, thread.id)
  workspace.threads = workspace.threads.filter(item => item.id !== thread.id)
  workspace.archivedThreads = (workspace.archivedThreads ?? []).filter(item => item.id !== thread.id)
  workspace.archivedIds = workspace.archivedIds.filter(id => id !== thread.id)
  for (const message of thread.messages) await tx.delete('bodies', bodyKey(thread.id, message.sourceSeq))
  if (thread.geminiSessionId) suppressDeletedSession(workspace, thread.geminiSessionId)
  await saveWorkspace(tx, workspace)
  return { deletedThread: true }
}

function suppressDeletedSession(workspace, sessionId) {
  workspace.archivedSessionIds = workspace.archivedSessionIds.filter(id => id !== sessionId)
  workspace.deletedSessionIds = [...new Set([...(workspace.deletedSessionIds ?? []), sessionId])]
}

async function deleteCard(tx, workspace, thread, number) {
  if (!hasCard(thread, number)) fail('卡片不存在', 404)
  const users = thread.messages.filter(message => message.kind === 'user')
  if (users.length <= 1) return deleteThread(tx, workspace, thread)
  const deleted = users.find(message => message.sourceSeq === number)
  const replacement = users.findLast(message => message.sourceSeq < number)?.sourceSeq ?? null
  thread.deletedTurns ??= []
  if (thread.geminiSessionId) {
    const { keys } = promptEvidence(await storedPrompt(tx, thread, deleted), deleted)
    thread.deletedTurns.push({ seq: number, promptKeys: [...keys].slice(0, ALIAS_LIMIT + 5) })
  }
  await removeTurn(tx, workspace, thread, number, replacement)
  thread.updatedAt = now()
  await saveWorkspace(tx, workspace)
  return { deletedThread: false }
}

async function archive(tx, workspace, thread) {
  if (!workspace.threads.includes(thread)) fail('会话已归档', 409)
  const ids = new Set([thread.id])
  for (let changed = true; changed;) {
    changed = false
    for (const child of workspace.threads) if (ids.has(child.parentId) && !ids.has(child.id)) { ids.add(child.id); changed = true }
  }
  workspace.archivedThreads ??= []
  for (const item of workspace.threads.filter(item => ids.has(item.id))) {
    workspace.archivedIds.push(item.id)
    workspace.archivedThreads.push(item)
    if (item.geminiSessionId) workspace.archivedSessionIds.push(item.geminiSessionId)
  }
  workspace.threads = workspace.threads.filter(item => !ids.has(item.id))
  await saveWorkspace(tx, workspace)
  return { archivedIds: [...ids] }
}

function importBackup(raw) {
  if (raw?.format !== 'gemini-synapse' || raw.version !== 1 || !Array.isArray(raw.workspaces) || !Array.isArray(raw.bodies)) fail('备份格式无效')
  const claims = new Map()
  const workspaceIds = new Set()
  const threadIds = new Set()
  const sessions = new Set()
  const workspaces = raw.workspaces.map(input => {
    if (!ident(input?.id) || workspaceIds.has(input.id) || !Array.isArray(input.threads)) fail('备份包含无效或重复的工作区')
    workspaceIds.add(input.id)
    const ws = makeWorkspace(input.id, cleanTitle(input.title, 'Gemini 工作区'))
    ws.updatedAt = timestamp(input.updatedAt)
    for (const key of ['archivedIds', 'archivedSessionIds', 'deletedSessionIds']) ws[key] = [...new Set((Array.isArray(input[key]) ? input[key] : []).filter(ident))]
    const archived = Array.isArray(input.archivedThreads) ? input.archivedThreads : []
    const records = [...input.threads, ...archived]
    const threads = records.map(record => {
      if (!ident(record?.id) || threadIds.has(record.id) || !Array.isArray(record.messages)) fail('备份包含无效或重复的会话')
      threadIds.add(record.id)
      const identity = record.geminiUrl == null ? null : geminiIdentity(record.geminiUrl)
      if (record.geminiUrl != null && (!identity || sessions.has(identity.geminiSessionId))) fail('备份包含无效或重复的 Gemini 地址')
      if (identity) sessions.add(identity.geminiSessionId)
      const thread = makeThread(ws, record, identity)
      Object.assign(thread, { id: record.id, createdAt: timestamp(record.createdAt), updatedAt: timestamp(record.updatedAt),
        displayQuestion: string(record.displayQuestion),
        ...(seq(record.historyAnchorSeq) ? { historyAnchorSeq: record.historyAnchorSeq } : {}), launchId: ident(record.launchId) ? record.launchId : undefined })
      if (Array.isArray(record.deletedTurns)) {
        const deleted = new Map()
        for (const turn of record.deletedTurns) {
          const keys = turn?.promptKeys
          if (!seq(turn?.seq) || turn.seq % 2 || deleted.has(turn.seq) || !Array.isArray(keys) || keys.length < 1 || keys.length > ALIAS_LIMIT + 5 ||
              !keys.every(key => typeof key === 'string' && fingerprintPattern.test(key))) fail('备份包含无效的已删除卡片')
          deleted.set(turn.seq, { seq: turn.seq, promptKeys: [...keys] })
        }
        thread.deletedTurns = [...deleted.values()]
      }
      thread.messages = record.messages.map(message => {
        if (!seq(message?.sourceSeq) || !['user', 'assistant', 'error', 'tool'].includes(message.kind)) fail('备份包含无效消息')
        const key = bodyKey(thread.id, message.sourceSeq)
        if (claims.has(key)) fail('备份包含重复的消息')
        const metadata = { sourceSeq: message.sourceSeq, sourceKind: message.kind, kind: message.kind, at: timestamp(message.at), bodyRevision: crypto.randomUUID(), pending: false }
        if (message.kind === 'user' && validTurnId(message.turnId)) metadata.turnId = message.turnId
        if (message.kind === 'user' && turnIdAliases(message.turnIdAliases).length) metadata.turnIdAliases = turnIdAliases(message.turnIdAliases)
        if (message.kind === 'user' && promptAliases(message.promptAliases).length) metadata.promptAliases = promptAliases(message.promptAliases)
        if (message.kind === 'user' && typeof message.geminiPrompt === 'string') metadata.geminiPrompt = message.geminiPrompt
        if (message.kind === 'user' && message.detached === true) metadata.detached = true
        else if (message.kind === 'user' && seq(message.replyToSeq) && message.replyToSeq < message.sourceSeq) metadata.replyToSeq = message.replyToSeq
        if (message.kind === 'user') Object.assign(metadata, quoteMetadata(message))
        claims.set(key, metadata)
        return metadata
      }).sort((a, b) => a.sourceSeq - b.sourceSeq)
      if (thread.deletedTurns.some(turn => thread.messages.some(message => message.sourceSeq === turn.seq || message.sourceSeq === turn.seq + 1))) fail('备份包含冲突的已删除卡片')
      return thread
    })
    const lineage = { ...ws, threads }
    for (const [i, thread] of threads.entries()) setParents(lineage, thread, records[i])
    ws.threads = threads.slice(0, input.threads.length)
    ws.archivedThreads = threads.slice(input.threads.length)
    for (const thread of ws.archivedThreads) {
      if (!ws.archivedIds.includes(thread.id)) ws.archivedIds.push(thread.id)
      if (thread.geminiSessionId && !ws.archivedSessionIds.includes(thread.geminiSessionId)) ws.archivedSessionIds.push(thread.geminiSessionId)
    }
    if (input.customEdges !== undefined) {
      if (!Array.isArray(input.customEdges)) fail('备份包含无效连线')
      const endpoints = new Map(threads.map(thread => [thread.id, thread]))
      const ids = new Set()
      const pairs = new Set()
      for (const record of input.customEdges) {
        if (!ident(record?.id) || ids.has(record.id)) fail('备份包含无效或重复的连线')
        const edge = makeCustomEdge(endpoints, record, record.id, timestamp(record.createdAt))
        const pair = [edge.fromThreadId, edge.fromSeq, edge.toThreadId, edge.toSeq].join(':')
        if (pairs.has(pair)) fail('备份包含重复的连线')
        ids.add(edge.id)
        pairs.add(pair)
        ws.customEdges.push(edge)
      }
    }
    for (const [key, value] of Object.entries(input.cardPositions ?? {})) {
      if (/^[a-z0-9_-]+:turn:(?:empty|-?\d+)$/i.test(key) && threads.some(thread => thread.id === key.split(':')[0]) && point(value)) ws.cardPositions[key] = { x: value.x, y: value.y }
    }
    return ws
  })
  const bodies = raw.bodies.map(body => {
    const key = bodyKey(body?.threadId, body?.seq)
    const metadata = claims.get(key)
    if (!metadata || typeof body.text !== 'string') fail('备份包含无效或重复的正文')
    Object.assign(metadata, { text: body.text.slice(0, 1600), length: body.text.length, previewOnly: body.text.length > 1600 })
    claims.delete(key)
    return { key, threadId: body.threadId, seq: body.seq, text: body.text }
  })
  if (claims.size > 0) fail('备份缺少消息正文')
  return { workspaces, bodies }
}

export function createStore(backend = createIndexedDbBackend()) {
  return async function request(path, { method = 'GET', body, signal } = {}) {
    const url = new URL(path, 'https://synapse.invalid')
    if (url.origin !== 'https://synapse.invalid' || !url.pathname.startsWith('/synapse/api/')) fail('接口不存在', 404)
    let input
    try { input = (typeof body === 'string' ? JSON.parse(body) : body) ?? {} } catch { return fail('JSON 无效') }
    const [resource, id, action, ...rest] = url.pathname.slice('/synapse/api/'.length).split('/')
    if (rest.length || (id !== undefined && !ident(id))) fail('接口不存在', 404)
    const mode = method === 'GET' && resource !== 'workspaces' || id === 'query' ? 'readonly' : 'readwrite'
    return backend(mode, async tx => {
      if (resource === 'info' && id === undefined && method === 'GET') return { name: 'Gemini Synapse', version: '1.0.0', source: 'extension' }
      if (resource === 'backup' && id === undefined) {
        if (method === 'GET') return { format: 'gemini-synapse', version: 1, exportedAt: now(), workspaces: await tx.all('workspaces'), bodies: await tx.all('bodies') }
        if (method === 'POST') {
          const backup = importBackup(input)
          await tx.clear('workspaces')
          await tx.clear('bodies')
          await Promise.all([...backup.workspaces.map(value => tx.put('workspaces', value)), ...backup.bodies.map(value => tx.put('bodies', value))])
          for (const workspace of backup.workspaces) await repairWorkspaceQuotes(tx, workspace)
          return { workspaces: backup.workspaces.map(summary) }
        }
      }
      if (resource === 'workspaces') {
        if (id === undefined && method === 'GET') {
          const all = await tx.all('workspaces')
          if (all.length === 0) { const ws = makeWorkspace(DEFAULT_WORKSPACE, 'Gemini 工作区'); await tx.put('workspaces', ws); all.push(ws) }
          return { workspaces: all.map(summary) }
        }
        if (id === undefined && method === 'POST') {
          const workspace = makeWorkspace(crypto.randomUUID(), cleanTitle(input.title, '新工作区'))
          await tx.put('workspaces', workspace)
          return { workspace }
        }
        if (id && action === undefined && method === 'GET') return { workspace: await repairWorkspaceQuotes(tx, await requireWorkspace(tx, id)) }
        if (id && action === undefined && method === 'POST') {
          const workspace = await requireWorkspace(tx, id)
          const thread = makeThread(workspace, input, null)
          const incoming = fromTurns(input.turns ?? [{ user: input.question ?? input.text ?? input.title, assistant: input.answer }])
          if (!incoming.length) fail('请输入卡片内容')
          setParents(workspace, thread, input)
          await writeMessages(tx, thread, incoming)
          workspace.threads.push(thread)
          await saveWorkspace(tx, workspace)
          return { thread }
        }
        if (id && action === 'edges' && ['POST', 'DELETE'].includes(method)) {
          const workspace = await requireWorkspace(tx, id)
          return method === 'POST' ? connectCards(tx, workspace, input) : deleteEdge(tx, workspace, input)
        }
        if (id && action === 'legacy-archive' && method === 'DELETE') {
          const workspace = await requireWorkspace(tx, id)
          if (input.sessionId && workspace.archivedSessionIds.includes(input.sessionId) &&
              !workspace.archivedThreads?.some(thread => thread.geminiSessionId === input.sessionId)) suppressDeletedSession(workspace, input.sessionId)
          else if (input.threadId && workspace.archivedIds.includes(input.threadId) &&
                   !workspace.archivedThreads?.some(thread => thread.id === input.threadId)) workspace.archivedIds = workspace.archivedIds.filter(id => id !== input.threadId)
          else fail('归档记录不存在', 404)
          await saveWorkspace(tx, workspace)
          return {}
        }
        if (action === 'positions' && method === 'PATCH') {
          const workspace = await requireWorkspace(tx, id)
          if (input.reset === true) {
            workspace.cardPositions = Object.create(null)
            for (const thread of workspace.threads) thread.position = null
          } else if (input.positions !== undefined) {
            if (!input.positions || typeof input.positions !== 'object' || Array.isArray(input.positions)) fail('卡片位置无效')
            const ids = new Set()
            for (const thread of workspace.threads) {
              const users = thread.messages.filter(message => message.kind === 'user')
              for (const message of users) ids.add(thread.id + ':turn:' + message.sourceSeq)
              if (!users.length && !thread.geminiSessionId) ids.add(thread.id + ':turn:empty')
            }
            const entries = Object.entries(input.positions)
            if (entries.some(([cardId, position]) => !ids.has(cardId) || !point(position))) fail('卡片位置无效')
            for (const [cardId, { x, y }] of entries) workspace.cardPositions[cardId] = { x, y }
          } else {
            const card = /^([a-z0-9_-]+):turn:(empty|-?\d+)$/i.exec(input.cardId)
            const thread = card && workspace.threads.find(item => item.id === card[1])
            if (!card || !hasCard(thread, card[2] === 'empty' ? 'empty' : Number(card[2])) || !point(input.position)) fail('卡片位置无效')
            workspace.cardPositions[input.cardId] = { x: input.position.x, y: input.position.y }
          }
          await saveWorkspace(tx, workspace)
          return {}
        }
      }
      if (resource === 'sessions' && id === 'sync' && !action && method === 'POST') {
        const sessions = Array.isArray(input.sessions) ? input.sessions : [input]
        const results = []
        for (const session of sessions) {
          if (!Array.isArray(session?.turns)) fail('对话轮次无效')
          results.push(await syncSession(tx, session))
        }
        return { ...results.at(-1), results, workspaces: (await tx.all('workspaces')).map(summary) }
      }
      if (resource === 'reset' && id === undefined && method === 'POST') { await tx.clear('workspaces'); await tx.clear('bodies'); return { workspaces: [] } }
      if (resource === 'threads' && id === 'query' && !action && method === 'POST') {
        const ids = new Set(Array.isArray(input.sessionIds) ? input.sessionIds : [])
        return { threads: (await tx.all('workspaces')).flatMap(ws => ws.threads.filter(thread => ids.has(thread.geminiSessionId))) }
      }
      if (resource === 'threads' && id) {
        const { workspace, thread } = await findThread(tx, id)
        if (action === 'card' && method === 'DELETE') return deleteCard(tx, workspace, thread, input.seq)
        if (action === 'permanent' && method === 'DELETE') return deleteThread(tx, workspace, thread)
        if (action === 'restore' && method === 'POST') {
          if (!workspace.archivedThreads?.includes(thread)) fail('会话未归档', 409)
          workspace.archivedThreads = workspace.archivedThreads.filter(item => item.id !== thread.id)
          workspace.archivedIds = workspace.archivedIds.filter(id => id !== thread.id)
          workspace.archivedSessionIds = workspace.archivedSessionIds.filter(id => id !== thread.geminiSessionId)
          workspace.threads.push(thread)
          await saveWorkspace(tx, workspace)
          return { thread }
        }
        if (action === 'full' && method === 'GET') {
          const integer = (name, fallback, maximum) => {
            const raw = url.searchParams.get(name)
            if (raw === null) return fallback
            if (!/^\d+$/.test(raw) || !seq(Number(raw)) || Number(raw) > maximum) fail(name + ' 超出范围')
            return Number(raw)
          }
          const raw = url.searchParams.get('seqs')
          const selectors = raw === null ? thread.messages.map(message => message.sourceSeq) : [...new Set(raw.split(',').map(value => {
            if (!/^-?\d+$/.test(value) || !seq(Number(value))) fail('正文选择器无效')
            return Number(value)
          }))]
          if (raw !== null && (raw.length > 800 || selectors.length > 40)) fail('正文选择器过多')
          const cursor = integer('cursor', 0, Number.MAX_SAFE_INTEGER)
          const limit = integer('limit', 40, 40)
          if (!limit) fail('limit 必须大于 0')
          const rows = await Promise.all(selectors.slice(cursor, cursor + limit).map(number => tx.get('bodies', bodyKey(id, number))))
          const messages = Object.fromEntries(rows.filter(Boolean).map(row => [row.seq, { text: row.text }]))
          return { messages, nextCursor: cursor + limit < selectors.length ? cursor + limit : null }
        }
        if (action === 'branch' && method === 'POST') {
          const child = makeThread(workspace, input, null)
          setParents(workspace, child, { ...input, parentId: thread.id, parentSeq: input.parentSeq ?? input.atSeq })
          const incoming = fromTurns(input.turns ?? [{ user: input.question ?? input.text ?? input.title, assistant: input.answer }])
          if (incoming.length) await writeMessages(tx, child, incoming)
          workspace.threads.push(child)
          await saveWorkspace(tx, workspace)
          return { thread: child }
        }
        if (action === 'messages' && method === 'POST') {
          const wasEmpty = hasCard(thread, 'empty')
          const last = (thread.deletedTurns ?? []).reduce((max, turn) => Math.max(max, turn.seq), thread.messages.at(-1)?.sourceSeq ?? -1)
          const first = Math.floor(last / 2) + 1
          const { quote, quotes, segments } = quoteMetadata({ ...input, sourceSeq: first * 2 })
          const prompt = formatQuotedPrompt(string(input.text).trim(), quotes ?? [])
          const incoming = fromTurns([{ user: prompt, assistant: input.answer }], false, '', first)
          if (!incoming.length) fail('请输入消息')
          Object.assign(incoming[0], { quote, quotes, segments })
          if (thread.messages.some(message => message.kind === 'user' && message.sourceSeq === input.replyToSeq)) incoming[0].replyToSeq = input.replyToSeq
          if (wasEmpty) {
            const number = incoming[0].sourceSeq
            for (const edge of workspace.customEdges ?? []) {
              if (edge.fromThreadId === thread.id && edge.fromSeq === 'empty') edge.fromSeq = number
              if (edge.toThreadId === thread.id && edge.toSeq === 'empty') edge.toSeq = number
            }
            const key = thread.id + ':turn:empty'
            if (workspace.cardPositions[key]) {
              workspace.cardPositions[thread.id + ':turn:' + number] = workspace.cardPositions[key]
              delete workspace.cardPositions[key]
            }
          }
          await writeMessages(tx, thread, incoming, { preserveTail: true })
          thread.updatedAt = now()
          await saveWorkspace(tx, workspace)
          return { thread }
        }
        if (!action && method === 'PATCH') {
          if (typeof input.title === 'string') thread.title = cleanTitle(input.title, thread.title)
          if (point(input.position)) thread.position = { x: input.position.x, y: input.position.y }
          if (validColor(input.topicColor) || input.topicColor === null) thread.topicColor = input.topicColor
          if (input.parentId === null) { thread.parentId = null; thread.parentSeq = null }
          setParents(workspace, thread, input)
          thread.updatedAt = now()
          await saveWorkspace(tx, workspace)
          return { thread }
        }
        if (!action && method === 'DELETE') return archive(tx, workspace, thread)
      }
      return fail('接口不存在', 404)
    }, signal)
  }
}

export const localRequest = createStore()
