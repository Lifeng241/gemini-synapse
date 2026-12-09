import { localRequest, DEFAULT_WORKSPACE, bodyKey, formatQuotedPrompt, parseQuotedPrompt } from './store.js'
import { buildBranchPrompt, buildMergePrompt } from './context-builder.js'
import { exportWorkspaceToObsidianCanvas } from './obsidian-export.js'

const GEMINI_ORIGIN = 'https://gemini.google.com'
const meshSelection = new Set()
const ariaSelection = card => meshSelection.has(card.id) ? 'true' : 'false'

function canvasTopicColor(card) {
  const color = card.topicColor
  if (/^#[a-f0-9]{6}$/i.test(color ?? '')) return color
  return ({ 1: '#dc5165', 2: '#e78a31', 3: '#bb9a24', 4: '#28a975', 5: '#328bda', 6: '#a361dc' })[color] ?? '#3478f6'
}

function quickSyncButton() {
  return '<button class="gemini-quick-sync" type="button" data-action="sync-current">同步当前对话</button>'
}

function moreActionsButton() {
  return '<button type="button" class="canvas-more-button" data-morph-key="canvas-more-menu" data-canvas-menu="more" title="更多画布操作" aria-label="更多画布操作" aria-haspopup="menu" aria-controls="synapse-canvas-more-menu" aria-expanded="' + (activeCanvasMenu?.kind === 'more') + '"><svg aria-hidden="true" viewBox="0 0 16 16"><circle cx="3" cy="8" r=".8"/><circle cx="8" cy="8" r=".8"/><circle cx="13" cy="8" r=".8"/></svg></button>'
}

function meshSelectionBar() {
  if (!meshSelection.size) return ''
  const n = meshSelection.size
  return '<aside class="gemini-selection-bar" aria-label="合流选择"><span aria-live="polite">已选 ' + n + ' 张卡片</span><button class="primary" type="button" data-action="compose-mesh" ' + (n < 2 ? 'disabled' : '') + '>合流开新枝</button><button type="button" data-action="clear-mesh">清空选择</button></aside>'
}

function openGeminiDialog({ title, description, chips = [], fields, submit, extra, action, onClose }) {
  if (document.querySelector('.gemini-composer[open]')) { onClose?.(); return }
  const previous = document.activeElement
  const dialog = document.createElement('dialog')
  dialog.className = 'gemini-composer'
  dialog.setAttribute('aria-labelledby', 'gemini-composer-title')
  const form = document.createElement('form')
  const heading = document.createElement('h2')
  heading.id = 'gemini-composer-title'
  heading.textContent = title
  form.append(heading)
  if (description) {
    const paragraph = document.createElement('p')
    paragraph.textContent = description
    form.append(paragraph)
  }
  if (chips.length) {
    const list = document.createElement('ul')
    list.className = 'gemini-parent-chips'
    for (const chip of chips) {
      const li = document.createElement('li')
      li.textContent = chip
      li.title = chip
      list.append(li)
    }
    form.append(list)
  }
  const inputs = fields.map(field => {
    const label = document.createElement('label')
    const input = document.createElement(field.multiline ? 'textarea' : 'input')
    label.textContent = field.label
    input.required = field.required ?? true
    input.maxLength = field.maxLength ?? 4000
    input.rows = field.rows ?? 4
    input.value = field.value ?? ''
    label.append(input)
    form.append(label)
    return input
  })
  const status = document.createElement('p')
  status.setAttribute('role', 'alert')
  status.className = 'gemini-composer-status'
  const buttons = document.createElement('div')
  buttons.className = 'gemini-composer-actions'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.addEventListener('click', () => dialog.close())
  if (extra) {
    const secondary = document.createElement('button')
    secondary.type = 'button'
    secondary.textContent = extra.label
    secondary.addEventListener('click', () => {
      void extra.run(inputs).catch(error => { status.textContent = error.message })
    })
    buttons.append(secondary)
  }
  const send = document.createElement('button')
  send.type = 'submit'
  send.className = 'primary'
  send.textContent = submit
  buttons.append(cancel, send)
  form.append(status, buttons)
  dialog.append(form)
  document.body.append(dialog)
  dialog.addEventListener('close', () => {
    dialog.remove()
    onClose?.()
    if (previous?.isConnected) previous.focus({ preventScroll: true })
  }, { once: true })
  dialog.addEventListener('cancel', event => { if (send.disabled) event.preventDefault() })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (send.disabled) return
    status.textContent = ''
    send.disabled = true
    cancel.disabled = true
    try { await action(inputs.map(input => input.value.trim())); dialog.close() }
    catch (error) { status.textContent = error instanceof Error ? error.message : String(error) }
    finally { send.disabled = false; cancel.disabled = false }
  })
  dialog.showModal()
  const initialFocus = inputs[0] ?? (description ? cancel : send)
  initialFocus.focus({ preventScroll: true })
}

function openMergeComposer() {
  const workspace = state.workspace
  if (!workspace || meshSelection.size < 2) return
  const allCards = conversationCards(visibleThreads(workspace.threads))
  const byId = new Map(allCards.map(card => [card.id, card]))
  const parents = [...meshSelection].map(id => byId.get(id)).filter(card => Number.isSafeInteger(card?.sourceSeq))
  if (parents.length < 2) return setError('请至少选择两张有对话内容的卡片')
  const [primary, ...extra] = parents
  openGeminiDialog({
    title: '合流开新枝', chips: parents.map(card => card.question.slice(0, 72)),
    fields: [{ label: '综合问题', multiline: true }], submit: '在 Gemini 中发送',
    action: async ([userQuestion]) => {
      const parentCards = await fullCardContexts(parents)
      const packagedPrompt = buildMergePrompt({ parentCards, userQuestion })
      const position = firstAvailableCardPosition({ x: primary.position.x + CARD_COLUMN_STEP, y: primary.position.y }, allCards.map(card => card.position))
      await bridgeRpc('synapse:merge-branch', { autoSend: preferences.autoSend, workspaceId: workspace.id, parentThreadId: primary.dshThreadId,
        parentSeq: primary.sourceSeq, extraParents: extra.map(card => ({ threadId: card.dshThreadId, seq: card.sourceSeq })),
        position, title: userQuestion.slice(0, 72), userQuestion, packagedPrompt })
      meshSelection.clear()
      render()
    },
  })
}

function downloadJson(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 30000)
}

function chooseBackup() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.json,application/json'
  input.hidden = true
  document.body.append(input)
  return new Promise(resolve => {
    input.addEventListener('change', () => { const file = input.files[0]; input.remove(); resolve(file) }, { once: true })
    input.addEventListener('cancel', () => { input.remove(); resolve(null) }, { once: true })
    input.click()
  })
}

function confirmGemini(title, message, submit) {
  return new Promise(resolve => {
    let confirmed = false
    openGeminiDialog({ title, description: message, fields: [], submit,
      action: () => { confirmed = true }, onClose: () => resolve(confirmed) })
  })
}

async function performGeminiAction(action, realignSessionId) {
  const workspace = state.workspace
  if (action === 'sync-current' || action === 'capture-latest') {
    let result
    try {
      result = await bridgeRpc('synapse:sync-request', { mode: action === 'capture-latest' ? 'latest' : 'full', realignSessionId })
    } catch (error) {
      setError(error, () => performGeminiAction(action))
      return
    }
    if (result.unaligned) {
      const recover = action === 'sync-current' ? async () => {
        if (await confirmGemini('重新对齐对话', '请先在 Gemini 中滚动到对话开头。重新对齐会从第一轮写入当前可见内容，并移除被替换卡片上的连线。', '从第一轮重新对齐')) {
          await performGeminiAction(action, result.sessionId)
        }
      } : () => performGeminiAction('sync-current')
      setError(result.message, recover, action === 'sync-current' ? '重新对齐' : '同步当前对话')
      return
    }
    setError()
    if (result.archived) throw new Error('当前对话已归档')
    if (result.workspaceId && result.workspaceId !== state.workspace?.id) await openWorkspace(result.workspaceId)
    else await refreshCurrentWorkspace()
    const thread = state.workspace?.threads.find(item => item.id === result.threadId)
    if (thread) { state.activeId = thread.id; render(); queueActiveCardFocus() }
    return
  }
  if (action === 'export-backup') {
    downloadJson('gemini-synapse-' + new Date().toISOString().slice(0, 10) + '.json', await api('/synapse/api/backup'))
    return
  }
  if (action === 'import-backup') {
    if (state.draft) throw new Error('请先完成或取消当前草稿')
    const file = await chooseBackup()
    if (!file) return
    if (file.size > 256 * 1024 * 1024) throw new Error('备份文件超过 256 MB')
    const backup = JSON.parse(await file.text())
    if (!await confirmGemini('还原备份', '导入将替换当前所有地图工作区。继续导入吗？', '确认还原')) return
    await api('/synapse/api/backup', { method: 'POST', body: backup })
    state.workspace = null
    state.activeId = null
    clearViewCaches()
    meshSelection.clear()
    await refreshSummaries()
    return
  }
  if (action === 'export-canvas' && workspace) {
    const positions = Object.fromEntries(conversationCards(visibleThreads(workspace.threads)).map(card => [card.id, { ...card.position, width: CARD_WIDTH, height: CARD_HEIGHT }]))
    const bodies = new Map()
    for (const thread of workspace.threads) {
      let cursor = 0
      do {
        const page = await api('/synapse/api/threads/' + thread.id + '/full?cursor=' + cursor)
        for (const [number, payload] of Object.entries(page.messages)) bodies.set(bodyKey(thread.id, number), payload.text)
        cursor = page.nextCursor
      } while (cursor !== null)
    }
    const name = workspace.title.replace(/[<>:"/\\|?*]/g, '_') || 'gemini-synapse'
    downloadJson(name + '.canvas', exportWorkspaceToObsidianCanvas({ ...workspace, cardPositions: positions }, bodies))
    return
  }
  if (action === 'new-local-workspace') {
    if (state.draft) throw new Error('请先完成或取消当前草稿')
    openGeminiDialog({ title: '新建工作区', fields: [{ label: '工作区名称', maxLength: 160 }], submit: '新建', action: async ([title]) => {
      const result = await api('/synapse/api/workspaces', { method: 'POST', body: { title } })
      await refreshSummaries({ loadWorkspace: false })
      await openWorkspace(result.workspace.id)
    } })
    return
  }
  if (action === 'clipboard-card' && workspace) {
    openGeminiDialog({ title: '从剪贴板新建卡片', fields: [{ label: '问题或笔记', multiline: true, maxLength: 12000 }, { label: '回复', multiline: true, required: false, maxLength: 200000 }], submit: '添加卡片',
      extra: { label: '读取剪贴板', run: async inputs => {
        try { const text = await navigator.clipboard.readText(); if (text) (inputs[0].value ? inputs[1] : inputs[0]).value = text }
        catch { throw new Error('请点击输入框并按 Ctrl+V 粘贴') }
      } },
      action: async ([question, answer]) => {
        if (!question) throw new Error('请输入问题或笔记')
        const { thread } = await api('/synapse/api/workspaces/' + workspace.id, { method: 'POST', body: { question, answer, title: question.slice(0, 72) } })
        await refreshProjection()
        state.activeId = thread.id
        render()
        queueActiveCardFocus()
      },
    })
  }
}

let latestHostSyncId = 0
let announcedStoreRevision = ''
function announceStoreRevision(summaries) {
  const revision = JSON.stringify(summaries.map(({ id, updatedAt }) => [id, updatedAt]))
  if (revision === announcedStoreRevision) return
  announcedStoreRevision = revision
  post('synapse:store-revision', { revision })
}

async function persistHostSnapshot(data) {
  if (!Number.isSafeInteger(data.syncId) || !Array.isArray(data.snapshot?.turns)) return
  latestHostSyncId = Math.max(latestHostSyncId, data.syncId)
  const snapshot = {
    ...data.snapshot,
    workspaceId: data.launch?.workspaceId ?? state.workspace?.id ?? DEFAULT_WORKSPACE,
    launch: data.launch,
    latestOnly: data.latestOnly === true,
    manual: data.manual === true,
    realign: data.realign === true,
  }
  let result
  try {
    result = await api('/synapse/api/sessions/sync', { method: 'POST', body: snapshot })
    post('synapse:sync-complete', {
      syncId: data.syncId, stored: Boolean(result.thread), archived: Boolean(result.archived), suppressed: Boolean(result.suppressed),
      threadId: result.thread?.id, workspaceId: result.workspaceId, unaligned: Boolean(result.unaligned),
      launchApplied: result.launchApplied === true, stale: result.stale === true, diagnostics: result.diagnostics,
    })
    announceStoreRevision(result.workspaces)
  } catch (error) {
    const message = '保存失败：' + (error.message ?? error)
    if (data.syncId === latestHostSyncId) showSyncDiagnostic(message)
    post('synapse:sync-error', { syncId: data.syncId, message })
    return
  }
  if (state.mapVisible && !data.manual) {
    try { await refreshProjection() }
    catch (error) { setError('对话已保存，但地图刷新失败。' + (error.message ?? error)) }
  }
}


const app = document.querySelector('#app')
const recovery = document.querySelector('#map-recovery')
let renderFailure = ''
let lastSyncDiagnostic = ''
let retryAction = null

function positionRecovery() {
  if (recovery.hidden) return
  const controls = app.querySelectorAll('.canvas-top-controls, .canvas-left-controls > *, .sidebar-toggle')
  const bottom = Math.max(40, ...Array.from(controls, control => control.getBoundingClientRect().bottom))
  recovery.style.top = `${Math.ceil(bottom) + 8}px`
}

function updateRecovery() {
  const message = renderFailure || state.error
  recovery.hidden = !message
  recovery.querySelector('[role="alert"]').textContent = message
  positionRecovery()
}
window.addEventListener('resize', positionRecovery)

recovery.querySelector('[data-retry]').addEventListener('click', () => {
  const retry = retryAction
  setError()
  if (renderFailure) render()
  else if (retry) void retry().catch(error => setError(error, retry))
  else void refreshProjection().then(() => render()).catch(setError)
})
recovery.querySelector('[data-close]').addEventListener('click', () => {
  state.error = ''
  retryAction = null
  recovery.hidden = true
  if (renderFailure) post('synapse:close')
})

function showSyncDiagnostic(message) {
  lastSyncDiagnostic = message
  const destination = app.querySelector('[data-sync-status]')
  if (destination && destination.textContent !== message) destination.textContent = message
}
if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
const LEGACY_CARD_POSITIONS_KEY = 'gemini-synapse:card-positions'
const CARD_POSITIONS_KEY = 'gemini-synapse:card-positions:v3'
const COLLAPSED_CARDS_KEY = 'gemini-synapse:collapsed-cards:v1'
const QUICK_PHRASES_KEY = 'gemini-synapse:quick-phrases:v1'
const PREFERENCES_KEY = 'gemini-synapse:preferences:v1'
const SIDEBAR_COLLAPSED_KEY = 'gemini-synapse:sidebar-collapsed:v1'
const mobileSidebar = window.matchMedia('(max-width: 760px)')
mobileSidebar.addEventListener('change', () => render())
const READER_WIDTH_KEY = 'gemini-synapse:reader-width:v1'
const READER_MIN_WIDTH = 320
const READER_MAX_WIDTH = 820

function loadLayoutPreference(key) {
  try { return JSON.parse(localStorage.getItem(key)) }
  catch { return null }
}

function saveLayoutPreference(key, value) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch { /* Storage can be disabled. */ }
}

const savedReaderWidth = loadLayoutPreference(READER_WIDTH_KEY)
const DEFAULT_PREFERENCES = Object.freeze({ zoomSpeed: 'standard', wheelBehavior: 'pan', sendShortcut: 'modifier-enter', readingSize: 'standard', theme: 'host', autoSend: true })
const ZOOM_SPEED_FACTORS = Object.freeze({ slow: .6, standard: 1, fast: 1.6 })
function normalizePreferences(value) {
  const input = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    zoomSpeed: ['slow', 'standard', 'fast'].includes(input.zoomSpeed) ? input.zoomSpeed : DEFAULT_PREFERENCES.zoomSpeed,
    wheelBehavior: ['pan', 'zoom'].includes(input.wheelBehavior) ? input.wheelBehavior : DEFAULT_PREFERENCES.wheelBehavior,
    sendShortcut: ['modifier-enter', 'enter'].includes(input.sendShortcut) ? input.sendShortcut : DEFAULT_PREFERENCES.sendShortcut,
    readingSize: ['standard', 'large'].includes(input.readingSize) ? input.readingSize : DEFAULT_PREFERENCES.readingSize,
    theme: ['host', 'light', 'dark', 'green', 'pink', 'blue'].includes(input.theme) ? input.theme : DEFAULT_PREFERENCES.theme,
    autoSend: typeof input.autoSend === 'boolean' ? input.autoSend : DEFAULT_PREFERENCES.autoSend,
  }
}
function loadPreferences() {
  try { return normalizePreferences(JSON.parse(localStorage.getItem(PREFERENCES_KEY))) }
  catch { return { ...DEFAULT_PREFERENCES } }
}
let preferences = loadPreferences()
let hostTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
function applyPreferences() {
  const root = document.documentElement
  root.dataset.theme = preferences.theme === 'host' ? hostTheme : preferences.theme
  if (['green', 'pink', 'blue'].includes(preferences.theme)) root.dataset.skin = preferences.theme
  else delete root.dataset.skin
  root.dataset.readingSize = preferences.readingSize
}
function persistPreferences() {
  try { localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences)) } catch { /* Storage can be disabled. */ }
}
function setPreference(key, value) {
  if (!Object.hasOwn(DEFAULT_PREFERENCES, key)) return
  const next = normalizePreferences({ ...preferences, [key]: value })
  if (next.zoomSpeed !== preferences.zoomSpeed || next.wheelBehavior !== preferences.wheelBehavior) cancelCanvasZoom()
  preferences = next
  persistPreferences()
  applyPreferences()
}
function restoreDefaultPreferences() {
  cancelCanvasZoom()
  preferences = { ...DEFAULT_PREFERENCES }
  state.quickPhrases = [...DEFAULT_QUICK_PHRASES]
  persistPreferences()
  persistQuickPhrases()
  applyPreferences()
}
applyPreferences()
const DEFAULT_QUICK_PHRASES = Object.freeze(['展开说明', '举例', '通俗易懂', '对比解释'])
const MAX_QUICK_PHRASES = 12
const MAX_QUICK_PHRASE_LENGTH = 16
function normalizeQuickPhrases(value) {
  if (!Array.isArray(value)) return []
  const phrases = []
  for (const item of value) {
    const phrase = typeof item === 'string' ? item.trim().slice(0, MAX_QUICK_PHRASE_LENGTH) : ''
    if (phrase !== '' && !phrases.includes(phrase)) phrases.push(phrase)
    if (phrases.length === MAX_QUICK_PHRASES) break
  }
  return phrases
}
const savedQuickPhrases = (() => {
  try {
    const stored = localStorage.getItem(QUICK_PHRASES_KEY)
    return stored === null ? [...DEFAULT_QUICK_PHRASES] : normalizeQuickPhrases(JSON.parse(stored))
  } catch { return [...DEFAULT_QUICK_PHRASES] }
})()
const savedBranchAnchors = (() => {
  try {
    const value = JSON.parse(localStorage.getItem('gemini-synapse:branch-anchors') ?? '[]')
    return Array.isArray(value) ? value.filter(item => Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') : []
  } catch { return [] }
})()
const savedCardPositions = (() => {
  try {
    // Drop formats that were never persisted; the current key stores drags.
    localStorage.removeItem(LEGACY_CARD_POSITIONS_KEY)
    localStorage.removeItem('gemini-synapse:card-positions:v2')
    const value = JSON.parse(localStorage.getItem(CARD_POSITIONS_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter(item => Array.isArray(item) && typeof item[0] === 'string' && item[1] !== null && Number.isFinite(item[1].x) && Number.isFinite(item[1].y)) : []
  } catch { return [] }
})()
const savedCollapsedCards = (() => {
  try {
    const value = JSON.parse(localStorage.getItem(COLLAPSED_CARDS_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
  } catch { return [] }
})()
const CARD_WIDTH = 310
const CARD_HEIGHT = 276
const CARD_GAP_Y = 42
const CARD_COLUMN_STEP = CARD_WIDTH + 96
const CARD_CLEARANCE_X = 18
const CAMERA_INSET_X = 56
const CAMERA_INSET_Y = 56
// Fixed world-space margins do not expand to most of the map at 20% zoom.
const REGION_MARGIN = 360
const REGION_PREFETCH_MARGIN = 900
const REGION_TICK_MS = 90
const MAP_DETAIL_CARDS = 80
const MAP_OVERVIEW_CARDS = 320
const MAP_FACE_TEXT = 2400
const OVERVIEW_ZOOM = .55
const state = {
  summaries: [], workspace: null, activeId: null, selectedCardId: null, zoom: 1, currentDsh: null, sidebarCollapsed: loadLayoutPreference(SIDEBAR_COLLAPSED_KEY) === true, sidebarDrawerOpen: false,
  readerWidth: Number.isInteger(savedReaderWidth) && savedReaderWidth >= READER_MIN_WIDTH && savedReaderWidth <= READER_MAX_WIDTH ? savedReaderWidth : null,
  focusedThreadId: null, canvasFocusRevision: 0,
  dshWorkspaces: [], selectedDshWorkspaceId: null,
  historyBySession: new Map(), historyRequests: new Map(), pendingReplies: new Map(), pendingRpc: new Map(), liveReplies: new Map(),
  // Message bodies are not part of the workspace payload; they are fetched per
  // screenful and cached here (issue #42).
  bodyFailures: new Set(), mapVisible: window.parent === window,
  archivedSessionIds: new Set(),
  draft: null, error: '', workspaceLoad: 0, workspaceLoadOwner: null, workspaceLoadBusy: false, workspaceFingerprint: null, adoptedFingerprint: null, workspaceSummariesSignature: null, workspaceDshSignature: null, workspacesSignature: null, branchAnchors: new Map(savedBranchAnchors), cardPositions: new Map(savedCardPositions), collapsedCardIds: new Set(savedCollapsedCards), quickPhrases: savedQuickPhrases, quickPhraseEditorOpen: false,
  pendingProjectionRefresh: false, dragging: false, canvasGesture: false, canvasRefreshAfter: 0, canvasViewInitialized: false, canvasCamera: { x: 0, y: 0 }, mapCardSessionSwitches: new Set(),
  expandedMessageIds: new Set(),
  canvasCards: undefined, canvasCardsById: undefined, canvasGraph: undefined, mountedCardIds: new Set(), canvasNeedsCenter: false,
  inspector: null,
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]))
const formatTime = value => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const inspectedThread = () => state.workspace?.threads.find(thread => thread.id === state.inspector?.threadId)
const threadListTitle = thread => thread.dshSessionTitle ?? thread.title ?? questionFor(thread)

const bodyCache = new SynapseCache.BodyCache()
const bodyLoader = new SynapseCache.BodyLoader({
  cache: bodyCache,
  request: (path, signal) => api(path, { signal }),
  onUpdate: entries => {
    if (!state.mapVisible || document.hidden) return
    refreshLoadedBodies(entries)
  },
})
state.bodyFailures = bodyLoader.failures
let cacheWorkspaceId = null
let cacheThreadIds = new Set()

function bodyRevision(message) {
  // Source messages are immutable; tools may finish or be added afterward.
  // Use only projection metadata, never hydrated arguments/results.
  return message.bodyRevision ?? JSON.stringify([
    message.text, message.length, message.kind, message.at,
    (message.process ?? []).slice(0, 12).map(entry => [entry.callId, entry.name, entry.status]),
    message.process?.length ?? 0,
  ])
}

function hydratedMessage(thread, message) {
  if (message === null || message === undefined) return message
  const revision = bodyRevision(message)
  const body = bodyCache.get(thread.id, message.sourceSeq, revision)
  return body === undefined ? message : { ...message, ...body, bodyRevision: revision, hydrated: true }
}

function hydratedCard(card) {
  const thread = canvasGraphCache?.threadById.get(card.dshThreadId) ?? state.workspace?.threads.find(item => item.id === card.dshThreadId)
  if (thread === undefined) return card
  const question = hydratedMessage(thread, card.questionMessage)
  return { ...card, question: question ? cardQuestion(question) : card.question, questionMessage: question,
    answer: hydratedMessage(thread, card.answer), error: hydratedMessage(thread, card.error) }
}

function clearViewCaches() {
  resetCanvasInteraction()
  cancelCanvasZoom()
  cancelRegionWork()
  invalidateCanvasGraph()
  bodyLoader.pause({ clearCache: true })
  markdownCache.clear()
  state.canvasCards = undefined
  state.canvasCardsById = undefined
  state.canvasGraph = undefined
  canvasGraphCache = null
  regionView = null
  regionElements.clear()
  state.mountedCardIds.clear()
  connectorPathsByCard.clear()
}

function prepareWorkspaceCaches(id) {
  if (state.workspace?.id === id) return
  clearViewCaches()
}

function pruneWorkspaceCaches() {
  invalidateCanvasGraph()
  const threads = visibleThreads(state.workspace?.threads ?? [])
  const ids = new Set(threads.map(thread => thread.id))
  const sessions = new Set(threads.map(thread => thread.dshSessionId))
  const switched = cacheWorkspaceId !== (state.workspace?.id ?? null)
  reconcileCanvasFocus(threads, switched)
  const removed = switched || [...cacheThreadIds].some(id => !ids.has(id))
  const belongs = key => ids.has(key.slice(0, key.indexOf(':')))
  if (switched) clearViewCaches()
  else bodyLoader.retainThreads(ids)
  if (removed) {
    markdownCache.clear()
    for (const key of state.expandedMessageIds) if (switched || !belongs(key)) state.expandedMessageIds.delete(key)
    state.canvasCards = undefined
    state.canvasCardsById = undefined
    state.canvasGraph = undefined
    state.mountedCardIds.clear()
    connectorPathsByCard.clear()
    if (switched || !ids.has(state.inspector?.threadId)) state.inspector = null
  }
  for (const map of [state.historyBySession, state.liveReplies]) for (const id of map.keys()) if (!sessions.has(id)) map.delete(id)
  cacheWorkspaceId = state.workspace?.id ?? null
  cacheThreadIds = ids
}

function pauseMapBodies() {
  state.mapVisible = false
  closeSelectMenu({ restoreFocus: false })
  document.querySelector('.settings-dialog[open]')?.close()
  clearViewCaches()
  state.liveReplies.clear()
  hideSelectionFollowup()
  releaseRenderedBodies()
}

function releaseRenderedBodies() {
  // An iframe hidden by the host still retains its DOM. Drop the content,
  // keeping the viewport shell so camera measurements work on reopening.
  document.querySelector('.canvas-viewport')?.replaceChildren()
  document.querySelector('.card-inspector')?.remove()
}

function rememberBranchAnchor(sessionId, cardId) {
  invalidateCanvasGraph()
  state.branchAnchors.set(sessionId, cardId)
  try { localStorage.setItem('gemini-synapse:branch-anchors', JSON.stringify([...state.branchAnchors])) } catch { /* Private browsing may disable local storage. */ }
}

function persistCardPositions() {
  try { localStorage.setItem(CARD_POSITIONS_KEY, JSON.stringify([...state.cardPositions])) } catch { /* Private browsing may disable local storage. */ }
}

function persistCollapsedCards() {
  invalidateCanvasGraph()
  try { localStorage.setItem(COLLAPSED_CARDS_KEY, JSON.stringify([...state.collapsedCardIds])) } catch { /* Private browsing may disable local storage. */ }
}

function persistQuickPhrases() {
  try { localStorage.setItem(QUICK_PHRASES_KEY, JSON.stringify(state.quickPhrases)) } catch { /* Private browsing may disable local storage. */ }
}

function rememberCardPosition(cardId, position, aliases = []) {
  const saved = { x: Math.round(position.x), y: Math.round(position.y) }
  state.cardPositions.set(cardId, saved)
  for (const alias of aliases) state.cardPositions.set(alias, saved)
  const ws = state.workspace
  if (!ws) return
  ws.cardPositions[cardId] = saved
  void api('/synapse/api/workspaces/' + ws.id + '/positions', { method: 'PATCH', body: { cardId, position: saved } }).catch(setError)
}

async function arrangeCanvasCards() {
  const workspace = state.workspace
  const cards = state.canvasCards ?? []
  if (!workspace || cards.length === 0) return
  const focusRevision = state.canvasFocusRevision
  const arrangedIds = new Set(cards.map(card => card.id))
  // Reflow the visible forest from scratch. Reserve positions belonging to
  // other scopes so the result is also stable in the full map and in export.
  const allCards = conversationCards(visibleThreads(workspace.threads), { layout: false })
  const arranged = allCards.filter(card => arrangedIds.has(card.id))
  if (arranged.length === 0) return
  const outside = allCards.filter(card => !arrangedIds.has(card.id) && card.savedPosition)
  const externalParents = new Map(arranged.flatMap(card => {
    const parent = !arrangedIds.has(card.layoutParentId) && canvasGraphCache.allById.get(card.layoutParentId)
    return parent ? [[card.id, parent.position]] : []
  }))
  layoutConversationGraph(arranged, { ignoreSaved: true, obstacles: outside, externalParents })
  // A follow-up waiting for its first capture has no persistent card ID yet.
  const positions = Object.fromEntries(arranged
    .filter(card => Number.isSafeInteger(card.sourceSeq) || !card.questionMessage)
    .map(card => [card.id, card.position]))
  deferCanvasRefresh(300)
  await api('/synapse/api/workspaces/' + workspace.id + '/positions', { method: 'PATCH', body: { positions } })
  if (state.workspace?.id !== workspace.id) return
  Object.assign(state.workspace.cardPositions, positions)
  for (const [id, position] of Object.entries(positions)) state.cardPositions.set(id, position)
  invalidateCanvasGraph()
  if (state.canvasFocusRevision === focusRevision) state.canvasNeedsCenter = false
  if (render() && state.canvasFocusRevision === focusRevision) fitCanvasCards(false, { animate: true })
}

function adoptWorkspace(workspace) {
  if (state.workspace?.id !== workspace.id) meshSelection.clear()
  state.workspace = workspace
  state.cardPositions = new Map(Object.entries(workspace.cardPositions ?? {}))
  const ids = new Set(workspace.threads.map(thread => thread.id))
  for (const id of meshSelection) if (!ids.has(id.split(':')[0])) meshSelection.delete(id)
}


function resetCanvasCamera() {
  cancelCanvasZoom()
  state.canvasViewInitialized = false
  state.canvasCamera = { x: 0, y: 0 }
}

const api = localRequest

function post(type, payload = {}) {
  if (window.parent !== window) window.parent.postMessage({ ...payload, source: 'gemini-synapse', type }, GEMINI_ORIGIN)
}

function bridgeRpc(type, payload = {}) {
  if (window.parent === window) return Promise.reject(new Error('请从 Gemini 页面打开地图后再操作会话'))
  const requestId = crypto.randomUUID()
  post(type, { requestId, ...payload })
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      state.pendingRpc.delete(requestId)
      reject(new Error('Gemini 未在规定时间内响应'))
    }, 20_000)
    state.pendingRpc.set(requestId, { resolve, reject, timer })
  })
}

function settleRpc(requestId, value, error) {
  const pending = state.pendingRpc.get(requestId)
  if (pending === undefined) return
  state.pendingRpc.delete(requestId)
  window.clearTimeout(pending.timer)
  if (error === undefined) pending.resolve(value)
  else pending.reject(error instanceof Error ? error : new Error(String(error)))
}

function setError(error = '', retry = null, retryLabel = '重试') {
  retryAction = retry
  recovery.querySelector('[data-retry]').textContent = retryLabel
  state.error = error instanceof Error ? error.message : String(error)
  updateRecovery()
}

function messagesFromEvents(events) {
  if (!Array.isArray(events)) return []
  return events.flatMap(event => {
    const content = event?.data?.message?.content ?? event?.data?.content
    const text = Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).filter(Boolean).join('\n') : ''
    const sourceKind = event?.data?.source?.kind
    const injected = typeof sourceKind === 'string' ? sourceKind !== 'user'
      : text.trimStart().startsWith('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.')
    if (event?.type === 'user/message' && text.trim() && !injected) return [{ kind: 'user', text, at: event.time, sourceSeq: event.seq, ...(typeof sourceKind === 'string' ? { sourceKind } : {}) }]
    if (event?.type === 'assistant/message') return [{ kind: 'assistant', text, at: event.time, sourceSeq: event.seq, turn: event.data?.turn, step: event.data?.step }]
    return []
  })
}

async function loadThreadHistory() {}

function canReplaceView() {
  // The keyed Detail textarea is morphed in place, preserving typing and caret.
  return state.draft === null && !state.dragging && !state.canvasGesture && Date.now() >= state.canvasRefreshAfter
}

function projectionRefreshBlocked(reopening) {
  if (!state.workspaceLoadBusy && (reopening || canReplaceView())) return false
  state.pendingProjectionRefresh = true
  flushPendingProjectionRefresh()
  return true
}

let pendingProjectionTimer = null
function flushPendingProjectionRefresh() {
  if (!state.pendingProjectionRefresh || pendingProjectionTimer !== null || !state.mapVisible || document.hidden
    || state.workspaceLoadBusy || state.draft || state.dragging || state.canvasGesture) return
  pendingProjectionTimer = window.setTimeout(() => {
    pendingProjectionTimer = null
    if (!state.pendingProjectionRefresh || !state.mapVisible || document.hidden) return
    void refreshProjection().catch(error => setError(error))
  }, Math.max(0, state.canvasRefreshAfter - Date.now()))
}

function deferCanvasRefresh(delay = 700) {
  state.canvasRefreshAfter = Math.max(state.canvasRefreshAfter, Date.now() + delay)
  flushPendingProjectionRefresh()
}

function currentDshThread(threads = state.workspace?.threads ?? []) {
  return threads.find(thread => thread.geminiSessionId && thread.geminiSessionId === state.currentDsh?.id)
}

function workspaceChoices() {
  return state.summaries.map(workspace => ({ id: workspace.id, title: workspace.title }))
}

async function refreshSummaries({ renderAfter = true, loadWorkspace = true } = {}) {
  const before = JSON.stringify(state.summaries)
  const body = await api('/synapse/api/workspaces')
  state.summaries = body.workspaces
  announceStoreRevision(state.summaries)
  const changed = before !== JSON.stringify(state.summaries)
  if (!loadWorkspace) return changed
  const current = state.workspace?.id
  if (state.workspace && !state.summaries.some(item => item.id === current)) { state.workspace = null; pruneWorkspaceCaches() }
  if (state.workspace === null && state.summaries.length > 0) {
    let remembered
    try { remembered = localStorage.getItem('gemini-synapse:workspace') } catch { /* Storage may be unavailable. */ }
    const target = state.summaries.find(item => item.id === remembered) ?? state.summaries.find(item => item.id === DEFAULT_WORKSPACE) ?? state.summaries[0]
    await openWorkspace(target.id)
  }
  return changed
}

async function openWorkspace(id, { renderAfter = true } = {}) {
  const load = ++state.workspaceLoad
  state.workspaceLoadBusy = true
  prepareWorkspaceCaches(id)
  try {
    const summariesSignature = JSON.stringify(state.summaries)
    const body = await api(`/synapse/api/workspaces/${id}`)
    if (load !== state.workspaceLoad) return
    if (state.workspace?.id !== body.workspace.id) { resetCanvasCamera(); state.focusedThreadId = null; state.selectedCardId = null; state.inspector = null }
    adoptWorkspace(body.workspace)
    try { localStorage.setItem('gemini-synapse:workspace', id) } catch { /* Storage may be unavailable. */ }
    post('synapse:select-workspace', { workspaceId: id })
    pruneWorkspaceCaches()
    state.adoptedFingerprint = JSON.stringify(body.workspace)
    state.workspaceSummariesSignature = summariesSignature
    state.activeId = state.workspace.threads.some(thread => thread.id === state.activeId) ? state.activeId : state.workspace.threads[0]?.id ?? null
    if (renderAfter && canReplaceView()) render()
    await Promise.all(state.workspace.threads.map(thread => loadThreadHistory(thread, false)))
    if (renderAfter && load === state.workspaceLoad && canReplaceView()) render()
  } finally {
    if (load === state.workspaceLoad) {
      state.workspaceLoadOwner = null
      state.workspaceLoadBusy = false
      flushPendingProjectionRefresh()
      void hydrateBodies()
    }
  }
}

/**
 * Quiet refresh of the workspace already on screen: re-fetch its payload and only
 * rebuild the canvas when the payload really changed. The poll used to call
 * `openDshWorkspace` every second, which re-ran the whole load (and its ticket)
 * just to discover nothing had changed.
 */
async function refreshCurrentWorkspace({ reopening = false } = {}) {
  const current = state.workspace
  if (current === null || projectionRefreshBlocked(reopening)) return false
  const load = state.workspaceLoad
  const summariesSignature = JSON.stringify(state.summaries)
  const workspace = (await api('/synapse/api/workspaces/' + current.id)).workspace
  if (projectionRefreshBlocked(reopening) || state.workspace !== current || load !== state.workspaceLoad) return false
  // A failed fetch never advances this signature: the next poll must retry
  // even if the server's summaries have stopped changing.
  state.workspaceSummariesSignature = summariesSignature
  const fingerprint = JSON.stringify(workspace)
  if (state.workspaceFingerprint === fingerprint && state.adoptedFingerprint === fingerprint) return false
  if (state.adoptedFingerprint !== fingerprint) {
    adoptWorkspace(workspace)
    state.adoptedFingerprint = fingerprint
    pruneWorkspaceCaches()
  }
  if (!state.workspace.threads.some(thread => thread.id === state.activeId)) {
    state.activeId = state.workspace.threads[0]?.id ?? null
  }
  if (!reopening && canReplaceView()) render()
  return true
}

async function refreshProjection({ reopening = false } = {}) {
  if (projectionRefreshBlocked(reopening)) return false
  const pending = state.pendingProjectionRefresh
  state.pendingProjectionRefresh = false
  const changed = await refreshSummaries({ renderAfter: false })
  if (projectionRefreshBlocked(reopening) || !state.workspace) return changed
  if (pending || reopening || state.workspaceSummariesSignature !== JSON.stringify(state.summaries) || state.workspaceFingerprint !== state.adoptedFingerprint) {
    return refreshCurrentWorkspace({ reopening })
  }
  return changed
}

function openNewSession() {
  if (state.draft !== null) return
  setCanvasFocus(null)
  state.activeId = null
  state.selectedCardId = null
  state.inspector = null
  state.quickPhraseEditorOpen = false
  state.draft = { kind: 'new', text: '', sending: false }
  state.error = ''
  resetCanvasCamera()
  render()
  window.setTimeout(focusDraftInput, 0)
}

async function confirmDeleteCard(card) {
  if (!card) return
  if (state.draft) throw new Error('请先完成或取消当前草稿')
  if (!await confirmGemini('删除卡片', '永久删除地图中的「' + card.question + '」及本轮回复？', '删除卡片')) return
  const result = await api('/synapse/api/threads/' + card.dshThreadId + '/card', { method: 'DELETE', body: { seq: card.sourceSeq ?? 'empty' } })
  await afterDeletion(card.dshThreadId, result.deletedThread ? null : card.id)
}

async function confirmDeleteThread(thread) {
  if (state.draft) throw new Error('请先完成或取消当前草稿')
  if (!await confirmGemini('删除会话', '永久删除地图中的「' + threadListTitle(thread) + '」及其卡片和连线？派生会话和 Gemini 原对话会保留。', '删除会话')) return
  await api('/synapse/api/threads/' + thread.id + '/permanent', { method: 'DELETE' })
  await afterDeletion(thread.id)
}

async function afterDeletion(threadId, cardId = null) {
  const removed = id => cardId === null ? id?.startsWith(threadId + ':turn:') : id === cardId
  for (const id of meshSelection) if (removed(id)) meshSelection.delete(id)
  for (const id of state.collapsedCardIds) if (removed(id)) state.collapsedCardIds.delete(id)
  if (removed(state.selectedCardId)) state.selectedCardId = null
  if (state.inspector?.cardId && removed(state.inspector.cardId)) closeCardInspector()
  if (cardId === null && state.focusedThreadId === threadId) setCanvasFocus(null)
  if (removed(connectSourceId)) setCanvasTool('select')
  selectedEdge = null
  persistCollapsedCards()
  await refreshProjection()
}

function openArchivedThreads() {
  const workspace = state.workspace
  if (!workspace) return
  const archived = workspace.archivedThreads ?? []
  const sessions = new Set(archived.map(thread => thread.geminiSessionId))
  const threadIds = new Set(archived.map(thread => thread.id))
  const legacySessions = (workspace.archivedSessionIds ?? []).filter(id => !sessions.has(id))
  const legacyThreads = (workspace.archivedIds ?? []).filter(id => !threadIds.has(id))
  const rows = [
    ...archived.map(thread => ({
      title: threadListTitle(thread),
      restore: async () => {
        await api('/synapse/api/threads/' + thread.id + '/restore', { method: 'POST' })
        await refreshProjection()
      },
      remove: () => confirmDeleteThread(thread),
    })),
    ...legacySessions.map(sessionId => ({ title: 'Gemini · ' + sessionId, remove: () => removeLegacy({ sessionId }) })),
    ...legacyThreads.map(threadId => ({ title: '旧归档 · ' + threadId, remove: () => removeLegacy({ threadId }) })),
  ]
  async function removeLegacy(record) {
    if (!await confirmGemini('删除会话', '永久删除这条旧归档记录？', '删除会话')) return
    await api('/synapse/api/workspaces/' + workspace.id + '/legacy-archive', { method: 'DELETE', body: record })
    await refreshProjection()
  }
  const dialog = document.createElement('dialog')
  dialog.className = 'gemini-dialog archive-dialog'
  dialog.setAttribute('aria-labelledby', 'archive-dialog-title')
  dialog.innerHTML = `<div class="gemini-dialog-form"><h2 id="archive-dialog-title">已归档会话</h2>
    <ul class="archive-list">${rows.map(row => `<li><span>${escapeHtml(row.title)}</span><div class="archive-row-actions">${row.restore ? '<button type="button" data-restore-archive>恢复</button>' : ''}<button type="button" data-remove-archive>删除</button></div></li>`).join('')}</ul>
    ${rows.length ? '' : '<p>暂无归档会话</p>'}<button type="button" data-close-archive>关闭</button></div>`
  const previous = document.activeElement
  dialog.addEventListener('close', () => { dialog.remove(); previous?.focus({ preventScroll: true }) }, { once: true })
  dialog.querySelector('[data-close-archive]').addEventListener('click', () => dialog.close())
  dialog.querySelectorAll('.archive-list li').forEach((item, index) => {
    const row = rows[index]
    function apply(action) {
      dialog.close()
      queueMicrotask(() => { void action().catch(setError) })
    }
    item.querySelector('[data-restore-archive]')?.addEventListener('click', () => apply(row.restore))
    item.querySelector('[data-remove-archive]').addEventListener('click', () => apply(row.remove))
  })
  document.body.append(dialog)
  dialog.showModal()
}

async function archiveThread(thread) {
  if (!await confirmGemini('归档会话', '归档地图中的「' + thread.title + '」及其分支？Gemini 原对话会保留。', '确认归档')) return
  const { archivedIds } = await api('/synapse/api/threads/' + thread.id, { method: 'DELETE' })
  const archived = new Set(archivedIds)
  for (const id of meshSelection) if (archived.has(id.split(':')[0])) meshSelection.delete(id)
  for (const id of state.collapsedCardIds) if (archived.has(id.split(':')[0])) state.collapsedCardIds.delete(id)
  persistCollapsedCards()
  if (archived.has(state.focusedThreadId)) setCanvasFocus(null)
  await refreshProjection()
}

function focusDraftInput() {
  const input = document.querySelector('[data-draft] textarea')
  if (!(input instanceof HTMLTextAreaElement)) return
  const card = input.closest('.draft-card')
  const bounds = card.closest('.canvas-viewport').getBoundingClientRect()
  const rect = card.getBoundingClientRect()
  if (rect.left < bounds.left || rect.right > bounds.right || rect.top < bounds.top + 56 || rect.bottom > bounds.bottom - 56) {
    focusActiveCard()
  }
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
}

function openContinue(parent, anchorId = undefined, quote = undefined) {
  const anchor = anchorId === undefined ? canvasGraphCache?.latestByThread.get(parent.id) : canvasGraphCache?.allById.get(anchorId)
  state.activeId = parent.id
  state.quickPhraseEditorOpen = false
  state.draft = { kind: 'continue', parentId: parent.id, anchorId, replyToSeq: anchor?.sourceSeq, quote, text: '', sending: false }
  render()
  window.setTimeout(focusDraftInput, 0)
}

function openBranch(parent, atSeq = undefined, anchorId = undefined) {
  state.activeId = parent.id
  state.quickPhraseEditorOpen = false
  state.draft = { kind: 'branch', parentId: parent.id, atSeq, anchorId, text: '', sending: false }
  render()
  window.setTimeout(() => document.querySelector('[data-draft] textarea')?.focus(), 0)
}

async function fullCardContexts(cards) {
  const byThread = new Map()
  for (const card of cards) {
    if (!byThread.has(card.dshThreadId)) byThread.set(card.dshThreadId, new Set())
    for (const message of [card.questionMessage, card.answer]) {
      if (Number.isSafeInteger(message?.sourceSeq)) byThread.get(card.dshThreadId).add(message.sourceSeq)
    }
  }
  const bodies = new Map()
  for (const [id, selection] of byThread) {
    const seqs = [...selection]
    for (let start = 0; start < seqs.length; start += 40) {
      const { messages } = await api('/synapse/api/threads/' + id + '/full?seqs=' + seqs.slice(start, start + 40).join(','))
      for (const [number, payload] of Object.entries(messages)) bodies.set(bodyKey(id, number), payload.text)
    }
  }
  return cards.map(card => ({
    title: card.question?.slice(0, 72),
    question: bodies.get(bodyKey(card.dshThreadId, card.questionMessage?.sourceSeq)) ?? card.question,
    answer: bodies.get(bodyKey(card.dshThreadId, card.answer?.sourceSeq)) ?? card.answer?.text,
  }))
}

function lineageFor(anchor, cards) {
  const byId = new Map(cards.map(card => [card.id, card]))
  const visited = new Set()
  const lineage = []
  for (let card = anchor; card && !visited.has(card.id); card = byId.get(card.parentId)) {
    visited.add(card.id)
    lineage.push(card)
  }
  return lineage.reverse()
}

function quotedQuestion(question, quote) {
  return formatQuotedPrompt(question, quote ? [quote] : [])
}

async function sendMessage(thread, text, { quote, quotes, segments, replyToSeq } = {}, readerCardId) {
  const metadata = { quote, quotes, segments, replyToSeq }
  if (!thread.geminiUrl) {
    await api('/synapse/api/threads/' + thread.id + '/messages', { method: 'POST', body: { text, ...metadata } })
    return
  }
  await bridgeRpc('synapse:send-message', {
    autoSend: preferences.autoSend, workspaceId: thread.workspaceId, geminiUrl: thread.geminiUrl,
    knownTailSeq: thread.messages.findLast(message => message.kind === 'user')?.sourceSeq,
    packagedPrompt: formatQuotedPrompt(text, quotes ?? (quote ? [quote] : [])), userQuestion: text, ...metadata,
    readerCardId,
  })
}

async function submitDraft() {
  const draft = state.draft
  const text = draft?.text.trim()
  if (draft === null || draft.sending || !text) return
  draft.sending = true
  state.error = ''
  render()
  try {
    const workspace = state.workspace
    if (!workspace) throw new Error('工作区尚未加载')
    if (draft.kind === 'new') {
      await bridgeRpc('synapse:create-session', { autoSend: preferences.autoSend, workspaceId: workspace.id, packagedPrompt: text, userQuestion: text, title: text.slice(0, 72) })
    } else {
      const parent = workspace.threads.find(thread => thread.id === draft.parentId)
      if (!parent) throw new Error('来源会话不存在')
      if (draft.kind === 'continue') await sendMessage(parent, text, draft)
      else {
        const cards = conversationCards(visibleThreads(workspace.threads))
        const exact = cards.find(card => card.id === draft.anchorId) ?? cards.find(card => card.dshThreadId === parent.id && card.turnMessages?.some(message => message.sourceSeq === draft.atSeq))
        const anchor = exact ?? cards.findLast(card => card.dshThreadId === parent.id)
        if (!Number.isSafeInteger(anchor?.sourceSeq)) throw new Error('来源卡片尚无对话')
        const lineageTurns = await fullCardContexts(lineageFor(anchor, cards))
        const position = firstAvailableCardPosition({ x: anchor.position.x + CARD_COLUMN_STEP, y: anchor.position.y }, cards.map(card => card.position))
        await bridgeRpc('synapse:fork-session', {
          autoSend: preferences.autoSend, workspaceId: workspace.id, parentThreadId: parent.id, parentSeq: anchor.sourceSeq, position,
          title: text.slice(0, 72), userQuestion: text, quote: draft.quote,
          packagedPrompt: buildBranchPrompt({ lineageTurns, userQuestion: quotedQuestion(text, draft.quote) }),
        })
      }
    }
    state.draft = null
    render()
    flushPendingProjectionRefresh()
    if (draft.kind === 'continue') await refreshProjection()
  } catch (error) {
    draft.sending = false
    setError(error)
  }
}

function threadsById() { return new Map((state.workspace?.threads ?? []).map(thread => [thread.id, thread])) }

/**
 * A session archived in Gemini must not keep drawing cards here: the canvas and
 * the sidebar both read this filtered list (issue #21 / #19). Threads without a
 * Gemini session (canvas-only notes) are never hidden by Gemini's state.
 */
function visibleThreads(threads) {
  if (state.archivedSessionIds.size === 0) return threads
  return threads.filter(thread => thread.dshSessionId === null || !state.archivedSessionIds.has(thread.dshSessionId))
}
function persistedMessagesFor(thread) { return state.historyBySession.get(thread.dshSessionId) ?? thread.messages ?? [] }

function pendingUserIndex(messages, pending) {
  // The stored copy may be a preview, so match by full length and by the
  // preview prefix instead of by exact text equality.
  return messages.findLastIndex(message => message.kind === 'user'
    && new Date(message.at).getTime() >= pending.at - 2_000
    && (message.text === pending.text
      || (typeof message.text === 'string' && pending.text.startsWith(message.text.replace(/…$/, '')))))
}

function settlePendingReply(thread, messages) {
  const pending = state.pendingReplies.get(thread.dshSessionId)
  if (pending === undefined) return false
  const userIndex = pendingUserIndex(messages, pending)
  if (userIndex === -1 || !messages.slice(userIndex + 1).some(message => message.kind === 'error' || message.kind === 'assistant' && message.text?.trim())) return false
  state.pendingReplies.delete(thread.dshSessionId)
  return true
}

function messagesFor(thread, hydrate = true) {
  // Old rows without provenance are repaired against the original log.
  const stored = persistedMessagesFor(thread).filter(message => !(message.kind === 'user' && typeof message.sourceKind === 'string' && message.sourceKind !== 'user'))
  // Swap in hydrated bodies where present: the stored text is only a preview.
  let messages = hydrate ? stored.map(message => hydratedMessage(thread, message)) : stored
  if (hydrate) {
    const lastUser = messages.findLastIndex(message => message.kind === 'user')
    const live = state.liveReplies.get(thread.dshSessionId)
    const answer = messages[lastUser + 1]
    if (lastUser >= 0 && liveReplyMatches(live, messages[lastUser]) && (!answer || answer.pending)) {
      messages = [...messages.slice(0, lastUser + 1), {
        ...answer, kind: 'assistant', text: live.text, pending: live.running, at: answer?.at ?? new Date().toISOString(),
      }, ...messages.slice(lastUser + (answer ? 2 : 1))]
    }
  }
  const pending = state.pendingReplies.get(thread.dshSessionId)
  if (pending === undefined) return messages
  if (settlePendingReply(thread, messages)) {
    state.liveReplies.delete(thread.dshSessionId)
    return messages
  }
  const liveReply = state.liveReplies.get(thread.dshSessionId)
  const liveAssistant = liveReply?.running ? { kind: 'assistant', text: liveReply.text, pending: true, at: new Date().toISOString() } : { kind: 'assistant', text: '', pending: true, at: new Date().toISOString() }
  const userIndex = pendingUserIndex(messages, pending)
  if (userIndex !== -1) return [...messages, liveAssistant]
  return [...messages, { kind: 'user', text: pending.text, pending: true, at: new Date(pending.at).toISOString() }, liveAssistant]
}

function latestMessage(thread, kind) { return hydratedMessage(thread, [...messagesFor(thread, false)].reverse().find(message => message.kind === kind && (kind !== 'assistant' || message.text?.trim()))) }
function questionFor(thread) { return latestMessage(thread, 'user')?.text ?? thread.dshSessionTitle ?? '等待用户提问' }
function answerFor(thread) { return latestMessage(thread, 'assistant') ?? null }

function inlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
}

const tableCells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim())

const isTableDelimiter = line => {
  const cells = tableCells(line)
  return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell))
}

function markdownBlock(text) {
  const lines = text.split('\n')
  const output = []
  for (let index = 0; index < lines.length;) {
    const line = lines[index]
    if (line.trim() === '') { index++; continue }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line)
    if (heading !== null) {
      const level = heading[1].length
      output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      index++
      continue
    }
    const unordered = /^[-*+]\s+(.+)$/.exec(line)
    const ordered = /^\d+[.)]\s+(.+)$/.exec(line)
    if (unordered !== null || ordered !== null) {
      const matcher = unordered === null ? /^\d+[.)]\s+(.+)$/ : /^[-*+]\s+(.+)$/
      const items = []
      while (index < lines.length) {
        const item = matcher.exec(lines[index])
        if (item === null) break
        items.push(`<li>${inlineMarkdown(item[1])}</li>`)
        index++
      }
      output.push(`<${unordered === null ? 'ol' : 'ul'}>${items.join('')}</${unordered === null ? 'ol' : 'ul'}>`)
      continue
    }
    // GFM table: a leading-pipe header row followed by a |-delimiter row,
    // then any number of leading-pipe body rows.
    if (/^\s*\|/.test(line) && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) {
      const header = line
      const body = []
      index += 2
      while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index])) {
        body.push(lines[index])
        index++
      }
      output.push(`<table><thead><tr>${tableCells(header).map(cell => `<th>${inlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${body.map(row => `<tr>${tableCells(row).map(cell => `<td>${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>`)
      continue
    }
    const paragraph = []
    while (index < lines.length && lines[index].trim() !== '' && !/^(#{1,3})\s+/.test(lines[index]) && !/^[-*+]\s+/.test(lines[index]) && !/^\d+[.)]\s+/.test(lines[index])) paragraph.push(lines[index++])
    // A marker-only line such as PowerShell's "+ " diagnostic is neither a
    // list item nor paragraph content under the rules above. Consume it so
    // the parser always makes progress.
    if (paragraph.length === 0) paragraph.push(lines[index++])
    output.push(`<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`)
  }
  return output.join('')
}

// Markdown parsing is pure CPU and repeats for every card on every canvas
// rebuild; cache the rendered HTML by input text so stable answers are never
// re-parsed. Count the input key and HTML, not just the number of entries.
const MARKDOWN_CACHE_LIMIT = SynapseCache.LIMITS.markdownEntries
const markdownCache = new SynapseCache.ByteLru(SynapseCache.LIMITS.markdownBytes, MARKDOWN_CACHE_LIMIT)
function renderMarkdown(text, cache = true) {
  const key = String(text)
  const cached = cache ? markdownCache.get(key) : undefined
  if (cached !== undefined) return cached
  const parts = key.split(/```/)
  const rendered = parts.map((part, index) => index % 2 === 1
    ? `<pre><code>${escapeHtml(part.replace(/^\w*\n/, ''))}</code></pre>`
    : markdownBlock(part)).join('')
  const bytes = SynapseCache.textBytes(key) + SynapseCache.textBytes(rendered) + 128
  if (cache && bytes <= SynapseCache.LIMITS.markdownEntryBytes) markdownCache.set(key, rendered, SynapseCache.textBytes(rendered))
  return rendered
}

function nearestCardSlot(position, occupied) {
  const { x, y } = position
  const left = x - CARD_CLEARANCE_X
  const right = x + CARD_WIDTH + CARD_CLEARANCE_X
  const step = CARD_HEIGHT + CARD_GAP_Y
  const blockers = top => occupied.query({ left, right, top: top - CARD_GAP_Y, bottom: top + step })
    .filter(other => other.position.x < right && other.position.x + CARD_WIDTH > left
      && top > other.position.y - step && top < other.position.y + step)
  const initial = blockers(y)
  if (!initial.length) return position

  // Keep the column fixed and prefer the lower slot on a tie.
  let below = y, above = y
  let lower = initial, upper = initial
  while (lower.length) {
    for (const { position: other } of lower) below = Math.max(below, other.y + step)
    lower = blockers(below)
  }
  while (upper.length && y - above < below - y) {
    for (const { position: other } of upper) above = Math.min(above, other.y - step)
    upper = blockers(above)
  }
  return { x, y: y - above < below - y ? above : below }
}

function firstAvailableCardPosition(position, positions) {
  const occupied = new SynapseCache.RegionIndex()
  positions.forEach((position, id) => occupied.set({ id, position }))
  return nearestCardSlot(position, occupied)
}

function connectorPath(from, to) {
  // Use horizontal side ports whenever there is a clear horizontal span.
  // Overlapping columns (freeform layouts) use the nearer ports.
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (Math.abs(dx) > CARD_WIDTH || Math.abs(dx) >= Math.abs(dy)) {
    const direction = dx >= 0 ? 1 : -1
    const x1 = from.x + (direction > 0 ? CARD_WIDTH : 0)
    const x2 = to.x + (direction > 0 ? 0 : CARD_WIDTH)
    const y1 = from.y + CARD_HEIGHT / 2 - 32 * direction
    const y2 = to.y + CARD_HEIGHT / 2 - 32 * direction
    const gap = Math.abs(x2 - x1)
    const bend = (Math.abs(dx) > CARD_WIDTH ? Math.min(140, gap * .5) : Math.min(140, Math.max(28, gap * .42))) * direction
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
  }
  const direction = dy >= 0 ? 1 : -1
  const y1 = from.y + (direction > 0 ? CARD_HEIGHT : 0)
  const y2 = to.y + (direction > 0 ? 0 : CARD_HEIGHT)
  const x1 = from.x + CARD_WIDTH / 2 + 34 * direction
  const x2 = to.x + CARD_WIDTH / 2 + 34 * direction
  const bend = Math.min(140, Math.max(32, Math.abs(y2 - y1) * .42)) * direction
  return `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`
}

function selectorValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

// Connector paths are rebuilt together with the canvas DOM; cache the mapping
// from card id to its incident paths so dragging never scans the whole SVG.
let connectorPathsByCard = new Map()
function cacheCardConnectors() {
  connectorPathsByCard = new Map()
  const viewport = document.querySelector('.canvas-viewport')
  if (!(viewport instanceof HTMLElement)) return
  for (const path of viewport.querySelectorAll('.connectors path[data-from]')) {
    const fromId = path.getAttribute('data-from')
    const toId = path.getAttribute('data-to')
    if (fromId === null || toId === null) continue
    for (const id of [fromId, toId]) {
      const paths = connectorPathsByCard.get(id)
      if (paths === undefined) connectorPathsByCard.set(id, new Set([path]))
      else paths.add(path)
    }
  }
}

function refreshCardConnectors(cardId) {
  const paths = connectorPathsByCard.get(cardId)
  if (paths === undefined || paths.size === 0) return
  const byId = state.canvasCardsById
  if (byId === undefined) return
  for (const path of paths) {
    const fromId = path.getAttribute('data-from')
    const toId = path.getAttribute('data-to')
    if (fromId === null || toId === null) continue
    const fromCard = byId.get(fromId)
    const toCard = byId.get(toId)
    if (fromCard === undefined || toCard === undefined) continue
    // Data-driven endpoints: the counterpart card may be unmounted (outside
    // the viewport) but its position is still authoritative.
    path.setAttribute('d', connectorPath(fromCard.position, toCard.position))
  }
}

function initialCanvasCamera(cards) {
  const draft = state.draft?.kind === 'new' ? { id: 'draft:new', position: { x: 86, y: 82 } } : draftPlacement(cards)
  // Focus the active conversation's latest turn, not its first: after many
  // rounds the canvas should open where work is happening, at the newest card.
  const activeCards = state.activeId === null || state.activeId === undefined ? [] : cards.filter(card => card.dshThreadId === state.activeId)
  const active = activeCards.at(-1)
  const focus = draft ?? active ?? cards[0]
  const position = focus?.position
  if (position === undefined) return { x: 0, y: 0 }
  return { x: CAMERA_INSET_X - position.x * state.zoom, y: CAMERA_INSET_Y - position.y * state.zoom }
}

function resolveLayoutParents(cards, customEdges) {
  const cardOrder = new Map(cards.map((card, index) => [card.id, index]))
  const parents = new Map()
  for (const card of cards) {
    if (cardOrder.has(card.parentId)) parents.set(card.id, card.parentId)
  }

  // Break malformed automatic cycles at their earliest card. A path can enter
  // a cycle through a descendant, so only consider the repeated segment.
  const visited = new Set()
  for (const { id } of cards) {
    const path = []
    let current = id
    while (current !== undefined && !visited.has(current)) {
      visited.add(current)
      path.push(current)
      current = parents.get(current)
    }
    const cycleStart = path.indexOf(current)
    if (cycleStart < 0) continue
    let earliest = current
    for (let i = cycleStart + 1; i < path.length; i++) {
      if (cardOrder.get(path[i]) < cardOrder.get(earliest)) earliest = path[i]
    }
    parents.delete(earliest)
  }

  if (!customEdges.length) return parents
  const incoming = new Map()
  for (const edge of customEdges) {
    const from = edge.fromThreadId + ':turn:' + edge.fromSeq
    const to = edge.toThreadId + ':turn:' + edge.toSeq
    if (!cardOrder.has(from) || !cardOrder.has(to) || parents.has(to)) continue
    if (!incoming.has(to)) incoming.set(to, [])
    incoming.get(to).push(from)
  }

  // Each eligible target is a root. An incoming edge creates a cycle exactly
  // when its source belongs to that root's tree. Cache the roots separately so
  // testing a manual edge never changes the layout parent chain.
  const components = new Map(parents)
  const findRoot = id => {
    let root = id
    while (components.has(root)) root = components.get(root)
    while (id !== root) {
      const parent = components.get(id)
      components.set(id, root)
      id = parent
    }
    return root
  }
  // In a cycle of manual links, the earliest card gets the last chance to
  // attach and stays a root if all its candidates would close the cycle.
  for (let i = cards.length - 1; i >= 0; i--) {
    const { id } = cards[i]
    for (const source of incoming.get(id) ?? []) {
      const root = findRoot(source)
      if (root === id) continue
      parents.set(id, source)
      components.set(id, root)
      break
    }
  }
  return parents
}

function layoutConversationGraph(cards, { ignoreSaved = false, obstacles = [], externalParents = new Map() } = {}) {
  const byId = new Set(cards.map(card => card.id))
  const children = new Map()
  const roots = []
  for (const card of cards) {
    if (!byId.has(card.layoutParentId)) { roots.push(card); continue }
    const siblings = children.get(card.layoutParentId) ?? []
    siblings.push(card)
    children.set(card.layoutParentId, siblings)
  }

  // Iterate rather than recurse so deep conversations can still be arranged.
  const order = []
  const pending = roots.slice().reverse()
  while (pending.length) {
    const card = pending.pop()
    order.push(card)
    const descendants = children.get(card.id) ?? []
    for (let i = descendants.length - 1; i >= 0; i--) pending.push(descendants[i])
  }

  // Pack child subtrees into separate vertical bands. Within its own band, a
  // card sits halfway between the first and last child card.
  const heights = new Map()
  const offsets = new Map()
  for (let i = order.length - 1; i >= 0; i--) {
    const card = order[i]
    const descendants = children.get(card.id) ?? []
    let height = 0
    let firstChildY, lastChildY
    for (const child of descendants) {
      lastChildY = height + offsets.get(child.id)
      firstChildY ??= lastChildY
      height += heights.get(child.id) + CARD_GAP_Y
    }
    heights.set(card.id, descendants.length ? height - CARD_GAP_Y : CARD_HEIGHT)
    offsets.set(card.id, descendants.length ? Math.round((firstChildY + lastChildY) / 2) : 0)
  }

  // Reserve manual positions first. Even two saved cards that collide must
  // pass the same clearance check as automatic cards and detached roots.
  const occupied = new SynapseCache.RegionIndex()
  const place = (card, position) => {
    card.position = nearestCardSlot(position, occupied)
    occupied.set(card)
  }
  for (const obstacle of obstacles) place({ id: obstacle.id }, obstacle.savedPosition)
  const fixed = new Set()
  if (!ignoreSaved) {
    for (const card of cards) {
      if (!card.savedPosition) continue
      place(card, card.savedPosition)
      fixed.add(card.id)
    }
  }

  const proposed = new Map()
  let top = 82
  for (const root of roots) {
    const parent = externalParents.get(root.id)
    proposed.set(root.id, { x: parent ? parent.x + CARD_COLUMN_STEP : 86, y: parent?.y ?? top + offsets.get(root.id) })
    top += heights.get(root.id) + CARD_GAP_Y
  }
  for (const card of order) {
    if (!fixed.has(card.id)) place(card, proposed.get(card.id))
    const x = card.position.x + CARD_COLUMN_STEP
    const siblings = children.get(card.id) ?? []
    let top = card.position.y - offsets.get(card.id)
    if (fixed.size) {
      // Keep new children adjacent to the first fixed sibling in this column.
      let offset = 0
      for (const child of siblings) {
        if (fixed.has(child.id) && child.position.x === x) {
          top = child.position.y - offset - offsets.get(child.id)
          break
        }
        offset += heights.get(child.id) + CARD_GAP_Y
      }
    }
    for (const child of siblings) {
      proposed.set(child.id, { x, y: top + offsets.get(child.id) })
      top += heights.get(child.id) + CARD_GAP_Y
    }
  }
  return cards
}

function conversationCards(threads, { layout = true } = {}) {
  const cards = []
  const cardsByThread = new Map()
  const cardsBySeq = new Map()
  const threadIndex = new Map(threads.map(thread => [thread.id, thread]))
  for (const thread of threads) {
    // Retained graph cards contain previews only. Hydrate an ephemeral card
    // for rendering, so cache eviction really releases body references.
    const messages = messagesFor(thread, false)
    const anchor = Number.isSafeInteger(thread.historyAnchorSeq)
      ? messages.find(message => message.kind === 'user' && message.sourceSeq >= thread.historyAnchorSeq) : undefined
    const prefixCount = anchor ? messages.filter(message => message.kind === 'user' && message.sourceSeq < anchor.sourceSeq).length : 0
    const turns = []
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const question = messages[messageIndex]
      if (question.kind !== 'user') continue
      const replies = []
      const errors = []
      const turnMessages = [question]
      for (let replyIndex = messageIndex + 1; replyIndex < messages.length; replyIndex++) {
        const reply = messages[replyIndex]
        if (reply.kind === 'user') break
        turnMessages.push(reply)
        if (reply.kind === 'assistant') replies.push(reply)
        if (reply.kind === 'error') errors.push(reply)
      }
      const answer = replies.findLast(reply => reply.text?.trim() || !reply.pending) ?? null
      const error = errors.at(-1) ?? null
      const turnIndex = turns.length
      const id = `${thread.id}:turn:${question.sourceSeq ?? messageIndex}`
      const positionKey = `${thread.id}:turn-index:${turnIndex - prefixCount}`
      const savedPosition = state.cardPositions?.get(id) ?? state.cardPositions?.get(positionKey)
      turns.push({
        id,
        positionKey,
        dshThreadId: thread.id,
        sourceParentId: thread.parentId,
        parentId: null,
        sourceSeq: question.sourceSeq,
        turnIndex,
        prepended: turnIndex < prefixCount,
        historyAnchor: prefixCount > 0 && turnIndex === prefixCount,
        savedPosition,
        question: cardQuestion(question),
        questionMessage: question,
        turnMessages,
        answer,
        error,
      })
    }
    const liveReply = state.liveReplies.get(thread.dshSessionId)
    const latestTurn = turns.at(-1)
    if (latestTurn && liveReplyMatches(liveReply, latestTurn.questionMessage) &&
        (latestTurn.answer === null || latestTurn.answer.pending === true)) {
      latestTurn.answer = { kind: 'assistant', text: liveReply.text, pending: liveReply.running, at: new Date().toISOString() }
    }
    if (turns.length === 0) {
      // A Gemini session containing only execution/context has no user turn.
      if (typeof thread.dshSessionId === 'string') {
        cardsByThread.set(thread.id, turns)
        continue
      }
      const id = `${thread.id}:turn:empty`
      const positionKey = `${thread.id}:turn-index:0`
      const savedPosition = state.cardPositions?.get(id) ?? state.cardPositions?.get(positionKey)
      turns.push({
      id,
      positionKey,
      dshThreadId: thread.id,
      sourceParentId: thread.parentId,
      parentId: null,
      sourceSeq: undefined,
      turnIndex: 0,
      savedPosition,
      question: thread.dshSessionTitle ?? thread.title,
      answer: null,
      error: null,
      })
    }
    for (const turn of turns) {
      turn.canContinue = !turn.answer?.pending
      if (Number.isSafeInteger(turn.sourceSeq)) cardsBySeq.set(turn.id, turn)
    }
    cardsByThread.set(thread.id, turns)
    cards.push(...turns)
  }
  for (const card of cards) {
    const siblings = cardsByThread.get(card.dshThreadId)
    card.topicColor = threadIndex.get(card.dshThreadId)?.topicColor
    if (card.turnIndex > 0 && !card.historyAnchor) {
      const explicitParent = cardsBySeq.get(card.dshThreadId + ':turn:' + card.questionMessage?.replyToSeq)
      card.parentId = card.questionMessage?.detached ? null
        : (explicitParent && explicitParent.turnIndex < card.turnIndex ? explicitParent : siblings[card.turnIndex - 1]).id
    } else {
      const sourceThread = threadIndex.get(card.dshThreadId)
      const parentCards = cardsByThread.get(sourceThread?.parentId)
      const parent = sourceThread?.parentSeq == null
        ? parentCards?.at(-1)
        : parentCards?.find(candidate => candidate.sourceSeq === sourceThread.parentSeq)
      card.parentId = card.prepended || card.questionMessage?.detached ? null
        : parent?.id ?? (card.historyAnchor ? siblings[card.turnIndex - 1].id : null)
      card.meshParents = (card.prepended ? [] : sourceThread?.extraParents ?? []).flatMap(link => {
        const source = cardsByThread.get(link.threadId)?.find(candidate => candidate.sourceSeq === link.seq)
        return source ? [source.id] : []
      })
      if (!card.prepended) card.savedPosition ??= sourceThread?.position
    }
  }
  // Preserve the original edge types for rendering, disconnect and ancestry.
  const layoutParents = resolveLayoutParents(cards, state.workspace?.customEdges ?? [])
  for (const card of cards) card.layoutParentId = layoutParents.get(card.id) ?? null
  return layout ? layoutConversationGraph(cards) : cards
}

function conversationThreadScope(threads, rootId) {
  if (rootId === null || rootId === undefined) return null
  const children = new Map()
  for (const thread of threads) {
    if (!children.has(thread.parentId)) children.set(thread.parentId, [])
    children.get(thread.parentId).push(thread.id)
  }
  // Thread lineage also covers forks whose intermediate session has no turns.
  // Iteration and the visited set handle deep trees and malformed cycles.
  const ids = new Set()
  const pending = threads.some(thread => thread.id === rootId) ? [rootId] : []
  while (pending.length > 0) {
    const id = pending.pop()
    if (ids.has(id)) continue
    ids.add(id)
    for (const childId of children.get(id) ?? []) if (!ids.has(childId)) pending.push(childId)
  }
  return ids
}

function scopedConversationCards(cards, threads, rootId = state.focusedThreadId) {
  const ids = conversationThreadScope(threads, rootId)
  return ids === null ? cards : cards.filter(card => ids.has(card.dshThreadId))
}

function conversationGraphView(cards, collapsedCardIds = state.collapsedCardIds) {
  const cardIds = new Set(cards.map(card => card.id))
  const childrenByParent = new Map()
  for (const card of cards) {
    if (card.parentId === null || !cardIds.has(card.parentId)) continue
    const children = childrenByParent.get(card.parentId) ?? []
    children.push(card.id)
    childrenByParent.set(card.parentId, children)
  }

  const hiddenIds = new Set()
  const cyclicCollapsedIds = new Set()
  for (const rootId of collapsedCardIds) {
    if (!cardIds.has(rootId)) continue
    const visited = new Set([rootId])
    const pending = [rootId]
    while (pending.length > 0) {
      for (const childId of childrenByParent.get(pending.pop()) ?? []) {
        if (childId === rootId) cyclicCollapsedIds.add(rootId)
        if (visited.has(childId)) continue
        visited.add(childId)
        hiddenIds.add(childId)
        pending.push(childId)
      }
    }
  }

  // A collapsed child still belongs to its ancestor's hidden subtree.
  // Only actual parent cycles need an exception to keep their controls usable.
  for (const rootId of cyclicCollapsedIds) hiddenIds.delete(rootId)

  // Post-order accumulation: each card's descendant count is 1 + the sum of
  // its children's subtree sizes, so the whole graph is O(n) instead of a BFS
  // from every card (O(n²) on deep chains). Malformed parent cycles are
  // detected through the DFS path: every member of a cycle reaches every other
  // member plus the union of their off-cycle subtrees, so when the cycle entry
  // pops last, all members are settled to (cycleSize - 1) + off-cycle total,
  // which matches the per-card BFS' unique-descendant count.
  const descendantCounts = new Map()
  const inStack = new Set()
  for (const card of cards) {
    if (descendantCounts.has(card.id)) continue
    const stack = [{ id: card.id, children: childrenByParent.get(card.id) ?? [], index: 0 }]
    const path = [card.id]
    let cycleEntry = null
    let cycleMembers = null
    let cycleOffCycleTotal = 0
    inStack.add(card.id)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.index < top.children.length) {
        const childId = top.children[top.index++]
        if (descendantCounts.has(childId)) continue
        if (inStack.has(childId)) {
          // Back edge: the nodes from childId up to top.id form a cycle.
          cycleEntry = childId
          cycleMembers = new Set(path.slice(path.indexOf(childId)))
          cycleOffCycleTotal = 0
          continue
        }
        inStack.add(childId)
        path.push(childId)
        stack.push({ id: childId, children: childrenByParent.get(childId) ?? [], index: 0 })
      } else {
        stack.pop()
        path.pop()
        inStack.delete(top.id)
        let count = 0
        for (const childId of top.children) {
          if (cycleMembers !== null && cycleMembers.has(childId)) continue // ring edge; base count added below
          count += 1 + (descendantCounts.get(childId) ?? 0)
        }
        if (cycleMembers !== null && cycleMembers.has(top.id)) cycleOffCycleTotal += count
        if (cycleMembers !== null && top.id === cycleEntry) {
          // All cycle members have popped (the entry pops last in post-order);
          // settle them so ancestors popping next read the final counts.
          const base = cycleMembers.size - 1
          for (const id of cycleMembers) descendantCounts.set(id, base + cycleOffCycleTotal)
          cycleEntry = null
          cycleMembers = null
        } else {
          descendantCounts.set(top.id, count)
        }
      }
    }
  }

  return {
    cards: cards.filter(card => !hiddenIds.has(card.id)),
    childCounts: new Map(cards.map(card => [card.id, childrenByParent.get(card.id)?.length ?? 0])),
    descendantCounts,
  }
}

function revealConversationThread(cards, threadId) {
  const byId = new Map(cards.map(card => [card.id, card]))
  let changed = false
  for (const target of cards.filter(card => card.dshThreadId === threadId)) {
    const visited = new Set([target.id])
    let parentId = target.parentId
    while (parentId !== null && !visited.has(parentId)) {
      visited.add(parentId)
      if (state.collapsedCardIds.delete(parentId)) changed = true
      parentId = byId.get(parentId)?.parentId ?? null
    }
  }
  if (changed) persistCollapsedCards()
}

function quotePill(quote, { removable = false, disabled = false, inline = false } = {}) {
  if (!quote) return ''
  const excerpt = quote.replace(/\s+/g, ' ')
  return `<div class="quote-pill" data-morph-key="quote-pill" title="${escapeHtml(quote)}">${inline ? '<span class="quote-mark" aria-hidden="true">“</span>' : '<span class="quote-badge">引用</span>'}<span class="quote-excerpt">${escapeHtml(excerpt.slice(0, 180))}${excerpt.length > 180 ? '…' : ''}</span>${removable ? `<button type="button" data-action="remove-quote" aria-label="移除引用" ${disabled ? 'disabled' : ''}>×</button>` : ''}</div>`
}

function conversationCard(card, graph, overview = false) {
  if (!overview) card = hydratedCard(card)
  const selected = card.id === state.selectedCardId ? 'selected' : ''
  const continueButton = card.canContinue === true
    ? `<button class="graph-continue-button" data-action="open-continue" data-thread="${card.dshThreadId}" data-card="${escapeHtml(card.id)}" aria-label="添加追问" title="添加追问"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg></button>`
    : ''
  const childCount = graph.childCounts.get(card.id) ?? 0
  const collapsed = state.collapsedCardIds.has(card.id)
  const foldLabel = collapsed ? '展开后续对话' : '折叠后续对话'
  const foldButton = childCount === 0 ? '' : `<button class="graph-fold-button${collapsed ? ' collapsed' : ''}" data-action="toggle-card-children" data-card="${escapeHtml(card.id)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${foldLabel}" title="${foldLabel}"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3.5 8h9"/>${collapsed ? '<path d="M8 3.5v9"/>' : ''}</svg></button>`
  const branchButton = !Number.isInteger(card.sourceSeq) || card.answer?.pending ? '' : `<button class="graph-branch-button" data-action="open-branch" data-thread="${card.dshThreadId}" data-card="${escapeHtml(card.id)}" data-seq="${card.answer?.sourceSeq ?? ''}" aria-label="在新对话中分支" title="在新对话中分支"><svg aria-hidden="true" viewBox="0 0 16 16"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.0762 1.37207C14.0846 1.37228 14.9021 2.19077 14.9023 3.19922C14.9022 4.20772 14.0847 5.02518 13.0762 5.02539C12.2967 5.02539 11.6325 4.53691 11.3701 3.84961H4.35547C4.79397 4.26458 5.15861 4.7644 5.41699 5.33496L7.10645 9.06738C7.88526 10.7875 9.55104 11.9228 11.4189 12.0371C11.7085 11.4109 12.3411 10.9756 13.0762 10.9756C14.0843 10.9759 14.9023 11.7936 14.9023 12.8018C14.9023 13.81 14.0843 14.6277 13.0762 14.6279C12.2534 14.6279 11.5574 14.0832 11.3291 13.335C8.9868 13.1879 6.89981 11.7612 5.92285 9.60352L4.23242 5.87109C3.67503 4.64033 2.44878 3.84961 1.09766 3.84961V2.54883C1.10665 2.54883 1.11601 2.54975 1.125 2.5498L11.3701 2.54883C11.6326 1.86151 12.2969 1.37207 13.0762 1.37207ZM13.0762 12.2764C12.7858 12.2764 12.5508 12.5114 12.5508 12.8018C12.5508 13.0921 12.7858 13.3281 13.0762 13.3281C13.3664 13.3279 13.6025 13.092 13.6025 12.8018C13.6025 12.5115 13.3664 12.2766 13.0762 12.2764ZM13.0762 2.67285C12.7855 2.67285 12.55 2.90861 12.5498 3.19922C12.5499 3.48987 12.7855 3.72559 13.0762 3.72559C13.3667 3.72538 13.6024 3.48975 13.6025 3.19922C13.6023 2.90874 13.3666 2.67306 13.0762 2.67285Z" fill="currentColor"/></svg></button>`
  const answerText = String(card.answer?.text ?? '')
  const faceAnswer = overview
    ? `<p class="card-overview-summary">${escapeHtml(answerText.slice(0, 180) || (card.error === null ? '等待助手回复' : '本轮未完成'))}</p>`
    : card.answer === null ? (card.error === null ? '<p class="thread-answer-empty">等待助手回复</p>' : '')
      : `${renderMarkdown(answerText.slice(0, MAP_FACE_TEXT), !card.answer.pending)}${answerText.length > MAP_FACE_TEXT ? '<p class="card-face-notice">点击卡片查看完整回答</p>' : ''}${card.answer.pending ? '<p class="thread-answer-pending">正在回复</p>' : ''}`
  const question = String(card.question ?? '').slice(0, 800)
  return `<article class="thread-card ${selected}${meshSelection.has(card.id) ? ' mesh-selected' : ''}${overview ? ' card-overview' : ''}" data-mesh-selected="${ariaSelection(card)}" data-card-id="${escapeHtml(card.id)}" data-position-key="${escapeHtml(card.positionKey)}" data-thread="${card.dshThreadId}" style="left:${card.position.x}px;top:${card.position.y}px;--thread-color:${canvasTopicColor(card)}">
    <button class="node-handle" data-drag-card="${card.id}" aria-label="拖动 ${escapeHtml(question)}" title="拖动卡片"></button>
    ${continueButton}${foldButton}${branchButton}
    ${quotePill(card.questionMessage?.quote)}
    <div class="thread-card-head" data-card-drag-title><span class="topic-dot"></span><button class="thread-title" data-action="select-card" data-thread="${card.dshThreadId}" data-card="${escapeHtml(card.id)}" title="单击阅读 · 拖动移动 · 双击查看完整会话：${escapeHtml(question)}">${escapeHtml(question)}</button></div>
    <div class="thread-answer">${faceAnswer}${card.error === null ? '' : `<p class="thread-answer-error">本轮失败：${escapeHtml(String(card.error.text ?? '').slice(0, 300))}</p>`}</div>
    <footer><button type="button" data-action="connect-from-card">连线</button><button type="button" data-action="delete-card">删除</button></footer>
  </article>`
}

function draftActions(draft) {
  const disabled = draft.sending ? 'disabled' : ''
  return `<div class="draft-actions"><button type="button" data-action="cancel-draft" ${disabled} aria-label="取消" title="取消"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7"/></svg></button><button class="primary" type="submit" ${disabled} aria-label="发送" title="发送"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7"/></svg></button></div>`
}

function quickPhraseEditor(draft, { settings = false } = {}) {
  const disabled = draft.sending ? 'disabled' : ''
  const phrases = state.quickPhrases.map((phrase, index) => `<div class="draft-quick-phrase-editor-row"><input data-quick-phrase-index="${index}" maxlength="${MAX_QUICK_PHRASE_LENGTH}" value="${escapeHtml(phrase)}" aria-label="快捷词 ${index + 1}" ${disabled}><button type="button" data-action="remove-quick-phrase" data-quick-phrase-index="${index}" aria-label="删除 ${escapeHtml(phrase)}" title="删除" ${disabled}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7"/></svg></button></div>`).join('')
  return `<section class="draft-quick-editor" aria-label="编辑快捷词"><div class="draft-quick-editor-list">${phrases}</div><div class="draft-quick-phrase-add"><input maxlength="${MAX_QUICK_PHRASE_LENGTH}" placeholder="添加快捷词" aria-label="添加快捷词" ${disabled}><button class="primary" type="button" data-action="add-quick-phrase" aria-label="添加快捷词" title="添加快捷词" ${disabled}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg></button></div>${settings ? '' : `<button class="draft-quick-editor-close" type="button" data-action="close-quick-phrase-editor" ${disabled}>完成</button>`}</section>`
}

function draftQuickPhrases(draft) {
  const disabled = draft.sending ? 'disabled' : ''
  if (state.quickPhraseEditorOpen) return quickPhraseEditor(draft)
  const phrases = state.quickPhrases.map(phrase => `<button class="draft-quick-phrase" type="button" data-action="insert-quick-phrase" data-quick-phrase="${escapeHtml(phrase)}" ${disabled}>${escapeHtml(phrase)}</button>`).join('')
  return `<div class="draft-quick-phrases" aria-label="常用补充词">${phrases}<button class="draft-quick-phrase-add-button" type="button" data-action="open-quick-phrase-editor" aria-label="管理快捷词" title="管理快捷词" ${disabled}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg></button></div>`
}

function insertQuickPhrase(phrase) {
  const input = document.querySelector('[data-draft] textarea')
  if (!(input instanceof HTMLTextAreaElement) || state.draft === null) return
  const start = input.selectionStart
  const end = input.selectionEnd
  const prefix = input.value.slice(0, start)
  const suffix = input.value.slice(end)
  const separator = prefix !== '' && !prefix.endsWith('\n') ? '\n' : ''
  const text = `${prefix}${separator}${phrase}${suffix}`
  if (text.length > input.maxLength) return setError('追问内容不能超过 4000 个字符')
  const caret = prefix.length + separator.length + phrase.length
  input.value = text
  state.draft.text = text
  input.focus()
  input.setSelectionRange(caret, caret)
}

function addQuickPhrase(value, reportError = setError) {
  const phrase = value.trim().slice(0, MAX_QUICK_PHRASE_LENGTH)
  if (phrase === '') return false
  if (state.quickPhrases.includes(phrase)) { reportError('这个快捷词已经存在'); return false }
  if (state.quickPhrases.length >= MAX_QUICK_PHRASES) { reportError(`最多保留 ${MAX_QUICK_PHRASES} 个快捷词`); return false }
  state.quickPhrases.push(phrase)
  persistQuickPhrases()
  return true
}

function updateQuickPhrase(index, value, reportError = setError) {
  if (!Number.isInteger(index) || index < 0 || index >= state.quickPhrases.length) return false
  const phrase = value.trim().slice(0, MAX_QUICK_PHRASE_LENGTH)
  if (phrase === '') {
    state.quickPhrases.splice(index, 1)
  } else if (state.quickPhrases.some((item, itemIndex) => itemIndex !== index && item === phrase)) {
    reportError('这个快捷词已经存在')
    return false
  } else {
    state.quickPhrases[index] = phrase
  }
  persistQuickPhrases()
  render()
  return true
}

function settingsButton(compact = false) {
  return `<button class="settings-button${compact ? ' settings-button-compact' : ''}" type="button" data-action="open-settings" aria-label="设置" aria-haspopup="dialog" title="设置"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 2-.5 2a6 6 0 0 0-1.8 1L3.7 4.5l-2 3.4L3.2 9a7 7 0 0 0 0 2l-1.5 1.1 2 3.4 2-.5a6 6 0 0 0 1.8 1l.5 2h4l.5-2a6 6 0 0 0 1.8-1l2 .5 2-3.4-1.5-1.1a7 7 0 0 0 0-2l1.5-1.1-2-3.4-2 .5a6 6 0 0 0-1.8-1L12 2Z"/><circle cx="10" cy="10" r="2.5"/></svg><span>设置</span></button>`
}

let activeSelectMenu = null

function styledSelect({ id, label, value, options, disabled = false, attributes = '' }) {
  const selected = options.find(option => option.value === value) ?? options[0]
  const current = selected?.value ?? ''
  const text = selected?.label ?? '暂无可选项'
  const unavailable = disabled || options.length === 0
  return `<span class="synapse-select" data-morph-key="select:${id}" data-select-value="${escapeHtml(current)}">
    <select id="${id}" hidden tabindex="-1" aria-hidden="true" aria-label="${escapeHtml(label)}" ${attributes} ${unavailable ? 'disabled' : ''}>${options.map(option => `<option value="${escapeHtml(option.value)}" title="${escapeHtml(option.title ?? option.label)}" ${option.value === current ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select>
    <button class="synapse-select-trigger" type="button" data-select-trigger="${id}" aria-haspopup="listbox" aria-controls="${id}-menu" aria-expanded="${activeSelectMenu?.select.id === id}" aria-label="${escapeHtml(`${label}：${text}`)}" title="${escapeHtml(selected?.title ?? text)}" ${unavailable ? 'disabled' : ''}><span class="synapse-select-value">${escapeHtml(text)}</span><svg class="synapse-select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
  </span>`
}

function selectOptions(select) {
  return [...select.options].filter(option => !option.disabled).map(option => ({
    value: option.value, label: option.textContent, title: option.title,
  }))
}

function selectSignature(select) {
  return JSON.stringify([select.value, select.disabled, selectOptions(select)])
}

function closeSelectMenu({ restoreFocus = true } = {}) {
  const active = activeSelectMenu
  if (active === null) return
  activeSelectMenu = null
  active.controller.abort()
  active.menu.remove()
  active.trigger.setAttribute('aria-expanded', 'false')
  if (restoreFocus && active.trigger.isConnected && active.trigger.getClientRects().length > 0) {
    active.trigger.focus({ preventScroll: true })
  }
}

function selectMenuPlacement(bounds, viewportWidth, viewportHeight, contentHeight) {
  const margin = 8
  const gap = 5
  const below = Math.max(0, viewportHeight - margin - bounds.bottom - gap)
  const above = Math.max(0, bounds.top - margin - gap)
  const upward = below < Math.min(contentHeight, 180) && above > below
  const height = Math.min(contentHeight, 280, upward ? above : below)
  const width = Math.min(Math.max(108, bounds.width), Math.max(0, viewportWidth - margin * 2))
  return {
    left: Math.max(margin, Math.min(bounds.left, viewportWidth - margin - width)),
    top: upward ? bounds.top - gap - height : bounds.bottom + gap,
    width, height,
  }
}

function positionSelectMenu() {
  const active = activeSelectMenu
  if (active === null) return
  if (!active.trigger.isConnected || active.select.disabled || active.trigger.getClientRects().length === 0) {
    closeSelectMenu({ restoreFocus: false })
    return
  }
  const bounds = active.trigger.getBoundingClientRect()
  const viewportWidth = document.documentElement.clientWidth
  if (bounds.bottom <= 0 || bounds.top >= window.innerHeight || bounds.right <= 0 || bounds.left >= viewportWidth) {
    closeSelectMenu({ restoreFocus: false })
    return
  }
  const placement = selectMenuPlacement(bounds, viewportWidth, window.innerHeight, active.menu.scrollHeight + 2)
  Object.assign(active.menu.style, {
    left: `${placement.left}px`, top: `${placement.top}px`,
    width: `${placement.width}px`, maxHeight: `${placement.height}px`,
  })
}

function syncSelectControls(scope) {
  for (const wrapper of scope.querySelectorAll('.synapse-select')) {
    // Native selectedness becomes dirty after a value change. Reconcile the
    // backing value explicitly when the host supplies a newer workspace.
    wrapper.querySelector('select').value = wrapper.dataset.selectValue
  }
  const active = activeSelectMenu
  if (active !== null && (!active.trigger.isConnected || selectSignature(active.select) !== active.signature)) {
    closeSelectMenu({ restoreFocus: false })
  }
}

function openSelectMenu(trigger, { last = false } = {}) {
  if (activeSelectMenu?.trigger === trigger) { closeSelectMenu(); return }
  closeCanvasMenu({ restoreFocus: false })
  closeSelectMenu({ restoreFocus: false })
  const select = trigger.closest('.synapse-select')?.querySelector('select')
  if (!(select instanceof HTMLSelectElement) || select.disabled) return
  const options = selectOptions(select)
  if (options.length === 0) return
  const menu = document.createElement('div')
  menu.className = 'synapse-select-menu'
  menu.id = `${select.id}-menu`
  menu.tabIndex = -1
  menu.setAttribute('role', 'listbox')
  menu.setAttribute('aria-label', select.getAttribute('aria-label'))
  menu.innerHTML = options.map((option, index) => `<div class="synapse-select-option" id="${menu.id}-${index}" role="option" aria-selected="${option.value === select.value}" data-select-option="${index}" title="${escapeHtml(option.title || option.label)}"><span>${escapeHtml(option.label)}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8 3 3 6-6"/></svg></div>`).join('')
  const controller = new AbortController()
  const { signal } = controller
  const owner = trigger.closest('dialog') ?? document.body
  // Popovers live above the modal and its scrolling/overflow boundaries. Keep
  // the menu inside the dialog's DOM so modal inertness does not block input.
  if (typeof menu.showPopover === 'function') menu.setAttribute('popover', 'manual')
  menu.style.visibility = 'hidden'
  owner.append(menu)
  if (typeof menu.showPopover === 'function') menu.showPopover()
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === select.value))
  const active = { menu, trigger, select, options, controller, signature: selectSignature(select),
    index: last ? options.length - 1 : selectedIndex }
  activeSelectMenu = active
  trigger.setAttribute('aria-expanded', 'true')
  positionSelectMenu()
  if (activeSelectMenu !== active) return
  menu.style.visibility = ''
  const highlight = index => {
    active.index = Math.max(0, Math.min(options.length - 1, index))
    for (const item of menu.querySelectorAll('[data-select-option]')) {
      item.classList.toggle('is-active', Number(item.dataset.selectOption) === active.index)
    }
    const item = menu.querySelector(`[data-select-option="${active.index}"]`)
    menu.setAttribute('aria-activedescendant', item.id)
    item.scrollIntoView({ block: 'nearest' })
  }
  const choose = index => {
    const option = options[index]
    if (!option || !select.isConnected || select.disabled || !selectOptions(select).some(item => item.value === option.value)) {
      closeSelectMenu({ restoreFocus: false })
      return
    }
    const changed = select.value !== option.value
    select.value = option.value
    select.closest('.synapse-select').dataset.selectValue = option.value
    trigger.querySelector('.synapse-select-value').textContent = option.label
    trigger.setAttribute('aria-label', `${select.getAttribute('aria-label')}：${option.label}`)
    trigger.title = option.title || option.label
    closeSelectMenu()
    // Reuse the original workspace/preferences change paths, including the
    // user-owned load ticket and Gemini current-session synchronization.
    if (changed) select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  menu.addEventListener('click', event => {
    const option = event.target instanceof Element ? event.target.closest('[data-select-option]') : null
    if (option) choose(Number(option.dataset.selectOption))
  }, { signal })
  menu.addEventListener('pointermove', event => {
    const option = event.target instanceof Element ? event.target.closest('[data-select-option]') : null
    if (option && Number(option.dataset.selectOption) !== active.index) highlight(Number(option.dataset.selectOption))
  }, { signal })
  let search = ''
  let searchAt = 0
  menu.addEventListener('keydown', event => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(event.key)) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'ArrowDown') highlight((active.index + 1) % options.length)
      if (event.key === 'ArrowUp') highlight((active.index + options.length - 1) % options.length)
      if (event.key === 'Home') highlight(0)
      if (event.key === 'End') highlight(options.length - 1)
      if (event.key === 'Enter' || event.key === ' ') choose(active.index)
      if (event.key === 'Escape') closeSelectMenu()
    } else if (event.key === 'Tab') {
      closeSelectMenu()
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now()
      search = now - searchAt > 600 ? event.key : search + event.key
      searchAt = now
      const found = options.findIndex(option => option.label.toLocaleLowerCase().startsWith(search.toLocaleLowerCase()))
      if (found >= 0) highlight(found)
    }
  }, { signal })
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) closeSelectMenu({ restoreFocus: false })
    else if (menu.contains(event.target) && event.pointerType !== 'touch' && event.button === 0) event.preventDefault()
  }, { capture: true, signal })
  document.addEventListener('focusin', event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) closeSelectMenu({ restoreFocus: false })
  }, { signal })
  document.addEventListener('scroll', event => {
    if (!menu.contains(event.target)) positionSelectMenu()
  }, { capture: true, signal })
  window.addEventListener('resize', positionSelectMenu, { signal })
  menu.focus({ preventScroll: true })
  highlight(active.index)
}

document.addEventListener('click', event => {
  const trigger = event.target instanceof Element ? event.target.closest('[data-select-trigger]') : null
  if (trigger instanceof HTMLButtonElement && !trigger.disabled) openSelectMenu(trigger)
})
document.addEventListener('keydown', event => {
  const trigger = event.target instanceof Element ? event.target.closest('[data-select-trigger]') : null
  if (!(trigger instanceof HTMLButtonElement) || trigger.disabled) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    openSelectMenu(trigger, { last: event.key === 'ArrowUp' })
  }
})
document.addEventListener('visibilitychange', () => { if (document.hidden) closeSelectMenu({ restoreFocus: false }) })

let activeCanvasMenu = null

function canvasMenuOptions(kind) {
  if (kind === 'more') return [
    { action: 'sync-current', label: '同步当前对话' },
    { action: 'capture-latest', label: '收录当前最新回复' },
    { action: 'export-canvas', label: '导出 Obsidian .canvas', disabled: !state.workspace },
    { action: 'export-backup', label: '导出 JSON 备份' },
    { action: 'import-backup', label: '导入 JSON 备份' },
    { action: 'clipboard-card', label: '从剪贴板新建卡片', disabled: !state.workspace },
    { action: 'new-local-workspace', label: '新建工作区' },
    { action: 'shortcut-help', label: '快捷键帮助', shortcut: '?' },
  ]
  if (kind === 'zoom') return [
    { action: 'zoom-reset', label: '恢复 100%', shortcut: '0' },
    { action: 'fit-canvas', label: '适配当前范围', shortcut: 'Shift + 1', disabled: (state.canvasCards?.length ?? 0) === 0 },
  ]
  return []
}

function canvasMenuScope() {
  return JSON.stringify([state.workspace?.id, state.focusedThreadId])
}

function closeCanvasMenu({ restoreFocus = true } = {}) {
  const active = activeCanvasMenu
  if (active === null) return
  activeCanvasMenu = null
  active.controller.abort()
  active.menu.remove()
  active.trigger.setAttribute('aria-expanded', 'false')
  if (restoreFocus && active.trigger.isConnected && active.trigger.getClientRects().length > 0) {
    active.trigger.focus({ preventScroll: true })
  }
}

function positionCanvasMenu() {
  const active = activeCanvasMenu
  if (active === null) return
  if (!active.trigger.isConnected || active.trigger.disabled || active.trigger.getClientRects().length === 0) {
    closeCanvasMenu({ restoreFocus: false }); return
  }
  const bounds = active.trigger.getBoundingClientRect()
  const viewportWidth = document.documentElement.clientWidth
  if (bounds.bottom <= 0 || bounds.top >= window.innerHeight || bounds.right <= 0 || bounds.left >= viewportWidth) {
    closeCanvasMenu({ restoreFocus: false }); return
  }
  // Reuse the select menu's viewport bounds and upward-opening calculation.
  const width = Math.min(228, Math.max(0, viewportWidth - 16))
  const placement = selectMenuPlacement({ left: bounds.right - width, width, top: bounds.top, bottom: bounds.bottom },
    viewportWidth, window.innerHeight, active.menu.scrollHeight + 2)
  Object.assign(active.menu.style, {
    left: `${placement.left}px`, top: `${placement.top}px`,
    width: `${placement.width}px`, maxHeight: `${placement.height}px`,
  })
}

function syncCanvasMenus() {
  const active = activeCanvasMenu
  if (active === null) return
  if (!active.trigger.isConnected || active.scope !== canvasMenuScope()
    || active.signature !== JSON.stringify(canvasMenuOptions(active.kind))) {
    closeCanvasMenu({ restoreFocus: active.trigger.isConnected }); return
  }
  active.trigger.setAttribute('aria-expanded', 'true')
  positionCanvasMenu()
}

// Both menu items and toolbar buttons use the same camera/layout operations.
function performCanvasAction(action) {
  switch (action) {
    case 'sync-current': case 'capture-latest': case 'export-canvas': case 'export-backup': case 'import-backup': case 'clipboard-card': case 'new-local-workspace':
      void performGeminiAction(action).catch(setError); break
    case 'zoom-in': zoomCanvasAtCenter(.1); break
    case 'zoom-out': zoomCanvasAtCenter(-.1); break
    case 'zoom-reset': zoomCanvasAtCenter(1 - state.zoom); break
    case 'fit-canvas': fitCanvasCards(); break
    case 'focus-active': focusActiveCard({ preferSelection: true }); break
    case 'shortcut-help': openShortcutHelp(); break
    case 'layout': void arrangeCanvasCards().catch(setError); break
    default: return false
  }
  return true
}

function openCanvasMenu(trigger, { last = false } = {}) {
  if (activeCanvasMenu?.trigger === trigger) { closeCanvasMenu(); return }
  closeCanvasMenu({ restoreFocus: false })
  closeSelectMenu({ restoreFocus: false })
  if (!trigger.isConnected || trigger.disabled) return
  const kind = trigger.dataset.canvasMenu
  const options = canvasMenuOptions(kind)
  if (options.length === 0) return
  const menu = document.createElement('div')
  menu.className = 'synapse-select-menu canvas-action-menu'
  menu.id = `synapse-canvas-${kind}-menu`
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', trigger.title)
  menu.innerHTML = options.map((option, index) => `<button type="button" role="menuitem" tabindex="-1" data-canvas-menu-item="${index}" ${option.disabled ? 'disabled' : ''}><span>${escapeHtml(option.label)}</span>${option.shortcut ? `<kbd>${escapeHtml(option.shortcut)}</kbd>` : ''}</button>`).join('')
  const controller = new AbortController()
  const { signal } = controller
  if (typeof menu.showPopover === 'function') menu.setAttribute('popover', 'manual')
  menu.style.visibility = 'hidden'
  document.body.append(menu)
  if (typeof menu.showPopover === 'function') menu.showPopover()
  const items = [...menu.querySelectorAll('[data-canvas-menu-item]')]
  const enabled = items.filter(item => !item.disabled)
  const active = { menu, trigger, kind, controller, scope: canvasMenuScope(), signature: JSON.stringify(options) }
  activeCanvasMenu = active
  trigger.setAttribute('aria-expanded', 'true')
  positionCanvasMenu()
  if (activeCanvasMenu !== active) return
  menu.style.visibility = ''
  const focusItem = index => {
    const item = enabled[(index + enabled.length) % enabled.length]
    for (const entry of items) entry.tabIndex = entry === item ? 0 : -1
    item?.focus({ preventScroll: true })
    item?.scrollIntoView({ block: 'nearest' })
  }
  menu.addEventListener('click', event => {
    const item = event.target instanceof Element ? event.target.closest('[data-canvas-menu-item]') : null
    if (!(item instanceof HTMLButtonElement) || item.disabled) return
    const option = canvasMenuOptions(kind)[Number(item.dataset.canvasMenuItem)]
    const valid = trigger.isConnected && active.scope === canvasMenuScope() && option && !option.disabled
    closeCanvasMenu({ restoreFocus: Boolean(valid) })
    if (valid) {
      try { performCanvasAction(option.action) } catch (error) { setError(error) }
    }
  }, { signal })
  menu.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    const index = enabled.indexOf(document.activeElement)
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(event.key)) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'ArrowDown') focusItem(index + 1)
      if (event.key === 'ArrowUp') focusItem(index - 1)
      if (event.key === 'Home') focusItem(0)
      if (event.key === 'End') focusItem(enabled.length - 1)
      if (event.key === 'Escape') closeCanvasMenu()
    } else if (event.key === 'Tab') closeCanvasMenu()
  }, { signal })
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) closeCanvasMenu({ restoreFocus: false })
  }, { capture: true, signal })
  document.addEventListener('focusin', event => {
    if (!menu.contains(event.target) && !trigger.contains(event.target)) closeCanvasMenu({ restoreFocus: false })
  }, { signal })
  document.addEventListener('scroll', event => {
    if (!menu.contains(event.target)) positionCanvasMenu()
  }, { capture: true, signal })
  window.addEventListener('resize', positionCanvasMenu, { signal })
  focusItem(last ? enabled.length - 1 : 0)
}

document.addEventListener('click', event => {
  const trigger = event.target instanceof Element ? event.target.closest('[data-canvas-menu]') : null
  if (trigger instanceof HTMLButtonElement && !trigger.disabled) openCanvasMenu(trigger)
})
document.addEventListener('keydown', event => {
  const trigger = event.target instanceof Element ? event.target.closest('[data-canvas-menu]') : null
  if (!(trigger instanceof HTMLButtonElement) || trigger.disabled || event.isComposing || event.keyCode === 229) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    openCanvasMenu(trigger, { last: event.key === 'ArrowUp' })
  }
})

function settingsControls() {
  const select = (key, label, options) => styledSelect({
    id: `synapse-pref-${key}`, label, value: String(preferences[key]), attributes: `data-preference="${key}"`,
    options: options.map(([value, label]) => ({ value, label })),
  })
  return `<div class="settings-row"><span><strong>滚轮操作</strong><small>卡片正文保持原生滚动；Ctrl / ⌘ + 滚轮缩放</small></span>${select('wheelBehavior', '滚轮操作', [['pan', '平移画布'], ['zoom', '直接缩放']])}</div>
    <div class="settings-row"><span><strong>画布缩放速度</strong><small>调整滚轮放大、缩小的幅度</small></span>${select('zoomSpeed', '画布缩放速度', [['slow', '慢'], ['standard', '标准'], ['fast', '快']])}</div>
    <div class="settings-row"><span><strong>发送快捷键</strong><small>Enter 换行，或 Shift + Enter 换行</small></span>${select('sendShortcut', '发送快捷键', [['modifier-enter', 'Ctrl / ⌘ + Enter'], ['enter', 'Enter']])}</div>
    <div class="settings-row"><span><strong>Gemini 发送方式</strong></span>${select('autoSend', 'Gemini 发送方式', [['false', '跳转回 Gemini 手动发送'], ['true', '保持在地图内发送并自动同步（默认）']])}</div>
    <div class="settings-row"><span><strong>阅读字号</strong><small>用于右侧会话阅读面板</small></span>${select('readingSize', '阅读字号', [['standard', '标准'], ['large', '大']])}</div>
    <div class="settings-row"><span><strong>主题</strong><small>选择地图的显示外观</small></span>${select('theme', '主题', [['host', '跟随 Gemini'], ['light', '浅色'], ['dark', '深色'], ['green', '浅绿'], ['pink', '浅粉'], ['blue', '浅蓝']])}</div>`
}

function openSettings() {
  if (document.querySelector('.settings-dialog[open]')) return
  closeSelectMenu({ restoreFocus: false })
  cancelCanvasZoom()
  resetCanvasInteraction()
  hideSelectionFollowup()
  // Mount outside #app: host polling can morph the map without replacing
  // focused settings inputs or the dialog's native open state.
  const dialog = document.createElement('dialog')
  dialog.className = 'settings-dialog'
  dialog.setAttribute('aria-labelledby', 'synapse-settings-title')
  dialog.innerHTML = `<header class="settings-head"><h2 id="synapse-settings-title">设置</h2><button type="button" data-settings-action="close" aria-label="关闭设置" title="关闭设置">×</button></header>
    <div class="settings-body"><div data-settings-controls>${settingsControls()}</div>
    <section class="settings-phrases"><h3>快捷追问词</h3><p>最多 ${MAX_QUICK_PHRASES} 个，每个 ${MAX_QUICK_PHRASE_LENGTH} 字。编辑后即时保存。</p><div data-settings-phrases>${quickPhraseEditor({ sending: false }, { settings: true })}</div><p class="settings-error" role="status" aria-live="polite" hidden></p></section>
    <section class="settings-about"><h3>关于 Synapse</h3><p data-plugin-info aria-live="polite">正在读取已加载版本…</p></section></div>
    <footer class="settings-foot"><span>仅保存在本机</span><button type="button" data-settings-action="reset" title="恢复操作偏好、外观和快捷词">恢复默认设置</button></footer>`
  const controller = new AbortController()
  const reportError = message => {
    const status = dialog.querySelector('.settings-error')
    status.textContent = message
    status.hidden = !message
  }
  const refreshPhrases = () => {
    dialog.querySelector('[data-settings-phrases]').innerHTML = quickPhraseEditor({ sending: false }, { settings: true })
    reportError('')
  }
  dialog.addEventListener('close', () => {
    closeSelectMenu({ restoreFocus: false })
    controller.abort()
    dialog.remove()
    if (state.mapVisible) {
      const trigger = [...document.querySelectorAll('[data-action="open-settings"]')].find(button => button.getClientRects().length > 0)
      trigger?.focus({ preventScroll: true })
    }
  }, { once: true })
  dialog.addEventListener('change', event => {
    const input = event.target
    if (input instanceof HTMLSelectElement && input.dataset.preference) {
      const key = input.dataset.preference
      setPreference(key, key === 'autoSend' ? input.value === 'true' : input.value)
    } else if (input instanceof HTMLInputElement && input.dataset.quickPhraseIndex !== undefined) {
      const index = Number(input.dataset.quickPhraseIndex)
      if (input.value.trim() === '') {
        input.value = state.quickPhrases[index] ?? ''
        reportError('快捷词不能为空，请使用删除按钮移除')
        return
      }
      const updated = updateQuickPhrase(index, input.value, reportError)
      // Keep surviving controls mounted: a blur caused by clicking Add/Delete
      // must not replace the pending click target before its click arrives.
      input.value = state.quickPhrases[index] ?? ''
      input.closest('.draft-quick-phrase-editor-row').querySelector('button').setAttribute('aria-label', `删除 ${input.value}`)
      if (updated) reportError('')
    }
  })
  const addPhrase = () => {
    const input = dialog.querySelector('.draft-quick-phrase-add input')
    if (addQuickPhrase(input.value, reportError)) {
      refreshPhrases()
      render()
      dialog.querySelector('.draft-quick-phrase-add input').focus()
    }
  }
  dialog.addEventListener('keydown', event => {
    // Do not let Escape also close the inspector underneath the native modal.
    if (event.key === 'Escape') event.stopPropagation()
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && event.target instanceof HTMLInputElement) {
      event.preventDefault()
      if (event.target.closest('.draft-quick-phrase-add')) addPhrase()
      else event.target.blur()
    }
  })
  dialog.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('button') : null
    if (!button) return
    if (button.dataset.settingsAction === 'close') dialog.close()
    if (button.dataset.settingsAction === 'reset') {
      closeSelectMenu({ restoreFocus: false })
      restoreDefaultPreferences()
      dialog.querySelector('[data-settings-controls]').innerHTML = settingsControls()
      refreshPhrases()
      render()
    }
    if (button.dataset.action === 'add-quick-phrase') addPhrase()
    if (button.dataset.action === 'remove-quick-phrase') {
      const index = Number(button.dataset.quickPhraseIndex)
      if (!Number.isInteger(index) || index < 0 || index >= state.quickPhrases.length) return
      state.quickPhrases.splice(index, 1)
      persistQuickPhrases()
      refreshPhrases()
      render()
      dialog.querySelector('.draft-quick-phrase-add input').focus()
    }
  })
  document.body.append(dialog)
  dialog.showModal()
  dialog.querySelector('[data-settings-action="close"]').focus({ preventScroll: true })
  const info = dialog.querySelector('[data-plugin-info]')
  void api('/synapse/api/info', { signal: controller.signal }).then(data => {
    if (!info.isConnected) return
    info.textContent = typeof data.version === 'string'
      ? `已加载版本 ${data.version} · 构建 ${typeof data.build === 'string' ? data.build : '未标记'}`
      : '已加载版本暂不可用'
  }).catch(error => {
    if (error.name !== 'AbortError' && info.isConnected) info.textContent = '无法读取扩展版本'
  })
}


function draftPlacement(cards) {
  const draft = state.draft
  if (draft === null || draft.kind === 'new') return null
  const parent = draft.anchorId === undefined
    ? cards.filter(card => card.dshThreadId === draft.parentId).at(-1)
    : cards.find(card => card.id === draft.anchorId)
  if (parent === undefined) return null
  return { parent, position: firstAvailableCardPosition({ x: parent.position.x + CARD_COLUMN_STEP, y: parent.position.y }, cards.map(card => card.position)) }
}

function draftCard(cards) {
  const draft = state.draft
  if (draft?.kind === 'new') return `<article class="thread-card draft-card first-session-card" data-card-id="draft" style="left:86px;top:82px;--thread-color:#3478f6">
    <div class="thread-card-head"><span class="topic-dot"></span><strong>新会话</strong></div>
    <form class="draft-branch-form" data-draft><textarea maxlength="4000" placeholder="输入第一条消息" ${draft.sending ? 'disabled' : ''}>${escapeHtml(draft.text)}</textarea>${draftActions(draft)}</form>
  </article>`
  const placement = draftPlacement(cards)
  if (draft === null || placement === null) return ''
  const continuing = draft.kind === 'continue'
  return `<article class="thread-card draft-card" data-card-id="draft" style="left:${placement.position.x}px;top:${placement.position.y}px;--thread-color:#3478f6">
    <div class="thread-card-head"><span class="topic-dot"></span><strong>${continuing ? '新的追问' : '新的分支'}</strong></div>
    <form class="draft-branch-form" data-draft>${draftQuickPhrases(draft)}${quotePill(draft.quote, { removable: true, disabled: draft.sending })}<textarea data-morph-key="draft-question" maxlength="4000" placeholder="${draft.quote ? '针对引用内容输入你的问题…' : continuing ? '输入追问' : '输入这个分支的新问题'}" ${draft.sending ? 'disabled' : ''}>${escapeHtml(draft.text)}</textarea>${draftActions(draft)}</form>
  </article>`
}

function selectionFollowupButton() {
  return `<button class="selection-followup" type="button" data-action="follow-selection" hidden aria-label="基于所选内容创建追问" title="基于所选内容追问"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3.5h10v6.25H7.2L4 12.5V9.75H3Z"/><path d="M8 4.9v3.4M6.3 6.6h3.4"/></svg><span>追问</span></button>`
}

let canvasGraphRevision = 0
let canvasGraphCache = null
let regionTimer = 0
let regionWorkTimer = 0
let regionGeneration = 0
let regionView = null
const regionElements = new Map()
const regionDirtyCards = new Set()
let inspectorBodyTimer = 0

function invalidateCanvasGraph() { canvasGraphRevision++ }
function cancelRegionWork() {
  window.clearTimeout(regionTimer)
  window.clearTimeout(regionWorkTimer)
  window.clearTimeout(inspectorBodyTimer)
  regionTimer = regionWorkTimer = inspectorBodyTimer = 0
  regionGeneration++
  regionDirtyCards.clear()
}

function ensureCanvasGraph(threads) {
  if (canvasGraphCache?.workspace === state.workspace && canvasGraphCache.revision === canvasGraphRevision
    && canvasGraphCache.focusedThreadId === state.focusedThreadId) return
  // Lay out the complete workspace before filtering, so focusing never moves
  // automatically positioned cards or changes the saved drag coordinates.
  const allCards = conversationCards(threads)
  const scopedCards = scopedConversationCards(allCards, threads)
  const graph = conversationGraphView(scopedCards)
  const index = new SynapseCache.RegionIndex()
  const children = new Map()
  const byMessage = new Map()
  const latestByThread = new Map()
  for (const card of allCards) {
    latestByThread.set(card.dshThreadId, card)
    for (const message of card.turnMessages ?? []) {
      if (Number.isInteger(message.sourceSeq)) byMessage.set(`${card.dshThreadId}:${message.sourceSeq}`, card.id)
    }
  }
  for (const card of graph.cards) {
    index.set(card)
    if (card.parentId !== null) {
      if (!children.has(card.parentId)) children.set(card.parentId, [])
      children.get(card.parentId).push(card.id)
    }
  }
  canvasGraphCache = { workspace: state.workspace, revision: canvasGraphRevision, focusedThreadId: state.focusedThreadId, graph, meshEdges: graph.cards.flatMap(card => (card.meshParents ?? []).map(parent => [parent, card.id])), index, children, byMessage,
    allById: new Map(allCards.map(card => [card.id, card])), scopeCardIds: new Set(scopedCards.map(card => card.id)), latestByThread,
    threadById: new Map(threads.map(thread => [thread.id, thread])) }
  state.canvasCards = graph.cards
  state.canvasCardsById = new Map(graph.cards.map(card => [card.id, card]))
  state.canvasGraph = graph
}

function canvasWorldBounds(margin = 0) {
  const viewport = document.querySelector('.canvas-viewport')
  if (!(viewport instanceof HTMLElement)) return null
  const width = viewport.clientWidth
  const height = viewport.clientHeight
  if (width === 0 || height === 0) return null
  return { left: -state.canvasCamera.x / state.zoom - margin,
    right: (width - state.canvasCamera.x) / state.zoom + margin,
    top: -state.canvasCamera.y / state.zoom - margin,
    bottom: (height - state.canvasCamera.y) / state.zoom + margin }
}

function cardIntersects(card, bounds) {
  return card.position.x + CARD_WIDTH >= bounds.left && card.position.x <= bounds.right
    && card.position.y + CARD_HEIGHT >= bounds.top && card.position.y <= bounds.bottom
}

// Throttle region planning independently of the camera's animation frame.
// Each pending plan reads the latest camera, so rapid panning drops old work.
function syncCanvasViewport({ immediate = false } = {}) {
  if (!state.mapVisible || document.hidden || !canvasGraphCache) return
  if (immediate) {
    window.clearTimeout(regionTimer)
    regionTimer = 0
    planCanvasRegion()
  } else if (regionTimer === 0) {
    regionTimer = window.setTimeout(() => { regionTimer = 0; planCanvasRegion() }, REGION_TICK_MS)
  }
}

function planCanvasRegion() {
  if (!state.mapVisible || document.hidden || state.dragging) return
  const bounds = canvasWorldBounds()
  const layer = document.querySelector('.cards-layer')
  if (!bounds || !(layer instanceof HTMLElement) || !canvasGraphCache) return
  const planKey = [canvasGraphCache.revision, state.zoom < OVERVIEW_ZOOM, state.selectedCardId, state.activeId,
    state.inspector?.threadId, state.canvasGesture, state.draft?.kind, state.draft?.anchorId,
    ...['left', 'right', 'top', 'bottom'].map(side => Math.floor(bounds[side] / 128))].join('|')
  if (regionView?.planKey === planKey && regionDirtyCards.size === 0) {
    hydrateBodies()
    updateRegionStatus()
    return
  }
  window.clearTimeout(regionWorkTimer)
  regionWorkTimer = 0
  const generation = ++regionGeneration
  const expanded = { left: bounds.left - REGION_MARGIN, right: bounds.right + REGION_MARGIN,
    top: bounds.top - REGION_MARGIN, bottom: bounds.bottom + REGION_MARGIN }
  const nearby = canvasGraphCache.index.query(expanded)
  const cx = (bounds.left + bounds.right) / 2
  const cy = (bounds.top + bounds.bottom) / 2
  const distance = card => (card.position.x + CARD_WIDTH / 2 - cx) ** 2 + (card.position.y + CARD_HEIGHT / 2 - cy) ** 2
  nearby.sort((a, b) => Number(cardIntersects(b, bounds)) - Number(cardIntersects(a, bounds)) || distance(a) - distance(b))
  const overview = state.zoom < OVERVIEW_ZOOM
  const limit = overview ? MAP_OVERVIEW_CARDS : MAP_DETAIL_CARDS
  const wanted = nearby.slice(0, limit)
  const ids = new Set(wanted.map(card => card.id))
  regionView = { planKey, overview, cards: wanted, ids, bounds, total: nearby.length, queue: [], prefetch: [] }
  for (const [id, element] of regionElements) {
    if (!element.isConnected || !ids.has(id)) {
      element.remove()
      regionElements.delete(id)
      state.mountedCardIds.delete(id)
      regionDirtyCards.delete(id)
    }
  }
  // Reuse live DOM after shell renders and discard references from old views.
  for (const element of layer.querySelectorAll('.thread-card[data-thread]')) {
    const id = element.dataset.cardId
    if (!ids.has(id)) { element.remove(); state.mountedCardIds.delete(id); continue }
    regionElements.set(id, element)
    state.mountedCardIds.add(id)
  }
  for (const card of wanted) {
    const element = regionElements.get(card.id)
    const stamp = `${canvasGraphCache.revision}:${overview}:${card.id === state.selectedCardId}`
    if (!element || element.dataset.regionStamp !== stamp || regionDirtyCards.has(card.id)) regionView.queue.push(card.id)
  }
  if (!overview && !state.canvasGesture) {
    const prefetchBounds = { left: bounds.left - REGION_PREFETCH_MARGIN, right: bounds.right + REGION_PREFETCH_MARGIN,
      top: bounds.top - REGION_PREFETCH_MARGIN, bottom: bounds.bottom + REGION_PREFETCH_MARGIN }
    regionView.prefetch = canvasGraphCache.index.query(prefetchBounds).filter(card => !ids.has(card.id))
      .sort((a, b) => distance(a) - distance(b)).slice(0, 12)
  }
  refreshRegionConnectors()
  hydrateBodies()
  updateRegionStatus()
  regionWorkTimer = window.setTimeout(() => mountRegionBatch(generation), 0)
}

function patchElementHtml(element, html) {
  const template = document.createElement('template')
  template.innerHTML = html
  const next = template.content.firstElementChild
  morphFrozenRoot = morphFrozenRootOfDocument()
  try { return morphNode(element, next) } finally { morphFrozenRoot = null }
}

function mountRegionBatch(generation) {
  if (generation !== regionGeneration || !regionView || !state.mapVisible || document.hidden) return
  regionWorkTimer = 0
  const layer = document.querySelector('.cards-layer')
  if (!(layer instanceof HTMLElement)) return
  const started = performance.now()
  let count = 0
  while (regionView.queue.length > 0 && count < (regionView.overview ? 20 : 6)) {
    if (count > 0 && performance.now() - started >= 6) break
    const id = regionView.queue.shift()
    const card = state.canvasCardsById.get(id)
    if (!card) continue
    const html = conversationCard(card, state.canvasGraph, regionView.overview)
    let element = regionElements.get(id)
    if (element?.isConnected) {
      const scroll = element.querySelector('.thread-answer')?.scrollTop ?? 0
      element = patchElementHtml(element, html)
      const answer = element.querySelector('.thread-answer')
      if (answer) answer.scrollTop = scroll
    } else {
      const template = document.createElement('template')
      template.innerHTML = html
      element = template.content.firstElementChild
      layer.appendChild(element)
    }
    element.dataset.regionStamp = `${canvasGraphCache.revision}:${regionView.overview}:${card.id === state.selectedCardId}`
    regionElements.set(id, element)
    state.mountedCardIds.add(id)
    regionDirtyCards.delete(id)
    count++
  }
  updateRegionStatus()
  if (regionView.queue.length > 0) regionWorkTimer = window.setTimeout(() => mountRegionBatch(generation), 16)
}

function connectorMarkup(source, target, edgeType, className, edge = null) {
  const from = escapeHtml(source.id)
  const to = escapeHtml(target.id)
  const key = edge?.id ?? source.id + '>' + target.id
  const path = connectorPath(source.position, target.position)
  const attrs = `data-from="${from}" data-to="${to}" data-edge-type="${edgeType}" d="${path}"`
  const visualId = edge ? 'custom-path-' + escapeHtml(edge.id) : ''
  const line = `<path data-morph-key="${escapeHtml(edgeType + ':' + key)}" class="${className}" ${attrs} ${edge ? 'id="' + visualId + '"' : ''} marker-end="url(#connector-arrow)"></path>`
  const hit = `<path class="edge-hit" ${attrs} stroke-width="14" role="button" tabindex="0" aria-label="选择连线" data-edge-id="${escapeHtml(edge?.id ?? '')}" data-morph-key="${escapeHtml('hit:' + edgeType + ':' + key)}"></path>`
  const label = edge?.label ? `<text class="edge-label" text-anchor="middle"><textPath href="#${visualId}" startOffset="50%">${escapeHtml(edge.label)}</textPath></text>` : ''
  return `<g class="graph-edge">${line}${hit}${label}</g>`
}

function refreshRegionConnectors() {
  const svg = document.querySelector('.connectors')
  if (!svg || !regionView) return
  const placement = draftPlacement(state.canvasCards)
  const linksKey = [canvasGraphCache.revision, ...regionView.ids,
    placement?.parent.position.x, placement?.parent.position.y, placement?.position.x, placement?.position.y].join('|')
  if (svg.dataset.regionLinksKey === linksKey) return
  svg.dataset.regionLinksKey = linksKey
  const edges = new Set()
  const links = []
  const add = id => {
    if (edges.has(id) || links.length >= 640) return
    edges.add(id)
    const card = state.canvasCardsById.get(id)
    const parent = state.canvasCardsById.get(card?.parentId)
    if (!card || !parent) return
    const edgeType = card.dshThreadId === parent.dshThreadId ? 'sequence' : 'branch'
    links.push(connectorMarkup(parent, card, edgeType, edgeType + '-connector'))
  }
  for (const card of regionView.cards) {
    add(card.id)
    for (const child of canvasGraphCache.children.get(card.id) ?? []) {
      if (regionView.ids.has(child)) add(child)
      if (links.length >= 640) break
    }
  }
  for (const [from, to] of canvasGraphCache.meshEdges) {
    if (!regionView.ids.has(from) && !regionView.ids.has(to)) continue
    const source = state.canvasCardsById.get(from)
    const target = state.canvasCardsById.get(to)
    if (!source || !target) continue
    links.push(connectorMarkup(source, target, 'mesh', 'mesh-connector'))
  }
  if (placement) links.push(`<path class="draft-connector" data-from="${escapeHtml(placement.parent.id)}" data-to="draft" d="${connectorPath(placement.parent.position, placement.position)}"></path>`)
  for (const edge of state.workspace?.customEdges ?? []) {
    const from = edge.fromThreadId + ':turn:' + edge.fromSeq
    const to = edge.toThreadId + ':turn:' + edge.toSeq
    if (!regionView.ids.has(from) && !regionView.ids.has(to)) continue
    const source = state.canvasCardsById.get(from)
    const target = state.canvasCardsById.get(to)
    if (source && target) links.push(connectorMarkup(source, target, 'custom', 'custom-connector', edge))
  }
  // SVG parsing needs the SVG namespace, which a bare HTML template lacks.
  const template = document.createElement('template')
  template.innerHTML = `<svg><defs><marker id="connector-arrow" markerWidth="7" markerHeight="7" refX="7" refY="3.5" orient="auto" markerUnits="userSpaceOnUse"><polygon points="0,0 7,3.5 0,7" fill="context-stroke"></polygon></marker></defs>${links.join('')}<path class="connect-preview" hidden></path></svg>`
  morphChildren(svg, template.content.firstElementChild)
  cacheCardConnectors()
  syncConnectionOverlay()
}

function updateRegionStatus() {
  const status = document.querySelector('.region-status')
  if (!status || !regionView) return
  let pending = 0
  let unavailable = 0
  for (const entry of bodyLoader.wanted.values()) {
    if (entry.priority === 2 || bodyCache.get(entry.threadId, entry.seq, entry.revision) !== undefined) continue
    if (bodyLoader.unavailable(entry.threadId, entry.seq, entry.revision)) unavailable++
    else pending++
  }
  const mounting = regionView.queue.length
  const limited = regionView.total > regionView.cards.length
  const loading = mounting > 0 || pending > 0
  status.hidden = !loading && !unavailable && !limited && !regionView.overview
  status.classList.toggle('is-loading', loading)
  status.querySelector('span').textContent = loading ? `正在加载此区域 · ${mounting ? `${mounting} 张卡片` : `${pending} 条正文`}`
    : unavailable ? '部分正文暂未加载，当前显示预览'
      : limited ? `当前区域显示 ${regionView.cards.length} 张卡片，请放大查看`
        : '概览模式 · 点击卡片查看完整回答'
  status.querySelector('button').hidden = unavailable === 0
}

function syncCanvasDraft() {
  const layer = document.querySelector('.cards-layer')
  if (!layer) return
  const previous = layer.querySelector('.draft-card')
  const html = draftCard(state.canvasCards ?? [])
  if (!html) { previous?.remove(); return }
  if (previous) patchElementHtml(previous, html)
  else {
    const template = document.createElement('template')
    template.innerHTML = html
    layer.appendChild(template.content)
  }
}

function canvasScopeControls(threads) {
  const focused = state.focusedThreadId !== null
  const canFocus = threads.some(thread => thread.id === state.activeId)
  return `<div class="canvas-control-group canvas-scope-controls" role="group" aria-label="地图显示范围"><button type="button" data-action="show-workspace" aria-pressed="${!focused}" ${state.draft !== null ? 'disabled' : ''}>全工作区</button><button type="button" data-action="focus-thread" aria-pressed="${focused}" title="只显示选中会话及其派生分支" ${!canFocus || state.draft !== null ? 'disabled' : ''}>聚焦会话</button></div>`
}

function canvasBottomControls() {
  return `<div class="canvas-bottom-controls" data-morph-key="canvas-bottom-controls">
    <div class="canvas-controls canvas-control-group canvas-tool-controls" role="group" aria-label="画布工具">
      <button type="button" data-action="canvas-tool" data-canvas-tool="select" aria-pressed="${canvasTool === 'select'}" aria-label="选择与阅读" title="选择与阅读（V）"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="m3 2 10 6-4.5 1L7 13Z"/></svg></button>
      <button type="button" data-action="canvas-tool" data-canvas-tool="connect" aria-pressed="${canvasTool === 'connect'}">连线</button>
    </div>
    <div class="canvas-controls canvas-control-group canvas-view-controls" role="group" aria-label="定位与缩放">
      <button type="button" data-action="focus-active" title="居中选中卡片或当前会话（F）" aria-label="定位选中卡片或当前会话"><svg aria-hidden="true" viewBox="0 0 16 16"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v2.6M8 11.9v2.6M1.5 8h2.6M11.9 8h2.6"/></svg></button>
      <span class="canvas-control-divider" aria-hidden="true"></span>
      <button type="button" data-action="zoom-out" aria-label="缩小" title="缩小（−）"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3.5 8h9"/></svg></button>
      <button type="button" data-morph-key="canvas-zoom-menu" data-canvas-menu="zoom" class="canvas-zoom-label" title="缩放与适配" aria-label="缩放 ${Math.round(state.zoom * 100)}%，打开缩放与适配菜单" aria-haspopup="menu" aria-controls="synapse-canvas-zoom-menu" aria-expanded="${activeCanvasMenu?.kind === 'zoom'}"><span data-canvas-zoom-value>${Math.round(state.zoom * 100)}%</span><svg class="canvas-menu-chevron" aria-hidden="true" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg></button>
      <button type="button" data-action="zoom-in" aria-label="放大" title="放大（+）"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg></button>
    </div>
  </div>`
}

function sidebarToggleButton() {
  const collapsed = mobileSidebar.matches ? !state.sidebarDrawerOpen : state.sidebarCollapsed
  const label = collapsed ? '展开侧栏' : '收起侧栏'
  const chevron = collapsed ? 'M9 6l2 2-2 2' : 'M11 6l-2 2 2 2'
  return `<button type="button" class="sidebar-toggle" data-morph-key="sidebar-toggle" data-action="toggle-sidebar" aria-controls="map-sidebar" aria-expanded="${!collapsed}" aria-label="${label}" title="${label}"><svg aria-hidden="true" viewBox="0 0 16 16"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M6 3.5v9${chevron}"/></svg></button>`
}

function canvasLeftControls(threads) {
  const focusedThread = threads.find(thread => thread.id === state.focusedThreadId)
  if (focusedThread === undefined) return ''
  return `<div class="canvas-left-controls"><div class="canvas-focus-label" title="${escapeHtml(threadListTitle(focusedThread))}"><strong>聚焦：${escapeHtml(threadListTitle(focusedThread))}</strong><span>含派生分支</span></div></div>`
}

function renderCanvas(threads) {
  if (threads.length === 0 && state.draft?.kind !== 'new') {
    clearViewCaches()
    state.inspector = null
    return '<section class="empty-canvas"><div class="canvas-controls canvas-top-controls">' + quickSyncButton() + moreActionsButton() + '</div><strong>这个工作区还没有对话。</strong><p>同步 Gemini 对话，或在地图中新建会话。</p><p data-sync-status role="status"></p><div><button class="primary" type="button" data-action="create-session">新建会话</button></div></section>'
  }
  ensureCanvasGraph(threads)
  const cards = state.canvasCards
  const thread = inspectedThread()
  if (state.inspector && (!thread || !canvasGraphCache.scopeCardIds.has(state.inspector.cardId))) {
    state.inspector = null
  }
  if (!state.canvasViewInitialized) {
    state.canvasCamera = initialCanvasCamera(cards)
    state.canvasViewInitialized = true
    // The viewport is not laid out yet while renderCanvas builds its HTML;
    // center the focused card once the DOM is mounted (render tail).
    state.canvasNeedsCenter = true
  }
  const inspector = state.inspector ? renderCardInspector(thread) : ''
  const focusedThread = threads.find(thread => thread.id === state.focusedThreadId)
  const focusEmpty = focusedThread !== undefined && cards.length === 0 ? '<div class="canvas-focus-empty">该会话及其分支还没有可显示的对话。</div>' : ''
  const canvasTopControls = `<div class="canvas-controls canvas-top-controls" data-morph-key="canvas-top-controls">${canvasScopeControls(threads)}
    ${quickSyncButton()}<button class="canvas-arrange-button" type="button" data-action="layout" ${cards.length ? '' : 'disabled'}>重排卡片</button>${moreActionsButton()}</div>`
  return `<section class="canvas-view" data-morph-key="canvas"${state.readerWidth === null ? '' : ` style="--reader-preferred-width:${state.readerWidth}px"`}>${canvasTopControls}<div class="canvas-viewport" tabindex="0" role="region" aria-label="会话地图，按问号查看快捷键"><div class="canvas-content" style="transform:translate(${state.canvasCamera.x}px, ${state.canvasCamera.y}px) scale(${state.zoom})"><svg class="connectors" data-morph-key="links:${escapeHtml(state.workspace?.id ?? '')}" data-region-layer></svg><div class="cards-layer" data-morph-key="cards:${escapeHtml(state.workspace?.id ?? '')}" data-region-layer></div></div></div>${focusEmpty}<div class="region-status" role="status" hidden><i aria-hidden="true"></i><span></span><button type="button" data-action="retry-bodies" hidden>重试</button></div>${canvasBottomControls()}${meshSelectionBar()}<div class="connection-overlay" data-morph-key="connection-overlay" data-region-layer></div>${inspector}</section>`
}

function isProcessMessage(message) {
  if (message.kind === 'tool' || message.kind === 'tool-result') return true
  return message.kind === 'assistant' && /(?:^|\n)\s*(?:bash|pwsh|powershell|web_search|web_fetch|browser|read_file|write_file)\s*\n\s*\{/.test(message.text)
}

function processSummary(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140) || '工具调用记录'
}

function bodyNotice(thread, message) {
  if (bodyLoader.unavailable(thread.id, message.sourceSeq, bodyRevision(message))) return '<p class="body-notice">当前显示预览。<button type="button" data-action="retry-bodies">重新加载正文</button></p>'
  if (message.previewOnly && !message.hydrated) return '<p class="body-notice">正在加载正文，当前显示预览。</p>'
  if ((message.hydrated && message.truncated) || message.processTruncated || message.process?.length > 12) return '<p class="body-notice">内容较长，已显示部分正文或工具记录。请在 Gemini 中查看完整内容。</p>'
  return ''
}

function quoteExcerpt(text, limit = 52) {
  const excerpt = text.replace(/\s+/g, ' ').trim()
  return excerpt.length > limit ? excerpt.slice(0, limit) + '…' : excerpt
}

function cardQuestion(message) {
  const parsed = parseQuotedPrompt(message.text)
  const question = (parsed?.text ?? message.text).trim()
  const quote = message.quote ?? parsed?.quote
  return question || (quote ? quoteExcerpt(quote, 96) : '')
}

function inlineQuote(text, editable = false, replyToSeq) {
  const attributes = editable ? ` contenteditable="false" data-quote="${escapeHtml(text)}" data-reply-seq="${replyToSeq}"` : ''
  return `<span class="${editable ? 'inline-quote-token' : 'inline-quote-chip'}"${attributes} title="${escapeHtml(text)}"><span class="inline-quote-mark" aria-hidden="true">“</span><span class="inline-quote-text">${escapeHtml(quoteExcerpt(text))}</span></span>`
}

function userMessageBody(message) {
  const parsed = parseQuotedPrompt(message.text)
  const segments = message.segments
  if (segments?.some(segment => segment.type === 'quote')) {
    return '<p class="inline-quoted-message">' + segments.map(segment => segment.type === 'quote'
      ? inlineQuote(segment.text) : escapeHtml(segment.text)).join('') + '</p>'
  }
  const quotes = message.quotes ?? (message.quote ? [message.quote] : parsed?.quotes)
  const text = parsed?.text ?? message.text
  if (!quotes?.length) return renderMarkdown(text)
  return '<p class="inline-quoted-message">' + quotes.map(quote => inlineQuote(quote)).join(' ') + (text ? ' ' + escapeHtml(text) : '') + '</p>'
}

function threadMessage(thread, projectedMessage) {
  const message = hydratedMessage(thread, projectedMessage)
  // Preserve selection across hydration, but replace the body when its stored reply changes.
  const bodyVersion = JSON.stringify([bodyRevision(projectedMessage), Boolean(projectedMessage.pending), projectedMessage.quote, projectedMessage.quotes, projectedMessage.segments])
  const isUser = message.kind === 'user'
  const label = isUser ? '你' : message.kind === 'assistant' ? 'Gemini' : message.kind === 'error' ? '错误' : '记录'
  const messageId = `${thread.id}:${message.sourceSeq ?? `${message.kind}:${message.at}`}`
  const collapsible = isProcessMessage(message)
  const expanded = state.expandedMessageIds.has(messageId)
  const fold = collapsible ? `<button class="message-fold" data-action="toggle-message" data-message="${escapeHtml(messageId)}" aria-label="${expanded ? '收起过程记录' : '展开过程记录'}" title="${expanded ? '收起' : '展开'}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg></button>` : ''
  const process = Array.isArray(message.process) && message.process.length > 0 ? message.process : null
  const body = message.pending && message.text === '' ? '<p class="message-streaming"><span class="streaming-dot"></span>正在回复</p>'
    : `${collapsible && !expanded ? `<p class="message-summary">${escapeHtml(processSummary(message.text))}</p>` : isUser ? userMessageBody(message) : renderMarkdown(message.text, !message.pending)}${message.pending ? '<p class="message-streaming"><span class="streaming-dot"></span>正在回复</p>' : ''}${process === null ? '' : processRecords(process, messageId)}${bodyNotice(thread, message)}`
  const avatar = isUser ? '' : '<span class="message-avatar" aria-hidden="true"></span>'
  return `<article class="message message-${message.kind}${message.pending ? ' message-pending' : ''}${collapsible ? ' message-collapsible' : ''}${expanded ? ' expanded' : ''}" data-morph-key="message:${escapeHtml(messageId)}" data-message-seq="${Number.isInteger(message.sourceSeq) ? message.sourceSeq : ''}"><header>${avatar}<span class="message-role">${label}</span><time>${formatTime(message.at)}</time>${fold}</header><div class="message-body" data-morph-key="body:${escapeHtml(bodyVersion)}">${body}</div></article>`
}

/**
 * Stored process entries carry a `status` (`pending` / `done` / `failed`);
 * records folded in from a v3-era message still carry `error` / `result`. Read
 * both shapes, otherwise a finished tool renders as a failure only because the
 * newer shape has no `error` key at all (`undefined !== null`).
 */
function processState(entry) {
  if (entry.status === 'failed') return 'failed'
  if (entry.status === 'pending') return 'pending'
  if (entry.status === 'done') return 'done'
  if (typeof entry.error === 'string') return entry.error === '' ? (entry.result === null || entry.result === undefined ? 'pending' : 'done') : 'failed'
  if (entry.error !== null && entry.error !== undefined) return 'failed'
  return entry.result === null || entry.result === undefined ? 'pending' : 'done'
}

function processRecords(process, messageId) {
  const key = `${messageId}:process`
  const expanded = state.expandedMessageIds.has(key)
  const entries = expanded ? process.slice(0, 12).map((entry, index) => {
    const entryKey = `${key}:${index}`
    const entryExpanded = state.expandedMessageIds.has(entryKey)
    const state_ = processState(entry)
    const status = state_ === 'failed' ? '失败' : state_ === 'pending' ? '等待结果' : '完成'
    const statusClass = state_ === 'failed' ? ' process-status-error' : state_ === 'pending' ? ' process-status-pending' : ' process-status-done'
    const argumentsHtml = entryExpanded && typeof entry.arguments === 'string' && entry.arguments !== '' ? `<pre class="process-args">${escapeHtml(entry.arguments.slice(0, 8192))}</pre>` : ''
    const outcomeHtml = !entryExpanded ? '' : state_ === 'failed' && typeof entry.error === 'string' && entry.error !== ''
      ? `<pre class="process-error">${escapeHtml(entry.error.slice(0, 8192))}</pre>`
      : typeof entry.result === 'string' && entry.result !== '' ? `<pre class="process-result">${escapeHtml(entry.result.slice(0, 8192))}</pre>` : ''
    const truncated = entry.truncated || ['arguments', 'result', 'error'].some(field => typeof entry[field] === 'string' && entry[field].length > 8192)
    return `<div class="process-entry${entryExpanded ? ' expanded' : ''}"><button class="process-entry-fold" data-action="toggle-message" data-message="${escapeHtml(entryKey)}"><span class="process-entry-name">${escapeHtml(entry.name)}</span><span class="process-status${statusClass}">${status}</span></button>${entryExpanded ? `<div class="process-entry-body">${argumentsHtml}${outcomeHtml}${truncated ? '<p class="body-notice">工具内容已截断，请在 Gemini 中查看完整记录。</p>' : ''}</div>` : ''}</div>`
  }).join('') : ''
  return `<section class="process-records${expanded ? ' expanded' : ''}"><button class="process-records-fold" data-action="toggle-message" data-message="${escapeHtml(key)}"><span>${expanded ? '收起过程记录' : '过程记录'}</span><span class="process-count">${process.length}</span></button>${expanded ? entries : ''}</section>`
}

function inspectedCard() {
  return canvasGraphCache?.allById.get(state.inspector?.cardId)
}

function inspectorMessages(card) {
  if (!card?.questionMessage) return []
  const reply = card.answer ?? card.error ?? card.turnMessages.findLast(message => message.kind === 'assistant')
  return reply ? [card.questionMessage, reply] : [card.questionMessage]
}

function renderCardInspector(thread) {
  const { composer } = state.inspector
  const waiting = composer.sending || state.pendingReplies.has(thread.dshSessionId)
  const card = inspectedCard()
  const messages = inspectorMessages(card)
  const title = threadListTitle(thread)
  return `<aside id="card-inspector" class="card-inspector" aria-label="会话阅读面板" data-morph-key="inspector:${escapeHtml(thread.id)}" data-inspector-thread="${escapeHtml(thread.id)}" data-inspector-card="${escapeHtml(state.inspector.cardId ?? '')}">
    <div class="reader-resize-handle" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整右侧面板宽度" aria-controls="card-inspector" title="拖动调整宽度，双击重置"></div>
    <header class="detail-head">
      <h1 title="${escapeHtml(title)}">${escapeHtml(title)}</h1>
      <button class="card-inspector-close" type="button" data-action="close-card-inspector" aria-label="关闭会话阅读面板" title="关闭">×</button>
    </header>
    <div class="detail-scroll" data-morph-key="detail-scroll">${messages.map(message => threadMessage(thread, message)).join('') || '<div class="note-empty">等待这条会话的第一条消息。</div>'}</div>
    <form class="message-composer" data-compose="${thread.id}"><div class="message-editor" data-morph-key="detail-question" contenteditable="${!waiting}" role="textbox" aria-label="继续当前会话" aria-multiline="true" aria-disabled="${waiting}" aria-placeholder="继续当前会话…" data-empty="true"></div><button class="primary" type="submit" ${waiting ? 'disabled' : ''}>${waiting ? '等待回复' : '发送'}</button></form>
  </aside>`
}

function render() {
  if (!state.mapVisible || document.hidden) return false
  try {
    renderMap()
    state.workspaceFingerprint = state.adoptedFingerprint
    renderFailure = ''
    app.inert = false
    showSyncDiagnostic(lastSyncDiagnostic)
    updateRecovery()
    return true
  } catch (error) {
    state.workspaceFingerprint = null
    app.inert = true
    invalidateCanvasGraph()
    renderFailure = (state.workspace?.threads.length ? '对话已保存，但地图渲染失败。' : '地图渲染失败。') + ' ' + (error.message ?? error)
    updateRecovery()
    return false
  }
}

function renderMap() {
  const previousCardId = app.querySelector('.card-inspector')?.dataset.inspectorCard
  const cardScrollTops = new Map()
  // Preserve each mounted card's own scroll position across canvas updates.
  for (const answer of document.querySelectorAll('.thread-card[data-thread] .thread-answer')) {
    if (answer.scrollHeight <= answer.clientHeight) continue
    const card = answer.closest('.thread-card')
    if (card instanceof HTMLElement && typeof card.dataset.cardId === 'string') cardScrollTops.set(card.dataset.cardId, answer.scrollTop)
  }
  const workspace = state.workspace
  const threads = visibleThreads(workspace?.threads ?? [])
  const view = renderCanvas(threads)
  const choices = workspaceChoices()
  const selectedWorkspaceId = workspace?.id
  morphInto(app, `<main class="synapse-shell ${state.sidebarCollapsed ? 'sidebar-collapsed' : ''} ${state.sidebarDrawerOpen ? 'drawer-open' : ''}">
    ${sidebarToggleButton()}
    <aside class="sidebar" id="map-sidebar">
      <header class="sidebar-head"><div class="brand"><strong>Gemini Synapse</strong></div></header>
      <button class="new-workspace" type="button" data-action="create-session" ${state.draft !== null ? 'disabled' : ''}><svg class="new-session-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v6.5M4.75 8h6.5"/></svg><span>新会话</span></button>
      <div class="workspace-label"><span>工作区</span><span class="workspace-select"><svg class="workspace-folder-icon" aria-hidden="true" viewBox="0 0 16 16"><path d="M2.5 4.75h3l1.2 1.5h6.8v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"/></svg>${styledSelect({ id: 'synapse-workspace-select', label: '选择工作区', value: selectedWorkspaceId, disabled: state.draft !== null, attributes: 'data-action="select-workspace"', options: choices.map(item => ({ value: item.id, label: item.title, title: item.path ?? item.title })) })}</span></div>
      <div class="sidebar-heading"><span>会话</span><button type="button" data-action="show-archives">已归档</button></div>
      <nav class="thread-tree">${threads.map(thread => `<div class="tree-entry" data-morph-key="sidebar:${thread.id}"><button class="tree-row ${thread.id === state.activeId ? 'active' : ''}" data-action="select-thread" data-thread="${thread.id}" style="--thread-color:#374151"><span class="tree-dot"></span><span>${escapeHtml(threadListTitle(thread))}</span>${thread.parentId === null ? '' : '<i>分支</i>'}</button><button type="button" class="tree-archive" data-action="archive-thread" data-thread="${thread.id}" title="归档会话" aria-label="归档：${escapeHtml(threadListTitle(thread))}">归档</button></div>`).join('') || '<p class="tree-empty">暂未同步会话</p>'}</nav>
      <footer class="sidebar-footer">${settingsButton()}</footer>
    </aside>
    <section class="main-stage">${canvasLeftControls(threads)}${view}${selectionFollowupButton()}</section>
  </main>`)
  if (previousCardId !== state.inspector?.cardId) {
    const scroll = app.querySelector('.detail-scroll')
    if (scroll) scroll.scrollTop = 0
  }
  syncSelectControls(app)
  syncCanvasMenus()
  syncReaderResizeHandle()
  if (document.querySelector('.cards-layer')) {
    syncCanvasDraft()
    syncCanvasViewport({ immediate: true })
  } else {
    cancelRegionWork()
    regionView = null
    regionElements.clear()
    state.mountedCardIds.clear()
  }
  syncCanvasInteraction()
  // The initial camera from renderCanvas is inset (viewport not laid out yet);
  // center it on the focused card once the canvas DOM is mounted.
  if (state.canvasNeedsCenter) {
    state.canvasNeedsCenter = false
    queueActiveCardFocus()
  }
  for (const [cardId, scrollTop] of cardScrollTops) {
    const answer = app.querySelector(`.thread-card[data-card-id="${CSS.escape(cardId)}"] .thread-answer`)
    if (answer instanceof HTMLElement) answer.scrollTop = scrollTop
  }
}

/**
 * Ask the Host for the bodies of the messages currently on screen. The
 * workspace payload carries previews only, so each newly mounted card and each
 * opened detail view hydrates from the Gemini session log.
 */
function hydrateBodies() {
  if (!state.mapVisible || document.hidden || state.workspaceLoadBusy) {
    bodyLoader.pause(); return
  }
  const wanted = []
  const add = (threadId, message, priority = 1) => {
    if (threadId === undefined || message === null || message === undefined) return
    if (!Number.isInteger(message.sourceSeq)) return
    wanted.push({ threadId, seq: message.sourceSeq, revision: bodyRevision(message), priority })
  }
  const addCard = (card, priority = 1) => {
    if (card === undefined) return
    add(card.dshThreadId, card.questionMessage, priority)
    add(card.dshThreadId, card.answer, priority)
    add(card.dshThreadId, card.error, priority)
  }
  const card = inspectedCard()
  for (const message of inspectorMessages(card)) add(card.dshThreadId, message, 0)
  if (regionView && !regionView.overview) {
    for (const card of regionView.cards) addCard(card)
    for (const card of regionView.prefetch) addCard(card, 2)
  }
  const viewKey = JSON.stringify([state.focusedThreadId, card?.id])
  bodyLoader.sync(wanted, viewKey)
}

function refreshLoadedBodies(entries = []) {
  const inspectorId = inspectedCard()?.id
  let inspectorChanged = false
  for (const entry of entries) {
    const id = canvasGraphCache?.byMessage.get(`${entry.threadId}:${entry.seq}`)
    if (id && regionElements.has(id)) regionDirtyCards.add(id)
    if (id && id === inspectorId) inspectorChanged = true
  }
  if (inspectorChanged && inspectorBodyTimer === 0) {
    inspectorBodyTimer = window.setTimeout(() => { inspectorBodyTimer = 0; refreshCardInspector() }, 100)
  }
  if (regionDirtyCards.size > 0) syncCanvasViewport()
  updateRegionStatus()
}

function refreshCardInspector() {
  if (!state.mapVisible || document.hidden || state.inspector === null) return
  const inspector = document.querySelector('.card-inspector')
  const thread = inspectedThread()
  if (thread && inspector instanceof HTMLElement) {
    patchElementHtml(inspector, renderCardInspector(thread))
    syncReaderResizeHandle()
  }
}

// Match the viewport cap and map space reserved by the canvas CSS.
function readerWidthLimit(canvas) {
  return Math.floor(Math.min(READER_MAX_WIDTH, window.innerWidth * .78, canvas.clientWidth - 240))
}

function syncReaderResizeHandle(handle = app.querySelector('.reader-resize-handle')) {
  if (!handle || handle.offsetWidth === 0) return
  const canvas = handle.closest('.canvas-view')
  handle.setAttribute('aria-valuemin', READER_MIN_WIDTH)
  handle.setAttribute('aria-valuemax', readerWidthLimit(canvas))
  handle.setAttribute('aria-valuenow', Math.round(handle.parentElement.offsetWidth))
}

function applyReaderWidth(handle, canvas = handle.closest('.canvas-view')) {
  if (!canvas) return
  if (state.readerWidth === null) canvas.style.removeProperty('--reader-preferred-width')
  else canvas.style.setProperty('--reader-preferred-width', `${state.readerWidth}px`)
  syncReaderResizeHandle(handle)
}

function setReaderWidth(handle, width) {
  const canvas = handle.closest('.canvas-view')
  if (!canvas) return
  state.readerWidth = width === null ? null : Math.round(Math.max(READER_MIN_WIDTH, Math.min(readerWidthLimit(canvas), width)))
  applyReaderWidth(handle, canvas)
}

let readerResize = null

function finishReaderResize({ cancel = false } = {}) {
  if (!readerResize) return
  const { handle, pointerId, previousWidth, moved } = readerResize
  readerResize = null
  if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
  if (cancel && moved) {
    state.readerWidth = previousWidth
    applyReaderWidth(handle)
  } else if (moved) saveLayoutPreference(READER_WIDTH_KEY, state.readerWidth)
}

app.addEventListener('pointerdown', event => {
  const handle = event.target.closest('.reader-resize-handle')
  if (!handle || event.button !== 0 || !event.isPrimary || readerResize !== null) return
  event.preventDefault()
  handle.focus({ preventScroll: true })
  handle.setPointerCapture(event.pointerId)
  readerResize = { handle, pointerId: event.pointerId, startX: event.clientX,
    startWidth: handle.parentElement.offsetWidth, previousWidth: state.readerWidth, moved: false }
})

app.addEventListener('pointermove', event => {
  if (readerResize?.pointerId !== event.pointerId) return
  const distance = readerResize.startX - event.clientX
  if (distance !== 0) readerResize.moved = true
  if (readerResize.moved) setReaderWidth(readerResize.handle, readerResize.startWidth + distance)
})

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  app.addEventListener(type, event => {
    if (readerResize?.pointerId === event.pointerId) finishReaderResize({ cancel: type === 'pointercancel' })
  })
}

app.addEventListener('dblclick', event => {
  const handle = event.target.closest('.reader-resize-handle')
  if (!handle) return
  setReaderWidth(handle, null)
  saveLayoutPreference(READER_WIDTH_KEY, null)
})

app.addEventListener('keydown', event => {
  const handle = event.target.closest('.reader-resize-handle')
  if (!handle || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  setReaderWidth(handle, handle.parentElement.offsetWidth + (event.key === 'ArrowLeft' ? 24 : -24))
  saveLayoutPreference(READER_WIDTH_KEY, state.readerWidth)
})

function openCardInspector(thread, cardId = canvasGraphCache?.latestByThread.get(thread.id)?.id) {
  if (!cardId) return
  hideSelectionFollowup()
  state.activeId = thread.id
  state.selectedCardId = cardId
  state.error = ''
  const composer = state.inspector?.threadId === thread.id ? state.inspector.composer : { caret: null, sending: false }
  state.inspector = { threadId: thread.id, cardId, composer }
  render()
  void loadThreadHistory(thread)
}

// The keyed editor owns its DOM. The saved Range survives changes to the
// reply list and lets a selection in an assistant reply leave the caret intact.
function editorRange(editor) {
  const selection = window.getSelection()
  const range = selection?.rangeCount === 1 ? selection.getRangeAt(0) : null
  return range && editor.contains(range.startContainer) && editor.contains(range.endContainer) ? range : null
}

function rememberEditorCaret(editor) {
  const range = editorRange(editor)
  if (range && state.inspector) state.inspector.composer.caret = range.cloneRange()
}

function insertEditorContent(editor, node, useSavedCaret = false) {
  const saved = state.inspector?.composer.caret
  const range = useSavedCaret && saved && editor.contains(saved.startContainer) && editor.contains(saved.endContainer)
    ? saved.cloneRange() : editorRange(editor)?.cloneRange() ?? document.createRange()
  if (!editor.contains(range.startContainer)) {
    range.selectNodeContents(editor)
    range.collapse(false)
  }
  // Selecting a reply should never delete part of the question being composed.
  if (useSavedCaret) range.collapse(false)
  range.deleteContents()
  range.insertNode(node)
  range.setStartAfter(node)
  range.collapse(true)
  editor.focus({ preventScroll: true })
  const selection = window.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  syncEditor(editor)
}

function insertInspectorQuote({ text, replyToSeq }) {
  const editor = app.querySelector('.message-editor[contenteditable="true"]')
  if (!editor) return
  const template = document.createElement('template')
  template.innerHTML = inlineQuote(text, true, replyToSeq)
  insertEditorContent(editor, template.content.firstChild, true)
}

function editorSegments(editor) {
  const segments = []
  const appendText = text => {
    if (!text) return
    const last = segments.at(-1)
    if (last?.type === 'text') last.text += text
    else segments.push({ type: 'text', text })
  }
  const read = node => {
    if (node.nodeType === Node.TEXT_NODE) appendText(node.data)
    else if (node instanceof HTMLElement) {
      if (node.matches('.inline-quote-token')) {
        segments.push({ type: 'quote', text: node.dataset.quote, replyToSeq: Number(node.dataset.replySeq) })
      } else if (node.tagName === 'BR') appendText('\n')
      else {
        if (/^(DIV|P)$/.test(node.tagName) && node.previousSibling) appendText('\n')
        node.childNodes.forEach(read)
      }
    }
  }
  editor.childNodes.forEach(read)
  return segments
}

function syncEditor(editor) {
  editor.dataset.empty = String(!editor.textContent.trim() && !editor.querySelector('.inline-quote-token'))
  rememberEditorCaret(editor)
}

function removeQuoteBeforeCaret(editor) {
  const range = editorRange(editor)
  if (!range?.collapsed) return false
  let node = range.startContainer
  const offset = range.startOffset
  if (node.nodeType === Node.TEXT_NODE && offset > 0) return false
  let previous = node.childNodes[offset - 1]
  while (!previous && node !== editor) {
    previous = node.previousSibling
    node = node.parentNode
  }
  while (previous) {
    if (previous instanceof HTMLElement && previous.matches('.inline-quote-token')) {
      // Collapse at the deletion point so the next keystroke continues there.
      const caret = document.createRange()
      caret.setStartBefore(previous)
      caret.collapse(true)
      previous.remove()
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(caret)
      syncEditor(editor)
      return true
    }
    if (previous.nodeType === Node.TEXT_NODE && !previous.data) previous = previous.previousSibling
    else break
  }
  return false
}

async function submitInspector(form) {
  const thread = inspectedThread()
  const inspector = state.inspector
  const composer = inspector?.composer
  const editor = form.querySelector('.message-editor')
  if (!thread || form.dataset.compose !== thread.id || !composer || composer.sending || !editor?.isContentEditable) return
  const segments = editorSegments(editor)
  const quoted = segments.filter(segment => segment.type === 'quote')
  const quotes = quoted.map(segment => segment.text)
  const question = segments.filter(segment => segment.type === 'text').map(segment => segment.text).join('').trim()
  if (!question && !quotes.length) return
  if (question.length > 4000 || formatQuotedPrompt(question, quotes).length > 12000) {
    setError(new Error('消息过长，请缩短问题或引用内容。'))
    return
  }
  const replyToSeq = quoted.find(segment => Number.isSafeInteger(segment.replyToSeq))?.replyToSeq ?? inspectedCard()?.sourceSeq
  composer.sending = true
  refreshCardInspector()
  try {
    await sendMessage(thread, question, { segments, quotes, quote: quotes[0], replyToSeq }, inspector.cardId)
    composer.caret = null
    editor.replaceChildren()
    editor.dataset.empty = 'true'
    // Refresh the map while retaining the reader's card and selection.
    await refreshProjection()
    if (state.inspector === inspector && canReplaceView()) render()
  } catch (error) {
    setError(error)
  } finally {
    composer.sending = false
    if (state.inspector?.composer === composer) refreshCardInspector()
  }
}

function closeCardInspector() {
  if (state.inspector === null) return
  finishReaderResize()
  hideSelectionFollowup()
  state.inspector = null
  render()
  document.querySelector('.canvas-viewport')?.focus({ preventScroll: true })
}

function applyCanvasTransform() {
  const content = document.querySelector('.canvas-content')
  if (content instanceof HTMLElement) content.style.transform = `translate(${state.canvasCamera.x}px, ${state.canvasCamera.y}px) scale(${state.zoom})`
  refreshConnectPreview()
}

// --- DOM morphing ---------------------------------------------------------
// The canvas re-renders on every projection tick and on every streamed chunk.
// Assigning `app.innerHTML` destroys the exact node the user is pressing, and a
// click is only dispatched when mousedown and mouseup share a target, so a
// rebuild in between silently swallows the click (W3C uievents #141). Morph the
// new markup into the live tree instead: matching nodes are patched in place and
// whatever sits under the pointer stays alive.

const MORPH_KEY_ATTRIBUTES = ['data-morph-key', 'data-card-id', 'data-inspector-card', 'data-thread', 'id']

function morphKeyOf(node) {
  if (!(node instanceof Element)) return null
  for (const attribute of MORPH_KEY_ATTRIBUTES) {
    const value = node.getAttribute(attribute)
    if (value !== null && value !== '') return `${node.tagName}|${attribute}|${value}|${node.getAttribute('data-action') ?? ''}`
  }
  return null
}

// Only the node that actually owns the caret/selection is frozen — never its
// ancestors. Freezing every ancestor of the anchor froze the entire shell (a
// caret in a card's answer made `.canvas-view` and `main` un-morphable), so the
// inspector never appeared and the sidebar never refreshed after a switch.
let morphFrozenRoot = null
let deferredAnswerPaint = null

function morphFrozenRootOfDocument() {
  if (typeof window.getSelection !== 'function') return null
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0) return null
  const anchor = selection.anchorNode
  if (anchor === null) return null
  const element = anchor.nodeType === 1 ? anchor : anchor.parentElement
  if (element === null) return null
  const answer = element.closest('.thread-answer, .message-body')
  if (answer && !selection.isCollapsed) return answer
  return element.closest('[data-draft], input, textarea, [contenteditable="true"]')
}

/** Elements whose children must survive a render: they own the caret, or a selection. */
function morphKeepsChildren(node) {
  if (!(node instanceof Element)) return false
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return true
  if (node.isContentEditable === true || node.matches('.message-editor')) return true
  // Regional layers own their incremental DOM. Shell/inspector changes must
  // not recreate every mounted card or discard the region queue.
  if (node.hasAttribute('data-region-layer')) return true
  return node === morphFrozenRoot
}

function morphNode(from, to) {
  if (from.nodeType !== to.nodeType) return replaceMorphed(from, to)
  if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue
    return from
  }
  if (!(from instanceof Element) || !(to instanceof Element) || from.tagName !== to.tagName) {
    return replaceMorphed(from, to)
  }
  // Attributes are always patched, even on the node the user just clicked: a
  // pressed button becomes document.activeElement, and treating that as "owns
  // the caret" used to freeze its whole subtree — the clicked sidebar row never
  // received its `active` class, so no row looked selected after a switch.
  for (const attribute of [...from.attributes]) {
    if (!to.hasAttribute(attribute.name)) from.removeAttribute(attribute.name)
  }
  for (const attribute of [...to.attributes]) {
    if (attribute.name === 'data-empty' && from.matches('.message-editor')) continue
    if (from.getAttribute(attribute.name) !== attribute.value) from.setAttribute(attribute.name, attribute.value)
  }
  if (!morphKeepsChildren(from)) morphChildren(from, to)
  else if (from === morphFrozenRoot && from.matches('.thread-answer, .message-body')) deferredAnswerPaint = from
  return from
}

/** Swap one node for a copy of another and hand back the node now in the tree. */
function replaceMorphed(from, to) {
  const next = to.cloneNode(true)
  from.replaceWith(next)
  return next
}

function morphChildren(from, to) {
  const keyed = new Map()
  for (const child of [...from.childNodes]) {
    const key = morphKeyOf(child)
    if (key !== null) {
      if (!keyed.has(key)) keyed.set(key, [])
      keyed.get(key).push(child)
    }
  }
  const matched = new Set()
  let cursor = from.firstChild
  for (const next of [...to.childNodes]) {
    const key = morphKeyOf(next)
    let match = key === null ? null : keyed.get(key)?.shift() ?? null
    if (match === null && cursor === morphFrozenRoot && cursor?.matches?.('.message-body') && next.matches?.('.message-body')) match = cursor
    if (match === null && cursor !== null && morphKeyOf(cursor) === null) match = cursor
    if (match === null) {
      const inserted = next.cloneNode(true)
      from.insertBefore(inserted, cursor)
      matched.add(inserted)
      continue
    }
    if (match !== cursor) from.insertBefore(match, cursor)
    const live = morphNode(match, next)
    matched.add(live)
    cursor = live.nextSibling
  }
  for (const child of [...from.childNodes]) {
    if (!matched.has(child)) from.removeChild(child)
  }
}

/** Patch `container`'s children to match `html` without discarding live nodes. */
function morphInto(container, html) {
  const template = document.createElement('template')
  template.innerHTML = html
  // Computed once per pass: the one subtree that must not be rebuilt because the
  // caret/selection lives in it. Everything else (inspector, sidebar rows, cards)
  // keeps updating normally.
  morphFrozenRoot = morphFrozenRootOfDocument()
  try {
    morphChildren(container, template.content)
  } finally {
    morphFrozenRoot = null
  }
}

const DRAG_THRESHOLD = 5 // Screen pixels, independent of canvas zoom.
let canvasTool = 'select'
let connectSourceId = null
let connectPointer = null
let connecting = false
let selectedEdge = null

function cardFromTarget(target) {
  const id = target.closest('.thread-card[data-card-id]')?.dataset.cardId
  return state.canvasCardsById?.get(id)
}

function syncConnectionOverlay() {
  const viewport = document.querySelector('.canvas-viewport')
  const overlay = app.querySelector('.connection-overlay')
  if (!viewport || !overlay) return
  const source = state.canvasCardsById?.get(connectSourceId)
  const connectingCards = canvasTool === 'connect'
  viewport.classList.toggle('connect-tool', connectingCards)
  for (const card of viewport.querySelectorAll('.thread-card[data-card-id]')) {
    card.classList.toggle('connect-source', connectingCards && card.dataset.cardId === connectSourceId)
  }
  const key = selectedEdge?.key
  for (const hit of viewport.querySelectorAll('.edge-hit')) {
    const selected = hit.getAttribute('data-morph-key') === key
    hit.parentElement.classList.toggle('selected-connector', selected)
    hit.setAttribute('aria-pressed', String(selected))
  }
  morphInto(overlay, connectingCards
    ? `<aside class="connection-bar"><span role="status">${source ? '已选起点「' + escapeHtml(String(source.question).slice(0, 70)) + '」，请点击目标卡片完成连接' : '连线模式：点击起点卡片'}</span><button type="button" data-action="cancel-connect">取消</button></aside>`
    : selectedEdge ? '<aside class="connection-bar" aria-label="已选连线"><button type="button" data-action="disconnect-edge">断开连线</button></aside>' : '')
  refreshConnectPreview()
}

function refreshConnectPreview() {
  const preview = app.querySelector('.connect-preview')
  if (!preview) return
  const source = state.canvasCardsById?.get(connectSourceId)
  const content = preview.closest('.canvas-content')
  const show = canvasTool === 'connect' && !spacePan && source && connectPointer && content
  preview.toggleAttribute('hidden', !show)
  if (!show) return
  const rect = content.getBoundingClientRect()
  const x = (connectPointer.x - rect.left) / state.zoom
  const y = (connectPointer.y - rect.top) / state.zoom
  const direction = x >= source.position.x + CARD_WIDTH / 2 ? 1 : -1
  const startX = source.position.x + (direction > 0 ? CARD_WIDTH : 0)
  const startY = source.position.y + CARD_HEIGHT / 2 - 32 * direction
  const bend = Math.max(22, Math.min(120, Math.abs(x - startX) * .4)) * direction
  preview.setAttribute('d', `M ${startX} ${startY} C ${startX + bend} ${startY}, ${x - bend} ${y}, ${x} ${y}`)
}

async function chooseConnectCard(card) {
  const workspace = state.workspace
  if (!workspace || !card || connecting) return
  if (!connectSourceId) {
    connectSourceId = card.id
    syncConnectionOverlay()
    return
  }
  const source = state.canvasCardsById?.get(connectSourceId)
  if (!source || source.id === card.id) return
  connecting = true
  try {
    await api('/synapse/api/workspaces/' + workspace.id + '/edges', { method: 'POST', body: {
      fromThreadId: source.dshThreadId, fromSeq: source.sourceSeq ?? 'empty', toThreadId: card.dshThreadId, toSeq: card.sourceSeq ?? 'empty',
    } })
    if (state.workspace?.id === workspace.id) {
      setCanvasTool('select')
      await refreshProjection()
    }
  } finally { connecting = false }
}

function selectCanvasEdge(hit) {
  const source = state.canvasCardsById?.get(hit.getAttribute('data-from'))
  const target = state.canvasCardsById?.get(hit.getAttribute('data-to'))
  if (!source || !target) return
  selectedEdge = {
    key: hit.getAttribute('data-morph-key'), edgeType: hit.getAttribute('data-edge-type'), edgeId: hit.getAttribute('data-edge-id'),
    fromThreadId: source.dshThreadId, fromSeq: source.sourceSeq ?? 'empty', toThreadId: target.dshThreadId, toSeq: target.sourceSeq ?? 'empty',
  }
  syncConnectionOverlay()
}

async function disconnectSelectedEdge() {
  const edge = selectedEdge
  const workspace = state.workspace
  if (!edge || !workspace) return
  await api('/synapse/api/workspaces/' + workspace.id + '/edges', { method: 'DELETE', body: edge })
  if (selectedEdge === edge) selectedEdge = null
  syncConnectionOverlay()
  await refreshProjection()
}
let spacePan = false
let activeCanvasGesture = null
let suppressCanvasClick = false

function syncCanvasInteraction() {
  const viewport = document.querySelector('.canvas-viewport')
  if (viewport instanceof HTMLElement) viewport.classList.toggle('pan-tool', canvasTool === 'pan' || spacePan)
  for (const button of app.querySelectorAll('[data-canvas-tool]')) {
    button.setAttribute('aria-pressed', String(button.dataset.canvasTool === canvasTool))
  }
  syncConnectionOverlay()
}

function resetCanvasInteraction() {
  activeCanvasGesture?.stop(true)
  canvasTool = canvasTool === 'connect' ? 'select' : canvasTool
  connectSourceId = null
  connectPointer = null
  selectedEdge = null
  spacePan = false
  closeCanvasMenu({ restoreFocus: false })
  syncCanvasInteraction()
}

function setCanvasTool(tool, sourceId = null) {
  if (activeCanvasGesture !== null || !['select', 'pan', 'connect'].includes(tool)) return
  canvasTool = tool
  connectSourceId = sourceId
  connectPointer = null
  selectedEdge = null
  syncCanvasInteraction()
}

// One owner per pointer gesture; capture only after the threshold so a title
// click retains its original target. No per-card listeners or polling renders.
function beginCanvasGesture(event, viewport, card = null) {
  if (activeCanvasGesture !== null) return
  cancelCanvasZoom()
  const owner = card ?? viewport
  const cardId = card?.dataset.cardId
  const dataCard = cardId === undefined ? undefined : state.canvasCardsById?.get(cardId)
  const original = card === null ? { ...state.canvasCamera }
    : { x: Number.parseFloat(card.style.left), y: Number.parseFloat(card.style.top) }
  if (!Number.isFinite(original.x) || !Number.isFinite(original.y)) return
  const origin = { x: event.clientX, y: event.clientY, zoom: state.zoom }
  let position = original
  let moved = false
  let frame = 0
  let stopped = false
  state.dragging = card !== null
  state.canvasGesture = card === null
  const apply = () => {
    frame = 0
    if (card === null) {
      state.canvasCamera = position
      applyCanvasTransform()
      syncCanvasViewport()
    } else {
      if (dataCard !== undefined) dataCard.position = { ...position }
      card.style.left = `${position.x}px`
      card.style.top = `${position.y}px`
      refreshCardConnectors(cardId)
    }
  }
  const move = next => {
    if (next.pointerId !== event.pointerId) return
    const dx = next.clientX - origin.x
    const dy = next.clientY - origin.y
    if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    if (!moved) {
      moved = true
      suppressCanvasClick = true
      if (next.type !== 'pointerup') owner.setPointerCapture(event.pointerId)
      viewport.classList.add(card === null ? 'is-panning' : 'is-card-dragging')
    }
    const scale = card === null ? 1 : origin.zoom
    position = { x: original.x + dx / scale, y: original.y + dy / scale }
    if (frame === 0) frame = window.requestAnimationFrame(apply)
  }
  const stop = (cancelled = false) => {
    if (stopped) return
    stopped = true
    if (cancelled) suppressCanvasClick = true
    document.removeEventListener('pointermove', move)
    document.removeEventListener('pointerup', up)
    document.removeEventListener('pointercancel', cancel)
    owner.removeEventListener('lostpointercapture', lost)
    if (frame !== 0) window.cancelAnimationFrame(frame)
    if (moved) {
      if (cancelled) position = original
      apply()
      if (card !== null) {
        if (!cancelled) {
          const aliases = card.dataset.positionKey === undefined ? [] : [card.dataset.positionKey]
          rememberCardPosition(cardId, position, aliases)
          if (dataCard !== undefined) dataCard.savedPosition = state.cardPositions.get(cardId)
        }
        if (dataCard !== undefined) canvasGraphCache?.index.set(dataCard)
        if (regionView) regionView.planKey = null
      }
    }
    if (owner.hasPointerCapture(event.pointerId)) owner.releasePointerCapture(event.pointerId)
    viewport.classList.remove('is-panning', 'is-card-dragging')
    activeCanvasGesture = null
    state.dragging = false
    state.canvasGesture = false
    deferCanvasRefresh(120)
    syncCanvasViewport({ immediate: true })
  }
  const up = next => {
    if (next.pointerId !== event.pointerId) return
    move(next) // Include the final sample, even if no rAF ran before release.
    stop()
  }
  // Browser-initiated cancellation (macOS/Electron drops pointer capture on a
  // fast release) is not a user cancel. Commit the last position instead of
  // restoring the pre-drag one; Esc, blur and hidden-window still call
  // stop(true) through resetCanvasInteraction().
  const cancel = next => { if (next.pointerId === event.pointerId) stop() }
  const lost = next => { if (next.pointerId === event.pointerId) stop() }
  activeCanvasGesture = { stop }
  document.addEventListener('pointermove', move)
  document.addEventListener('pointerup', up)
  document.addEventListener('pointercancel', cancel)
  owner.addEventListener('lostpointercapture', lost)
}

function canvasViewport(target) {
  return target instanceof Element ? target.closest('.canvas-viewport') : null
}

function syncCanvasZoomLabel() {
  const button = document.querySelector('.canvas-zoom-label')
  if (button === null) return
  const value = `${Math.round(state.zoom * 100)}%`
  const label = button.querySelector('[data-canvas-zoom-value]')
  if (label !== null) label.textContent = value
  button.setAttribute('aria-label', `缩放 ${value}，打开缩放与适配菜单`)
}

function zoomCanvas(viewport, nextZoom, clientX, clientY, anchor = null) {
  // 20% keeps a whole map readable as an overview; 400% is the detail ceiling.
  // Keep full precision internally; only the displayed percentage is rounded.
  const zoom = Math.min(4, Math.max(.2, nextZoom))
  if (zoom === state.zoom) return
  if (anchor === null) {
    const bounds = viewport.getBoundingClientRect()
    const localX = clientX - bounds.left
    const localY = clientY - bounds.top
    anchor = { localX, localY,
      worldX: (localX - state.canvasCamera.x) / state.zoom,
      worldY: (localY - state.canvasCamera.y) / state.zoom }
  }
  const { localX, localY, worldX, worldY } = anchor
  state.zoom = zoom
  state.canvasCamera = { x: localX - worldX * zoom, y: localY - worldY * zoom }
  // CSS promotes the canvas only during panning. Zoom does not retain a
  // will-change raster or toggle compositing on every wheel event.
  applyCanvasTransform()
  syncCanvasViewport()
  syncCanvasZoomLabel()
}

function zoomCanvasAtCenter(delta) {
  cancelCanvasZoom()
  const viewport = document.querySelector('.canvas-viewport')
  if (!(viewport instanceof HTMLElement)) return
  const bounds = viewport.getBoundingClientRect()
  zoomCanvas(viewport, state.zoom + delta, bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
}

const WHEEL_ZOOM_RATE = .0015
const WHEEL_LINE_PIXELS = 16
const ZOOM_SMOOTHING_MS = 65
let canvasZoomFrame = 0
let canvasZoomAnimation = null
let canvasPanFrame = 0
let pendingWheelPan = null

function cancelCanvasZoom() {
  if (canvasZoomFrame !== 0) window.cancelAnimationFrame(canvasZoomFrame)
  canvasZoomFrame = 0
  canvasZoomAnimation = null
  if (canvasPanFrame !== 0) window.cancelAnimationFrame(canvasPanFrame)
  canvasPanFrame = 0
  pendingWheelPan = null
}

function queueWheelPan(viewport, event) {
  if (state.dragging || state.canvasGesture) return
  const mode = event.deltaMode
  const unitX = mode === 1 ? WHEEL_LINE_PIXELS : mode === 2 ? Math.max(1, viewport.clientWidth) : 1
  const unitY = mode === 1 ? WHEEL_LINE_PIXELS : mode === 2 ? Math.max(1, viewport.clientHeight) : 1
  let dx = Number.isFinite(event.deltaX) ? event.deltaX * unitX : 0
  let dy = Number.isFinite(event.deltaY) ? event.deltaY * unitY : 0
  // Some browsers already translate Shift+wheel to deltaX.
  if (event.shiftKey && dx === 0) { dx = dy; dy = 0 }
  if (dx === 0 && dy === 0) return
  if (canvasZoomAnimation !== null || pendingWheelPan?.viewport !== viewport) cancelCanvasZoom()
  pendingWheelPan ??= { viewport, dx: 0, dy: 0, workspaceId: state.workspace?.id, focusRevision: state.canvasFocusRevision }
  pendingWheelPan.dx += dx
  pendingWheelPan.dy += dy
  deferCanvasRefresh(120)
  if (canvasPanFrame === 0) canvasPanFrame = window.requestAnimationFrame(() => {
    canvasPanFrame = 0
    const pan = pendingWheelPan
    pendingWheelPan = null
    if (pan === null || !pan.viewport.isConnected || document.hidden || !state.mapVisible
      || state.dragging || state.canvasGesture || state.workspace?.id !== pan.workspaceId
      || state.canvasFocusRevision !== pan.focusRevision) return
    state.canvasCamera = { x: state.canvasCamera.x - pan.dx, y: state.canvasCamera.y - pan.dy }
    applyCanvasTransform()
    syncCanvasViewport()
  })
}

function wheelZoomDelta(event, viewport) {
  // Read deltaMode first: browsers may adapt deltaY's units when it is read.
  const mode = event.deltaMode
  const delta = event.deltaY
  const unit = mode === 1 ? WHEEL_LINE_PIXELS : mode === 2 ? Math.max(1, viewport.clientHeight) : 1
  const pixels = delta * unit
  return Number.isFinite(pixels) ? pixels : 0
}

function queueWheelZoom(viewport, event) {
  if (state.dragging || state.canvasGesture) return
  const delta = wheelZoomDelta(event, viewport)
  if (delta === 0) return
  if (pendingWheelPan !== null || canvasZoomAnimation?.targetCamera) cancelCanvasZoom()
  if (canvasZoomAnimation !== null && canvasZoomAnimation.viewport !== viewport) cancelCanvasZoom()
  // Accumulate against the pending target, so high-rate input is not lost
  // between frames. Multiplicative zoom feels consistent at every scale.
  const base = canvasZoomAnimation?.targetZoom ?? state.zoom
  const targetZoom = Math.min(4, Math.max(.2, base * Math.exp(-delta * WHEEL_ZOOM_RATE * ZOOM_SPEED_FACTORS[preferences.zoomSpeed])))
  if (targetZoom === state.zoom) { cancelCanvasZoom(); return }
  const bounds = viewport.getBoundingClientRect()
  const localX = event.clientX - bounds.left
  const localY = event.clientY - bounds.top
  const anchor = { localX, localY,
    worldX: (localX - state.canvasCamera.x) / state.zoom,
    worldY: (localY - state.canvasCamera.y) / state.zoom }
  deferCanvasRefresh(120)
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    cancelCanvasZoom()
    zoomCanvas(viewport, targetZoom, event.clientX, event.clientY, anchor)
    return
  }
  canvasZoomAnimation = { viewport, targetZoom, anchor,
    lastTime: canvasZoomAnimation?.lastTime ?? performance.now(),
    workspaceId: state.workspace?.id, focusRevision: state.canvasFocusRevision }
  if (canvasZoomFrame === 0) canvasZoomFrame = window.requestAnimationFrame(advanceCanvasZoom)
}

function advanceCanvasZoom(time) {
  canvasZoomFrame = 0
  const animation = canvasZoomAnimation
  if (animation === null) return
  if (!animation.viewport.isConnected || document.hidden || !state.mapVisible
    || state.dragging || state.canvasGesture || state.workspace?.id !== animation.workspaceId
    || state.canvasFocusRevision !== animation.focusRevision) {
    cancelCanvasZoom()
    return
  }
  // Ease in log space using elapsed time rather than a fixed amount per frame.
  // A long frame is capped so resuming does not produce a sudden large jump.
  const elapsed = Math.min(64, Math.max(0, time - animation.lastTime))
  const distance = Math.log(animation.targetZoom / state.zoom)
  const nextZoom = Math.abs(distance) < .001 ? animation.targetZoom
    : state.zoom * Math.exp(distance * (1 - Math.exp(-elapsed / ZOOM_SMOOTHING_MS)))
  animation.lastTime = time
  const target = animation.targetCamera
  const slide = 1 - Math.exp(-elapsed / ZOOM_SMOOTHING_MS)
  const settled = !target || Math.hypot(target.x - state.canvasCamera.x, target.y - state.canvasCamera.y) < .5
  deferCanvasRefresh(120)
  if (target) {
    state.zoom = nextZoom
    state.canvasCamera = settled ? target : {
      x: state.canvasCamera.x + (target.x - state.canvasCamera.x) * slide,
      y: state.canvasCamera.y + (target.y - state.canvasCamera.y) * slide,
    }
    applyCanvasTransform()
    syncCanvasViewport()
    syncCanvasZoomLabel()
  } else zoomCanvas(animation.viewport, nextZoom, 0, 0, animation.anchor)
  if (nextZoom === animation.targetZoom && settled) {
    cancelCanvasZoom()
    syncCanvasViewport({ immediate: true })
  } else canvasZoomFrame = window.requestAnimationFrame(advanceCanvasZoom)
}

function setCanvasFocus(threadId, { preserveInspector = false } = {}) {
  if (threadId === state.focusedThreadId) return false
  if (threadId !== null && !visibleThreads(state.workspace?.threads ?? []).some(thread => thread.id === threadId)) return false
  resetCanvasInteraction()
  cancelCanvasZoom()
  // Both scopes share the current camera and zoom. Switching only changes
  // visibility; invalidate queued centering from earlier navigation as well.
  state.focusedThreadId = threadId
  state.canvasFocusRevision++
  state.canvasNeedsCenter = false
  if (!preserveInspector || !state.inspector) {
    state.selectedCardId = null
    state.inspector = null
  }
  cancelRegionWork()
  regionView = null
  bodyLoader.pause()
  invalidateCanvasGraph()
  return true
}

function reconcileCanvasFocus(threads, switched = false) {
  if (switched) {
    // A different workspace starts in its own all-conversation view.
    state.focusedThreadId = null
    state.canvasFocusRevision++
    state.canvasNeedsCenter = false
  } else if (state.focusedThreadId !== null && state.focusedThreadId !== undefined
    && !threads.some(thread => thread.id === state.focusedThreadId)) {
    setCanvasFocus(null)
  }
}

function queueActiveCardFocus() {
  const revision = state.canvasFocusRevision
  const workspaceId = state.workspace?.id
  const activeId = state.activeId
  window.requestAnimationFrame(() => {
    if (state.canvasFocusRevision === revision
      && state.workspace?.id === workspaceId && state.activeId === activeId) focusActiveCard()
  })
}

function focusActiveCard({ preferSelection = false } = {}) {
  const viewport = document.querySelector('.canvas-viewport')
  if (!(viewport instanceof HTMLElement)) return
  cancelCanvasZoom()
  const cards = state.canvasCards
  if (cards === undefined) return
  // Drafts win over the active conversation's latest turn; fall back to the
  // first card. Cards may be unmounted (outside the viewport), so the focus
  // target comes from the data model, never from DOM queries.
  const draft = state.draft === null ? undefined
    : state.draft.kind === 'new' ? { position: { x: 86, y: 82 } } : draftPlacement(cards)
  const activeCards = state.activeId === null || state.activeId === undefined ? [] : cards.filter(card => card.dshThreadId === state.activeId)
  const selected = preferSelection ? cards.find(card => card.id === state.selectedCardId) : undefined
  const card = selected ?? draft ?? activeCards.at(-1) ?? cards[0]
  if (card === undefined) return
  const { x: left, y: top } = card.position
  const bounds = viewport.getBoundingClientRect()
  state.canvasCamera = {
    x: bounds.width / 2 - (left + CARD_WIDTH / 2) * state.zoom,
    y: bounds.height / 2 - (top + CARD_HEIGHT / 2) * state.zoom,
  }
  applyCanvasTransform()
  syncCanvasViewport()
}

function fitCanvasCards(selectedOnly = false, { animate = false } = {}) {
  const viewport = document.querySelector('.canvas-viewport')
  if (!(viewport instanceof HTMLElement)) return
  const cards = selectedOnly ? (state.canvasCards ?? []).filter(card => card.id === state.selectedCardId) : state.canvasCards ?? []
  if (cards.length === 0) return
  // Read all cards in the current scope, including virtualized offscreen ones.
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const card of cards) {
    left = Math.min(left, card.position.x)
    top = Math.min(top, card.position.y)
    right = Math.max(right, card.position.x + CARD_WIDTH)
    bottom = Math.max(bottom, card.position.y + CARD_HEIGHT)
  }
  const bounds = viewport.getBoundingClientRect()
  const zoom = Math.min(4, Math.max(.2, Math.min(Math.max(1, bounds.width - 96) / (right - left), Math.max(1, bounds.height - 96) / (bottom - top))))
  cancelCanvasZoom()
  const camera = { x: bounds.width / 2 - (left + right) / 2 * zoom, y: bounds.height / 2 - (top + bottom) / 2 * zoom }
  if (animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    canvasZoomAnimation = { viewport, targetZoom: zoom, targetCamera: camera, lastTime: performance.now(),
      workspaceId: state.workspace?.id, focusRevision: state.canvasFocusRevision }
    canvasZoomFrame = window.requestAnimationFrame(advanceCanvasZoom)
    return
  }
  state.zoom = zoom
  state.canvasCamera = camera
  applyCanvasTransform()
  syncCanvasViewport({ immediate: true })
  syncCanvasZoomLabel()
}

function openShortcutHelp() {
  if (document.querySelector('dialog[open]')) return
  resetCanvasInteraction()
  cancelCanvasZoom()
  const previous = document.activeElement
  const dialog = document.createElement('dialog')
  dialog.className = 'settings-dialog shortcut-dialog'
  dialog.setAttribute('aria-labelledby', 'synapse-shortcuts-title')
  const rows = [
    ['V / H', '选择阅读 / 持续平移模式'],
    ['Space + 左键拖动', '临时平移画布'],
    ['中键拖动 / 空白处拖动', '平移画布'],
    ['滚轮 / Shift + 滚轮', '纵向 / 横向平移（默认）'],
    ['Ctrl / ⌘ + 滚轮', '以鼠标位置缩放；触控板捏合也可缩放'],
    ['标题拖动 / 标题双击', '移动卡片 / 打开完整会话'],
    ['+ / − / 0', '中心缩放 / 恢复 100%'],
    ['Shift + 1 / Shift + 2', '适配当前范围 / 适配选中卡片'],
    ['F', '居中选中卡片或当前会话末轮，保持缩放'],
    ['Esc', '取消手势 → 关闭菜单或弹窗 → 输入框失焦 → 关闭阅读面板'],
    ['Ctrl / ⌘ + Enter', '发送消息（默认 Enter 换行）'],
    ['?', '打开此快捷键帮助'],
  ]
  dialog.innerHTML = `<header class="settings-head"><h2 id="synapse-shortcuts-title">操作与快捷键</h2><button type="button" aria-label="关闭快捷键帮助">×</button></header><div class="settings-body"><table class="shortcut-table"><tbody>${rows.map(([keys, label]) => `<tr><th scope="row"><kbd>${escapeHtml(keys)}</kbd></th><td>${escapeHtml(label)}</td></tr>`).join('')}</tbody></table><p>地图快捷键仅在地图获得焦点时生效。正文可拖选文字、双击选词；单击卡片打开阅读面板。滚轮和发送方式可在设置中调整。离开地图请点击顶部「对话」。</p></div>`
  const closeButton = dialog.querySelector('button')
  closeButton.addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => {
    dialog.remove()
    if (state.mapVisible && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
  }, { once: true })
  document.body.append(dialog)
  dialog.showModal()
  closeButton.focus({ preventScroll: true })
}

let selectionFollowup = null
let selectionFollowupFrame = 0

function hideSelectionFollowup() {
  if (selectionFollowupFrame !== 0) {
    window.cancelAnimationFrame(selectionFollowupFrame)
    selectionFollowupFrame = 0
  }
  selectionFollowup = null
  const button = app.querySelector('.selection-followup')
  if (button instanceof HTMLButtonElement) button.hidden = true
}

function selectionFollowupTarget(range) {
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
  if (!(start instanceof Element) || !(end instanceof Element)) return null
  const answer = start.closest('.thread-answer')
  if (answer instanceof HTMLElement && answer.contains(end)) {
    const card = answer.closest('.thread-card[data-thread]:not(.draft-card)')
    if (card instanceof HTMLElement && card.dataset.thread !== undefined) return { threadId: card.dataset.thread, anchorId: card.dataset.cardId }
  }
  const messageBody = start.closest('.card-inspector .message-assistant .message-body')
  if (messageBody instanceof HTMLElement && messageBody.contains(end) && state.inspector) {
    const { threadId, composer } = state.inspector
    const replyToSeq = inspectedCard()?.sourceSeq
    if (!Number.isSafeInteger(replyToSeq) || composer.sending ||
      state.pendingReplies.has(inspectedThread()?.dshSessionId)) return null
    return { threadId, replyToSeq, fromInspector: true }
  }
  return null
}

function updateSelectionFollowup() {
  selectionFollowupFrame = 0
  const button = app.querySelector('.selection-followup')
  const selection = window.getSelection()
  if (!(button instanceof HTMLButtonElement) || selection === null || selection.rangeCount !== 1 || selection.isCollapsed) return hideSelectionFollowup()
  const text = selection.toString().trim()
  const range = selection.getRangeAt(0)
  const target = text === '' || text.length > 4000 ? null : selectionFollowupTarget(range)
  const rect = range.getBoundingClientRect()
  if (target === null || (!target.fromInspector && state.draft !== null) || rect.width === 0 || rect.height === 0) return hideSelectionFollowup()
  selectionFollowup = { ...target, text }
  button.dataset.thread = target.threadId
  button.hidden = false
  const inset = 8
  const { offsetWidth: width, offsetHeight: height } = button
  button.style.left = `${Math.max(inset, Math.min(rect.right - width, window.innerWidth - width - inset))}px`
  button.style.top = `${Math.max(inset, Math.min(rect.bottom + inset, window.innerHeight - height - inset))}px`
}

function queueSelectionFollowup() {
  if (selectionFollowupFrame !== 0) return
  selectionFollowupFrame = window.requestAnimationFrame(updateSelectionFollowup)
}

app.addEventListener('pointerdown', event => {
  const viewport = canvasViewport(event.target)
  if (!(viewport instanceof HTMLElement) || !(event.target instanceof Element)
    || event.isPrimary === false || ![0, 1].includes(event.button) || activeCanvasGesture !== null) return
  const target = event.target
  if (isEditableTarget(target) || target.closest('form')) return
  const card = target.closest('.thread-card')
  if (event.button === 0 && !spacePan && canvasTool !== 'pan' && (target.closest('.edge-hit') || (canvasTool === 'connect' && card))) return
  const dragArea = target.closest('[data-drag-card], [data-card-drag-title]')
  const control = target.closest('button, a, select, [role="button"]')
  const pan = event.button === 1 || (event.button === 0 && (spacePan || canvasTool === 'pan'))
    || (event.button === 0 && card === null && control === null)
  if (pan || dragArea !== null) {
    event.preventDefault()
    viewport.focus({ preventScroll: true })
    beginCanvasGesture(event, viewport, pan ? null : card)
  } else if (control === null) viewport.focus({ preventScroll: true })
})

app.addEventListener('pointermove', event => {
  if (canvasTool !== 'connect' || !connectSourceId) return
  connectPointer = canvasViewport(event.target) ? { x: event.clientX, y: event.clientY } : null
  refreshConnectPreview()
})
app.addEventListener('pointerleave', () => { connectPointer = null; refreshConnectPreview() })

app.addEventListener('wheel', event => {
  const viewport = canvasViewport(event.target)
  if (!(viewport instanceof HTMLElement)) return
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    queueWheelZoom(viewport, event)
    return
  }
  const card = event.target instanceof Element ? event.target.closest('.thread-card') : null
  if (card instanceof HTMLElement) {
    cancelCanvasZoom()
    // Over a card the wheel scrolls that card's own answer with the browser's
    // native wheel (OS-smooth, never a page jump per notch); the answer's
    // overscroll-behavior: contain stops the scroll chaining into the canvas.
    const scroller = event.target.closest('.thread-answer, textarea, .draft-quick-editor')
    if (scroller instanceof HTMLElement && scroller.scrollHeight > scroller.clientHeight) {
      deferCanvasRefresh()
      return
    }
    // A card with no scrollable answer swallows the wheel instead of zooming.
    event.preventDefault()
    deferCanvasRefresh()
    return
  }
  event.preventDefault()
  if (preferences.wheelBehavior === 'zoom' && !event.shiftKey) queueWheelZoom(viewport, event)
  else queueWheelPan(viewport, event)
}, { passive: false })

// Track pointer-down so the card click handler can tell a plain click from a
// text-selection or drag gesture; acting on the latter would re-render and
// wipe the user's selection.
let pointerDownPosition = null
app.addEventListener('pointerdown', event => {
  if (activeCanvasGesture !== null) return
  pointerDownPosition = { x: event.clientX, y: event.clientY }
  suppressCanvasClick = false
}, true)
app.addEventListener('pointerdown', event => {
  const button = event.target instanceof Element ? event.target.closest('.selection-followup') : null
  if (button instanceof HTMLButtonElement) event.preventDefault()
  else hideSelectionFollowup()
})
app.addEventListener('pointerup', queueSelectionFollowup)
app.addEventListener('scroll', event => {
  hideSelectionFollowup()
}, true)
document.addEventListener('selectionchange', () => {
  if (deferredAnswerPaint && morphFrozenRootOfDocument() !== deferredAnswerPaint) {
    const cardId = deferredAnswerPaint.closest('.thread-card')?.dataset.cardId
    deferredAnswerPaint = null
    if (cardId) {
      regionDirtyCards.add(cardId)
      syncCanvasViewport({ immediate: true })
    } else refreshCardInspector()
  }
  const editor = app.querySelector('.message-editor')
  if (editor) rememberEditorCaret(editor)
  queueSelectionFollowup()
})
function isEditableTarget(target) {
  return target instanceof Element && (target.closest('input, textarea, select') !== null || target.closest('[contenteditable]:not([contenteditable="false"])') !== null)
}

function handleMapEscape() {
  if (!state.mapVisible) return false
  if (readerResize !== null) { finishReaderResize({ cancel: true }); return true }
  if (activeCanvasGesture !== null) { resetCanvasInteraction(); return true }
  if (canvasZoomAnimation !== null || pendingWheelPan !== null) { cancelCanvasZoom(); return true }
  if (spacePan) { spacePan = false; syncCanvasInteraction(); return true }
  if (activeCanvasMenu !== null) { closeCanvasMenu(); return true }
  if (activeSelectMenu !== null) { closeSelectMenu(); return true }
  const dialog = document.querySelector('dialog[open]')
  if (dialog instanceof HTMLDialogElement) { dialog.close(); return true }
  if (canvasTool === 'connect') { setCanvasTool('select'); return true }
  if (selectedEdge) { selectedEdge = null; syncConnectionOverlay(); return true }
  if (state.inspector !== null) {
    closeCardInspector()
    return true
  }
  const input = document.activeElement
  if (isEditableTarget(input)) {
    input.blur()
    document.querySelector('.canvas-viewport')?.focus({ preventScroll: true })
    return true
  }
  return false
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !state.mapVisible) return
  if (event.key === 'Escape') {
    if (!handleMapEscape()) post('synapse:close')
    event.preventDefault()
    return
  }
  const target = event.target
  if (document.querySelector('dialog[open]') || activeSelectMenu !== null || activeCanvasMenu !== null || isEditableTarget(target)) return
  if (!event.ctrlKey && !event.metaKey && !event.altKey) {
    if ((event.key === 'Enter' || event.key === ' ') && target instanceof Element && target.matches('.edge-hit')) {
      event.preventDefault()
      selectCanvasEdge(target)
      return
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && !event.repeat && canvasTool === 'select') {
      const card = canvasGraphCache?.allById.get(state.selectedCardId)
      if (selectedEdge || card) {
        event.preventDefault()
        void (selectedEdge ? disconnectSelectedEdge() : confirmDeleteCard(card)).catch(setError)
        return
      }
    }
  }
  const focused = document.activeElement
  if (!(focused instanceof Element) || focused.closest('.canvas-viewport, .canvas-controls') === null) return
  // Space activates focused buttons; temporary panning belongs to the map.
  if (event.key === ' ' && focused.closest('button, [role="button"]') !== null) return
  if (event.ctrlKey || event.metaKey || event.altKey || activeCanvasGesture !== null) return
  const key = event.key.toLowerCase()
  if (key === ' ' && !event.repeat) { event.preventDefault(); spacePan = true; syncCanvasInteraction(); return }
  if (key === ' ') { event.preventDefault(); return }
  if (key === 'v' || key === 'h') { event.preventDefault(); setCanvasTool(key === 'v' ? 'select' : 'pan'); return }
  if (key === '+' || key === '=' || key === '-' || key === '_') {
    event.preventDefault()
    zoomCanvasAtCenter(key === '+' || key === '=' ? .1 : -.1)
  } else if (key === '0' && !event.shiftKey) {
    event.preventDefault()
    zoomCanvasAtCenter(1 - state.zoom)
  } else if (event.shiftKey && (event.code === 'Digit1' || event.code === 'Digit2')) {
    event.preventDefault()
    fitCanvasCards(event.code === 'Digit2')
  } else if (key === 'f') {
    event.preventDefault()
    focusActiveCard({ preferSelection: true })
  } else if (key === '?') { event.preventDefault(); openShortcutHelp() }
})
document.addEventListener('keyup', event => {
  if (event.code === 'Space' || event.key === ' ') { spacePan = false; syncCanvasInteraction() }
})
document.addEventListener('focusin', event => {
  if (isEditableTarget(event.target)) { spacePan = false; syncCanvasInteraction() }
})
window.addEventListener('blur', () => {
  // A release can move focus out of the iframe while a drag is still active.
  // Finish the gesture at its current position; Escape and a hidden window
  // still go through resetCanvasInteraction() and restore the original one.
  if (activeCanvasGesture !== null) {
    activeCanvasGesture.stop()
    resetCanvasInteraction()
    return
  }
  resetCanvasInteraction()
})
document.addEventListener('visibilitychange', () => { if (document.hidden) resetCanvasInteraction() })

// Sending reuses the form submit path and its existing in-flight guard.
const composingInputs = new WeakSet()
app.addEventListener('compositionstart', event => { if (event.target.matches?.('textarea, .message-editor')) composingInputs.add(event.target) })
app.addEventListener('compositionend', event => { if (event.target.matches?.('textarea, .message-editor')) composingInputs.delete(event.target) })
app.addEventListener('keydown', event => {
  const input = event.target
  if (input.matches?.('.message-editor')) {
    if (!input.isContentEditable || event.isComposing || event.keyCode === 229 || composingInputs.has(input)) return
    if (event.key === 'Backspace' && removeQuoteBeforeCaret(input)) event.preventDefault()
    if (event.key === 'Enter') {
      event.preventDefault()
      // Chromium keeps the caret on the new line and records the edit for undo.
      if (event.shiftKey) document.execCommand('insertLineBreak')
      else if (!event.repeat) input.closest('form')?.requestSubmit()
    }
    return
  }
  if (!(input instanceof HTMLTextAreaElement) || event.key !== 'Enter' || event.isComposing || event.keyCode === 229
    || composingInputs.has(input) || input.disabled) return
  const form = input.closest('form[data-draft]')
  if (!(form instanceof HTMLFormElement)) return
  const modifierSend = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
  const enterSend = preferences.sendShortcut === 'enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
  if (!modifierSend && !enterSend) return
  event.preventDefault()
  if (!event.repeat && input.value.trim() !== '') form.requestSubmit()
})

app.addEventListener('auxclick', event => {
  if (event.button === 1 && canvasViewport(event.target) !== null) event.preventDefault()
})

app.addEventListener('click', async event => {
  if (event.target instanceof Element && canvasViewport(event.target) !== null && event.detail > 0
    && (suppressCanvasClick || (event.target.closest('.thread-card') !== null && (spacePan || canvasTool === 'pan')))) return
  const button = event.target.closest('[data-action]')
  const hit = event.target.closest('.edge-hit')
  if (hit) {
    if (canvasTool === 'select' && !spacePan) selectCanvasEdge(hit)
    return
  }
  if (canvasTool === 'connect' && canvasViewport(event.target) && button?.dataset.action !== 'connect-from-card') {
    if (!spacePan) {
      event.preventDefault()
      void chooseConnectCard(cardFromTarget(event.target)).catch(setError)
    }
    return
  }
  if (!(button instanceof HTMLElement) || button.dataset.action === 'select-card') {
    if (selectedEdge) { selectedEdge = null; syncConnectionOverlay() }
    const card = event.target instanceof Element ? event.target.closest('.thread-card[data-thread]:not(.draft-card)') : null
    if (!(card instanceof HTMLElement)) {
      const viewport = canvasViewport(event.target)
      if (viewport instanceof HTMLElement && event.detail <= 1) {
        state.selectedCardId = null
        state.inspector = null
        render()
      }
      return
    }
    if (event.target instanceof Element && event.target.closest('.node-handle, textarea, select, form, a')) return
    // A double-click selects a word and a drag selects a range; neither is a
    // select-click, so leave the selection intact instead of re-rendering.
    if (event.detail > 1) return
    if (event.detail > 0 && pointerDownPosition !== null
      && Math.hypot(event.clientX - pointerDownPosition.x, event.clientY - pointerDownPosition.y) >= DRAG_THRESHOLD) return
    const thread = state.workspace?.threads.find(item => item.id === card.dataset.thread)
    if (thread === undefined) return
    const cardId = card.dataset.cardId
    if (cardId === undefined) return
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      if (meshSelection.has(cardId)) meshSelection.delete(cardId)
      else meshSelection.add(cardId)
      state.inspector = null
      render()
      return
    }
    openCardInspector(thread, cardId)
    return
  }
  const thread = state.workspace?.threads.find(item => item.id === button.dataset.thread)
  try {
    if (button.dataset.action === 'connect-from-card') {
      const card = cardFromTarget(button)
      if (card) setCanvasTool('connect', card.id)
      return
    }
    if (button.dataset.action === 'cancel-connect') { setCanvasTool('select'); return }
    if (button.dataset.action === 'disconnect-edge') { await disconnectSelectedEdge(); return }
    if (button.dataset.action === 'show-archives') { openArchivedThreads(); return }
    if (button.dataset.action === 'delete-card') { await confirmDeleteCard(cardFromTarget(button)); return }
    if (button.dataset.action === 'open-settings') { openSettings(); return }
    if (button.dataset.action === 'archive-thread' && thread) { await archiveThread(thread); return }
    if (performCanvasAction(button.dataset.action)) return
    if (button.dataset.action === 'canvas-tool') { setCanvasTool(button.dataset.canvasTool); return }
    if (button.dataset.action === 'remove-quote') {
      window.getSelection()?.removeAllRanges()
      if (state.draft && !state.draft.sending) {
        state.draft.quote = undefined
        render()
        focusDraftInput()
      }
      return
    }
    if (button.dataset.action === 'follow-selection') {
      const followup = selectionFollowup
      hideSelectionFollowup()
      if (followup === null || thread === undefined || thread.id !== followup.threadId) return
      if (followup.fromInspector) {
        if (state.inspector?.threadId !== thread.id) return
        window.getSelection()?.removeAllRanges()
        insertInspectorQuote(followup)
      } else if (state.draft === null) openContinue(thread, followup.anchorId, followup.text)
      return
    }
    if (button.dataset.action === 'insert-quick-phrase' && button.dataset.quickPhrase !== undefined) insertQuickPhrase(button.dataset.quickPhrase)
    if (button.dataset.action === 'open-quick-phrase-editor') { state.quickPhraseEditorOpen = true; render() }
    if (button.dataset.action === 'close-quick-phrase-editor') { state.quickPhraseEditorOpen = false; render() }
    if (button.dataset.action === 'add-quick-phrase') {
      const editor = button.closest('.draft-quick-phrase-add')
      const input = editor?.querySelector('input')
      if (input instanceof HTMLInputElement && addQuickPhrase(input.value)) {
        render()
        window.setTimeout(() => document.querySelector('.draft-quick-phrase-add input')?.focus(), 0)
      }
    }
    if (button.dataset.action === 'remove-quick-phrase') {
      const index = Number(button.dataset.quickPhraseIndex)
      if (Number.isInteger(index) && index >= 0 && index < state.quickPhrases.length) {
        state.quickPhrases.splice(index, 1)
        persistQuickPhrases()
        render()
      }
    }
    if (button.dataset.action === 'toggle-sidebar') {
      if (mobileSidebar.matches) state.sidebarDrawerOpen = !state.sidebarDrawerOpen
      else {
        state.sidebarCollapsed = !state.sidebarCollapsed
        saveLayoutPreference(SIDEBAR_COLLAPSED_KEY, state.sidebarCollapsed)
      }
      render()
      button.focus({ preventScroll: true })
      return
    }
    if (button.dataset.action === 'close-card-inspector') { closeCardInspector(); return }
    if (button.dataset.action === 'retry-bodies') {
      bodyLoader.retry()
      refreshCardInspector()
      updateRegionStatus()
      return
    }
    if (button.dataset.action === 'clear-mesh') { meshSelection.clear(); render(); return }
    if (button.dataset.action === 'compose-mesh') { openMergeComposer(); return }
    if (button.dataset.action === 'create-session') openNewSession()
    if (button.dataset.action === 'open-current' && state.currentDsh?.geminiUrl) post('synapse:open-session', { geminiUrl: state.currentDsh.geminiUrl })
    if (button.dataset.action === 'select-thread' && thread !== undefined) {
      if (state.focusedThreadId !== null && state.draft !== null) return setError('请先完成或取消正在编辑的追问或分支')
      state.mapCardSessionSwitches.clear()
      state.activeId = thread.id
      state.selectedCardId = null
      state.inspector = null
      state.error = ''
      if (state.focusedThreadId !== null) setCanvasFocus(thread.id)
      else if (state.workspace !== null) revealConversationThread(conversationCards(state.workspace.threads), thread.id)
      render()
      // The state switch is instant, so the map has to show it: without this the
      // camera stayed on the previous conversation's cards (often thousands of
      // pixels away), and a click that worked looked like a dead button.
      queueActiveCardFocus()
      void loadThreadHistory(thread)
    }
    if (button.dataset.action === 'show-thread' && thread !== undefined) openCardInspector(thread, button.dataset.card)
    if (button.dataset.action === 'toggle-card-children' && button.dataset.card !== undefined) {
      const cardId = button.dataset.card
      const collapsing = !state.collapsedCardIds.has(cardId)
      if (collapsing && state.workspace !== null) {
        const allCards = conversationCards(state.workspace.threads)
        const nextCollapsed = new Set(state.collapsedCardIds).add(cardId)
        const visibleCards = conversationGraphView(scopedConversationCards(allCards, visibleThreads(state.workspace.threads)), nextCollapsed).cards
        const visibleIds = new Set(visibleCards.map(card => card.id))
        const draftParentId = draftPlacement(allCards)?.parent.id
        if (draftParentId !== undefined && !visibleIds.has(draftParentId)) return setError('请先完成或取消正在编辑的追问或分支')
        // The active session may be hidden too; only an unfinished draft
        // requires its source card to remain visible.
      }
      collapsing ? state.collapsedCardIds.add(cardId) : state.collapsedCardIds.delete(cardId)
      persistCollapsedCards()
      // Keep the viewport exactly where it is: folding is about hiding a
      // subtree, not about re-framing the canvas (moving the camera on every
      // fold is disorienting). Focus the handle without scrolling for a11y.
      render()
      window.setTimeout(() => document.querySelector(`[data-action="toggle-card-children"][data-card="${selectorValue(cardId)}"]`)?.focus({ preventScroll: true }), 0)
    }
    if (button.dataset.action === 'open-continue' && thread !== undefined) openContinue(thread, button.dataset.card)
    if (button.dataset.action === 'open-branch' && thread !== undefined) {
      const requestedSeq = button.dataset.seq ? Number(button.dataset.seq) : NaN
      const fallbackSeq = latestMessage(thread, 'assistant')?.sourceSeq
      const seq = Number.isInteger(requestedSeq) ? requestedSeq : fallbackSeq
      openBranch(thread, seq, button.dataset.card)
    }
    if (button.dataset.action === 'cancel-draft') {
      state.draft = null
      state.quickPhraseEditorOpen = false
      render()
      flushPendingProjectionRefresh()
    }
    if (button.dataset.action === 'toggle-message' && button.dataset.message !== undefined) { state.expandedMessageIds.has(button.dataset.message) ? state.expandedMessageIds.delete(button.dataset.message) : state.expandedMessageIds.add(button.dataset.message); render() }
    if (button.dataset.action === 'focus-thread' || button.dataset.action === 'show-workspace') {
      if (state.draft !== null) return setError('请先完成或取消正在编辑的追问或分支')
      if (button.dataset.action === 'focus-thread' && state.focusedThreadId !== null) return
      if (setCanvasFocus(button.dataset.action === 'show-workspace' ? null : state.activeId)) render()
    }
  } catch (error) { setError(error) }
})

app.addEventListener('change', event => {
  const quickPhrase = event.target instanceof Element ? event.target.closest('[data-quick-phrase-index]') : null
  if (quickPhrase instanceof HTMLInputElement) {
    updateQuickPhrase(Number(quickPhrase.dataset.quickPhraseIndex), quickPhrase.value)
    return
  }
  const select = event.target.closest('[data-action="select-workspace"]')
  if (!(select instanceof HTMLSelectElement)) return
  const choice = workspaceChoices().find(item => item.id === select.value)
  state.inspector = null
  if (choice) void openWorkspace(choice.id).catch(setError)
})
app.addEventListener('paste', event => {
  const editor = event.target.closest('.message-editor')
  if (!editor?.isContentEditable) return
  event.preventDefault()
  const text = event.clipboardData?.getData('text/plain')
  if (text) insertEditorContent(editor, document.createTextNode(text.replace(/\r\n?/g, '\n')))
})
app.addEventListener('drop', event => {
  if (event.target.closest('.message-editor')) event.preventDefault()
})
app.addEventListener('input', event => {
  const input = event.target
  if (input.matches?.('.message-editor')) syncEditor(input)
  else if (input instanceof HTMLTextAreaElement && input.closest('[data-draft]') && state.draft) state.draft.text = input.value
})
app.addEventListener('submit', event => {
  const form = event.target
  if (!(form instanceof HTMLFormElement)) return
  if (form.matches('[data-draft]')) { event.preventDefault(); void submitDraft(); return }
  if (!form.hasAttribute('data-compose')) return
  event.preventDefault()
  void submitInspector(form)
})

window.addEventListener('message', event => {
  if (event.origin !== GEMINI_ORIGIN || event.source !== window.parent || event.data?.source !== 'gemini-synapse') return
  const data = event.data
  if (data.type === 'synapse:escape' && !handleMapEscape()) post('synapse:close')
  if (data.type === 'synapse:map-opened' || data.type === 'synapse:map-visible') {
    const opening = data.type === 'synapse:map-opened'
    if (opening && 'session' in data) state.currentDsh = data.session
    state.mapVisible = true
    void (async () => {
      try {
        // Reload writes made while hidden, including snapshots saved by other tabs.
        if (state.workspace) await refreshProjection({ reopening: true })
        else await refreshSummaries()
      } catch (error) { setError(error) }
      if (!state.mapVisible) return
      // Reset the scope on each opening. Visibility updates leave the chosen scope in place.
      if (opening) {
        const current = currentDshThread(visibleThreads(state.workspace?.threads ?? []))
        if (current) state.activeId = current.id
        if (setCanvasFocus(current?.id ?? null, { preserveInspector: true }) && current) state.canvasNeedsCenter = true
        const resume = data.readerFollowup
        if (current && resume?.cardId?.startsWith(current.id + ':turn:')) {
          state.inspector = { threadId: current.id, cardId: resume.cardId,
            composer: { caret: null, sending: false } }
          state.selectedCardId = resume.cardId
        }
      }
      render()
      if (!opening) return
      const ready = () => {
        if (state.mapVisible && (app.firstElementChild || !recovery.hidden)) post('synapse:map-ready', { openId: data.openId })
      }
      window.requestAnimationFrame(ready)
      window.setTimeout(ready, 120)
    })()
  }
  if (data.type === 'synapse:map-closed') pauseMapBodies()
  if (data.type === 'synapse:theme') {
    hostTheme = data.dark === true ? 'dark' : 'light'
    applyPreferences()
  }
  if (data.type === 'synapse:current-session') {
    const previousId = state.currentDsh?.id
    state.currentDsh = data.session ?? null
    if (state.mapVisible && state.currentDsh?.id !== previousId && canReplaceView()) render()
  }
  if (data.type === 'synapse:sync-status' && typeof data.message === 'string') showSyncDiagnostic(data.message)
  if (data.type === 'synapse:live-reply' && state.mapVisible && !document.hidden) applyGeminiLiveReply(data)
  if (data.type === 'synapse:session-snapshot') void persistHostSnapshot(data).catch(setError)
  if (data.type === 'synapse:command-result') settleRpc(data.requestId, data)
  if (data.type === 'synapse:bridge-error') {
    settleRpc(data.requestId, undefined, new Error(data.message))
    if (data.requestId === undefined) setError(data.message)
  }
})

function liveReplyMatches(live, user) {
  if (!live || !user) return false
  if (live.turnId && (live.turnId === user.turnId || user.turnIdAliases?.includes(live.turnId))) return true
  const fold = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
  return Boolean(live.user && fold(live.user) === fold(user.geminiPrompt ?? user.text))
}

function applyGeminiLiveReply({ sessionId, running, text, user, turnId }) {
  const thread = state.workspace?.threads.find(item => item.geminiSessionId === sessionId)
  if (!thread || typeof text !== 'string') return
  const previous = state.liveReplies.get(sessionId)
  if (previous?.text === text && previous.running === running && previous.user === user && previous.turnId === turnId) return
  const live = { running, text, user, turnId }
  state.liveReplies.set(sessionId, live)
  if (!running) {
    // The terminal DOM event may arrive before the store transaction commits.
    // Paint the terminal preview now and reconcile with the durable projection.
    state.pendingProjectionRefresh = true
    flushPendingProjectionRefresh()
  }
  if (!canReplaceView()) return
  const card = canvasGraphCache?.latestByThread.get(thread.id)
  if (!card || (card.answer && !card.answer.pending && Number.isSafeInteger(card.answer.sourceSeq)) ||
      !liveReplyMatches(live, card.questionMessage)) return
  card.answer = { ...card.answer, kind: 'assistant', text, pending: running, at: card.answer?.at ?? new Date().toISOString() }
  if (state.inspector?.cardId === card.id) refreshCardInspector()
  if (!state.canvasCardsById?.has(card.id)) return
  regionDirtyCards.add(card.id)
  syncCanvasViewport()
}

post('synapse:request-current')

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearViewCaches(); state.liveReplies.clear(); hideSelectionFollowup(); releaseRenderedBodies() }
  else if (state.mapVisible) { post('synapse:request-current'); render(); flushPendingProjectionRefresh() }
})
window.addEventListener('pagehide', pauseMapBodies)
window.addEventListener('pageshow', event => {
  if (event.persisted && window.parent === window) { state.mapVisible = true; render() }
})
let polling = false
let projectionPollFailures = 0
let projectionPollAfter = 0
let projectionPollWorkspaceId = null
let projectionPollError = ''
async function pollProjection() {
  if (polling || !state.mapVisible || document.hidden || state.workspaceLoadBusy || !canReplaceView()) return
  const targetWorkspaceId = () => state.workspace?.id ?? null
  const workspaceId = targetWorkspaceId()
  if (workspaceId !== projectionPollWorkspaceId) {
    projectionPollWorkspaceId = workspaceId
    projectionPollFailures = 0
    projectionPollAfter = 0
  }
  if (Date.now() < projectionPollAfter) return
  polling = true
  try {
    await refreshProjection()
    projectionPollFailures = 0
    projectionPollAfter = 0
    if (projectionPollError !== '' && state.error === projectionPollError) {
      state.error = ''
      if (canReplaceView()) render()
    }
    projectionPollError = ''
  } catch (error) {
    projectionPollFailures += 1
    projectionPollAfter = Date.now() + Math.min(30_000, 1_000 * 2 ** Math.min(projectionPollFailures, 5))
    // An old workspace request cannot put an error over a newer user choice.
    if (workspaceId === targetWorkspaceId()) {
      const message = `自动刷新失败：${error instanceof Error ? error.message : String(error)}`
      if (projectionPollError !== message) {
        const mayShowError = state.error === '' || state.error === projectionPollError
        projectionPollError = message
        if (mayShowError) {
          state.error = message
          if (canReplaceView()) render()
        }
      }
    }
  } finally { polling = false }
}
void pollProjection()
window.setInterval(() => { void pollProjection() }, 1500)
window.addEventListener('resize', () => {
  syncReaderResizeHandle()
  syncCanvasViewport({ immediate: true })
})
