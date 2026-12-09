import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { click, clickAt, findBrowser, hostButton, until, withBrowser } from './chromium.mjs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { buildBranchPrompt, buildMergePrompt, normalizeExtraParents } from '../context-builder.js'
import { exportWorkspaceToObsidianCanvas } from '../obsidian-export.js'
import { bodyKey, createIndexedDbBackend, createMemoryBackend, createStore, DEFAULT_WORKSPACE, geminiIdentity, formatQuotedPrompt, parseQuotedPrompt } from '../store.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = file => readFileSync(join(root, file), 'utf8')
const manifest = JSON.parse(read('manifest.json'))
function walk(dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '_upstream' || entry.name.startsWith('.') || entry.name === 'node_modules') return []
    const file = join(dir, entry.name)
    return entry.isDirectory() ? walk(file) : [file]
  })
}
const extensionSources = walk().filter(file => /\.(?:js|html)$/i.test(file))
const scripts = extensionSources.filter(file => file.endsWith('.js'))
const { RegionIndex, ByteLru, BodyCache, BodyLoader } = vm.runInNewContext(read('browser-cache.js') + '\nSynapseCache', { AbortController })
const route = '/synapse/api'
const call = (api, suffix, method = 'GET', body) => api(route + suffix, { method, body })
const createCard = async (api, ws, question, answer) => (await call(api, '/workspaces/' + ws, 'POST', { question, answer })).thread
const gemini = (id, user, assistant, more = {}) => ({ geminiUrl: 'https://gemini.google.com/app/' + id, title: id, turns: [{ user, assistant }], ...more })

test('node --check passes for every extension JS file', () => {
  assert.ok(scripts.length >= 7)
  for (const file of scripts) execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
})

test('manifest is MV3 and every declared resource exists', () => {
  const host = 'https://gemini.google.com/*'
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.name, 'Gemini Synapse · 网状思维地图')
  assert.equal(manifest.version, '1.0.0')
  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'activeTab'])
  assert.deepEqual(manifest.host_permissions, [host])
  assert.deepEqual(manifest.background, { service_worker: 'background.js', type: 'module' })
  assert.deepEqual(manifest.content_scripts, [{ matches: [host], js: ['content.js'], run_at: 'document_idle' }])
  const war = manifest.web_accessible_resources[0]
  assert.deepEqual(war.matches, [host])
  for (const resource of ['map.html', 'app.js', 'styles.css', 'styles-gemini.css', 'browser-cache.js', 'store.js', 'context-builder.js', 'obsidian-export.js', 'gemini-synapse-mark.svg', 'icons/*']) assert.ok(war.resources.includes(resource))
  const files = [...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon), manifest.background.service_worker, ...manifest.content_scripts.flatMap(rule => rule.js), ...war.resources.filter(value => !value.endsWith('/*'))]
  for (const file of files) assert.ok(statSync(join(root, file)).isFile(), file)
  for (const [size, file] of Object.entries(manifest.icons)) {
    const icon = readFileSync(join(root, file))
    assert.equal(icon.subarray(1, 4).toString(), 'PNG')
    assert.equal(icon.readUInt32BE(16), Number(size))
    assert.equal(icon.readUInt32BE(20), Number(size))
  }
})

test('map uses local scripts and styles and complies with MV3 CSP', () => {
  const html = read('map.html')
  const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  assert.ok(tags.length >= 2)
  for (const [, attributes, body] of tags) {
    assert.match(attributes, /\bsrc="[a-z-]+\.js"/i)
    assert.equal(body.trim(), '')
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i)
  for (const [, file] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    assert.doesNotMatch(file, /[:/]/)
    assert.ok(statSync(join(root, file)).isFile())
  }
  for (const file of scripts) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\beval\s*\(|\bnew\s+Function\s*\(/, file)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(?:fetch|importScripts)\s*\(\s*['"]https?:/i, file)
  }
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/)
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /unsafe-inline|unsafe-eval/)
})

test('extension sources avoid autofocus in cross-origin frames', () => {
  for (const file of extensionSources) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\bautofocus\b/i, file)
  }
})

test('Gemini turn scrolling has one implementation and respects reduced motion', () => {
  const content = read('content.js')
  assert.equal([...content.matchAll(/\bfunction\s+scrollToTurn\s*\(/g)].length, 1)
  assert.doesNotMatch(content, /\bconsumeScroll\b/)
  const scroll = content.match(/  function scrollToTurn\(\) \{[\s\S]*?\n  \}/)?.[0]
  assert.ok(scroll)
  for (const reduced of [false, true]) {
    const calls = []
    const sandbox = {
      scrollTarget: { until: Date.now() + 60_000, url: 'test-chat', seq: 1, turnId: 'target' },
      location: { href: 'test-chat' },
      identity: url => ({ geminiUrl: url }),
      extractTurns: () => [{ turnId: 'different' }, { turnId: 'target', responseElement: { scrollIntoView: ({ behavior }) => calls.push(behavior) } }],
      visible: Boolean,
      matchMedia: query => { assert.equal(query, '(prefers-reduced-motion: reduce)'); return { matches: reduced } },
    }
    vm.runInNewContext(scroll + '\nscrollToTurn()\nscrollToTurn()', sandbox)
    assert.deepEqual(calls, [reduced ? 'instant' : 'smooth'])
  }
})

test('Settings default to map sending and pass the saved boolean to every launch command', () => {
  const app = read('app.js')
  const preferences = app.slice(app.indexOf('const DEFAULT_PREFERENCES ='), app.indexOf('let hostTheme ='))
  const stored = new Map()
  const sandbox = {
    PREFERENCES_KEY: 'preferences', localStorage: { getItem: key => stored.get(key) ?? null },
  }
  const { DEFAULT_PREFERENCES, loadPreferences } = vm.runInNewContext(preferences + '\n;({ DEFAULT_PREFERENCES, loadPreferences })', sandbox)
  assert.equal(DEFAULT_PREFERENCES.autoSend, true)
  assert.equal(loadPreferences().autoSend, true)
  stored.set('preferences', '{"theme":"dark"}')
  assert.equal(loadPreferences().autoSend, true)
  stored.set('preferences', '{"autoSend":"true"}')
  assert.equal(loadPreferences().autoSend, true)
  stored.set('preferences', '{"autoSend":true}')
  assert.equal(loadPreferences().autoSend, true)
  stored.set('preferences', '{"autoSend":false}')
  assert.equal(loadPreferences().autoSend, false)
  assert.match(app, /function restoreDefaultPreferences\(\) \{[\s\S]*?preferences = \{ \.\.\.DEFAULT_PREFERENCES \}/)
  for (const command of ['fork-session', 'merge-branch', 'create-session', 'send-message']) {
    assert.match(app, new RegExp("bridgeRpc\\('synapse:" + command + "',\\s*\\{\\s*autoSend: preferences\\.autoSend"))
  }
})

test('Gemini launch clicks Send by default and respects explicit manual mode', async () => {
  const content = read('content.js')
  const launch = content.match(/  async function processLaunch\(\) \{[\s\S]*?\n  \}/)?.[0]
  const checked = content.match(/  function checkedLaunch\(data\) \{[\s\S]*?\n  \}/)?.[0]
  const promptKey = content.match(/  function launchPromptKey\(value\) \{[\s\S]*?\n  \}/)?.[0]
  const matchIndex = content.match(/  function launchTurnIndex\(current, record\) \{[\s\S]*?\n  \}/)?.[0]
  const matches = content.match(/  function launchMatches\(current, record\) \{[\s\S]*?\n  \}/)?.[0]
  assert.ok(launch && checked && matches)
  for (const options of [{}, { autoSend: false }, { stayInMap: false }, { autoSend: true }]) {
    const automatic = options.autoSend !== false && options.stayInMap !== false
    let clicks = 0
    let banners = 0
    let fills = 0
    const editor = { value: '', focus() {} }
    const sandbox = {
      workingLaunch: false, location: { href: 'test-chat' }, identity: () => ({ id: 'source' }),
      crypto: { randomUUID: () => 'launch' }, EDITOR_TIMEOUT: 15_000,
      launchPageReady: () => true, findEditor: () => editor, isGenerating: () => false,
      normalize: String, readEditor: input => input.value, extractTurns: () => [],
      insertText: (input, text) => { input.value = text; fills++ },
      persistLaunch: async record => { sandbox.pending = record },
      showFilled: () => { banners++ }, scheduleSnapshot: () => {},
      findSendButton: () => ({ isConnected: true, disabled: false, click: () => { clicks++ } }),
      sendConfirmed: () => clicks > 0, fallbackLaunch: () => assert.fail('Unexpected fallback'),
    }
    const result = vm.runInNewContext(launch + '\n' + checked + '\n' + promptKey + '\n' + matchIndex + '\n' + matches + '\n({ checkedLaunch, processLaunch, launchMatches })', sandbox)
    sandbox.pending = result.checkedLaunch({ type: 'synapse:fork-session', packagedPrompt: 'Prompt', parentThreadId: 'parent', parentSeq: 2, ...options })
    assert.equal(sandbox.pending.autoSend, automatic)
    assert.equal(sandbox.pending.stayInMap, automatic)
    await result.processLaunch()
    assert.equal(editor.value, 'Prompt')
    assert.equal(sandbox.pending.turnCount, 0)
    if (automatic) {
      assert.equal(clicks, 1)
      assert.equal(sandbox.pending.phase, 'submitted')
      assert.equal(banners, 0)
    } else {
      assert.equal(sandbox.pending.phase, 'filled')
      assert.equal(banners, 1)
      await result.processLaunch()
      assert.equal(fills, 1)
      assert.equal(clicks, 0)
      assert.equal(result.launchMatches({ id: 'new-chat', turns: [{ user: 'Prompt', assistant: 'Reply' }] }, sandbox.pending), true)
    }
  }
})

test('RegionIndex returns exact intersections, deduplicates, moves and deletes cards', () => {
  const index = new RegionIndex(100, 60, 50)
  const bounds = { left: -35, top: -35, right: 110, bottom: 110 }
  index.set({ id: 'near', position: { x: -30, y: -23 } })
  index.set({ id: 'straddler', position: { x: 80, y: 90 } })
  index.set({ id: 'cell-only', position: { x: 115, y: 115 } })
  assert.deepEqual(Array.from(index.query(bounds), item => item.id), ['near', 'straddler'])
  index.set({ id: 'near', position: { x: 900, y: 900 } })
  assert.deepEqual(Array.from(index.query(bounds), item => item.id), ['straddler'])
  index.delete('straddler')
  assert.equal(index.query(bounds).length, 0)
})

test('ByteLru enforces byte and entry budgets and evicts the least recently used entry', () => {
  const cache = new ByteLru(300, 2)
  assert.equal(cache.set('a', 1, 8, 'alpha'), true)
  cache.set('b', 2, 8, 'beta')
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3, 8, 'alpha')
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.set('huge', 42, 500), false)
  assert.ok(cache.bytes <= 300)
  cache.retainOwners(new Set(['beta']))
  assert.equal(cache.size, 0)
  assert.equal(cache.bytes, 0)
})

test('BodyCache expires stale revisions and retains only active threads', () => {
  const cache = new BodyCache(3000, 8)
  cache.set('t1', 0, 'r1', { text: 'old' })
  cache.set('t1', 1, 'r2', { text: 'second' })
  cache.set('t2', 0, 'r1', { text: 'other' })
  assert.equal(cache.get('t1', 0, 'r2'), undefined)
  assert.equal(cache.get('t1', 0, 'r1'), undefined)
  assert.equal(cache.get('t1', 1, 'r2').text, 'second')
  cache.retainThreads(new Set(['t2']))
  assert.equal(cache.size, 1)
  assert.equal(cache.get('t2', 0, 'r1').text, 'other')
})

test('branch context preserves ordered ancestors, target, recent turns and exact user question', () => {
  const full = buildBranchPrompt({ lineageTurns: [{ user: 'root', assistant: 'root answer' }, { question: 'target', answer: { text: 'target answer' } }], userQuestion: 'new question' })
  assert.ok(full.indexOf('root answer') < full.indexOf('target answer'))
  assert.match(full, /分支起点/)
  assert.match(full, /\[新问题\]\nnew question$/)
  const truncated = buildBranchPrompt({ lineageTurns: [{ question: 'old', answer: '文'.repeat(3000) }, { question: 'recent', answer: 'keep this whole' }, { question: 'target', answer: 'keep this as well' }], userQuestion: 'new', maxChars: 420 })
  assert.ok(truncated.length <= 420)
  assert.match(truncated, /已截断|已省略/)
  assert.match(truncated, /keep this whole/)
  assert.match(truncated, /keep this as well/)
  assert.throws(() => buildBranchPrompt({ userQuestion: 'a'.repeat(150), maxChars: 100 }), /超/)
})

test('merge context labels every source and shares the available budget', () => {
  const parentCards = ['alpha', 'beta', 'gamma'].map((title, i) => ({ title, question: 'question ' + i, answer: ['a','b','c'][i].repeat(4000) }))
  const prompt = buildMergePrompt({ parentCards, userQuestion: 'combine', maxChars: 600 })
  assert.ok(prompt.length <= 600)
  assert.match(prompt, /\[来源节点 1: alpha\]/)
  assert.match(prompt, /\[来源节点 2: beta\]/)
  assert.match(prompt, /\[来源节点 3: gamma\]/)
  assert.match(prompt, /a{80}[\s\S]*b{80}[\s\S]*c{80}/)
  assert.match(prompt, /\[新问题\]\ncombine$/)
  assert.throws(() => buildMergePrompt({ parentCards: parentCards.slice(0, 1), userQuestion: 'combine' }), /至少/)
})

test('extra parents reject missing threads, self-loops and primary or mesh cycles', () => {
  const threads = new Map(Object.entries({ root: {}, alternate: {}, self: { parentId: 'root', parentSeq: 2 }, child: { parentId: 'self' }, viaMesh: { extraParents: [{ threadId: 'child', seq: 0 }] } }))
  const existing = [{ threadId: 'alternate', seq: 0 }]
  const additions = [{ threadId: 'alternate', seq: 0 }, { threadId: 'alternate', seq: 2 }, { threadId: 'self', seq: 0 }, { threadId: 'root', seq: 2 }, { threadId: 'child', seq: 0 }, { threadId: 'viaMesh', seq: 0 }, { threadId: 'missing', seq: 0 }, { threadId: 'alternate', seq: -1 }]
  assert.deepEqual(normalizeExtraParents(existing, additions, 'self', threads), [...existing, { threadId: 'alternate', seq: 2 }])
})

const treeParents = [[1, 2], [1, 3], [2, 4], [3, 5], [5, 6], [5, 7]]
const treeCardWidth = 310
const treeCardHeight = 276
const rectanglesOverlap = (a, b) => a.x < b.x + treeCardWidth && b.x < a.x + treeCardWidth
  && a.y < b.y + treeCardHeight && b.y < a.y + treeCardHeight

function assertTreeLayout(positions, parents = treeParents) {
  for (const [from, to] of parents) {
    assert.ok(positions[to].x >= positions[from].x + treeCardWidth + 84, 'Turn ' + to + ' is right of Turn ' + from)
  }
  for (const [first, second] of [[2, 3], [6, 7]]) {
    if (!positions[first] || !positions[second]) continue
    assert.equal(positions[first].x, positions[second].x)
    assert.ok(positions[second].y >= positions[first].y + treeCardHeight + 36)
  }
  const cards = Object.entries(positions)
  for (const [index, [a, rect]] of cards.entries()) {
    for (const [b, other] of cards.slice(index + 1)) {
      assert.ok(!rectanglesOverlap(rect, other), 'Cards ' + a + ' and ' + b + ' overlap')
    }
  }
}

const figureTwoTurns = [
  { text: 'Turn 1', depth: 0 },
  { text: 'Turn 2', depth: 1, parent: 0 },
  { text: 'Turn 3', depth: 1, parent: 0, detached: true },
  { text: '详尽的解释一下这个概念', depth: 1, parent: 0, replyToSeq: 0 },
  { text: '但其实从来没有…', depth: 2, parent: 1, replyToSeq: 2 },
  { text: '是什么', depth: 2, parent: 2, replyToSeq: 4 },
  { text: '详细解释…', depth: 2, parent: 2, replyToSeq: 4 },
  { text: '怎么理解…', depth: 2, parent: 2, replyToSeq: 4 },
  { text: '举例说明一下', depth: 3, parent: 4, replyToSeq: 8 },
  { text: '这个具体指的是什么', depth: 3, parent: 6, replyToSeq: 12 },
]
const figureTwoCardId = (threadId, index) => threadId + ':turn:' + index * 2
const layoutEdge = (fromThreadId, fromSeq, toThreadId, toSeq) => ({ fromThreadId, fromSeq, toThreadId, toSeq })
const figureTwoEdge = threadId => layoutEdge(threadId, 0, threadId, 4)

function assertFigureTwoLayout(positions) {
  assert.equal(positions.length, figureTwoTurns.length)
  const root = positions[0]
  assert.deepEqual(positions.flatMap(({ x }, index) => x === root.x ? [index] : []), [0], 'only Turn 1 is in Column 0')
  for (const [index, { text, depth }] of figureTwoTurns.entries()) {
    assert.equal(positions[index].x, root.x + depth * (treeCardWidth + 96), text + ' is in Column ' + depth)
    for (const [offset, other] of positions.slice(index + 1).entries()) {
      assert.ok(!rectanglesOverlap(positions[index], other), text + ' overlaps ' + figureTwoTurns[index + offset + 1].text)
    }
    const children = figureTwoTurns.flatMap(({ parent }, child) => parent === index ? [positions[child].y] : []).sort((a, b) => a - b)
    if (!children.length) continue
    assert.ok(Math.abs(positions[index].y - (children[0] + children.at(-1)) / 2) <= 0.5, text + ' is centered beside its children')
    for (let i = 1; i < children.length; i++) assert.ok(children[i] - children[i - 1] >= treeCardHeight + 36)
  }
}

function loadConversationLayout() {
  const source = read('app.js')
  const sandbox = { state: { cardPositions: new Map(), liveReplies: new Map() },
    messagesFor: thread => thread.messages, cardQuestion: message => message.text, liveReplyMatches: () => false }
  const layout = vm.runInNewContext([
    read('browser-cache.js'),
    source.slice(source.indexOf('const CARD_WIDTH'), source.indexOf('const CAMERA_INSET_X')),
    source.slice(source.indexOf('function nearestCardSlot'), source.indexOf('function selectorValue')),
    source.slice(source.indexOf('function resolveLayoutParents'), source.indexOf('function conversationThreadScope')),
    '({ conversationCards, connectorPath, resolveLayoutParents })',
  ].join('\n'), sandbox)
  return { ...layout, state: sandbox.state }
}

test('Figure 2 tree layout places automatic, reconnected and quoted turns in four centered columns', () => {
  const { conversationCards, state } = loadConversationLayout()
  const threadId = 'figure-two'
  state.workspace = { customEdges: [figureTwoEdge(threadId)] }
  const messages = figureTwoTurns.map(({ text, detached, replyToSeq }, index) => ({
    kind: 'user', text, sourceSeq: index * 2, detached, replyToSeq,
  }))
  const cards = conversationCards([{ id: threadId, messages }])
  assert.equal(cards[1].parentId, cards[0].id)
  assert.equal(cards[2].parentId, null, 'Turn 3 stays detached from the automatic sequence')
  assert.equal(cards[3].parentId, cards[0].id)
  assertFigureTwoLayout(Array.from(cards, card => card.position))
})

test('layout preserves automatic parents, ignores unusable manual links and breaks cycles by card order', () => {
  const { resolveLayoutParents } = loadConversationLayout()
  const card = (id, parent) => ({ id: figureTwoCardId(id, 0), parentId: parent && figureTwoCardId(parent, 0) })
  const edge = (from, to) => layoutEdge(from, 0, to, 0)
  const parents = (cards, edges = []) => Object.fromEntries(resolveLayoutParents(cards, edges))
  assert.deepEqual(parents([card('a'), card('b', 'a'), card('c')], [
    edge('b', 'a'), edge('c', 'b'), edge('absent', 'c'), edge('c', 'c'), edge('a', 'c'), edge('b', 'c'),
  ]), { 'b:turn:0': 'a:turn:0', 'c:turn:0': 'a:turn:0' })
  assert.deepEqual(parents([card('a'), card('b'), card('c')], [edge('c', 'a'), edge('a', 'b'), edge('b', 'c')]),
    { 'b:turn:0': 'a:turn:0', 'c:turn:0': 'b:turn:0' })
  assert.deepEqual(parents([card('leaf', 'c'), card('a', 'c'), card('b', 'a'), card('c', 'b')]),
    { 'leaf:turn:0': 'c:turn:0', 'b:turn:0': 'a:turn:0', 'c:turn:0': 'b:turn:0' })
})

test('tree layout packs mixed branch subtrees, avoids saved collisions and uses horizontal edge endpoints', () => {
  const { conversationCards, connectorPath, state } = loadConversationLayout()
  const turn = (text, sourceSeq, replyToSeq) => ({ kind: 'user', text, sourceSeq, replyToSeq })
  const threads = [
    { id: 'root', parentId: null, messages: [turn('1', 0), turn('2', 2), turn('4', 4)] },
    { id: 'branch', parentId: 'root', parentSeq: 0, messages: [turn('3', 0), turn('5', 2), turn('6', 4), turn('7', 6, 2)] },
    { id: 'detached', parentId: null, messages: [turn('8', 0)] },
  ]
  const positions = cards => Object.fromEntries(cards.map(card => [card.question, card.position]))
  const tidy = positions(conversationCards(threads))
  assertTreeLayout(tidy)
  assert.ok(tidy[8].y >= tidy[7].y + treeCardHeight + 36, 'next root starts below the entire earlier tree')
  const path = connectorPath(tidy[5], { x: tidy[7].x, y: tidy[7].y + treeCardHeight * 2 })
  const [x1, y1, controlX1, controlY1, controlX2, controlY2, x2, y2] = path.match(/-?[\d.]+/g).map(Number)
  assert.equal(x1, tidy[5].x + treeCardWidth)
  assert.equal(x2, tidy[7].x)
  assert.equal(controlY1, y1)
  assert.equal(controlY2, y2)
  assert.ok(x1 < controlX1 && controlX1 <= controlX2 && controlX2 < x2)

  const fixedY = tidy[7].y + 900
  state.cardPositions.set('branch:turn:4', { x: tidy[6].x, y: fixedY })
  state.cardPositions.set('detached:turn:0', { x: tidy[1].x, y: tidy[1].y })
  state.cardPositions.set('root:turn:0', { x: tidy[1].x, y: tidy[1].y })
  const repaired = positions(conversationCards(threads))
  assert.equal(repaired[6].y, fixedY)
  assert.equal(repaired[7].x, repaired[6].x)
  assert.equal(Math.abs(repaired[7].y - repaired[6].y), 318)
  assert.equal(repaired[1].y, tidy[1].y)
  assert.equal(Math.abs(repaired[8].y - repaired[1].y), 318)
  const repairedCards = Object.values(repaired)
  repairedCards.forEach((rect, i) => assert.ok(repairedCards.slice(i + 1).every(other => !rectanglesOverlap(rect, other))))
})

test('Obsidian export preserves positions, full Q&A, and distinct primary and merge edges', () => {
  const message = (sourceSeq, kind, text) => ({ sourceSeq, kind, text })
  const workspace = { cardPositions: { 'root:turn:0': { x: -137.5, y: 41, width: 310, height: 276 } }, threads: [
    { id: 'root', messages: [message(0, 'user', 'preview'), message(1, 'assistant', 'short'), message(2, 'user', 'next')] },
    { id: 'alt', messages: [message(0, 'user', 'alt root')], topicColor: '#4499aa' },
    { id: 'child', parentId: 'root', parentSeq: 0, extraParents: [{ threadId: 'alt', seq: 0 }], messages: [message(0, 'user', 'child prompt')] },
  ] }
  const value = JSON.parse(JSON.stringify(exportWorkspaceToObsidianCanvas(workspace, new Map([['root:0', { text: 'full question' }], ['root:1', 'full **answer**']]))))
  assert.deepEqual(Object.keys(value), ['nodes', 'edges'])
  const ids = new Set(value.nodes.map(node => node.id))
  assert.equal(ids.size, 4)
  assert.equal(value.nodes[0].x, -137)
  assert.equal(value.nodes[0].y, 41)
  assert.match(value.nodes[0].text, /full question[\s\S]*full \*\*answer\*\*/)
  for (const node of value.nodes) {
    assert.equal(node.type, 'text')
    for (const key of ['x', 'y', 'width', 'height']) assert.ok(Number.isInteger(node[key]))
  }
  assert.deepEqual(value.edges.map(edge => [edge.fromNode, edge.toNode, edge.label, edge.color]), [
    ['root:turn:0', 'root:turn:2', undefined, '#3478f6'],
    ['root:turn:0', 'child:turn:0', undefined, '#3478f6'],
    ['alt:turn:0', 'child:turn:0', '合流', '#3478f6'],
  ])
  assert.equal(new Set(value.edges.map(edge => edge.id)).size, 3)
  for (const edge of value.edges) assert.ok(ids.has(edge.fromNode) && ids.has(edge.toNode))
  assert.match(read('styles-gemini.css'), /\.mesh-connector\s*\{[^}]*stroke-dasharray:/)
})

test('raw quoted prompts migrate on workspace read and re-anchor using full assistant bodies', async () => {
  const backend = createMemoryBackend()
  const api = createStore(backend)
  const quote = 'Look behind the preview\n for this Ａnchor.'
  const secondary = 'First reply.'
  const question = 'What follows from this?'
  const raw = formatQuotedPrompt(question, [quote, secondary])
  assert.deepEqual(parseQuotedPrompt(raw), { text: question, quote, quotes: [quote, secondary], geminiPrompt: raw })
  assert.equal(parseQuotedPrompt('> 引用：\nPlain question'), null)
  const turns = [
    { user: 'Turn 1', assistant: secondary },
    { user: 'Turn 2', assistant: 'Filler '.repeat(350) + 'Look behind the preview for this Anchor.' },
    { user: 'Turn 3', assistant: 'An unrelated intervening answer.' },
    { user: raw, assistant: 'Turn 4 reply.' },
    { user: formatQuotedPrompt('', [quote]) },
  ]
  const snapshot = gemini('unassistedQuote', '', '', { turns, observedAt: 50 })
  const { thread } = await call(api, '/sessions/sync', 'POST', snapshot)
  const fourth = thread.messages.find(message => message.sourceSeq === 6)
  assert.deepEqual([fourth.text, fourth.quotes, fourth.replyToSeq, fourth.geminiPrompt], [question, [quote, secondary], 2, raw])
  assert.equal(thread.messages.at(-1).text, '')
  assert.equal(thread.messages.at(-1).replyToSeq, 2)

  // Seed pre-upgrade rows directly to exercise workspace reads independently of imports and captures.
  const revisionBeforeRepair = await backend('readwrite', async tx => {
    const workspace = await tx.get('workspaces', DEFAULT_WORKSPACE)
    const old = workspace.threads[0].messages.find(message => message.sourceSeq === 6)
    Object.assign(old, { text: raw, length: raw.length })
    for (const key of ['quote', 'quotes', 'geminiPrompt', 'replyToSeq']) delete old[key]
    await tx.put('workspaces', workspace)
    await tx.put('bodies', { key: bodyKey(thread.id, 6), seq: 6, threadId: thread.id, text: raw })
    return workspace.updatedAt
  })
  const { workspace } = await call(api, '/workspaces/' + DEFAULT_WORKSPACE)
  assert.ok(workspace.updatedAt > revisionBeforeRepair)
  const repaired = workspace.threads[0].messages.find(message => message.sourceSeq === 6)
  assert.deepEqual([repaired.text, repaired.quote, repaired.replyToSeq, repaired.geminiPrompt], [question, quote, 2, raw])
  assert.equal((await call(api, '/threads/' + thread.id + '/full')).messages[6].text, question)
  const canvas = exportWorkspaceToObsidianCanvas(workspace)
  const nodeId = thread.id + ':turn:6'
  assert.deepEqual(canvas.edges.filter(edge => edge.toNode === nodeId).map(edge => edge.fromNode), [thread.id + ':turn:2'])
  assert.ok(canvas.nodes.find(node => node.id === nodeId).text.includes(raw))
})

test('quoted follow-ups attach to the matching new turn and survive incremental sync, backup, and Canvas export', async () => {
  const api = createStore(createMemoryBackend())
  const quote = 'A quoted line\nAnother line with <markup>'
  const userQuestion = 'Why does this happen?' + ' longer question'.repeat(120)
  const packagedPrompt = '> 引用：\n> A quoted line\n> Another line with <markup>\n\n' + userQuestion
  const turns = [
    { user: 'Turn one', assistant: 'First reply', turnId: 'turn-1' },
    { user: packagedPrompt, assistant: 'Earlier use of the same prompt', turnId: 'turn-2' },
  ]
  const snapshot = gemini('forkedChat', '', '', { turns, observedAt: 100, workspaceId: DEFAULT_WORKSPACE })
  const { thread } = await call(api, '/sessions/sync', 'POST', snapshot)
  const launch = { id: 'continue-launch', mode: 'continue', targetUrl: snapshot.geminiUrl, turnCount: 2,
    workspaceId: DEFAULT_WORKSPACE, userQuestion, packagedPrompt, quote, replyToSeq: 0 }
  const withoutSend = await call(api, '/sessions/sync', 'POST', { ...snapshot, launch })
  assert.equal(withoutSend.launchApplied, false)
  assert.equal(withoutSend.thread.messages[2].quote, quote)
  assert.equal(withoutSend.thread.messages[2].replyToSeq, undefined)

  turns.push({ user: packagedPrompt, assistant: 'Partial', turnId: 'turn-3' })
  const streaming = await call(api, '/sessions/sync', 'POST', { ...snapshot, launch, isGenerating: true, observedAt: 101 })
  assert.equal(streaming.launchApplied, true)
  assert.equal(streaming.thread.parentId, null)
  assert.equal(streaming.thread.messages[5].pending, true)
  turns[2].assistant = 'Final reply'
  const latest = await call(api, '/sessions/sync', 'POST', { ...snapshot, turns: turns.slice(1), latestOnly: true, observedAt: 102 })
  assert.equal(latest.thread.messages[5].pending, false)
  assert.equal(latest.thread.messages[4].text, userQuestion.slice(0, 1600))
  assert.deepEqual([latest.thread.messages[4].replyToSeq, latest.thread.messages[4].quote, latest.thread.messages[4].geminiPrompt], [0, quote, packagedPrompt])

  const restored = createStore(createMemoryBackend())
  await call(restored, '/backup', 'POST', await call(api, '/backup'))
  const refresh = await call(restored, '/sessions/sync', 'POST', { ...snapshot, observedAt: 103 })
  assert.deepEqual([refresh.thread.messages[4].replyToSeq, refresh.thread.messages[4].quote, refresh.thread.messages[4].geminiPrompt], [0, quote, packagedPrompt])
  assert.equal(refresh.thread.messages[2].replyToSeq, undefined)
  const { messages } = await call(restored, '/threads/' + thread.id + '/full')
  assert.equal(messages[4].text, userQuestion)
  const bodies = new Map(Object.entries(messages).map(([seq, body]) => [bodyKey(thread.id, seq), body]))
  const canvas = exportWorkspaceToObsidianCanvas({ threads: [refresh.thread] }, bodies)
  assert.deepEqual(canvas.edges.map(edge => [edge.fromNode, edge.toNode]), [2, 4].map(seq => [thread.id + ':turn:0', thread.id + ':turn:' + seq]))
  assert.equal(canvas.nodes[1].x, canvas.nodes[2].x)
  assert.ok(canvas.nodes[1].y < canvas.nodes[2].y)
  assert.ok(canvas.nodes[2].text.includes('> A quoted line\n> Another line with <markup>\n\n' + userQuestion))
  assert.ok(canvas.nodes[2].text.endsWith('Final reply'))

  const endpoint = '/workspaces/gemini/edges'
  const turnEdge = { edgeType: 'sequence', fromThreadId: thread.id, fromSeq: 0, toThreadId: thread.id, toSeq: 4 }
  await assert.rejects(call(restored, endpoint, 'DELETE', { ...turnEdge, fromSeq: 2 }), { status: 404 })
  const { edge: custom } = await call(restored, endpoint, 'POST', turnEdge)
  await call(restored, endpoint, 'DELETE', turnEdge)
  await assert.rejects(call(restored, endpoint, 'DELETE', turnEdge), { status: 404 })
  await call(restored, endpoint, 'DELETE', { ...turnEdge, toSeq: 2 })
  const roundTrip = createStore(createMemoryBackend())
  await call(roundTrip, '/backup', 'POST', JSON.stringify(await call(restored, '/backup')))
  // A repeated launch may provide replyToSeq again. The explicit detachment wins.
  const { thread: resynced } = await call(roundTrip, '/sessions/sync', 'POST', { ...snapshot, launch, observedAt: 104 })
  for (const seq of [2, 4]) {
    const message = resynced.messages.find(item => item.sourceSeq === seq)
    assert.equal(message.detached, true)
    assert.equal(Object.hasOwn(message, 'replyToSeq'), false)
  }
  assert.equal(resynced.messages[4].quote, quote)
  const { workspace } = await call(roundTrip, '/workspaces/gemini')
  assert.deepEqual(exportWorkspaceToObsidianCanvas(workspace).edges.map(edge => edge.id), ['custom:' + custom.id])
})

test('store creates workspaces, syncs Gemini turns and paginates full bodies on demand', async () => {
  const api = createStore(createMemoryBackend())
  const original = await call(api, '/workspaces')
  assert.equal(original.workspaces[0].id, DEFAULT_WORKSPACE)
  const { workspace } = await call(api, '/workspaces', 'POST', JSON.stringify({ title: 'Research' }))
  const full = '正文'.repeat(1300)
  const input = gemini('abc', 'question', full, { workspaceId: workspace.id, observedAt: 100, geminiUrl: 'https://gemini.google.com/gem/gem123/abc?x=y' })
  const { thread } = await call(api, '/sessions/sync', 'POST', input)
  assert.equal(thread.messages[1].text.length, 1600)
  assert.equal(thread.geminiSessionId, 'abc')
  assert.equal(thread.geminiUrl, 'https://gemini.google.com/gem/gem123/abc')
  const result = await call(api, '/threads/query', 'POST', { sessionIds: ['abc'] })
  assert.equal(result.threads[0].id, thread.id)
  const base = '/threads/' + thread.id + '/full?seqs=0,1&limit=1'
  assert.deepEqual(await call(api, base), { messages: { 0: { text: 'question' } }, nextCursor: 1 })
  assert.deepEqual(await call(api, base + '&cursor=1'), { messages: { 1: { text: full } }, nextCursor: null })
  const older = await call(api, '/sessions/sync', 'POST', { ...input, observedAt: 90, turns: [{ user: 'question', assistant: 'too old' }] })
  assert.equal(older.thread.messages[1].bodyRevision, thread.messages[1].bodyRevision)
  const newer = await call(api, '/sessions/sync', 'POST', { ...input, observedAt: 110, isGenerating: true, turns: [{ user: 'question', assistant: 'streaming', revised: true }] })
  assert.equal(newer.thread.messages[1].pending, true)
  assert.notEqual(newer.thread.messages[1].bodyRevision, thread.messages[1].bodyRevision)
  await assert.rejects(call(api, '/threads/' + thread.id + '/full?limit=0'), { status: 400 })
  await assert.rejects(call(api, '/sessions/sync', 'POST', { ...input, geminiUrl: 'https://example.test/app/abc' }), { status: 400 })
  await assert.rejects(call(api, '/unknown'), { status: 404 })
})

test('real BodyLoader hydrates the store route from full bodies', async () => {
  const api = createStore(createMemoryBackend())
  await call(api, '/workspaces')
  const thread = await createCard(api, DEFAULT_WORKSPACE, 'short question', 'long '.repeat(800))
  const cache = new BodyCache()
  const loader = new BodyLoader({ cache, request: (path, signal) => api(path, { signal }) })
  loader.sync(thread.messages.map(message => ({ threadId: thread.id, seq: message.sourceSeq, revision: message.bodyRevision, priority: 0 })), 'reader')
  await loader.idle()
  assert.equal(cache.get(thread.id, 1, thread.messages[1].bodyRevision).text, 'long '.repeat(800).trim())
})

test('branch, Gemini launch capture and extra parents persist in the same workspace', async () => {
  const api = createStore(createMemoryBackend())
  const ws = (await call(api, '/workspaces')).workspaces[0]
  const root = await createCard(api, ws.id, 'root', 'answer')
  const other = await createCard(api, ws.id, 'other', 'answer')
  const extraParents = [{ threadId: other.id, seq: 0 }, { threadId: other.id, seq: 0 }]
  const local = (await call(api, '/threads/' + root.id + '/branch', 'POST', { title: 'local', parentSeq: 0, extraParents })).thread
  const launch = { id: 'launch-id', parentThreadId: root.id, parentSeq: 0, extraParents, userQuestion: 'original question', title: 'merge' }
  const snapshot = gemini('newChat', 'packed context', 'final answer', { workspaceId: ws.id, launch })
  const { thread } = await call(api, '/sessions/sync', 'POST', snapshot)
  for (const child of [local, thread]) {
    assert.equal(child.parentId, root.id)
    assert.equal(child.parentSeq, 0)
    assert.deepEqual(child.extraParents, extraParents.slice(0, 1))
  }
  const refresh = await call(api, '/sessions/sync', 'POST', { ...snapshot, launch: undefined })
  assert.equal(refresh.thread.id, thread.id)
  assert.equal(refresh.thread.messages[0].text, 'original question')
  assert.equal((await call(api, '/workspaces/' + ws.id)).workspace.threads.length, 4)
  await assert.rejects(call(api, '/threads/' + root.id, 'PATCH', { parentId: local.id, parentSeq: 0 }), { status: 400 })
  const patched = await call(api, '/threads/' + root.id, 'PATCH', { extraParents: [{ threadId: thread.id, seq: 0 }] })
  assert.deepEqual(patched.thread.extraParents, [])
})

test('backup round trip preserves bodies, positions, colors and archives and rejects corrupt data atomically', async () => {
  const api = createStore(createMemoryBackend())
  await call(api, '/workspaces')
  const { thread: archived } = await call(api, '/sessions/sync', 'POST', gemini('gone', 'question', 'removed'))
  await call(api, '/threads/' + archived.id, 'DELETE')
  assert.equal((await call(api, '/sessions/sync', 'POST', gemini('gone', 'question', 'still removed'))).archived, true)
  const thread = await createCard(api, DEFAULT_WORKSPACE, 'clipboard', 'pasted answer')
  await call(api, '/threads/' + thread.id, 'PATCH', { topicColor: '#113355' })
  const cardId = thread.id + ':turn:0'
  await call(api, '/workspaces/' + DEFAULT_WORKSPACE + '/positions', 'PATCH', { cardId, position: { x: -14, y: 148 } })
  const backup = await call(api, '/backup')
  const restored = createStore(createMemoryBackend())
  await call(restored, '/backup', 'POST', JSON.stringify(backup))
  const { workspace } = await call(restored, '/workspaces/' + DEFAULT_WORKSPACE)
  assert.deepEqual(workspace.cardPositions[cardId], { x: -14, y: 148 })
  assert.equal(workspace.threads[0].topicColor, '#113355')
  assert.ok(workspace.archivedIds.includes(archived.id))
  assert.ok(workspace.archivedSessionIds.includes('gone'))
  assert.ok(backup.bodies.some(row => row.key === bodyKey(thread.id, 1) && row.text === 'pasted answer'))
  await assert.rejects(call(restored, '/backup', 'POST', { ...backup, bodies: [] }), { status: 400 })
  assert.equal((await call(restored, '/threads/' + thread.id + '/full')).messages[1].text, 'pasted answer')
})


test('latest-only capture uses the original Gemini sequence and a later full sync fills the history', async () => {
  const api = createStore(createMemoryBackend())
  const turns = [{ user: 'First question', assistant: 'First answer' }, { user: 'Second question', assistant: 'Second answer' }]
  const snapshot = { geminiUrl: 'https://gemini.google.com/gem/example/latest', turns }
  const { thread } = await call(api, '/sessions/sync', 'POST', { ...snapshot, latestOnly: true, observedAt: 1 })
  assert.deepEqual(thread.messages.map(message => message.sourceSeq), [2, 3])
  assert.deepEqual((await call(api, '/threads/' + thread.id + '/full')).messages, { 2: { text: 'Second question' }, 3: { text: 'Second answer' } })
  const full = (await call(api, '/sessions/sync', 'POST', { ...snapshot, observedAt: 2 })).thread
  assert.equal(full.id, thread.id)
  assert.deepEqual(full.messages.map(message => message.sourceSeq), [0, 1, 2, 3])
  assert.equal(full.messages[3].bodyRevision, thread.messages[1].bodyRevision)
})


test('a blocked IndexedDB connection closes on late success without affecting its replacement', async () => {
  const requests = []
  const backend = createIndexedDbBackend({ open() { const request = {}; requests.push(request); return request } })
  const blocked = backend('readonly', async () => {})
  requests[0].onblocked()
  await assert.rejects(blocked, /请关闭其他/)
  const retry = backend('readonly', async () => 'recovered')
  const connection = { closed: false, close() { this.closed = true } }
  Object.assign(requests[0], { result: connection })
  requests[0].onsuccess()
  assert.equal(connection.closed, true)
  const transaction = {}
  requests[1].result = { transaction: () => transaction }
  requests[1].onsuccess()
  await until(() => transaction.oncomplete, 'replacement transaction')
  transaction.oncomplete()
  assert.equal(await retry, 'recovered')
})

test('partial captures align by matching turns and cannot overwrite a disjoint window', async () => {
  const api = createStore(createMemoryBackend())
  const geminiUrl = 'https://gemini.google.com/app/partial'
  const first = { user: 'First', assistant: 'One', turnId: 'first' }
  const second = { user: 'Second', assistant: 'Two', turnId: 'second' }
  const third = { user: 'Third', assistant: 'Three' }
  const sync = turns => call(api, '/sessions/sync', 'POST', { geminiUrl, turns })
  const { thread } = await sync([first, second])
  assert.equal((await sync([{ user: 'Not in this window', assistant: 'Wrong' }])).unaligned, true)
  const settled = (await sync([{ ...second, turnId: 'different-id' }])).thread
  assert.equal(settled.messages[2].turnId, 'different-id')
  assert.ok(settled.messages[2].turnIdAliases.includes('second'))
  await sync([{ ...second, user: 'Second edited', assistant: 'Two updated' }, third])
  const updated = (await sync([third, { user: 'Fourth', assistant: 'Four' }])).thread
  assert.deepEqual(updated.messages.filter(message => message.kind === 'user').map(message => [message.sourceSeq, message.text]),
    [[0, 'First'], [2, 'Second edited'], [4, 'Third'], [6, 'Fourth']])
  assert.equal((await call(api, '/threads/' + thread.id + '/full')).messages[3].text, 'Two updated')
})

test('capture scores partial consensus above a repeated shifted prompt and ignores duplicate IDs', async () => {
  const api = createStore(createMemoryBackend())
  const geminiUrl = 'https://gemini.google.com/app/consensus'
  const turn = (user, i) => ({ user, turnId: 'shared', assistant: 'Reply ' + i })
  const sync = (users, flags) => call(api, '/sessions/sync', 'POST', { geminiUrl, turns: users.map(turn), ...flags })
  const { thread } = await sync(['A', 'B', 'C', 'A'])
  const updated = (await sync(['A', 'B!', 'C', 'A'])).thread
  assert.equal(updated.id, thread.id)
  assert.deepEqual(updated.messages.filter(m => m.kind === 'user').map(m => [m.sourceSeq, m.text, m.turnId]),
    [[0, 'A', undefined], [2, 'B', undefined], [4, 'C', undefined], [6, 'A', undefined]])
  const disjoint = await sync(['X', 'Y'], { manual: true, realign: true })
  assert.equal(disjoint.unaligned, true)
  assert.deepEqual(disjoint.diagnostics, { reason: 'no-overlap', visibleCount: 2, storedCount: 4, mismatchedIndices: [0, 1] })
})

test('bulk arrangement persists positions atomically and preserves positions outside its scope', async () => {
  const api = createStore(createMemoryBackend())
  const path = '/workspaces/gemini'
  await call(api, '/workspaces')
  const { thread } = await call(api, path, 'POST', { turns: [{ user: 'First' }, { user: 'Second' }, { user: 'Third' }] })
  const [a, b, c] = [0, 2, 4].map(seq => thread.id + ':turn:' + seq)
  const old = { x: -60, y: 310 }
  await call(api, path + '/positions', 'PATCH', { cardId: c, position: old })
  const positions = { [a]: { x: 86, y: 82 }, [b]: { x: 492, y: 82 } }
  await call(api, path + '/positions', 'PATCH', { positions })
  await assert.rejects(() => call(api, path + '/positions', 'PATCH', {
    positions: { [a]: { x: 0, y: 0 }, [thread.id + ':turn:1']: { x: 10, y: 10 } },
  }), /卡片位置无效/)
  assert.deepEqual({ ...(await call(api, path)).workspace.cardPositions }, { ...positions, [c]: old })
})

test('capture prepends earlier history without changing card IDs, bodies, positions or custom edges', async () => {
  const api = createStore(createMemoryBackend())
  const geminiUrl = 'https://gemini.google.com/app/prepend'
  const sync = (users, flags) => call(api, '/sessions/sync', 'POST', { geminiUrl, turns: users.map(user => ({ user, assistant: 'Reply ' + user })), ...flags })
  const { thread } = await sync(['C', 'D', 'E'])
  const cardId = thread.id + ':turn:2'
  const position = { x: 311, y: 204 }
  await call(api, '/workspaces/gemini/positions', 'PATCH', { cardId, position })
  const { thread: branch } = await call(api, '/threads/' + thread.id + '/branch', 'POST', { parentSeq: 0, question: 'Branch' })
  const { edge } = await call(api, '/workspaces/gemini/edges', 'POST', { fromThreadId: thread.id, fromSeq: 2, toThreadId: branch.id, toSeq: 0 })
  const updated = (await sync(['A', 'B', 'C', 'D', 'E'])).thread
  assert.deepEqual(updated.messages.filter(m => m.kind === 'user').map(m => [m.sourceSeq, m.text]),
    [[-4, 'A'], [-2, 'B'], [0, 'C'], [2, 'D'], [4, 'E']])
  const { workspace } = await call(api, '/workspaces/gemini')
  assert.deepEqual(workspace.cardPositions[cardId], position)
  assert.deepEqual(workspace.customEdges, [edge])
  assert.equal(workspace.threads.find(item => item.id === branch.id).parentSeq, 0)
  assert.equal(updated.historyAnchorSeq, 0)
  assert.deepEqual((await call(api, '/threads/' + thread.id + '/full?seqs=-3,1,3,5')).messages,
    { '-3': { text: 'Reply A' }, 1: { text: 'Reply C' }, 3: { text: 'Reply D' }, 5: { text: 'Reply E' } })
  const suffix = (await sync(['D', 'E'], { manual: true, realign: true, launch: { id: 'stale' } })).thread
  assert.deepEqual(suffix.messages, updated.messages)
  const deleted = await call(api, '/threads/' + thread.id + '/card', 'DELETE', { seq: -2 })
  assert.equal(deleted.deletedThread, false)
  const replay = (await sync(['A', 'B', 'C', 'D', 'E'])).thread
  assert.deepEqual(replay.deletedTurns.map(turn => turn.seq), [-2])
  assert.equal(replay.messages.some(message => message.sourceSeq === -2 || message.sourceSeq === -1), false)
})

test('continue launch binds a newly captured suffix turn even if another snapshot saved it first', async () => {
  const api = createStore(createMemoryBackend())
  const geminiUrl = 'https://gemini.google.com/app/continue-race'
  const workspaceId = DEFAULT_WORKSPACE
  const sync = (turns, opts) => call(api, '/sessions/sync', 'POST', { geminiUrl, workspaceId, turns, ...opts })
  const first = { user: 'First', assistant: 'Original answer' }
  const second = { user: 'Second', assistant: 'Second answer', turnId: 'two' }
  await sync([first, second])
  const third = { user: formatQuotedPrompt('Explain this', [first.assistant]), turnId: 'three' }
  await sync([second, third], { isGenerating: true })
  const launch = { id: 'race-launch', mode: 'continue', targetUrl: geminiUrl, visibleIndex: 1, turnCount: 2, knownTailSeq: 2,
    packagedPrompt: third.user, userQuestion: 'Explain this', quote: first.assistant, replyToSeq: 0,
    segments: [{ type: 'quote', text: first.assistant, replyToSeq: 0 }, { type: 'text', text: 'Explain this' }] }
  const result = await sync([second, third], { launch, isGenerating: true })
  assert.equal(result.launchApplied, true)
  const question = result.thread.messages.find(message => message.sourceSeq === 4)
  assert.deepEqual([question.boundLaunchId, question.text, question.replyToSeq, question.segments],
    [launch.id, launch.userQuestion, 0, launch.segments])
  const retry = await sync([second, third], { launch, isGenerating: true })
  assert.equal(retry.launchApplied, true)
  assert.equal(retry.thread.messages.length, 6)
})

test('a stale generating prefix cannot mark an older turn pending or truncate a completed answer', async () => {
  const api = createStore(createMemoryBackend())
  const geminiUrl = 'https://gemini.google.com/app/stale-prefix'
  const turns = ['A', 'B', 'C'].map(user => ({ user, assistant: 'Complete answer for ' + user }))
  const sync = (turns, isGenerating) => call(api, '/sessions/sync', 'POST', { geminiUrl, turns, isGenerating })
  await sync(turns, false)
  const { thread } = await sync([turns[0], { ...turns[1], assistant: 'Complete' }], true)
  const assistant = thread.messages.find(m => m.sourceSeq === 3)
  assert.equal(assistant.pending, false)
  assert.equal(assistant.text, turns[1].assistant)
})

test('drag and reset both advance workspace summaries and canvas export coordinates', async () => {
  const api = createStore(createMemoryBackend())
  await call(api, '/workspaces')
  const card = await createCard(api, DEFAULT_WORKSPACE, 'Move me', 'Answer')
  const id = card.id + ':turn:0'
  const path = '/workspaces/' + DEFAULT_WORKSPACE
  const revision = async () => (await call(api, '/workspaces')).workspaces.find(workspace => workspace.id === DEFAULT_WORKSPACE).updatedAt
  const before = await revision()
  await call(api, path + '/positions', 'PATCH', { cardId: id, position: { x: 343, y: 242 } })
  const after = await revision()
  assert.ok(after > before)
  const { workspace } = await call(api, path)
  assert.deepEqual(exportWorkspaceToObsidianCanvas(workspace).nodes.map(({ x, y }) => ({ x, y })), [{ x: 343, y: 242 }])
  await call(api, path + '/positions', 'PATCH', { reset: true })
  assert.ok(await revision() > after)
  assert.equal((await call(api, path)).workspace.cardPositions[id], undefined)
})

test('Notebook and account-prefixed Gemini identities canonicalize chat URLs and exclude index and creation pages', () => {
  const origin = 'https://gemini.google.com'
  for (const [path, id] of [
    ['/app/42d9684c8360e962', '42d9684c8360e962'], ['/u/0/app/chat', 'chat'], ['/u/27/gem/gem-id/chat', 'chat'],
    ['/notebooks/notebook', 'notebook'], ['/u/0/notebooks/notebook', 'notebook'], ['/u/9/notebooks/notebook/chat', 'chat'],
  ]) assert.deepEqual(geminiIdentity(origin + path + '/?x=y#turn'), { geminiUrl: origin + path, geminiSessionId: id })
  for (const path of ['/notebooks', '/notebooks/', '/notebooks/create', '/notebooks/new/chat', '/u/0/notebooks/create', '/u/1/notebooks/NEW/', '/u/no/app/chat']) {
    assert.equal(geminiIdentity(origin + path), null, path)
  }
  assert.equal(geminiIdentity('https://other.test/notebooks/notebook'), null)
})

test('capture migrates legacy speaker labels, aligns repeated prompts, and allows confirmed manual realignment', async () => {
  const api = createStore(createMemoryBackend())
  const snapshot = (turns, opts) => call(api, '/sessions/sync', 'POST', { geminiUrl: 'https://gemini.google.com/u/0/notebooks/retry', turns, ...opts })
  const { thread } = await snapshot([{ user: 'You said 重试' }], { observedAt: 1, isGenerating: true })
  const repeated = [{ user: '重试' }, { user: '重试', assistant: '## Notebook reply' }]
  const { thread: synced } = await snapshot(repeated, { observedAt: 2 })
  assert.equal(synced.id, thread.id)
  assert.deepEqual(synced.messages.map(message => [message.sourceSeq, message.text]), [[0, '重试'], [2, '重试'], [3, '## Notebook reply']])
  assert.equal((await snapshot(repeated, { observedAt: 3 })).thread.id, thread.id)
  const conflicting = [{ user: 'Revised first turn', assistant: 'Revised reply' }]
  assert.equal((await snapshot(conflicting, { realign: true })).unaligned, true)
  assert.equal((await snapshot(conflicting, { manual: true })).unaligned, true)
  assert.equal((await snapshot(conflicting, { manual: true, realign: true, latestOnly: true })).unaligned, true)
  assert.equal((await snapshot(conflicting, { manual: true, realign: true })).diagnostics.reason, 'no-overlap')
  const recovered = (await snapshot(repeated, { manual: true, realign: true, launch: { id: 'stale' } })).thread
  assert.equal(recovered.id, thread.id)
  assert.deepEqual(recovered.messages.map(message => message.text), ['重试', '重试', '## Notebook reply'])
})

test('card deletion reanchors lineage, deletes bodies and links, and suppresses full and partial resync', async () => {
  const api = createStore(createMemoryBackend())
  const turns = ['A', 'B', 'C'].map(user => ({ user, assistant: user + ' reply', turnId: 'turn-' + user }))
  const sync = (turns, observedAt) => call(api, '/sessions/sync', 'POST', { geminiUrl: 'https://gemini.google.com/notebooks/source', turns, observedAt })
  const { thread } = await sync(turns, 1)
  const root = await createCard(api, DEFAULT_WORKSPACE, 'root')
  const child = (await call(api, '/workspaces/gemini', 'POST', { question: 'branch', parentId: thread.id, parentSeq: 2, extraParents: [{ threadId: root.id, seq: 0 }] })).thread
  const meshChild = (await call(api, '/workspaces/gemini', 'POST', { question: 'mesh', extraParents: [{ threadId: thread.id, seq: 0 }, { threadId: thread.id, seq: 2 }] })).thread
  const edge = { fromThreadId: thread.id, fromSeq: 2, toThreadId: root.id, toSeq: 0 }
  await call(api, '/workspaces/gemini/edges', 'POST', edge)
  const cardId = thread.id + ':turn:2'
  await call(api, '/workspaces/gemini/positions', 'PATCH', { cardId, position: { x: 100, y: 80 } })
  await call(api, '/threads/' + thread.id + '/card', 'DELETE', { seq: 2 })
  let { workspace } = await call(api, '/workspaces/gemini')
  assert.equal(workspace.threads.find(item => item.id === child.id).parentSeq, 0)
  assert.deepEqual(workspace.threads.find(item => item.id === meshChild.id).extraParents, [{ threadId: thread.id, seq: 0 }])
  assert.deepEqual(workspace.customEdges, [])
  assert.equal(workspace.cardPositions[cardId], undefined)
  assert.deepEqual((await call(api, '/threads/' + thread.id + '/full?seqs=2,3')).messages, {})
  const newer = { user: 'D', assistant: 'D reply', turnId: 'turn-D' }
  const partial = [...turns.slice(1), newer].map(({ user, assistant }) => ({ user, assistant }))
  assert.deepEqual((await sync(partial, 2)).thread.messages.map(item => item.sourceSeq), [0, 1, 4, 5, 6, 7])
  assert.ok(!(await call(api, '/backup')).workspaces[0].threads.find(item => item.id === thread.id).deletedTurns.some(turn => Object.hasOwn(turn, 'prompt')))
  assert.deepEqual((await sync([...turns, newer], 3)).thread.messages.map(item => item.sourceSeq), [0, 1, 4, 5, 6, 7])
  await call(api, '/threads/' + thread.id + '/card', 'DELETE', { seq: 0 })
  ;({ workspace } = await call(api, '/workspaces/gemini'))
  assert.equal(workspace.threads.find(item => item.id === child.id).parentId, null)
  assert.deepEqual(workspace.threads.find(item => item.id === meshChild.id).extraParents, [])
  const restored = createStore(createMemoryBackend())
  await call(restored, '/backup', 'POST', await call(api, '/backup'))
  const remaining = await call(restored, '/sessions/sync', 'POST', { geminiUrl: thread.geminiUrl, turns: [...turns, newer] })
  assert.deepEqual(remaining.thread.messages.map(item => item.sourceSeq), [4, 5, 6, 7])
})

test('custom edges allow directed feedback and preserve labels, endpoints and parallel Canvas links after backup restore', async () => {
  const api = createStore(createMemoryBackend())
  await call(api, '/workspaces')
  const root = (await call(api, '/workspaces/gemini', 'POST', { turns: [{ user: 'one' }, { user: 'two' }] })).thread
  const child = (await call(api, '/workspaces/gemini', 'POST', { question: 'three', parentId: root.id, parentSeq: 0 })).thread
  const edge = (from, fromSeq, to, toSeq, label) => ({ fromThreadId: from.id, fromSeq, toThreadId: to.id, toSeq, label })
  const endpoint = '/workspaces/gemini/edges'
  const pairs = [edge(root, 0, root, 2, 'feedback label'), edge(root, 2, root, 0), edge(root, 0, child, 0), edge(child, 0, root, 2)]
  const created = []
  for (const pair of pairs) created.push((await call(api, endpoint, 'POST', pair)).edge)
  assert.equal((await call(api, endpoint, 'POST', pairs[0])).edge.id, created[0].id)
  await assert.rejects(call(api, endpoint, 'POST', edge(root, 0, root, 0)), { status: 400 })
  await assert.rejects(call(api, endpoint, 'POST', edge(root, 1, child, 0)), { status: 400 })
  const backup = await call(api, '/backup')
  const restored = createStore(createMemoryBackend())
  await call(restored, '/backup', 'POST', backup)
  const { workspace } = await call(restored, '/workspaces/gemini')
  assert.deepEqual(workspace.customEdges, created)
  const canvas = exportWorkspaceToObsidianCanvas(workspace)
  assert.equal(canvas.edges.length, 6)
  assert.deepEqual(canvas.edges.filter(item => item.id.startsWith('custom:')).map(item => [item.fromNode, item.toNode, item.toEnd]),
    pairs.map(pair => [pair.fromThreadId + ':turn:' + pair.fromSeq, pair.toThreadId + ':turn:' + pair.toSeq, 'arrow']))
  assert.equal(canvas.edges.find(item => item.id === 'custom:' + created[0].id).label, 'feedback label')
  await assert.rejects(call(restored, '/backup', 'POST', { ...backup, workspaces: [{ ...workspace, customEdges: [created[0], created[0]] }] }), { status: 400 })
  await call(restored, endpoint, 'DELETE', { edgeType: 'custom', edgeId: created[0].id })
  await call(restored, endpoint, 'DELETE', { edgeType: 'branch', ...pairs[2] })
  assert.equal((await call(restored, '/workspaces/gemini')).workspace.threads.find(item => item.id === child.id).parentId, null)
})

test('permanent deletion detaches children, cleans archived records and suppresses Gemini until manual sync', async () => {
  const api = createStore(createMemoryBackend())
  const snapshot = gemini('permanent', 'source', 'reply')
  const { thread } = await call(api, '/sessions/sync', 'POST', snapshot)
  const child = (await call(api, '/workspaces/gemini', 'POST', { question: 'child', parentId: thread.id, parentSeq: 0 })).thread
  const linked = (await call(api, '/workspaces/gemini', 'POST', { question: 'linked', extraParents: [{ threadId: thread.id, seq: 0 }] })).thread
  await call(api, '/workspaces/gemini/edges', 'POST', { fromThreadId: thread.id, fromSeq: 0, toThreadId: linked.id, toSeq: 0 })
  await call(api, '/workspaces/gemini/positions', 'PATCH', { cardId: thread.id + ':turn:0', position: { x: 20, y: 30 } })
  assert.equal((await call(api, '/threads/' + thread.id + '/card', 'DELETE', { seq: 0 })).deletedThread, true)
  const { workspace } = await call(api, '/workspaces/gemini')
  assert.equal(workspace.threads.find(item => item.id === child.id).parentId, null)
  assert.deepEqual(workspace.threads.find(item => item.id === linked.id).extraParents, [])
  assert.deepEqual(workspace.customEdges, [])
  assert.deepEqual(Object.keys(workspace.cardPositions), [])
  assert.ok(!(await call(api, '/backup')).bodies.some(body => body.threadId === thread.id))
  assert.equal((await call(api, '/sessions/sync', 'POST', snapshot)).suppressed, true)
  assert.equal((await call(api, '/sessions/sync', 'POST', { ...snapshot, manual: true, latestOnly: true })).suppressed, true)
  const imported = (await call(api, '/sessions/sync', 'POST', { ...snapshot, manual: true })).thread
  assert.notEqual(imported.id, thread.id)
  await call(api, '/threads/' + imported.id, 'DELETE')
  assert.equal((await call(api, '/workspaces/gemini')).workspace.archivedThreads[0].id, imported.id)
  await call(api, '/threads/' + imported.id + '/permanent', 'DELETE')
  const final = (await call(api, '/workspaces/gemini')).workspace
  assert.deepEqual(final.archivedThreads, [])
  assert.deepEqual(final.archivedSessionIds, [])
  assert.deepEqual(final.deletedSessionIds, ['permanent'])
  const restored = createStore(createMemoryBackend())
  await call(restored, '/backup', 'POST', await call(api, '/backup'))
  assert.equal((await call(restored, '/sessions/sync', 'POST', snapshot)).suppressed, true)
})

const chromium = findBrowser()

// Capture publisher diagnostics without relying on a visible map status line.
async function observeSyncDiagnostics(map) {
  await map.evaluate(`(() => {
    window.syncDiagnostics = []
    window.addEventListener('message', ({ source, data }) => {
      if (source === parent && data?.type === 'synapse:sync-status') window.syncDiagnostics.push(data.message)
    })
  })()`)
}

// Measure text boundaries in the DOM, then select with physical pointer events.
async function dragText(page, map, selector, startOffset = 0, endOffset = null) {
  const [start, end] = await until(() => map.evaluate('(' + ((selector, startOffset, endOffset) => {
    const paragraph = document.querySelector(selector)
    const text = paragraph?.firstChild
    if (text?.nodeType !== Node.TEXT_NODE || paragraph.closest('.card-inspector')?.getAnimations().length) return null
    const range = document.createRange()
    const points = [startOffset, endOffset ?? text.length].map(offset => {
      range.setStart(text, offset)
      range.collapse(true)
      const rect = range.getBoundingClientRect()
      return { x: rect.x, y: rect.y + rect.height / 2 }
    })
    return points.every(({ x, y }) => paragraph.contains(document.elementFromPoint(x - .5, y))) ? points : null
  }) + ')(...' + JSON.stringify([selector, startOffset, endOffset]) + ')'), 'selectable text in ' + selector)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...start })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...end })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...end })
}

// Let Chromium hit-test actual points along the SVG stroke, even for curved paths.
async function clickEdge(page, map, selector) {
  const point = await until(() => map.evaluate('(' + (selector => {
    const path = document.querySelector(selector)
    if (!path) return null
    const matrix = path.getScreenCTM()
    for (const ratio of [.5, .4, .6, .3, .7, .2, .8]) {
      const p = path.getPointAtLength(path.getTotalLength() * ratio).matrixTransform(matrix)
      if (document.elementFromPoint(p.x, p.y) === path) return [p.x, p.y]
    }
    return null
  }) + ')(' + JSON.stringify(selector) + ')'), 'visible clickable SVG edge ' + selector).catch(async error => {
    const details = await map.evaluate('(' + (selector => {
      const path = document.querySelector(selector)
      if (!path) return 'missing edge'
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM())
      return [path.outerHTML, getComputedStyle(path).pointerEvents, getComputedStyle(path).strokeWidth, [p.x, p.y], document.elementFromPoint(p.x, p.y)?.outerHTML.slice(0,220), document.querySelector('.canvas-viewport').className, document.querySelectorAll('.thread-card').length]
    }) + ')(' + JSON.stringify(selector) + ')')
    throw new Error(error.message + ' ' + JSON.stringify(details))
  })
  await clickAt(page, ...point)
}

test('Chromium refreshes both reply surfaces on reopening and while the Detail composer is focused', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const sessionId = '3ed5ac71ca1e1280'
    const url = 'https://gemini.google.com/app/' + sessionId
    // Keep the fixture DOM empty so the host cannot send a second snapshot on reopen.
    const html = '<!doctype html><meta charset="utf-8"><title>Hidden reply - Gemini</title><main></main>'
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const pausedErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(html).toString('base64'),
      }).catch(error => pausedErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.snapshotResults = {}
      window.addEventListener('message', ({ data, origin, source }) => {
        if (data?.source !== 'gemini-synapse' || !origin.startsWith('chrome-extension://')) return
        if (data.type === 'synapse:request-current') window.mapBridge = { origin, source }
        if (data.type === 'synapse:sync-complete') window.snapshotResults[data.syncId] = data
      })
    ` })
    await page.send('Page.navigate', { url })
    const hostClick = async label => clickAt(page, ...await until(() => hostButton(page, label), 'host button ' + label))
    await hostClick('地图')
    const frame = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url)), 'cross-origin map iframe')
    const map = await browser.target(frame.targetId)
    await until(() => map.evaluate('document.querySelector("[data-sync-status]")?.textContent.includes("0 轮")'), 'initial map')

    const reply = '第二轮的完整回复。'
    const snapshot = async (syncId, isGenerating, assistant, third, fourth, launch) => {
      const payload = { source: 'gemini-synapse', type: 'synapse:session-snapshot', syncId, launch, snapshot: {
        id: sessionId, url, title: 'Hidden reply', observedAt: Date.now(), isGenerating,
        turns: [{ user: '第一轮的问题', assistant: '第一轮的回复。' }, { user: '第二轮的问题', assistant }, ...(third ? [third] : []), ...(fourth ? [fourth] : [])],
      } }
      await page.evaluate(`window.mapBridge.source.postMessage(${JSON.stringify(payload)}, window.mapBridge.origin)`)
      return until(() => page.evaluate(`window.snapshotResults[${syncId}]?.stored && window.snapshotResults[${syncId}]`), 'saved snapshot ' + syncId)
    }
    const { threadId } = await snapshot(301, true, '')
    const card = `.thread-card[data-card-id="${threadId}:turn:2"]`
    await until(() => map.evaluate(`document.querySelector('${card} .thread-answer')?.textContent.includes('等待助手回复')`), 'pending Turn 2 card')
    await click(page, map, card + ' .thread-title')
    await until(() => map.evaluate(`document.querySelector('.card-inspector .message-streaming')?.textContent.includes('正在回复')`), 'pending Turn 2 in the Detail drawer')

    await hostClick('对话')
    await until(() => map.evaluate(`!document.querySelector('.card-inspector, ${card}')`), 'map closed and rendered bodies released')
    await snapshot(302, false, reply)
    assert.equal(await map.evaluate(`document.querySelector('.card-inspector, ${card}')`), null)

    // Record the first reopening paint for each surface so the periodic poll
    // cannot make a stale initial render pass this test.
    await map.evaluate(`(() => {
      window.reopenedReply = {}
      const observer = new MutationObserver(() => {
        const answer = document.querySelector('${card} .thread-answer')
        const drawer = document.querySelector('.card-inspector .message-assistant:last-of-type .message-body')
        if (answer) window.reopenedReply.card ??= answer.textContent.trim()
        if (drawer) window.reopenedReply.drawer ??= drawer.textContent.trim()
        if (window.reopenedReply.card && window.reopenedReply.drawer) observer.disconnect()
      })
      observer.observe(document.querySelector('#app'), { childList: true, subtree: true })
    })()`)
    await hostClick('地图')
    const reopened = await until(() => map.evaluate('window.reopenedReply.card && window.reopenedReply.drawer && window.reopenedReply'), 'first reopened card and drawer')
    assert.deepEqual(reopened, { card: reply, drawer: reply })

    const third = { user: '第三轮的问题', assistant: '' }
    const thirdCard = `.thread-card[data-card-id="${threadId}:turn:4"]`
    const thirdMessage = '.card-inspector .message-assistant[data-message-seq="5"]'
    await snapshot(303, true, reply, third)
    await click(page, map, '.card-inspector [data-action="close-card-inspector"]')
    await click(page, map, thirdCard + ' .thread-title')
    await until(() => map.evaluate(`document.querySelector('${thirdCard} .thread-answer')?.textContent.trim() === '等待助手回复'
      && document.querySelector('.card-inspector .message-streaming')`), 'third reply pending in both surfaces').catch(async error => {
      const status = await map.evaluate(`({ cards: [...document.querySelectorAll('.thread-card')].map(c => [c.dataset.cardId, c.querySelector('.thread-answer')?.textContent]), messages: [...document.querySelectorAll('.card-inspector .message')].map(m => [m.dataset.messageSeq, m.querySelector('.message-body').textContent]), width: innerWidth })`)
      throw new Error(error.message + ': ' + JSON.stringify(status))
    })
    await click(page, map, '.card-inspector .message-composer .message-editor')
    await page.send('Input.insertText', { text: 'Keep my unsent draft' })
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 8 })
    const range = await map.evaluate(`(() => {
      const input = document.querySelector('.card-inspector .message-composer .message-editor')
      const selection = getSelection()
      return [selection.focusOffset, selection.anchorOffset, selection.toString()]
    })()`)
    assert.ok(range[0] < range[1], 'test starts with a selection in the focused composer')
    third.assistant = '第三轮的完整回复。'
    await snapshot(304, false, reply, third)
    await until(() => map.evaluate(`(() => {
      const expected = ${JSON.stringify(third.assistant)}
      const answer = document.querySelector('${thirdCard} .thread-answer')
      const message = document.querySelector('${thirdMessage}')
      return answer?.textContent.trim() === expected && !answer.querySelector('.thread-answer-pending')
        && message?.querySelector('.message-body')?.textContent.trim() === expected && !message.querySelector('.message-streaming')
    })()`), 'completed snapshot replaces both pending surfaces without leaving the composer')
    assert.deepEqual(await map.evaluate(`(() => {
      const input = document.querySelector('.card-inspector .message-composer .message-editor')
      const selection = getSelection()
      return [input === document.activeElement, input.textContent, selection.focusOffset, selection.anchorOffset, selection.toString()]
    })()`), [true, 'Keep my unsent draft', ...range])
    // Freeze an answer subtree, commit and verify the other surface repaints first.
    const selectedBody = thirdMessage + ' .message-body'
    await map.evaluate(`(() => {
      const body = document.querySelector('${selectedBody}')
      const selected = document.createRange()
      selected.selectNodeContents(body)
      getSelection().removeAllRanges()
      getSelection().addRange(selected)
    })()`)
    const original = third.assistant
    third.assistant += ' 补充内容。'
    await snapshot(305, false, reply, third)
    await until(() => map.evaluate(`document.querySelector('${thirdCard} .thread-answer')?.textContent.trim() === ${JSON.stringify(third.assistant)}`), 'unselected card gets the revision')
    assert.equal(await map.evaluate(`getSelection().toString().trim()`), original)
    assert.equal(await map.evaluate(`document.querySelector('${selectedBody}').textContent.trim()`), original)
    await map.evaluate('getSelection().removeAllRanges()')
    await until(() => map.evaluate(`document.querySelector('${selectedBody}')?.textContent.trim() === ${JSON.stringify(third.assistant)}`), 'deferred Detail paint runs on selection clear')
    // Force the order where a plain capture paints before the launch metadata arrives.
    const cleanFourth = '请解释这段。'
    const fourth = { user: formatQuotedPrompt(cleanFourth, [reply]), assistant: '解释。' }
    await snapshot(306, false, reply, third, fourth)
    await click(page, map, '.card-inspector [data-action="close-card-inspector"]')
    await click(page, map, `.thread-card[data-card-id="${threadId}:turn:6"] .thread-title`)
    const readFourth = `(() => {
      const body = document.querySelector('.card-inspector .message-user[data-message-seq="6"] .message-body')
      const paragraph = body?.querySelector('.inline-quoted-message')
      return paragraph ? [...paragraph.childNodes].map(node => node.nodeType === Node.TEXT_NODE ? node.data : node.title) : null
    })()`
    await until(async () => (await map.evaluate(readFourth))?.[0] === reply, 'first capture paints the fallback leading quote')
    const userMessage = async () => {
      const { workspace } = await map.evaluate('import("./store.js").then(m => m.localRequest("/synapse/api/workspaces/gemini"))')
      return workspace.threads.find(thread => thread.id === threadId).messages.find(message => message.sourceSeq === 6)
    }
    const beforeBinding = await userMessage()
    const segments = [{ type: 'text', text: cleanFourth }, { type: 'quote', text: reply, replyToSeq: 2 }]
    const bound = await snapshot(307, false, reply, third, fourth, {
      id: 'late-detail-quote', mode: 'continue', targetUrl: url, workspaceId: DEFAULT_WORKSPACE,
      visibleIndex: 3, knownTailSeq: 4, userQuestion: cleanFourth, packagedPrompt: fourth.user,
      quote: reply, quotes: [reply], replyToSeq: 2, segments,
    })
    assert.equal(bound.launchApplied, true)
    const afterBinding = await userMessage()
    assert.equal(afterBinding.bodyRevision, beforeBinding.bodyRevision)
    assert.equal(afterBinding.text, beforeBinding.text)
    assert.deepEqual(afterBinding.segments, segments)
    await until(async () => (await map.evaluate(readFourth))?.[0] === cleanFourth, 'saved inline metadata repaints the open Detail drawer')
    assert.deepEqual(await map.evaluate(readFourth), [cleanFourth, reply])
    assert.deepEqual(pausedErrors, [])
  })
})

test('Chromium sends a quoted follow-up behind the open map and restores the map after a new-chat launch', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const origin = 'https://gemini.google.com'
    const sessionId = '6ed5ac71ca1e1280'
    const newSessionId = '7ed5ac71ca1e1280'
    const url = origin + '/app/' + sessionId
    const quote = 'Agriculture spread across the valley.'
    const secondQuote = 'Turn two answer.'
    const question = 'Why did it spread?\nPlease compare.'
    const packagedPrompt = formatQuotedPrompt(question, [quote, secondQuote])
    const resyncedQuestion = 'Can you elaborate on the second answer?'
    const resyncedPrompt = formatQuotedPrompt(resyncedQuestion, [secondQuote])
    const initial = '<user-query data-turn-id="first"><p class="query-text">Turn one</p></user-query>' +
      '<model-response><message-content><p>' + quote + '</p></message-content></model-response>' +
      '<user-query data-turn-id="second"><p class="query-text">Turn two</p></user-query>' +
      '<model-response><message-content><p>Turn two answer.</p></message-content></model-response>'
    const fixture = fresh => '<!doctype html><meta charset="utf-8"><title>Fixture - Gemini</title>' +
      '<style id="fixture-style">.query-text{white-space:pre-wrap}</style><main>' + (fresh ? '' : initial) + '</main>' +
      '<input-container><textarea aria-label="Gemini prompt"></textarea><button class="send-button">Send</button></input-container>' +
      '<button class="stop-button" hidden>Stop</button><script>(' + fixtureScript.toString() + ')(' + JSON.stringify(fresh ? newSessionId : null) + ')</script>'
    function fixtureScript(newId) {
      const editor = document.querySelector('textarea')
      const stop = document.querySelector('.stop-button')
      window.sends = []
      document.querySelector('.send-button').onclick = () => {
        if (!editor.value) return
        window.sends.push(editor.value)
        const turn = document.createElement('user-query')
        turn.dataset.turnId = 'sent-' + window.sends.length
        const prompt = document.createElement('p')
        prompt.className = 'query-text'
        prompt.textContent = editor.value
        turn.append(prompt)
        document.querySelector('main').append(turn)
        editor.value = ''
        stop.hidden = false
        if (newId) history.pushState({}, '', '/app/' + newId)
      }
      window.appendRawTurn = (text, answer) => {
        editor.value = text
        document.querySelector('.send-button').click()
        window.reviseReply(answer, true)
      }
      window.reviseReply = (text, finished) => {
        const main = document.querySelector('main')
        if (!main.lastElementChild.matches('model-response')) {
          const response = document.createElement('model-response')
          response.append(document.createElement('message-content'))
          main.append(response)
        }
        main.lastElementChild.firstElementChild.textContent = text
        stop.hidden = finished
      }
    }
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const fixtureErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      const fresh = new URL(event.request.url).pathname === '/app'
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(fixture(fresh)).toString('base64'),
      }).catch(error => fixtureErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] })
    await page.send('Page.navigate', { url })
    await clickAt(page, ...await until(() => hostButton(page, '地图'), 'map switch'))
    const getMap = async (oldId) => browser.target(await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && target.targetId !== oldId && /^chrome-extension:.*\/map\.html$/.test(target.url))?.targetId, 'map iframe'))
    let map = await getMap()
    const mapClick = selector => click(page, map, selector)
    const verify = (expression, description) => until(() => map.evaluate(expression), description)
    const request = suffix => map.evaluate('import("./store.js").then(m => m.localRequest(' + JSON.stringify(route + suffix) + '))')
    async function isMapOpen() {
      const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
      const find = node => node.attributes?.includes('overlay') ? node : [...(node.children ?? []), ...(node.shadowRoots ?? [])].map(find).find(Boolean)
      const overlay = find(root)
      return Boolean(overlay && !overlay.attributes.includes('hidden'))
    }
    const source = await until(async () => (await request('/workspaces/gemini').catch(() => null))?.workspace.threads.find(thread => thread.geminiSessionId === sessionId), 'stored initial turns')
    const cards = [0, 2, 4].map(seq => source.id + ':turn:' + seq)
    const card = i => '.thread-card[data-card-id="' + cards[i] + '"]'
    const reader = '.card-inspector'
    const composer = reader + ' .message-composer'
    const drawerCard = i => reader + '[data-inspector-card="' + cards[i] + '"]'
    const earlierAnswer = reader + ' .message-assistant[data-message-seq="1"] .message-body > p'
    const laterAnswer = reader + ' .message-assistant[data-message-seq="3"] .message-body > p'
    const editor = composer + ' .message-editor'
    const detailSeqs = () => map.evaluate('[...document.querySelectorAll(".detail-scroll .message")].map(message => Number(message.dataset.messageSeq))')
    async function selectQuote(answer, expected) {
      await dragText(page, map, answer)
      assert.equal(await map.evaluate('getSelection().toString()'), expected)
      await mapClick('.selection-followup:not([hidden])')
    }
    async function pressKey(key, code, windowsVirtualKeyCode, modifiers = 0) {
      const params = { key, code, windowsVirtualKeyCode, modifiers }
      await page.send('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
      await page.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
    const contents = () => map.evaluate(`(() => {
      const drawer = document.querySelector(${JSON.stringify(reader)})
      const input = drawer.querySelector('.message-editor')
      return [...input.childNodes].flatMap(node => {
        if (node.nodeType === Node.TEXT_NODE) return node.data ? [node.data] : []
        if (node.matches('.inline-quote-token')) return [[node.title, node.dataset.replySeq, node.contentEditable]]
        return [node.tagName]
      })
    })()`)
    await mapClick(card(0) + ' .thread-title')
    await verify('document.querySelector(' + JSON.stringify(drawerCard(0)) + ')', 'reading the first-turn card')
    assert.deepEqual(await detailSeqs(), [0, 1])
    await map.evaluate('document.querySelector(".detail-scroll").scrollTop = 0')
    const scrollTop = await map.evaluate('document.querySelector(".detail-scroll").scrollTop')
    await mapClick(editor)
    await page.send('Input.insertText', { text: 'Why did it spread?' })
    for (let i = 0; i < 8; i++) await pressKey('ArrowLeft', 'ArrowLeft', 37)
    await selectQuote(earlierAnswer, quote)
    assert.deepEqual(await contents(), ['Why did it', [quote, '0', 'false'], ' spread?'])
    assert.ok(await isMapOpen())
    assert.deepEqual(await map.evaluate(`(() => {
      const form = document.querySelector('.message-composer')
      const input = form.querySelector('.message-editor')
      const token = input.querySelector('.inline-quote-token')
      return [document.activeElement === input, input.dataset.empty, form.offsetHeight <= 50,
        token.querySelector('.inline-quote-mark').textContent, document.querySelector('.detail-scroll').scrollTop]
    })()`), [true, 'false', true, '“', scrollTop])
    await pressKey('Backspace', 'Backspace', 8)
    const remaining = await contents()
    assert.ok(remaining.every(part => typeof part === 'string'))
    assert.equal(remaining.join(''), 'Why did it spread?')
    await selectQuote(earlierAnswer, quote)
    // Keep the open composer while selecting the second card behind the drawer.
    await verify('document.querySelector(' + JSON.stringify(card(1) + ' .thread-title') + ')', 'second card mounted')
    await map.evaluate('document.querySelector(' + JSON.stringify(card(1) + ' .thread-title') + ').click()')
    await verify('document.querySelector(' + JSON.stringify(drawerCard(1)) + ')', 'switched to the second-turn card with the draft intact')
    assert.deepEqual(await detailSeqs(), [2, 3])
    await selectQuote(laterAnswer, secondQuote)
    assert.deepEqual(await contents(), ['Why did it', [quote, '0', 'false'], [secondQuote, '2', 'false'], ' spread?'])
    const caret = () => map.evaluate(`(() => {
      const input = document.querySelector('.message-editor')
      const selection = getSelection()
      const range = selection.getRangeAt(0).cloneRange()
      range.setStart(input, 0)
      return [document.activeElement === input, selection.isCollapsed,
        range.cloneContents().querySelectorAll('.inline-quote-token').length, input.dataset.empty]
    })()`)
    assert.deepEqual(await caret(), [true, true, 2, 'false'])
    await page.evaluate('reviseReply("Updated second reply.", true)')
    await verify('document.querySelector(' + JSON.stringify(laterAnswer) + ')?.textContent === "Updated second reply."', 'live projection updates while editing inline quotes')
    assert.deepEqual(await contents(), ['Why did it', [quote, '0', 'false'], [secondQuote, '2', 'false'], ' spread?'])
    assert.deepEqual(await caret(), [true, true, 2, 'false'])
    await pressKey('End', 'End', 35)
    await pressKey('Enter', 'Enter', 13, 8)
    const afterBreak = await contents()
    assert.match(afterBreak.filter(part => typeof part === 'string').join(''), /spread\?\n/, JSON.stringify(afterBreak))
    await page.send('Input.insertText', { text: 'Please compare.' })
    const multiline = await contents()
    assert.match(multiline.filter(part => typeof part === 'string').join(''), /spread\?\nPlease compare\./, JSON.stringify(multiline))
    await verify('document.querySelector(' + JSON.stringify(composer) + ').offsetHeight > 50', 'Shift+Enter expands the composer')
    assert.deepEqual(await page.evaluate('sends'), [])
    await pressKey('Enter', 'Enter', 13)
    await verify(`document.querySelector(${JSON.stringify(drawerCard(1) + ' .message-editor')})?.textContent === ''
      && !document.querySelector('.message-composer .inline-quote-token')`, 'submitted tokens and text cleared with the drawer open').catch(async error => {
      const drawer = await map.evaluate(`[document.querySelector('.card-inspector')?.dataset.inspectorCard, document.querySelector('.message-editor')?.textContent, document.querySelector('#map-recovery').innerText, [...document.querySelectorAll('.message')].map(m => m.textContent)]`)
      throw new Error(error.message + ' ' + JSON.stringify({ drawer, sends: await page.evaluate('sends') }))
    })
    await until(() => page.evaluate('sends.length === 1'), 'background Gemini Send')
    assert.deepEqual(await page.evaluate('sends'), [packagedPrompt])
    assert.equal(await page.evaluate('location.href'), url)
    assert.equal(await isMapOpen(), true)

    await page.evaluate('reviseReply("Streaming response", false)')
    await verify('document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer-pending') + ')?.textContent === "正在回复"', 'pending card on the same map')
    assert.deepEqual(await detailSeqs(), [2, 3])
    assert.ok(await map.evaluate('document.querySelector(' + JSON.stringify(drawerCard(1)) + ') !== null'))
    await page.evaluate('reviseReply("Streaming response got longer", false)')
    await verify('document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer') + ')?.textContent.includes("got longer")', 'live response update visible in the map')
    await page.evaluate('reviseReply("The finished response.", false)')
    await verify('document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer') + ')?.textContent.includes("The finished response.") && document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer-pending') + ')', 'final text visible while Gemini still reports generation')
    // Ending generation via CSSOM does not emit a DOM mutation. The safety
    // snapshot must still capture Gemini's transition out of streaming.
    await page.evaluate(`document.getElementById('fixture-style').sheet.insertRule('.stop-button { display: none !important }')`)
    await verify('document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer > p') + ')?.textContent === "The finished response." && !document.querySelector(' + JSON.stringify(card(2) + ' .thread-answer-pending') + ')', 'automatically synchronized finished reply')
    assert.equal(await isMapOpen(), true)
    assert.equal(await map.evaluate('document.querySelector(' + JSON.stringify(card(2) + ' .thread-title') + ').textContent'), question)
    const edge = (from, to) => '.connectors path[data-from="' + cards[from] + '"][data-to="' + cards[to] + '"]'
    assert.ok(await map.evaluate('[0, 1].every(i => document.querySelector([' + JSON.stringify(edge(0, 1)) + ',' + JSON.stringify(edge(0, 2)) + '][i]))'))
    assert.equal(await map.evaluate('!!document.querySelector(' + JSON.stringify(edge(1, 2)) + ')'), false)
    const positions = await map.evaluate(JSON.stringify(cards.map((_, i) => card(i))) + '.map(s => { const { left, top } = document.querySelector(s).style; return [parseInt(left), parseInt(top)]; })')
    assert.equal(positions[1][0], positions[2][0])
    assert.ok(positions[2][0] > positions[0][0] && positions[2][1] > positions[1][1])
    const saved = (await request('/workspaces/gemini')).workspace.threads.find(thread => thread.id === source.id)
    assert.deepEqual([saved.messages[4].text, saved.messages[4].quote, saved.messages[4].replyToSeq, saved.messages[4].geminiPrompt], [question, quote, 0, packagedPrompt])
    const segments = [{ type: 'text', text: 'Why did it' }, { type: 'quote', text: quote, replyToSeq: 0 },
      { type: 'quote', text: secondQuote, replyToSeq: 2 }, { type: 'text', text: ' spread?\nPlease compare.' }]
    assert.deepEqual(saved.messages[4].segments, segments)
    assert.deepEqual(saved.messages[4].quotes, [quote, secondQuote])
    assert.deepEqual(await detailSeqs(), [2, 3])
    assert.equal(await map.evaluate('document.querySelector(".thread-card.selected")?.dataset.cardId'), cards[1])
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await mapClick(card(2) + ' .thread-title')
    const quotedBody = drawerCard(2) + ' .message-user[data-message-seq="4"] .message-body'
    assert.deepEqual(await map.evaluate('[...document.querySelectorAll(".card-inspector .message")].map(message => Number(message.dataset.messageSeq))'), [4, 5])
    assert.equal(await map.evaluate('document.querySelector(".card-inspector .message-assistant .message-body").textContent.trim()'), 'The finished response.')
    const expectedInline = segments.map(segment => [segment.type, segment.text])
    const readInline = `(() => {
      const body = document.querySelector(${JSON.stringify(quotedBody)})
      const paragraph = body?.querySelector('p.inline-quoted-message')
      if (!paragraph) return null
      const inline = []
      const colors = []
      const marks = []
      for (const node of paragraph.childNodes) {
        if (node.nodeType === Node.TEXT_NODE || node.nodeName === 'BR') {
          const text = node.nodeName === 'BR' ? '\\n' : node.data
          if (inline.at(-1)?.[0] === 'text') inline.at(-1)[1] += text
          else inline.push(['text', text])
        } else if (node.matches?.('.inline-quote-chip')) {
          inline.push(['quote', node.title])
          colors.push(getComputedStyle(node).color)
          marks.push(node.querySelector('.inline-quote-mark')?.textContent)
        } else inline.push(['unexpected', node.nodeName])
      }
      return { inline, colors, marks, rawHeader: body.textContent.includes('> 引用：') }
    })()`
    for (const [theme, color] of [['light', 'rgb(35, 86, 157)'], ['dark', 'rgb(169, 204, 255)']]) {
      await page.evaluate('document.documentElement.dataset.theme = ' + JSON.stringify(theme))
      await verify('document.documentElement.dataset.theme === ' + JSON.stringify(theme), theme + ' map theme applied')
      const expected = { inline: expectedInline, colors: [color, color], marks: ['“', '“'], rawHeader: false }
      let painted
      await until(async () => {
        painted = await map.evaluate(readInline)
        return JSON.stringify(painted) === JSON.stringify(expected)
      }, 'selected follow-up renders inline chips in the composed order (' + theme + ')').catch(error => {
        assert.deepEqual(painted, expected, error.message)
      })
    }
    await page.evaluate('delete document.documentElement.dataset.theme')
    await until(async () => (await request('/workspaces/gemini')).workspace.threads[0].messages[5]?.pending === false, 'finished captured launch')
    // Publish a full revision containing the original excerpt so it resolves without launch metadata.
    await page.evaluate(`document.querySelectorAll('message-content')[1].innerHTML = '<p>Turn two answer. Additional context for this reply.</p>'`)
    await page.evaluate('appendRawTurn(...' + JSON.stringify([resyncedPrompt, 'Fourth reply.']) + ')')
    const fourthCard = source.id + ':turn:6'
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await mapClick('.thread-card[data-card-id="' + fourthCard + '"] .thread-title')
    await verify(`(() => {
      const target = ${JSON.stringify(fourthCard)}
      const title = document.querySelector('[data-card-id="' + target + '"] .thread-title')
      const incoming = [...document.querySelectorAll('.edge-hit[data-to="' + target + '"]')].map(edge => edge.dataset.from)
      const body = document.querySelector('.message-user[data-message-seq="6"] .message-body')
      return title?.textContent === ${JSON.stringify(resyncedQuestion)} && incoming.length === 1 && incoming[0] === ${JSON.stringify(cards[1])}
        && body?.querySelector('.inline-quote-chip')?.title === ${JSON.stringify(secondQuote)}
        && body.textContent.endsWith(${JSON.stringify(resyncedQuestion)}) && !body.textContent.includes('> 引用：')
    })()`, 'capture without a pending launch attaches Turn 4 to Turn 2 and renders the clean question')
    assert.equal((await request('/workspaces/gemini')).workspace.threads[0].messages[6].replyToSeq, 2)
    await mapClick('[data-action="close-card-inspector"]')
    const replyEdge = edge(0, 2) + '.edge-hit'
    await clickEdge(page, map, replyEdge)
    await verify('document.querySelector(' + JSON.stringify('.selected-connector ' + replyEdge.replace('.connectors ', '')) + ')', 'quoted reply edge selected')
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
    await verify('!document.querySelector(' + JSON.stringify(edge(0, 2) + ', ' + edge(1, 2)) + ')', 'quoted reply disconnects without a fallback edge')

    // The first document must be replaced, so restoration exercises sessionStorage and the persisted launch together.
    const oldMapTarget = (await browser.send('Target.getTargets')).targetInfos.find(target => target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url)).targetId
    await mapClick('.sidebar [data-action="create-session"]')
    await mapClick('[data-draft] textarea')
    await page.send('Input.insertText', { text: 'A fresh chat' })
    await mapClick('[data-draft] button[type="submit"]')
    await until(() => page.evaluate('location.pathname === "/app/' + newSessionId + '" && sends[0] === "A fresh chat"').catch(() => false), 'new chat background send')
    map = await getMap(oldMapTarget)
    await until(isMapOpen, 'restored open map')
    await page.evaluate('reviseReply("A fresh answer", true)')
    await verify('[...document.querySelectorAll(".thread-card .thread-answer")].some(answer => answer.textContent.includes("A fresh answer"))', 'new chat reply on the restored map')
    assert.equal(await isMapOpen(), true)
    assert.deepEqual(fixtureErrors, [])
  })
})

for (const driftTurnFour of [false, true]) {
  test('Chromium completes the quoted fifth turn after optimistic ID replacement' + (driftTurnFour ? ' with Turn 4 quote drift' : ''), {
    skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
  }, async () => {
    await withBrowser(chromium, root, async browser => {
      const origin = 'https://gemini.google.com'
      const sessionId = 'quoted-fifth'
      const url = origin + '/app/' + sessionId
      const quote = '卢卡奇对康德“自在之物”的剖析'
      const earlierQuote = '康德对“自在之物”的区分'
      const question = '是什么'
      const completed = '卢卡奇分析了康德体系中主体与客体的分裂，并追问这种分裂的社会根源。'
      const fourthPrompt = formatQuotedPrompt('请比较两者', [earlierQuote])
      const turns = [
        ['第一问', earlierQuote], ['第二问', '第二轮回答'], ['第三问', '第三轮回答'], [fourthPrompt, quote],
      ]
      const markup = '<!doctype html><meta charset="utf-8"><title>Gemini</title>' +
        '<style>.query-text{white-space:pre-wrap}</style>' +
        '<main><infinite-scroller data-turn-id="shared-history">' +
        turns.map(([user, answer], index) => '<div class="conversation-container" data-turn-id="' + (index < 2 ? 'shared-turn' : 'turn-' + (index + 1)) + '">' +
          '<user-query data-response-id="ignored-user-response-id"><p class="query-text">' + user + '</p></user-query>' +
          '<model-response><message-content><p>' + answer + '</p></message-content></model-response></div>').join('') +
        '</infinite-scroller></main><input-container><textarea aria-label="Gemini prompt"></textarea>' +
        '<button class="send-button">Send</button></input-container><button class="stop-button" hidden>Stop</button>' +
        '<script>(' + hostScript.toString() + ')()</script>'
      function hostScript() {
        const historyPane = document.querySelector('infinite-scroller')
        const editor = document.querySelector('textarea')
        const stop = document.querySelector('.stop-button')
        window.sends = []
        document.querySelector('.send-button').onclick = () => {
          if (!editor.value) return
          window.sends.push(editor.value)
          const wrapper = document.createElement('div')
          wrapper.className = 'conversation-container'
          wrapper.dataset.turnId = 'optimistic-' + (4 + window.sends.length)
          wrapper.innerHTML = '<user-query><p class="query-text"></p></user-query><model-response><message-content></message-content></model-response>'
          wrapper.querySelector('.query-text').textContent = editor.value
          historyPane.append(wrapper)
          if (window.sends.length === 2) {
            historyPane.firstElementChild.remove()
            historyPane.firstElementChild.remove()
          }
          editor.value = ''
          stop.hidden = false
        }
        window.completeFifth = (answer, drift) => {
          const turn = historyPane.lastElementChild
          const settled = turn.cloneNode(true)
          settled.dataset.turnId = 'settled-5'
          settled.querySelector('message-content').textContent = answer
          if (drift) {
            const previous = turn.previousElementSibling.querySelector('.query-text')
            previous.textContent = previous.textContent.replace(/^> /gm, '').replace(/[“”]/g, '"')
          }
          turn.replaceWith(settled)
          stop.hidden = true
        }
      }
      const { targetInfos } = await browser.send('Target.getTargets')
      const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
      const fixtureErrors = []
      browser.on('Fetch.requestPaused', (event, session) => {
        if (session !== page.sessionId) return
        void page.send('Fetch.fulfillRequest', {
          requestId: event.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(markup).toString('base64'),
        }).catch(error => fixtureErrors.push(error))
      })
      await page.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] })
      await page.send('Page.navigate', { url })
      await clickAt(page, ...await until(() => hostButton(page, '地图'), 'map switch'))
      const target = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(item =>
        item.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(item.url)), 'map iframe')
      const map = await browser.target(target.targetId)
      const request = (suffix, options) => map.evaluate('import("./store.js").then(m => m.localRequest(' +
        JSON.stringify(route + suffix) + ', ' + JSON.stringify(options) + '))')
      const workspace = async () => (await request('/workspaces/gemini')).workspace
      const saved = async () => (await workspace()).threads.find(thread => thread.geminiSessionId === sessionId)
      const seed = await until(async () => (await saved().catch(() => null))?.messages.length === 8 && saved(), 'four durable turns')
      assert.deepEqual(seed.messages.filter(message => message.kind === 'user').map(message => message.turnId),
        [undefined, undefined, 'turn-3', 'turn-4'])
      const turnId = number => seed.id + ':turn:' + number
      const card = number => '.thread-card[data-card-id="' + turnId(number) + '"]'
      const detail = '.card-inspector'
      const editor = detail + ' .message-editor'
      const submit = detail + ' .message-composer button[type="submit"]'
      const clickMap = selector => click(page, map, selector)
      const verify = (expression, description) => until(() => map.evaluate(expression), description)
      await clickMap(card(6) + ' .thread-title')
      await dragText(page, map, detail + ' .message-assistant[data-message-seq="7"] .message-body p')
      assert.equal(await map.evaluate('getSelection().toString()'), quote)
      await clickMap('.selection-followup:not([hidden])')
      await page.send('Input.insertText', { text: question })
      await clickMap(submit)
      const fourthDrawer = detail + '[data-inspector-card="' + turnId(6) + '"]'
      await verify('document.querySelector(' + JSON.stringify(card(8)) + ') && document.querySelector(' + JSON.stringify(fourthDrawer) + ')', 'fifth card appears while the fourth card stays open')
      assert.deepEqual(await page.evaluate('sends'), [formatQuotedPrompt(question, [quote])])
      const pending = await until(async () => {
        const thread = await saved()
        return thread.messages.find(message => message.sourceSeq === 9)?.pending && thread
      }, 'durable fifth turn with an empty pending answer')
      const pendingUser = pending.messages.find(message => message.sourceSeq === 8)
      assert.equal(pendingUser.turnId, 'optimistic-5')
      assert.equal(pending.messages.find(message => message.sourceSeq === 9).text, '')
      await verify('chrome.storage.local.get(null).then(records => !Object.keys(records).some(key => key.startsWith("pendingLaunch:")))',
        'send lock released while the assistant is still generating')
      const edge = '.edge-hit[data-from="' + turnId(6) + '"][data-to="' + turnId(8) + '"]'
      await verify('document.querySelector(' + JSON.stringify(edge) + ')', 'quoted edge to the fifth card')
      const fifthCardHandle = JSON.stringify(card(8))
      await map.evaluate('window.originalFifthCard = document.querySelector(' + fifthCardHandle + '); true')
      await clickMap(editor)
      await page.evaluate('completeFifth(...' + JSON.stringify([completed, driftTurnFour]) + ')')
      const finished = await until(async () => {
        const thread = await saved()
        return thread.messages.find(message => message.sourceSeq === 9)?.text === completed && thread
      }, 'completed answer committed automatically at sequence 9')
      const fifth = finished.messages.find(message => message.sourceSeq === 8)
      assert.equal(finished.id, seed.id)
      assert.equal(finished.messages.filter(message => message.kind === 'user').length, 5)
      assert.deepEqual([fifth.turnId, fifth.turnIdAliases, fifth.text, fifth.quote, fifth.segments, fifth.replyToSeq],
        ['settled-5', ['optimistic-5'], question, quote, pendingUser.segments, 6])
      assert.ok(fifth.segments.some(segment => segment.type === 'quote' && segment.text === quote))
      const fourth = finished.messages.find(message => message.sourceSeq === 6)
      assert.deepEqual([fourth.text, fourth.quote, fourth.quotes, fourth.replyToSeq], ['请比较两者', earlierQuote, [earlierQuote], 0])
      assert.equal(finished.messages.find(message => message.sourceSeq === 9).pending, false)
      await verify('(() => {' +
        'const card = document.querySelector(' + fifthCardHandle + ');' +
        'const drawer = document.querySelector(' + JSON.stringify(fourthDrawer) + ');' +
        'return card === window.originalFifthCard && document.querySelectorAll(".thread-card").length === 5 &&' +
        'card.querySelector(".thread-answer").textContent.trim() === ' + JSON.stringify(completed) + ' &&' +
        'drawer?.querySelectorAll(".message").length === 2 && drawer.querySelector(' + JSON.stringify('.message-assistant[data-message-seq="7"]') + ') &&' +
        'document.querySelector(' + JSON.stringify(edge) + ') && document.activeElement === document.querySelector(' + JSON.stringify(editor) + ');})()',
      'the same fifth map card finishes while the fourth card and composer stay open')
      await page.send('Input.insertText', { text: '第六个问题' })
      await clickMap(submit)
      await until(() => page.evaluate('sends[1] === "第六个问题"'), 'sixth follow-up sends immediately')
      await until(async () => (await saved()).messages.some(message => message.sourceSeq === 10 && message.text === '第六个问题' && message.boundLaunchId && message.replyToSeq === 6),
        'sixth follow-up binds even though earlier turns unmounted')
      if (!driftTurnFour) {
        const destination = 'new-route-after-fifth'
        await observeSyncDiagnostics(map)
        await page.evaluate('history.pushState({}, "", "/app/' + destination + '"); document.title = "Loading next chat"')
        await verify('window.syncDiagnostics.some(message => message.includes("' + destination + '"))', 'publisher sees the new route')
        assert.ok(!(await workspace()).threads.some(thread => thread.geminiSessionId === destination), 'old mounted DOM does not get stored at the new route')
        await page.evaluate('document.querySelector("infinite-scroller").innerHTML = "<user-query><p class=query-text>New route question</p></user-query><model-response><message-content>New route answer</message-content></model-response>"; document.querySelector(".stop-button").hidden = true')
        const routed = await until(async () => (await workspace()).threads.find(thread => thread.geminiSessionId === destination), 'new route is captured after its DOM arrives')
        assert.deepEqual(routed.messages.map(message => message.text), ['New route question', 'New route answer'])
      }
      assert.deepEqual(fixtureErrors, [])
    })
  })
}

test('Chromium renders and physically clicks the Gemini overlay, graph, recovery, and confirmations', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  assert.doesNotMatch(read('app.js'), /window\.confirm\s*\(/)
  await withBrowser(chromium, root, async (browser, profile) => {
    const url = 'https://gemini.google.com/app/3ed5ac71ca1e1280'
    const html = '<!doctype html><meta charset="utf-8"><title>农业革命与人类演化 - Gemini</title>' +
      '<style>user-query,model-response,message-content{display:contents}</style><main></main>'
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const pausedErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(html).toString('base64'),
      }).catch(error => pausedErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.navigate', { url })
    const hostClick = async label => clickAt(page, ...await until(() => hostButton(page, label), 'host button ' + label))
    await hostClick('地图')
    const frameId = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url))?.targetId, 'cross-origin map iframe')
    const map = await browser.target(frameId)
    await map.evaluate('document.addEventListener("click", e => globalThis.lastMapClick = e.target.outerHTML.slice(0, 240), true)')
    await page.evaluate('document.addEventListener("click", e => globalThis.lastHostClick = e.target.outerHTML.slice(0, 240), true)')
    const verify = (expression, description) => until(() => map.evaluate(expression), description)
    const mapClick = selector => click(page, map, selector)
    const request = (route, method = 'GET', body) => map.evaluate(
      'import("./store.js").then(m => m.localRequest(' + JSON.stringify('/synapse/api' + route) + ', ' + JSON.stringify({ method, body }) + '))')
    await verify('document.querySelector("[data-sync-status]")?.textContent.includes("未提取到对话（0 轮）")', 'zero-turn diagnostic')
    assert.equal(await map.evaluate('document.querySelector(".canvas-tabs, [data-action=show-thread]")'), null)

    await until(async () => {
      const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
      return JSON.stringify(root).includes('"class","overlay"') && !JSON.stringify(root).includes('overlay is-opening')
    }, 'host reveals interactive iframe').catch(async error => {
      const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
      throw new Error(error.message + ' ' + (JSON.stringify(root).match(/.{0,30}overlay.{0,120}/g) ?? []).join(' '))
    })
    await mapClick('.sidebar [data-action="open-settings"]')
    await verify('document.querySelector(".settings-dialog[open]")?.innerText.includes("Gemini 发送方式")', 'settings dialog').catch(async error => {
      throw new Error(error.message + ' (map click ' + await map.evaluate('globalThis.lastMapClick') + ', host click ' + await page.evaluate('globalThis.lastHostClick') + ')')
    })
    await mapClick('[data-select-trigger="synapse-pref-autoSend"]')
    await mapClick('#synapse-pref-autoSend-menu [data-select-option="0"]')
    await mapClick('[data-select-trigger="synapse-pref-autoSend"]')
    await mapClick('#synapse-pref-autoSend-menu [data-select-option="1"]')
    await verify('JSON.parse(localStorage.getItem("gemini-synapse:preferences:v1"))?.autoSend === true', 'auto-send preference')
    await mapClick('[data-select-trigger="synapse-pref-autoSend"]')
    await mapClick('#synapse-pref-autoSend-menu [data-select-option="0"]')
    await mapClick('[data-settings-action="close"]')
    await mapClick('[data-select-trigger="synapse-workspace-select"]')
    await verify('document.querySelector("#synapse-workspace-select-menu [role=option]")', 'workspace dropdown')
    await mapClick('#synapse-workspace-select-menu [role=option]')
    for (const selector of ['.sidebar [data-action="create-session"]', '.empty-canvas [data-action="create-session"]']) {
      await mapClick(selector)
      await verify('document.querySelector("[data-draft] textarea")', 'new session draft')
      await mapClick('[data-action="cancel-draft"]')
      await verify('document.querySelector(".empty-canvas")', 'draft cancelled').catch(async error => {
        const details = await map.evaluate('[globalThis.lastMapClick, document.querySelector("#map-recovery").innerText, document.querySelector("#app").inert, Boolean(document.querySelector("[data-draft]"))]')
        throw new Error(error.message + ' ' + JSON.stringify(details))
      })
    }
    for (const theme of ['light', 'dark']) {
      const icon = await map.evaluate('((theme) => { document.documentElement.dataset.theme = theme; const svg = document.querySelector(".canvas-more-button svg"); const style = getComputedStyle(svg); return [svg.getBoundingClientRect().width, svg.children.length, style.fill, style.color] })(' + JSON.stringify(theme) + ')')
      assert.ok(icon[0] >= 16 && icon[1] === 3)
      assert.equal(icon[2], icon[3])
    }
    await mapClick('.canvas-more-button')
    await verify('document.querySelector("#synapse-canvas-more-menu [role=menuitem]")', 'more menu')
    await mapClick('.canvas-more-button')
    await mapClick('[data-action="sync-current"]')
    await verify('!document.querySelector("#map-recovery").hidden && document.querySelector("#map-recovery").innerText.includes("0 轮")', 'manual zero-turn error')
    assert.ok(await map.evaluate('document.querySelector("#map-recovery").getBoundingClientRect().top > document.querySelector(".empty-canvas > .canvas-controls").getBoundingClientRect().bottom'))
    await mapClick('#map-recovery [data-close]')
    await verify('document.querySelector("#map-recovery").hidden', 'error close')

    await map.evaluate(String.raw`(() => {
 let proto = HTMLTemplateElement.prototype
 while (!Object.hasOwn(proto, 'innerHTML')) proto = Object.getPrototypeOf(proto)
 const descriptor = Object.getOwnPropertyDescriptor(proto, 'innerHTML')
 globalThis.failGraph = true
 Object.defineProperty(proto, 'innerHTML', { ...descriptor, set(value) {
   if (globalThis.failGraph && this instanceof HTMLTemplateElement && value.includes('cards-layer')) throw Error('forced graph error')
   descriptor.set.call(this, value)
 } })
})()`)
    assert.deepEqual(await page.evaluate(String.raw`(() => {
 document.querySelector('main').innerHTML = '<user-query data-turn-id="root-turn"><div class="query-content">农业为何兴起？</div></user-query><model-response></model-response>'
 const response = document.querySelector('model-response')
 response.attachShadow({ mode: 'open' }).innerHTML = '<message-content style="display:contents"><p>农业逐步兴起。</p></message-content>'
 return [document.querySelector('user-query').getClientRects().length, response.getClientRects().length]
})()`), [0, 0])
    await mapClick('[data-action="sync-current"]')
    await verify('!document.querySelector("#map-recovery").hidden && document.querySelector("#map-recovery").innerText.includes("对话已保存，但地图渲染失败") && document.querySelector("#app").inert', 'independent render failure')
    const { workspace: saved } = await request('/workspaces/gemini')
    const [parent] = saved.threads
    assert.equal(parent.title, '农业革命与人类演化')
    assert.deepEqual(parent.messages.map(message => message.text), ['农业为何兴起？', '农业逐步兴起。'])
    assert.equal(parent.messages[0].turnId, 'root-turn')
    await map.evaluate('document.querySelector("#map-recovery [data-retry]").addEventListener("click", () => { globalThis.failGraph = false }, { capture: true, once: true })')
    await mapClick('#map-recovery [data-retry]')
    await verify('document.querySelector(".thread-card") && document.querySelector("#map-recovery").hidden && !document.querySelector("#app").inert', 'same revision retry')
    assert.equal((await request('/workspaces/gemini')).workspace.updatedAt, saved.updatedAt)
    assert.deepEqual(await map.evaluate('[...document.querySelectorAll(".thread-card")].map(e => e.dataset.cardId)'), [parent.id + ':turn:0'])

    await request('/sessions/sync', 'POST', { geminiUrl: url, title: parent.title, turns: [
      { user: '农业为何兴起？', assistant: '农业逐步兴起。', turnId: 'root-turn' }, { user: 'Later turn', assistant: 'Later answer' },
    ] })
    const { thread: branch } = await request('/workspaces/gemini', 'POST', {
      title: 'Branch', question: 'Branch question', answer: 'Branch answer', parentId: parent.id, parentSeq: 0, position: { x: 480, y: -180 },
    })
    const { thread: merged } = await request('/workspaces/gemini', 'POST', {
      title: 'Merge', question: 'Merge question', parentId: parent.id, parentSeq: 2,
      extraParents: [{ threadId: branch.id, seq: 0 }], position: { x: 480, y: 310 },
    })
    const cards = [parent.id + ':turn:0', parent.id + ':turn:2', branch.id + ':turn:0', merged.id + ':turn:0']
    await verify(JSON.stringify(cards) + '.every(id => [...document.querySelectorAll(".thread-card")].some(card => card.dataset.cardId === id))', 'all mounted graph cards')
    const links = await map.evaluate('[...document.querySelectorAll(".connectors path[data-from]:not(.edge-hit)")].map(p => [p.dataset.from, p.dataset.to, getComputedStyle(p).strokeDasharray, p.getTotalLength()])')
    for (const [from, to, dashed] of [[0, 1, false], [0, 2, false], [1, 3, false], [2, 3, true]]) {
      assert.ok(links.some(link => link[0] === cards[from] && link[1] === cards[to] && (link[2] !== 'none') === dashed && link[3] > 0), JSON.stringify(links))
    }

    const canvasBounds = () => map.evaluate(`(() => {
      const { top, left, width, height } = document.querySelector('.canvas-viewport').getBoundingClientRect()
      return { top, left, width, height, viewportWidth: innerWidth, viewportHeight: innerHeight }
    })()`)
    const assertClearOfHostPill = async () => {
      const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
      function findPill(node) {
        if (node.attributes?.includes('Gemini Synapse · 对话 ⇄ 地图')) return node
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
          const pill = findPill(child)
          if (pill) return pill
        }
      }
      const { model } = await page.send('DOM.getBoxModel', { nodeId: findPill(root).nodeId })
      const [left, top, , , right, bottom] = model.border
      const controls = await map.evaluate(`[...document.querySelectorAll('.canvas-top-controls, .canvas-left-controls > *, .sidebar-toggle')].map(control => {
        const { left, top, right, bottom, width } = control.getBoundingClientRect()
        return { left, top, right, bottom, width }
      }).filter(control => control.width > 0)`)
      assert.ok(controls.every(control => control.right <= left || control.left >= right || control.bottom <= top || control.top >= bottom), JSON.stringify({ controls, left, top, right, bottom }))
    }
    const expanded = await canvasBounds()
    assert.equal(await map.evaluate('document.querySelector(".topbar")'), null)
    assert.ok(expanded.top <= 8 && expanded.height >= expanded.viewportHeight - 8, JSON.stringify(expanded))
    assert.equal(await map.evaluate('document.querySelector(".sidebar-head [data-action=close], .sidebar-head .gemini-back")'), null)
    assert.ok(await map.evaluate(`(() => {
      const button = document.querySelector('.sidebar-heading [data-action="show-archives"]')
      const title = button.previousElementSibling
      const style = getComputedStyle(button)
      const centerY = element => {
        const { top, height } = element.getBoundingClientRect()
        return top + height / 2
      }
      return button.textContent === '已归档' && button.scrollWidth <= button.clientWidth
        && button.scrollHeight <= button.clientHeight && button.offsetHeight === 26
        && style.paddingInlineStart === '10px' && style.whiteSpace === 'nowrap'
        && Math.abs(centerY(button) - centerY(title)) <= 1
    })()`), 'archive pill fits its text and aligns with 会话')
    assert.deepEqual(await map.evaluate(`[...document.querySelectorAll('.canvas-tool-controls button')].map(button => button.dataset.canvasTool)`), ['select', 'connect'])
    assert.equal(await map.evaluate('document.querySelector("#map-sync-status")'), null)
    await mapClick('[data-canvas-menu="zoom"]')
    assert.deepEqual(await map.evaluate(`[...document.querySelectorAll('#synapse-canvas-zoom-menu [role="menuitem"]')].map(item => item.firstElementChild.textContent)`), ['恢复 100%', '适配当前范围'])
    await mapClick('[data-canvas-menu="zoom"]')

    const toggleOrigin = () => map.evaluate(`(() => {
      const { left, top } = document.querySelector('.sidebar-toggle').getBoundingClientRect()
      return [left, top]
    })()`)
    assert.deepEqual(await toggleOrigin(), [12, 10])
    assert.ok(await map.evaluate(`(() => {
      const toggle = document.querySelector('.sidebar-toggle')
      window.originalSidebarToggle = toggle
      return document.querySelectorAll('.sidebar-toggle').length === 1 && getComputedStyle(toggle).position === 'fixed'
        && document.querySelector('.sidebar-head .brand').getBoundingClientRect().left > toggle.getBoundingClientRect().right
    })()`), 'one fixed sidebar toggle sits clear of the brand')
    const [x, y] = await map.evaluate(`(() => {
      const { left, top, width, height } = document.querySelector('.sidebar-toggle').getBoundingClientRect()
      return [left + width / 2, top + height / 2]
    })()`)
    await clickAt(page, x, y)
    await verify(`getComputedStyle(document.querySelector("#map-sidebar")).display === "none" && document.activeElement?.matches('.sidebar-toggle[aria-expanded="false"]')`, 'sidebar collapsed and expand control focused')
    const collapsed = await canvasBounds()
    assert.ok(collapsed.width > expanded.width + 200 && collapsed.left === 0 && collapsed.width === collapsed.viewportWidth, JSON.stringify(collapsed))
    assert.equal(await map.evaluate('localStorage.getItem("gemini-synapse:sidebar-collapsed:v1")'), 'true')
    assert.deepEqual(await toggleOrigin(), [12, 10])
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x, y })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x, y })
    await verify(`getComputedStyle(document.querySelector("#map-sidebar")).display === "flex" && document.activeElement?.matches('.sidebar-toggle[aria-expanded="true"]')`, 'sidebar expands and restores its toggle focus')
    assert.deepEqual(await canvasBounds(), expanded)
    assert.deepEqual(await toggleOrigin(), [12, 10])
    assert.ok(await map.evaluate('document.querySelectorAll(".sidebar-toggle").length === 1 && document.querySelector(".sidebar-toggle") === window.originalSidebarToggle'))
    assert.equal(await map.evaluate('localStorage.getItem("gemini-synapse:sidebar-collapsed:v1")'), 'false')
    assert.equal(await map.evaluate('document.querySelector(".canvas-tabs, .thread-card footer [data-action=show-thread]")'), null)
    const openReader = cardId => mapClick('.thread-card[data-card-id="' + cardId + '"] .thread-title')
    const reader = '.card-inspector'
    const pressKey = async key => {
      await page.send('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown' })
      await page.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
    }
    const escape = () => pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await mapClick('.tree-row[data-thread="' + parent.id + '"]')
    if (!await map.evaluate('Boolean(document.querySelector(".canvas-focus-label"))')) await mapClick('[data-action="focus-thread"]')
    await verify('document.querySelector(".canvas-left-controls .canvas-focus-label")', 'focus label next to the left controls')
    await mapClick('.sidebar-toggle')
    assert.ok(await map.evaluate(`document.querySelector('.canvas-focus-label').getBoundingClientRect().left > document.querySelector('.sidebar-toggle').getBoundingClientRect().right`))
    await assertClearOfHostPill()
    await mapClick('.sidebar-toggle')
    await mapClick('[data-action="show-workspace"]')
    const panOrigin = await map.evaluate(`(() => {
      const viewport = document.querySelector('.canvas-viewport')
      const bounds = viewport.getBoundingClientRect()
      const isEmpty = (x, y) => {
        const element = document.elementFromPoint(x, y)
        return viewport.contains(element) && !element.closest('.thread-card, .edge-hit')
      }
      for (let y = bounds.bottom - 80; y > 80; y -= 80) {
        for (let x = bounds.left + 40; x < bounds.right - 80; x += 80) {
          if (isEmpty(x, y) && isEmpty(x - 24, y)) return { x, y }
        }
      }
      return null
    })()`)
    assert.ok(panOrigin, 'an empty canvas point is available for dragging')
    const panTarget = { x: panOrigin.x + 24, y: panOrigin.y }
    const camera = 'new DOMMatrix(getComputedStyle(document.querySelector(".canvas-content")).transform).e'
    const initialX = await map.evaluate(camera)
    const dragCanvas = async (start, end, button) => {
      const buttons = button === 'middle' ? 4 : 1
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, buttons, clickCount: 1, ...start })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, buttons, ...end })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount: 1, ...end })
    }
    const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }
    for (const [button, holdSpace] of [['left', false], ['middle', false], ['left', true]]) {
      if (holdSpace) await page.send('Input.dispatchKeyEvent', { ...space, type: 'rawKeyDown' })
      const gesture = holdSpace ? 'Space+drag' : button === 'middle' ? 'middle-click drag' : 'empty canvas drag'
      await dragCanvas(panOrigin, panTarget, button)
      await verify(camera + ' === ' + (initialX + 24), gesture + ' pans right')
      await dragCanvas(panTarget, panOrigin, button)
      await verify(camera + ' === ' + initialX, gesture + ' returns the camera')
      if (holdSpace) await page.send('Input.dispatchKeyEvent', { ...space, type: 'keyUp' })
    }
    await mapClick('[data-canvas-menu="zoom"]')
    const fitItem = await verify('[...document.querySelectorAll("[data-canvas-menu-item]")].find(button => button.textContent.includes("适配当前范围"))?.dataset.canvasMenuItem', 'fit current canvas scope')
    await mapClick('[data-canvas-menu-item="' + fitItem + '"]')
    await openReader(cards[1])
    await verify(`(() => {
      const drawer = document.querySelector('.card-inspector')
      if (drawer?.dataset.inspectorCard !== ${JSON.stringify(cards[1])}) return false
      const canvas = document.querySelector('.canvas-viewport').getBoundingClientRect()
      const bounds = drawer.getBoundingClientRect()
      const controls = document.querySelector('.canvas-top-controls')
      const toolbar = controls.getBoundingClientRect()
      return drawer.getAnimations().length === 0 && bounds.width >= 460 && bounds.width <= 540
        && bounds.top === 0 && Math.abs(innerHeight - bounds.bottom) < 1
        && canvas.left < bounds.left && Math.abs(canvas.right - bounds.right) < 1
        && Number(getComputedStyle(drawer).zIndex) > Number(getComputedStyle(controls).zIndex)
        && toolbar.left >= bounds.left && drawer.contains(document.elementFromPoint(toolbar.left + toolbar.width / 2, toolbar.top + toolbar.height / 2))
    })()`, 'single-turn drawer alongside the map')
    const readerWidth = () => map.evaluate('document.querySelector(".card-inspector").offsetWidth')
    const resizePoint = () => map.evaluate(`(() => {
      const handle = document.querySelector('[role="separator"][aria-label="调整右侧面板宽度"]')
      const rect = handle.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    const defaultWidth = await readerWidth()
    const startResize = await resizePoint()
    const resized = { x: startResize.x - 132, y: startResize.y }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...startResize })
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...startResize })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: resized.x + 60, y: resized.y })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...resized })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...resized })
    await verify(`document.querySelector('.card-inspector').offsetWidth === ${defaultWidth + 132}`, 'physical drag widens the reader')
    assert.equal(await map.evaluate('localStorage.getItem("gemini-synapse:reader-width:v1")'), String(defaultWidth + 132))
    await pressKey({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
    assert.equal(await readerWidth(), defaultWidth + 108)
    await pressKey({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 })
    assert.equal(await readerWidth(), defaultWidth + 132)
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await openReader(cards[1])
    await verify(`document.querySelector('.card-inspector')?.offsetWidth === ${defaultWidth + 132} && document.querySelector('.card-inspector').getAnimations().length === 0`, 'reopening restores custom width')
    const reset = await resizePoint()
    await clickAt(page, reset.x, reset.y)
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 2, ...reset })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 2, ...reset })
    await verify(`document.querySelector('.card-inspector').offsetWidth === ${defaultWidth}`, 'double-click resets the reader width')
    assert.equal(await map.evaluate('localStorage.getItem("gemini-synapse:reader-width:v1")'), null)
    const detail = await map.evaluate(`(() => {
      const drawer = document.querySelector('.card-inspector')
      return {
        title: drawer.querySelector('.detail-head h1').textContent,
        actions: [...drawer.querySelectorAll('header.detail-head button')].map(button => button.textContent),
        branchControls: drawer.querySelectorAll('[data-action="open-branch"], .message-branch').length,
        messages: [...drawer.querySelectorAll('.message-body > p:first-child')].map(message => message.textContent),
        composer: [drawer.querySelector('.message-editor').getAttribute('aria-placeholder'), drawer.querySelector('[type=submit]').textContent],
      }
    })()`)
    assert.deepEqual(detail, {
      title: parent.title,
      actions: ['×'],
      branchControls: 0,
      messages: ['Later turn', 'Later answer'],
      composer: ['继续当前会话…', '发送'],
    })
    await mapClick(reader + ' .message-editor')
    await escape()
    await verify('!document.querySelector(".card-inspector") && document.activeElement.matches(".canvas-viewport")', 'Escape closes the reader from the composer')
    await openReader(cards[0])
    await mapClick('[data-canvas-tool="connect"]')
    await verify('document.querySelector(".canvas-viewport.connect-tool")', 'connect mode with the reader open')
    await escape()
    await verify('!document.querySelector(".canvas-viewport.connect-tool") && document.querySelector(".card-inspector")', 'Escape cancels connect mode before closing the reader')
    await mapClick('.sidebar [data-action="open-settings"]')
    await verify('document.querySelector(".settings-dialog[open]")', 'settings with the reader open')
    await escape()
    await verify('!document.querySelector(".settings-dialog[open]") && document.querySelector(".card-inspector")', 'Escape closes a dialog before the reader')
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await verify('!document.querySelector(".card-inspector")', 'reader close button')
    // Card-face selection still opens its own draft when the reader is closed.
    const answer = '.thread-card[data-card-id="' + cards[0] + '"] .thread-answer > p'
    await dragText(page, map, answer, 2, 6)
    assert.equal(await map.evaluate('getSelection().toString()'), '逐步兴起')
    await mapClick('.selection-followup:not([hidden])')
    await verify('document.activeElement === document.querySelector("[data-draft] textarea") && document.activeElement.value === "" && document.querySelector("[data-draft] .quote-pill")?.title === "逐步兴起"', 'focused empty card follow-up with its own quote')
    assert.equal(await map.evaluate('document.querySelector(".draft-connector")?.dataset.from'), cards[0])
    assert.equal(await map.evaluate('document.querySelector(".card-inspector")'), null)
    await page.send('Input.insertText', { text: 'Keep this draft question' })
    await mapClick('[data-draft] [data-action="remove-quote"]')
    await verify('!document.querySelector("[data-draft] .quote-pill") && document.querySelector("[data-draft] textarea").value === "Keep this draft question"', 'removing the card quote leaves the question intact')
    await mapClick('[data-action="cancel-draft"]')

    const custom = (await request('/workspaces/gemini/edges', 'POST', { fromThreadId: branch.id, fromSeq: 0, toThreadId: parent.id, toSeq: 2, label: 'Related turn' })).edge
    await verify('document.querySelector(".edge-label")?.textContent === "Related turn"', 'custom edge label rendered')
    await browser.send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await map.evaluate('globalThis.exportedFiles = []; URL.createObjectURL = (blob => { const create = URL.createObjectURL.bind(URL); return blob => { globalThis.exportedFiles.push(blob.text()); return create(blob) } })()')
    const exportFromMenu = async label => {
      await mapClick('.canvas-more-button')
      const item = await map.evaluate('Array.from(document.querySelectorAll("#synapse-canvas-more-menu [role=menuitem]")).find(button => button.textContent.includes(' + JSON.stringify(label) + '))?.dataset.canvasMenuItem')
      assert.ok(item, label)
      await mapClick('[data-canvas-menu-item="' + item + '"]')
    }
    await exportFromMenu('Obsidian')
    await verify('globalThis.exportedFiles.length === 1', 'Canvas download')
    const canvas = JSON.parse(await map.evaluate('globalThis.exportedFiles[0]'))
    const canvasEdge = canvas.edges.find(item => item.id === 'custom:' + custom.id)
    assert.deepEqual([canvasEdge.fromNode, canvasEdge.toNode, canvasEdge.toEnd, canvasEdge.label], [cards[2], cards[1], 'arrow', 'Related turn'])
    await exportFromMenu('导出 JSON')
    await verify('globalThis.exportedFiles.length === 2', 'JSON backup download')
    const backup = JSON.parse(await map.evaluate('globalThis.exportedFiles[1]'))
    assert.deepEqual(backup.workspaces.find(ws => ws.id === 'gemini').customEdges, [custom])
    const file = join(profile, 'restore-fixture.json')
    await writeFile(file, JSON.stringify(backup))
    await mapClick('.sidebar [data-action="select-thread"][data-thread="' + merged.id + '"]')
    const archive = () => mapClick('.tree-archive[data-thread="' + merged.id + '"]')
    await archive()
    await verify('document.querySelector(".gemini-composer[open] h2")?.textContent === "归档会话"', 'archive confirmation')
    await mapClick('.gemini-composer[open] button[type=button]')
    assert.equal((await request('/workspaces/gemini')).workspace.threads.length, 3)
    await archive()
    await mapClick('.gemini-composer[open] button[type=submit]')
    await until(async () => (await request('/workspaces/gemini')).workspace.threads.length === 2, 'confirmed archive')
    await map.send('Page.enable')
    await map.send('Page.setInterceptFileChooserDialog', { enabled: true })
    let chooser
    browser.on('Page.fileChooserOpened', (event, session) => {
      if (session === map.sessionId) chooser = event
    })
    await mapClick('.canvas-more-button')
    const restoreItem = await map.evaluate('[...document.querySelectorAll("#synapse-canvas-more-menu [role=menuitem]")].find(button => button.textContent.includes("导入 JSON 备份"))?.dataset.canvasMenuItem')
    assert.ok(restoreItem)
    await mapClick('[data-canvas-menu-item="' + restoreItem + '"]')
    const { backendNodeId } = await until(() => chooser, 'restore file chooser in the map iframe')
    assert.ok(Number.isInteger(backendNodeId) && backendNodeId > 0, 'restore chooser must identify its file input')
    await map.send('DOM.setFileInputFiles', { backendNodeId, files: [file] })
    await verify('document.querySelector(".gemini-composer[open] h2")?.textContent === "还原备份"', 'restore confirmation')
    await mapClick('.gemini-composer[open] button[type=submit]')
    await until(async () => (await request('/workspaces/gemini')).workspace.threads.length === 3, 'confirmed restore')
    assert.deepEqual((await request('/workspaces/gemini')).workspace.customEdges, [custom])

    const { thread: longThread } = await request('/workspaces/gemini', 'POST', {
      title: 'A long conversation title that needs to fit on one slim row alongside the drawer actions',
      turns: Array.from({ length: 24 }, (_, index) => ({
        user: 'Question ' + (index + 1),
        assistant: '## Answer ' + (index + 1) + '\n\n' + 'Paragraph of reading content. '.repeat(index === 22 ? 70 : 36)
          + (index === 22 ? 'End of the original long reply.' : ''),
      })),
    })
    await mapClick('.tree-row[data-thread="' + longThread.id + '"]')
    await verify(`(() => {
      const answers = [...document.querySelectorAll('.thread-card[data-thread] .thread-answer')]
      return answers.length > 0 && !document.querySelector('.thread-card .thread-meta')
        && answers.some(answer => answer.clientHeight >= 185 && answer.scrollHeight > answer.clientHeight)
    })()`, 'map cards omit the turn-label row and show a taller reply area')
    await openReader(longThread.id + ':turn:46')
    const detailSeqs = () => map.evaluate('[...document.querySelectorAll(".detail-scroll .message")].map(m => Number(m.dataset.messageSeq))')
    assert.deepEqual(await detailSeqs(), [46, 47])
    assert.deepEqual(await map.evaluate('[...document.querySelectorAll(".detail-scroll .message-body")].map(body => body.querySelector("p, h2").textContent)'), ['Question 24', 'Answer 24'])
    const geometry = await map.evaluate(`(() => {
      const drawer = document.querySelector('.card-inspector')
      const header = drawer.querySelector('.detail-head')
      const title = header.querySelector('h1')
      const titleStyle = getComputedStyle(title)
      const composer = drawer.querySelector('.message-composer')
      const input = composer.querySelector('.message-editor')
      const rect = element => element.getBoundingClientRect()
      const center = element => rect(element).y + rect(element).height / 2
      const actions = [...header.querySelectorAll('button')]
      return {
        hasPagination: !!drawer.querySelector('.detail-pages, .message-pagination, [data-action="detail-prev"], [data-action="detail-next"]'),
        hasEyebrow: !!header.querySelector('.detail-badge'),
        headerHeight: rect(header).height,
        actionLabels: actions.map(button => button.textContent.trim()),
        headerOnOneRow: actions.every(button => Math.abs(center(button) - center(title)) <= 1),
        titleClipped: title.scrollWidth > title.clientWidth && titleStyle.textOverflow === 'ellipsis'
          && titleStyle.whiteSpace === 'nowrap' && titleStyle.minWidth === '0px',
        composerHeight: rect(composer).height,
        inputHeight: rect(input).height,
        composerOnOneRow: Math.abs(center(input) - center(composer.querySelector('button'))) <= 1,
        editable: input.isContentEditable,
        role: input.getAttribute('role'),
        multiline: input.getAttribute('aria-multiline'),
      }
    })()`)
    assert.equal(geometry.hasPagination, false)
    assert.equal(geometry.hasEyebrow, false)
    assert.ok(geometry.headerHeight >= 40 && geometry.headerHeight <= 44, JSON.stringify(geometry))
    assert.deepEqual(geometry.actionLabels, ['×'])
    assert.ok(geometry.headerOnOneRow && geometry.titleClipped, JSON.stringify(geometry))
    assert.ok(geometry.composerOnOneRow && geometry.composerHeight <= 50, JSON.stringify(geometry))
    assert.ok(geometry.inputHeight >= 36 && geometry.inputHeight <= 40, JSON.stringify(geometry))
    assert.deepEqual([geometry.editable, geometry.role, geometry.multiline], [true, 'textbox', 'true'])
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await mapClick('.tree-row[data-thread="' + longThread.id + '"]')
    // Select another card in the same thread and send from that older turn.
    await openReader(longThread.id + ':turn:44')
    assert.deepEqual(await detailSeqs(), [44, 45])
    await verify(`document.querySelector('.detail-scroll [data-message-seq="45"] .message-body')?.textContent.includes('End of the original long reply.')`, 'the selected older reply hydrates in the drawer')
    await mapClick(reader + ' .message-editor')
    await page.send('Input.insertText', { text: 'A message from the drawer' })
    await mapClick(reader + ' [type=submit]')
    const sentCard = '.thread-card[data-card-id="' + longThread.id + ':turn:48"] .thread-title'
    await verify('document.querySelector(' + JSON.stringify(sentCard) + ')?.textContent === "A message from the drawer"', 'drawer follow-up appears on the map')
    assert.deepEqual(await detailSeqs(), [44, 45])
    assert.equal((await request('/workspaces/gemini')).workspace.threads.find(thread => thread.id === longThread.id).messages.find(message => message.sourceSeq === 48).replyToSeq, 44)
    await mapClick(reader + ' [data-action="close-card-inspector"]')

    await hostClick('对话')
    await until(async () => {
      const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
      return JSON.stringify(root).includes('"class","overlay","hidden"')
    }, 'host overlay closed by conversation switch')
    await page.send('Emulation.setDeviceMetricsOverride', { width: 530, height: 850, deviceScaleFactor: 1, mobile: false })
    await hostClick('地图')
    await assertClearOfHostPill()
    assert.deepEqual(await toggleOrigin(), [12, 10])
    await mapClick('.sidebar-toggle')
    await verify('getComputedStyle(document.querySelector("#map-sidebar")).display === "flex"', 'mobile drawer')
    assert.deepEqual(await toggleOrigin(), [12, 10])
    await mapClick('.sidebar [data-action="open-settings"]')
    await verify('document.querySelector(".settings-dialog[open]")', 'mobile settings')
    await mapClick('[data-settings-action="close"]')
    await mapClick('.tree-row[data-thread="' + longThread.id + '"]')
    await mapClick('.sidebar-toggle')
    await openReader(longThread.id + ':turn:48')
    await verify(`(() => {
      const drawer = document.querySelector('.card-inspector')
      if (!drawer || drawer.getAnimations().length) return false
      const bounds = drawer.getBoundingClientRect()
      const canvas = document.querySelector('.canvas-viewport').getBoundingClientRect()
      const composer = drawer.querySelector('.message-editor').getBoundingClientRect()
      return bounds.top === 0 && canvas.top === 0 && Math.abs(bounds.width - canvas.width) < 1
        && getComputedStyle(drawer.querySelector('.reader-resize-handle')).display === 'none'
        && bounds.bottom <= innerHeight && composer.width > 180 && composer.bottom <= bounds.bottom
    })()`, 'narrow reader starts at the viewport top and fits its composer')
    await mapClick(reader + ' [data-action="close-card-inspector"]')
    await hostClick('对话')
    assert.deepEqual(pausedErrors, [])
  })
})

test('Chromium lays out the Figure 2 conversation and keeps its mind map after clicking 重排卡片 and reloading', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const targets = async () => (await browser.send('Target.getTargets')).targetInfos
    const worker = await until(async () => (await targets()).find(target =>
      target.type === 'service_worker' && /^chrome-extension:.*\/background\.js$/.test(target.url)), 'extension service worker')
    const page = await browser.target((await targets()).find(target => target.type === 'page').targetId)
    await page.send('Page.navigate', { url: new URL('map.html', worker.url).href })
    await until(() => page.evaluate('location.protocol === "chrome-extension:" && document.readyState === "complete"'), 'extension map page')

    const workspace = '/workspaces/gemini'
    const request = (path, method = 'GET', body) => page.evaluate('import("./store.js").then(m => m.localRequest(' +
      JSON.stringify('/synapse/api' + path) + ', ' + JSON.stringify({ method, body }) + '))')
    const { thread } = await request(workspace, 'POST', {
      turns: figureTwoTurns.slice(0, 3).map(({ text }) => ({ user: text, assistant: 'Answer' })),
    })
    await request(workspace + '/edges', 'DELETE', { ...layoutEdge(thread.id, 2, thread.id, 4), edgeType: 'sequence' })
    const { edge } = await request(workspace + '/edges', 'POST', figureTwoEdge(thread.id))
    for (const { text, replyToSeq } of figureTwoTurns.slice(3)) {
      await request('/threads/' + thread.id + '/messages', 'POST', { text, replyToSeq, answer: 'Answer' })
    }

    const ids = figureTwoTurns.map((_, index) => figureTwoCardId(thread.id, index))
    const arrange = '.canvas-top-controls [data-action="layout"]'
    const waitForCards = () => until(() => page.evaluate('Boolean(document.querySelector(' + JSON.stringify(arrange + ':enabled') + '))'), 'layout button enabled')
    const fit = async () => {
      await click(page, page, '[data-canvas-menu="zoom"]')
      const item = await page.evaluate('[...document.querySelectorAll("[data-canvas-menu-item]")].find(button => button.textContent.includes("适配当前范围")).dataset.canvasMenuItem')
      await click(page, page, '[data-canvas-menu-item="' + item + '"]')
    }
    const boxes = () => page.evaluate('(' + (ids => {
      const cards = ids.map(id => document.querySelector('.thread-card[data-card-id="' + id + '"]'))
      if (cards.some(card => !card)) return null
      return cards.map(card => ({ x: parseFloat(card.style.left), y: parseFloat(card.style.top), width: card.offsetWidth, height: card.offsetHeight }))
    }) + ')(' + JSON.stringify(ids) + ')')
    const reload = async () => {
      await page.evaluate('globalThis.figureTwoBeforeReload = true')
      await page.send('Page.reload')
      await until(() => page.evaluate('!globalThis.figureTwoBeforeReload && document.readyState === "complete"'), 'fresh map document')
      await waitForCards()
      await fit()
    }
    const readLayout = async () => {
      const bounds = await until(boxes, 'all ten Figure 2 cards')
      for (const { width, height } of bounds) {
        assert.equal(width, treeCardWidth)
        assert.equal(height, treeCardHeight)
      }
      const points = bounds.map(({ x, y }) => ({ x, y }))
      assertFigureTwoLayout(points)
      const links = await page.evaluate('(' + (() => Array.from(document.querySelectorAll('.graph-edge path:not(.edge-hit)'), path => ({
        from: path.dataset.from, to: path.dataset.to, type: path.dataset.edgeType, d: path.getAttribute('d'),
      }))) + ')()')
      assert.equal(links.length, figureTwoTurns.length - 1)
      for (const [index, { parent, detached }] of figureTwoTurns.entries()) {
        if (parent === undefined) continue
        const link = links.find(({ from, to }) => from === ids[parent] && to === ids[index])
        assert.ok(link, 'connector to ' + figureTwoTurns[index].text)
        assert.equal(link.type, detached ? 'custom' : 'sequence')
        const [startX, startY, controlX1, controlY1, controlX2, controlY2, endX, endY] = link.d.match(/-?[\d.]+/g).map(Number)
        assert.equal(startX, points[parent].x + treeCardWidth)
        assert.equal(endX, points[index].x)
        assert.equal(startY, controlY1)
        assert.equal(endY, controlY2)
        assert.ok(startX < controlX1 && controlX1 <= controlX2 && controlX2 < endX)
      }
      return points
    }

    await reload()
    const initial = await readLayout()
    const misplaced = [1, 2].map(index => [ids[index], { x: initial[0].x, y: initial[index].y }])
    await request(workspace + '/positions', 'PATCH', { positions: Object.fromEntries(misplaced) })
    await reload()
    const stacked = await until(boxes, 'misplaced Turn 2 and Turn 3')
    for (const index of [1, 2]) assert.equal(stacked[index].x, stacked[0].x)

    assert.equal(await page.evaluate('document.querySelector(' + JSON.stringify(arrange) + ').textContent'), '重排卡片')
    await click(page, page, arrange)
    await until(async () => (await boxes())?.[2].x === initial[2].x, 'rearranged Figure 2 cards')
    const arranged = await readLayout()
    assert.deepEqual(arranged, initial)
    const saved = (await request(workspace)).workspace
    assert.deepEqual(saved.cardPositions, Object.fromEntries(ids.map((id, index) => [id, arranged[index]])))
    assert.deepEqual(saved.customEdges, [edge])

    await reload()
    assert.deepEqual(await readLayout(), arranged)
  })
})

test('Chromium drags cards into an overlap and physically rearranges both scopes, with reload and export', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const url = 'https://gemini.google.com/app/arrange-fixture'
    const html = '<!doctype html><meta charset="utf-8"><title>Arrange fixture - Gemini</title><main></main>'
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const requestErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(html).toString('base64'),
      }).catch(error => requestErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.navigate', { url })
    const hostClick = async label => clickAt(page, ...await until(() => hostButton(page, label), 'host button ' + label))
    const getMap = async previous => {
      await hostClick('地图')
      const frame = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
        target.targetId !== previous && target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url)), 'new map iframe')
      return frame.targetId
    }
    let frame = await getMap()
    let map = await browser.target(frame)
    const request = (path, method = 'GET', body) => map.evaluate('import("./store.js").then(m => m.localRequest(' +
      JSON.stringify('/synapse/api' + path) + ', ' + JSON.stringify({ method, body }) + '))')
    const workspace = '/workspaces/gemini'
    const { thread: trunk } = await request(workspace, 'POST', { turns: [1, 2, 4].map(i => ({ user: 'Turn ' + i, assistant: 'Answer ' + i })) })
    const { thread: branch } = await request(workspace, 'POST', { parentId: trunk.id, parentSeq: 0,
      turns: [3, 5, 6].map(i => ({ user: 'Turn ' + i, assistant: 'Answer ' + i })) })
    await request('/threads/' + branch.id + '/messages', 'POST', { text: 'Turn 7', answer: 'Answer 7', replyToSeq: 2 })
    const ids = { 1: trunk.id + ':turn:0', 2: trunk.id + ':turn:2', 4: trunk.id + ':turn:4',
      3: branch.id + ':turn:0', 5: branch.id + ':turn:2', 6: branch.id + ':turn:4', 7: branch.id + ':turn:6' }
    const card = turn => '.thread-card[data-card-id="' + ids[turn] + '"]'
    const positions = (turns = Object.keys(ids)) => map.evaluate('(' + (selectors => {
      const items = []
      for (const [turn, selector] of selectors) {
        const element = document.querySelector(selector)
        if (!element) return null
        items.push([turn, { x: parseFloat(element.style.left), y: parseFloat(element.style.top) }])
      }
      return Object.fromEntries(items)
    }) + ')(' + JSON.stringify(turns.map(turn => [turn, card(turn)])) + ')')
    const menuClick = async (trigger, label) => {
      await click(page, map, trigger)
      const item = await until(() => map.evaluate('[...document.querySelectorAll("[data-canvas-menu-item]")].find(button => button.textContent.includes(' + JSON.stringify(label) + '))?.dataset.canvasMenuItem'), label)
      await click(page, map, '[data-canvas-menu-item="' + item + '"]')
    }
    const fit = () => menuClick('[data-canvas-menu="zoom"]', '适配当前范围')
    await until(() => map.evaluate('document.querySelector(' + JSON.stringify(card(1)) + ') !== null'), 'fixture tree loaded')
    await until(() => map.evaluate('document.querySelector(' + JSON.stringify('.tree-row[data-thread="' + branch.id + '"]') + ') !== null'), 'branch loaded in the canvas')
    let initial
    await until(async () => {
      await fit()
      initial = await positions()
      return initial && await map.evaluate('(' + (selector => {
        const handle = document.querySelector(selector)?.querySelector('[data-drag-card]')
        const rect = handle?.getBoundingClientRect()
        return rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === handle
      }) + ')(' + JSON.stringify(card(7)) + ')')
    }, 'fitted seven-card tree with handles on screen')
    assertTreeLayout(initial)
    const farEdge = 'path.sequence-connector[data-from="' + ids[5] + '"][data-to="' + ids[7] + '"]'
    const path = await map.evaluate('document.querySelector(' + JSON.stringify(farEdge) + ').getAttribute("d")')
    const [startX, startY, , controlY1, , controlY2, endX, endY] = path.match(/-?[\d.]+/g).map(Number)
    assert.deepEqual([startX, endX, controlY1, controlY2], [initial[5].x + treeCardWidth, initial[7].x, startY, endY])

    const dragOnto = async (from, to) => {
      const [start, end] = await until(() => map.evaluate('(' + ((from, to) => {
        const source = document.querySelector(from)
        const target = document.querySelector(to)
        const handle = source?.querySelector('[data-drag-card]')
        if (!handle || !target) return null
        const a = source.getBoundingClientRect(), b = target.getBoundingClientRect(), h = handle.getBoundingClientRect()
        const start = { x: h.x + h.width / 2, y: h.y + h.height / 2 }
        if (document.elementFromPoint(start.x, start.y) !== handle) return null
        return [start, { x: start.x + b.x - a.x, y: start.y + b.y - a.y }]
      }) + ')(...' + JSON.stringify([card(from), card(to)]) + ')'), 'physical handle for Turn ' + from)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...start })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...end })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...end })
      const mess = await positions([from, to])
      assert.ok(rectanglesOverlap(mess[from], mess[to]), 'mouse drag stacks the two cards')
    }
    const arrange = '.canvas-top-controls [data-action="layout"]'
    assert.equal(await map.evaluate('document.querySelector(' + JSON.stringify(arrange) + ').textContent'), '重排卡片')
    const camera = () => map.evaluate('new DOMMatrix(getComputedStyle(document.querySelector(".canvas-content")).transform).toString()')
    const fittedCamera = await camera()
    await dragOnto(7, 5)
    await dragOnto(4, 1)
    await click(page, map, '[data-action="zoom-out"]')
    assert.notEqual(await camera(), fittedCamera)
    await click(page, map, arrange)
    await until(async () => (await camera()) === fittedCamera, 'arrange restores the fitted camera')
    const tidy = await until(async () => {
      const current = await positions()
      return current && !rectanglesOverlap(current[4], current[1]) && !rectanglesOverlap(current[7], current[5]) && current
    }, 'arranged world coordinates')
    assertTreeLayout(tidy)
    assert.deepEqual(tidy, initial)
    const saved = async () => (await request(workspace)).workspace.cardPositions
    assert.deepEqual(await saved(), Object.fromEntries(Object.entries(tidy).map(([turn, point]) => [ids[turn], point])))

    await click(page, map, '.tree-row[data-thread="' + branch.id + '"]')
    if (!await map.evaluate('Boolean(document.querySelector(".canvas-focus-label"))')) await click(page, map, '[data-action="focus-thread"]')
    await fit()
    await dragOnto(6, 3)
    await click(page, map, arrange)
    const focused = await until(async () => {
      const current = await positions([3, 5, 6, 7])
      return current && !rectanglesOverlap(current[6], current[3]) && current
    }, 'focused arrangement')
    assertTreeLayout(focused, [[3, 5], [5, 6], [5, 7]])
    const expected = { ...tidy, ...focused }
    assert.deepEqual(await saved(), Object.fromEntries(Object.entries(expected).map(([turn, point]) => [ids[turn], point])))

    await hostClick('对话')
    await page.send('Page.reload')
    frame = await getMap(frame)
    map = await browser.target(frame)
    await until(() => map.evaluate('document.querySelector(".canvas-viewport") !== null'), 'canvas after reload')
    if (await map.evaluate('Boolean(document.querySelector(".canvas-focus-label"))')) await click(page, map, '[data-action="show-workspace"]')
    await fit()
    assert.deepEqual(await until(positions, 'all reloaded tree cards'), expected)
    await browser.send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await map.evaluate('URL.createObjectURL = (create => blob => { globalThis.exportedCanvas = blob.text(); return create(blob) })(URL.createObjectURL.bind(URL))')
    await menuClick('.canvas-more-button', '导出 Obsidian')
    const canvas = JSON.parse(await until(() => map.evaluate('globalThis.exportedCanvas'), 'exported canvas'))
    assert.deepEqual(Object.fromEntries(canvas.nodes.map(({ id, x, y }) => [id, { x, y }])), await saved())
    assert.deepEqual(requestErrors, [])
  })
})

test('Chromium physically disconnects Turn 2 → Turn 3 and keeps it disconnected after Gemini resync, reload, and export', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const url = 'https://gemini.google.com/app/turn-disconnect'
    let thirdReply = 'Third reply'
    const fixture = () => '<!doctype html><meta charset="utf-8"><title>Disconnect fixture - Gemini</title><main>' +
      ['First reply', 'Second reply', thirdReply].map((reply, i) =>
        '<user-query data-turn-id="turn-' + (i + 1) + '"><p class="query-text">Question ' + (i + 1) + '</p></user-query>' +
        '<model-response><message-content><p>' + reply + '</p></message-content></model-response>').join('') + '</main>'
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const requestErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(fixture()).toString('base64'),
      }).catch(error => requestErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.navigate', { url })
    const getMap = async previous => {
      const frame = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
        target.targetId !== previous && target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url)), 'new map iframe')
      return browser.target(frame.targetId)
    }
    const openMap = async () => {
      await clickAt(page, ...await until(() => hostButton(page, '地图'), 'Gemini map button'))
      await until(async () => {
        const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
        const dom = JSON.stringify(root)
        return dom.includes('"class","overlay"') && !dom.includes('overlay is-opening')
      }, 'interactive map overlay')
    }
    await openMap()
    let map = await getMap()
    const verify = (expression, description) => until(() => map.evaluate(expression), description)
    const thread = await until(() => map.evaluate('import("./store.js").then(m => m.localRequest("/synapse/api/workspaces/gemini")).then(r => r.workspace.threads.find(t => t.geminiSessionId === "turn-disconnect"))'), 'stored three-turn conversation')
    const cardId = turn => thread.id + ':turn:' + (turn - 1) * 2
    const edge = (from, to) => 'path[data-edge-type="sequence"][data-from="' + cardId(from) + '"][data-to="' + cardId(to) + '"]'
    const thirdCard = '.thread-card[data-card-id="' + cardId(3) + '"]'
    const disconnect = '[data-action="disconnect-edge"]'
    await clickEdge(page, map, edge(2, 3) + '.edge-hit')
    await verify('document.querySelector(' + JSON.stringify('.selected-connector ' + edge(2, 3) + '.edge-hit') + ') && document.querySelector(' + JSON.stringify(disconnect) + ')?.textContent === "断开连线"', 'Turn 2 → Turn 3 selected')
    await click(page, map, disconnect)
    const remainsDisconnected = '!document.querySelector(' + JSON.stringify(edge(2, 3)) + ') && document.querySelector(' + JSON.stringify(edge(1, 2)) + ')'
    await verify(remainsDisconnected, 'only the selected sequence edge removed')

    thirdReply = 'Third reply after reload'
    await page.evaluate('document.querySelector("model-response:last-child p").textContent = "Third reply after resync"')
    const replyIs = text => 'document.querySelector(' + JSON.stringify(thirdCard + ' .thread-answer p') + ')?.textContent === ' + JSON.stringify(text)
    await verify(replyIs('Third reply after resync') + ' && ' + remainsDisconnected, 'Gemini resync updates the detached card')
    const oldMap = (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url)).targetId
    // Close the map before reload so the host always starts with its map button visible.
    await clickAt(page, ...await until(() => hostButton(page, '对话'), 'Gemini conversation button'))
    await page.evaluate('window.beforeReload = true')
    await page.send('Page.reload')
    await until(() => page.evaluate('!window.beforeReload').catch(() => false), 'reloaded Gemini document')
    await openMap()
    map = await getMap(oldMap)
    await verify(replyIs(thirdReply) + ' && ' + remainsDisconnected, 'reload and resync preserve the disconnection')

    await browser.send('Browser.setDownloadBehavior', { behavior: 'deny' })
    await map.evaluate('globalThis.exportedCanvas = null; URL.createObjectURL = (create => blob => { globalThis.exportedCanvas = blob.text(); return create(blob) })(URL.createObjectURL.bind(URL))')
    await click(page, map, '.canvas-more-button')
    const exportItem = await verify('[...document.querySelectorAll("#synapse-canvas-more-menu [role=menuitem]")].find(button => button.textContent.includes("Obsidian"))?.dataset.canvasMenuItem', 'Obsidian export menu item')
    await click(page, map, '[data-canvas-menu-item="' + exportItem + '"]')
    const canvas = JSON.parse(await verify('globalThis.exportedCanvas', 'Obsidian Canvas download'))
    assert.deepEqual(canvas.edges.map(item => [item.fromNode, item.toNode]), [[cardId(1), cardId(2)]])
    assert.ok(canvas.nodes.some(node => node.id === cardId(3) && node.text.includes(thirdReply)))
    assert.deepEqual(requestErrors, [])
  })
})

test('Chromium captures Notebook replies and physically connects, disconnects, and deletes cards and conversations', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const url = 'https://gemini.google.com/u/0/notebooks/fixture-notebook'
    const fixture = `<!doctype html><meta charset="utf-8"><title>Gemini</title>
      <style>
        user-query, model-response, response-container, message-content { display: contents }
        .clipped { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0px, 0px, 0px, 0px) }
        .inset { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
        .response-content { min-height:12px }
      </style>
      <aside><a class="selected"><span class="notebook-title">Notebook fixture title</span></a></aside>
      <main>
        <user-query data-turn-id="first"><div class="query-content"><span class="cdk-visually-hidden">You said </span>重试原问题</div></user-query>
        <model-response><p>You stopped this response</p></model-response>
        <user-query data-turn-id="second"><div class="query-content"><span class="clipped">You said </span><span class="inset">你说 </span><span aria-label="You said">You said</span>你说 重试原问题</div></user-query>
        <model-response><response-container>
          <message-content><div class="markdown"><span class="sr-only">No visible content</span><p><code></code></p></div></message-content>
          <structured-content-container style="display:contents">
            <div class="markdown-main-panel"><h2>Notebook answer</h2><p><strong>Grounded reply.</strong><button>1</button></p></div>
            <section data-test-id="response-content" class="response-content"><p>Second content block.</p><div class="citation-footer">Citation controls</div></section>
          </structured-content-container>
        </response-container></model-response>
      </main><input-container><textarea aria-label="Gemini prompt"></textarea><button class="send-button">Send</button></input-container>`
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const intercepted = []
    const requestErrors = []
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      intercepted.push(event.request.url)
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(fixture).toString('base64'),
      }).catch(error => requestErrors.push(error))
    })
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.navigate', { url })
    const openMap = async () => {
      await clickAt(page, ...await until(() => hostButton(page, '地图'), 'Gemini map button'))
      await until(async () => {
        const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
        const dom = JSON.stringify(root)
        return dom.includes('"class","overlay"') && !dom.includes('overlay is-opening')
      }, 'interactive map overlay')
    }
    await openMap()
    const frameId = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url))?.targetId, 'Notebook map iframe')
    const map = await browser.target(frameId)
    const verify = (expression, description) => until(() => map.evaluate(expression), description)
    const mapClick = selector => click(page, map, selector)
    const request = (route, method = 'GET', body) => map.evaluate(
      'import("./store.js").then(m => m.localRequest(' + JSON.stringify('/synapse/api' + route) + ', ' + JSON.stringify({ method, body }) + '))')
    const workspace = async () => (await request('/workspaces/gemini')).workspace
    const notebook = await until(async () => (await workspace()).threads.find(item => item.geminiUrl === url), 'automatic Notebook import')
    assert.equal(notebook.title, 'Notebook fixture title')
    assert.deepEqual(notebook.messages.map(message => [message.sourceSeq, message.text]), [
      [0, '重试原问题'], [2, '重试原问题'], [3, '## Notebook answer\n\n**Grounded reply.**\n\nSecond content block.'],
    ])
    const cardSelector = (thread, n = 0) => '.thread-card[data-card-id="' + thread.id + ':turn:' + n + '"]'
    const first = cardSelector(notebook)
    const second = cardSelector(notebook, 2)
    await verify('document.querySelector(' + JSON.stringify(second + ' .thread-answer h2') + ')?.textContent === "Notebook answer"', 'Notebook Markdown card')
    await verify('document.querySelector(' + JSON.stringify(first + ' .thread-answer-empty') + ')', 'stopped turn without an assistant reply')
    await mapClick('[data-canvas-tool="connect"]')
    await verify('document.querySelector(".connection-bar")?.textContent.includes("点击起点卡片")', 'start connection prompt')
    await mapClick(first + ' .thread-title')
    await verify('document.querySelector(".connect-source") && document.querySelector(".connection-bar")?.textContent.includes("已选起点")', 'selected source card')
    const targetPoint = await map.evaluate('(() => { const r = document.querySelector(' + JSON.stringify(second) + ').getBoundingClientRect(); return [r.x + 30, r.y + 25] })()')
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: targetPoint[0], y: targetPoint[1] })
    await verify('document.querySelector(".connect-preview:not([hidden])")?.getAttribute("d")?.includes(" C ")', 'live Bézier preview')
    const { theme, strokes } = await map.evaluate(`({ theme: document.documentElement.dataset.theme,
      strokes: [...document.querySelectorAll('.sequence-connector, .connect-preview')].map(p => getComputedStyle(p).stroke) })`)
    assert.deepEqual(strokes, Array(2).fill(theme === 'dark' ? 'rgb(91, 141, 239)' : 'rgb(52, 120, 246)'))
    await mapClick(second + ' .thread-title')
    await verify('document.querySelectorAll(".custom-connector").length === 1 && !document.querySelector(".connection-bar")', 'toolbar connection drawn')
    await mapClick(second + ' [data-action="connect-from-card"]')
    await mapClick(first + ' .thread-title')
    await verify('document.querySelectorAll(".custom-connector").length === 2', 'card footer reverse connection drawn')
    const edges = (await workspace()).customEdges
    assert.deepEqual(edges.map(edge => [edge.fromSeq, edge.toSeq]), [[0, 2], [2, 0]])
    assert.ok((await map.evaluate('[...document.querySelectorAll(".custom-connector")].every(p => p.getAttribute("marker-end") && p.getTotalLength() > 0)')))

    const pressKey = async (key, code, value) => {
      const params = { key, code, windowsVirtualKeyCode: value }
      await page.send('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
      await page.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
    await clickEdge(page, map, '.edge-hit[data-edge-id="' + edges[0].id + '"]')
    await verify('document.querySelector(".selected-connector .edge-hit") && document.querySelector("[data-action=disconnect-edge]")', 'selected edge action bar')
    await mapClick('[data-action="disconnect-edge"]')
    await verify('document.querySelectorAll(".custom-connector").length === 1', 'edge disconnected by action bar')

    const { thread: branch } = await request('/workspaces/gemini', 'POST', { question: 'Branch', parentId: notebook.id, parentSeq: 0, position: { x: 476, y: 330 } })
    const { thread: merged } = await request('/workspaces/gemini', 'POST', { question: 'Mesh target', extraParents: [{ threadId: branch.id, seq: 0 }], position: { x: 865, y: 330 } })
    const closeMap = async () => {
      await clickAt(page, ...await until(() => hostButton(page, '对话'), 'Gemini conversation button'))
      await verify('!document.querySelector(".thread-card")', 'map closed')
    }
    const focused = `document.querySelector('[data-action="focus-thread"][aria-pressed="true"]') && document.querySelector(".canvas-focus-label")?.title === "Notebook fixture title"`
    await closeMap()
    await openMap()
    await verify(focused, 'opening the map focuses the current Notebook')
    await mapClick('[data-action="show-workspace"]')
    await verify(`document.querySelector('[data-action="show-workspace"][aria-pressed="true"]')`, 'all workspace scope selected')
    await closeMap()
    await openMap()
    await verify(focused, 'reopening restores the current Notebook focus after selecting all workspace')
    await verify('document.querySelector(".edge-hit[data-edge-type=branch]") && !document.querySelector(".edge-hit[data-edge-type=mesh]")', 'focus includes derived branches')
    await mapClick('[data-action="show-workspace"]')
    await verify('document.querySelector(".edge-hit[data-edge-type=branch]") && document.querySelector(".edge-hit[data-edge-type=mesh]")', 'branch and mesh hit areas')
    // Move off any line before comparing its unhighlighted computed style.
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
    const edgeStyles = mode => map.evaluate('(' + (mode => {
      document.documentElement.dataset.theme = mode
      document.documentElement.dataset.skin = 'pink'
      return ['sequence', 'branch', 'mesh', 'custom'].map(type => {
        const edge = document.querySelector('.' + type + '-connector')
        const { stroke, strokeWidth, opacity, markerEnd, strokeDasharray } = getComputedStyle(edge)
        return { stroke, strokeWidth, opacity, markerEnd, strokeDasharray }
      })
    }) + ')(' + JSON.stringify(mode) + ')')
    for (const [mode, stroke] of [['light', 'rgb(52, 120, 246)'], ['dark', 'rgb(91, 141, 239)']]) {
      const expected = { stroke, strokeWidth: '1.8px', opacity: '1', markerEnd: 'url("#connector-arrow")', strokeDasharray: 'none' }
      assert.deepEqual(await edgeStyles(mode), [expected, expected, { ...expected, strokeDasharray: '8px, 5px' }, expected])
    }
    await map.evaluate('delete document.documentElement.dataset.skin; document.documentElement.dataset.theme = "light"')
    await clickEdge(page, map, '.edge-hit[data-edge-type="mesh"]')
    await verify('document.querySelector(".selected-connector .edge-hit")?.dataset.edgeType === "mesh"', 'mesh edge selected')
    await pressKey('Backspace', 'Backspace', 8)
    await verify('!document.querySelector(".edge-hit[data-edge-type=mesh]")', 'mesh edge disconnected with keyboard')
    assert.deepEqual((await workspace()).threads.find(item => item.id === merged.id).extraParents, [])
    await clickEdge(page, map, '.edge-hit[data-edge-type="branch"]')
    await mapClick('[data-action="disconnect-edge"]')
    await verify('!document.querySelector(".edge-hit[data-edge-type=branch]")', 'branch edge disconnected')
    assert.equal((await workspace()).threads.find(item => item.id === branch.id).parentId, null)

    await mapClick(first + ' [data-action="delete-card"]')
    await verify('document.querySelector(".gemini-composer[open] h2")?.textContent === "删除卡片"', 'card deletion confirmation')
    await mapClick('.gemini-composer[open] button[type=button]')
    assert.equal((await workspace()).threads.find(item => item.id === notebook.id).messages.length, 3)
    await mapClick(first + ' .thread-title')
    await pressKey('Delete', 'Delete', 46)
    await verify('document.querySelector(".gemini-composer[open] h2")?.textContent === "删除卡片"', 'keyboard card deletion confirmation')
    await mapClick('.gemini-composer[open] button[type=submit]')
    await verify('!document.querySelector(' + JSON.stringify(first) + ') && !document.querySelector(".custom-connector")', 'card and incident edge removed')
    await page.evaluate('document.querySelector(".response-content p").append(" Updated automatically.")')
    await until(async () => (await workspace()).threads.find(item => item.id === notebook.id)?.messages.at(-1)?.text.includes('Updated automatically.'), 'resync of surviving Notebook turn')
    assert.deepEqual((await workspace()).threads.find(item => item.id === notebook.id).messages.map(item => item.sourceSeq), [2, 3])

    const archiveNotebook = async () => {
      await mapClick('.tree-archive[data-thread="' + notebook.id + '"]')
      await mapClick('.gemini-composer[open] button[type=submit]')
      await until(async () => (await workspace()).archivedThreads.some(item => item.id === notebook.id), 'archived Notebook')
      await mapClick('.sidebar [data-action="show-archives"]')
      await verify('document.querySelector(".archive-dialog[open] .archive-list")?.textContent.includes("Notebook fixture title")', 'Notebook listed in archives')
      assert.deepEqual(await map.evaluate('[...document.querySelectorAll(".archive-row-actions button")].map(button => button.textContent)'), ['恢复', '删除'])
    }
    assert.deepEqual(await map.evaluate('[...document.querySelectorAll(".tree-entry")].map(row => row.querySelector("button:last-child").textContent)'), ['归档', '归档', '归档'])
    await archiveNotebook()
    await mapClick('.archive-dialog [data-restore-archive]')
    await until(async () => (await workspace()).threads.some(item => item.id === notebook.id), 'restored Notebook')
    await archiveNotebook()
    await mapClick('.archive-dialog [data-remove-archive]')
    await verify('document.querySelector(".gemini-composer[open] h2")?.textContent === "删除会话"', 'archived thread deletion confirmation')
    await mapClick('.gemini-composer[open] button[type=submit]')
    await until(async () => !(await workspace()).archivedThreads.length, 'deleted archived Notebook')
    assert.ok((await workspace()).deletedSessionIds.includes('fixture-notebook'))
    await observeSyncDiagnostics(map)
    await page.evaluate('document.querySelector(".response-content p").append(" Still suppressed.")')
    await verify('window.syncDiagnostics.some(message => message.includes("当前对话已删除"))', 'automatic import suppression')
    assert.ok(!(await workspace()).threads.some(item => item.geminiUrl === url))
    await closeMap()
    await openMap()
    await verify(`document.querySelector('[data-action="show-workspace"][aria-pressed="true"]') && !document.querySelector(".canvas-focus-label")`, 'reopening falls back to the workspace when the current conversation is no longer imported')
    for (const path of ['/u/0/notebooks/create', '/notebooks/new', '/notebooks']) {
      await page.evaluate('history.pushState(null, "", ' + JSON.stringify(path) + ')')
      await mapClick('[data-action="sync-current"]')
      await verify('document.querySelector("#map-recovery [role=alert]")?.textContent.includes("当前页面没有打开 Gemini 对话")', 'excluded Notebook URL ' + path)
      assert.ok(await map.evaluate('document.querySelector("#map-recovery").getBoundingClientRect().top > document.querySelector(".canvas-top-controls").getBoundingClientRect().bottom'))
      await mapClick('#map-recovery [data-close]')
      assert.equal((await workspace()).threads.length, 2)
    }
    assert.ok(intercepted.includes(url))
    assert.ok(intercepted.every(request => request === url || request === 'https://gemini.google.com/favicon.ico'), JSON.stringify(intercepted))
    assert.deepEqual(requestErrors, [])
  })
})

test('Chromium extracts lr26 Luminous prompts and inline Notebook replies without Gemini chrome', {
  skip: !chromium && 'Install Edge, Chromium or Chrome for Testing, or set SYNAPSE_BROWSER', timeout: 90_000,
}, async () => {
  await withBrowser(chromium, root, async browser => {
    const url = 'https://gemini.google.com/app/c5367e3e0a61ab53'
    const prompt = 'Summarize the Notebook findings and evidence.'
    const fixture = `<!doctype html><meta charset="utf-8"><title>Luminous fixture - Gemini</title>
      <style>
        infinite-scroller, model-response, response-container, model-response-content, structured-content-container,
        .user-query-bubble-with-background, response-element.no-md { display: block }
        user-query { display: flex }
        message-content { display: inline }
      </style>
      <main>
        <infinite-scroller data-test-id="chat-history-container" class="chat-history">
          <div class="conversation-container">
            <user-query data-turn-id="lr26-aria-hidden-turn">
              <div class="query-text"><h5 class="cdk-visually-hidden screen-reader-user-query-label">You said 剥掉原神那层壳</h5><p class="query-text-line" aria-hidden="true"><span>剥掉原神那层壳</span></p></div>
            </user-query>
            <model-response>
              <message-content aria-hidden="true">
                <h6 class="screen-reader-model-response-label">Gemini said</h6>
                <response-element aria-hidden="true">
                  <div class="markdown" aria-hidden="true">
                    <p><span aria-hidden="true">A clean reply.</span><span class="google-symbols" aria-hidden="true">content_copy</span><svg aria-hidden="true"><title>Copy icon</title></svg></p>
                  </div>
                </response-element>
              </message-content>
            </model-response>
            <user-query data-turn-id="luminous-turn">
              <span class="user-query-container">
                <user-query-content class="user-query-container enable-luminous-prompt-bubble">
                  <div class="user-query-container">
                    <div class="file-preview-container"></div>
                    <div class="query-content vertical-align-for-single-line-text" role="button" aria-expanded="false">
                      <div class="query-bubble-anchor">
                        <span class="user-query-bubble-with-background"><span role="button">You said ${prompt}</span></span>
                      </div>
                    </div>
                    <div class="luminous-actions-container">
                      <gem-icon-button data-test-id="prompt-copy-button" role="button">Copy prompt</gem-icon-button>
                      <gem-icon-button data-test-id="prompt-edit-button">Edit prompt</gem-icon-button>
                    </div>
                  </div>
                </user-query-content>
              </span>
            </user-query>
            <model-response class="enable-lr26-response-chrome-updates">
              <div>
                <response-container class="enable-lr26-response-chrome-updates enable-luminous-sources">
                  <div class="response-container">
                    <div class="presented-response-container">
                      <div class="response-container-content has-thoughts is-mobile">
                        <div class="response-content">
                          <thinking-overlay class="enable-luminous-fast-follows">Private thinking</thinking-overlay>
                          <div class="model-response-label-announcer">
                            <h6 class="cdk-visually-hidden screen-reader-model-response-label">Gemini said</h6>
                          </div>
                          <model-response-content>
                            <div class="collapsible-content-wrapper">
                              <structured-content-container class="model-response-text has-thoughts">
                                <div class="container">
                                  <message-content role="button">
                                    <response-element class="no-md">
                                      <h2>Notebook findings</h2>
                                      <p><strong>Grounded reply.</strong><source-footnote>1</source-footnote> More evidence<source-inline-chip role="button">Source title</source-inline-chip> follows.</p>
                                      <ul><li>First point</li><li>Second point</li></ul>
                                      <pre><code>print(42)</code></pre>
                                    </response-element>
                                    <response-element class="no-md" role="button"><p>Final paragraph.</p></response-element>
                                    <sources-carousel-inline>Source carousel</sources-carousel-inline>
                                    <span role="button">Copy response</span>
                                  </message-content>
                                </div>
                              </structured-content-container>
                            </div>
                          </model-response-content>
                        </div>
                        <div class="response-footer">
                          <sources-list>Sources list</sources-list>
                          <model-response-disclaimers>Disclaimer</model-response-disclaimers>
                        </div>
                      </div>
                    </div>
                  </div>
                </response-container>
              </div>
            </model-response>
          </div>
        </infinite-scroller>
      </main>`
    const { targetInfos } = await browser.send('Target.getTargets')
    const page = await browser.target(targetInfos.find(target => target.type === 'page').targetId)
    const requestErrors = []
    const originErrors = []
    browser.on('Log.entryAdded', ({ entry }, session) => {
      if (session === page.sessionId && /postMessage.*target origin/i.test(entry.text)) originErrors.push(entry.text)
    })
    browser.on('Fetch.requestPaused', (event, session) => {
      if (session !== page.sessionId) return
      void page.send('Fetch.fulfillRequest', {
        requestId: event.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(fixture).toString('base64'),
      }).catch(error => requestErrors.push(error))
    })
    await page.send('Log.enable')
    await page.send('Fetch.enable', { patterns: [{ urlPattern: 'https://gemini.google.com/*' }] })
    await page.send('Page.navigate', { url })
    await clickAt(page, ...await until(() => hostButton(page, '地图'), 'Gemini map button'))
    const frameId = await until(async () => (await browser.send('Target.getTargets')).targetInfos.find(target =>
      target.type === 'iframe' && /^chrome-extension:.*\/map\.html$/.test(target.url))?.targetId, 'lr26 map iframe')
    const map = await browser.target(frameId)
    await until(() => map.evaluate('Boolean(document.querySelector(".synapse-shell"))'), 'lr26 map workspace')
    const thread = await until(async () => {
      const { workspace } = await map.evaluate('import("./store.js").then(m => m.localRequest("/synapse/api/workspaces/gemini"))')
      return workspace.threads.find(item => item.geminiUrl === url)
    }, 'automatic lr26 import')
    assert.deepEqual(thread.messages.map(message => [message.sourceSeq, message.text]), [
      [0, '剥掉原神那层壳'],
      [1, 'A clean reply.'],
      [2, prompt],
      [3, '## Notebook findings\n\n**Grounded reply.** More evidence follows.\n\n- First point\n\n- Second point\n\n```\nprint(42)\n```\n\nFinal paragraph.'],
    ])
    await until(() => map.evaluate('document.querySelector(".thread-card footer")'), 'lr26 card footer')
    const footer = await map.evaluate(`(() => {
      const footer = document.querySelector('.thread-card footer')
      const buttons = [...footer.querySelectorAll('button')]
      const bounds = footer.getBoundingClientRect()
      const rects = buttons.map(button => button.getBoundingClientRect())
      return {
        actions: buttons.map(button => button.dataset.action ?? button.dataset.canvasMenu),
        oneRow: rects.every(rect => rect.top === rects[0].top && rect.left >= bounds.left && rect.right <= bounds.right),
      }
    })()`)
    assert.deepEqual(footer, { actions: ['connect-from-card', 'delete-card'], oneRow: true })
    assert.deepEqual(originErrors, [])
    assert.deepEqual(requestErrors, [])
  })
})
