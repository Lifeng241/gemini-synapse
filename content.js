// Host switch and iframe handshake adapted from dsh-synapse/client.js (MIT).
// Gemini selectors and rich-editor insertion adapted from the local Canvas Chat bridge.
(() => {
  'use strict'

  const GEMINI = 'https://gemini.google.com'
  const MAP_URL = chrome.runtime.getURL('map.html')
  const MAP_ORIGIN = new URL(MAP_URL).origin
  const SOURCE = 'gemini-synapse'
  const POSITION_KEY = SOURCE + ':switch-position:v1'
  const MAP_LAUNCH_KEY = SOURCE + ':map-launch:v1'
  const LAUNCH_TTL = 60 * 60 * 1000
  const EDITOR_TIMEOUT = 15_000
  const PAUSE = 200
  const byId = id => document.getElementById(id)
  if (window.top !== window || byId('gemini-synapse-host')) return

  const root = document.createElement('div')
  root.id = 'gemini-synapse-host'
  const shadow = root.attachShadow({ mode: 'closed' })
  const style = document.createElement('style')
  style.textContent = [
    ':host{all:initial;font:14px system-ui,sans-serif;color:#202124;--surface:#fff;--border:#d8dee9;--accent:#1559ba;--tint:#e8f0fe;--backdrop:#f5f7fa}',
    ':host([data-dark]){color:#e8eaed;--surface:#202124;--border:#4c5157;--accent:#b9d2ff;--tint:#293952;--backdrop:#17191d}',
    'button{font:inherit;color:inherit;cursor:pointer}button:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    '.pill{position:fixed;z-index:2147483647;top:8px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:3px;padding:3px;background:var(--surface);border:1px solid var(--border);border-radius:999px;box-shadow:0 2px 10px #0003;user-select:none;white-space:nowrap}',
    '.pill button{min-height:25px;border:0;border-radius:999px;background:transparent;padding:0 9px;font-size:12px;font-weight:650}',
    '.pill button:hover,.pill button[aria-pressed=true]{background:var(--tint);color:var(--accent)}.pill .grip{padding:0 5px;touch-action:none;cursor:grab}.pill .grip:active{cursor:grabbing}',
    '.overlay{position:fixed;z-index:2147483646;inset:0;background:var(--backdrop)}.overlay[hidden]{display:none}.overlay.is-opening{visibility:hidden}.overlay iframe{width:100%;height:100%;display:block;border:0}',
    '.banner{position:fixed;z-index:2147483647;bottom:16px;left:50%;transform:translateX(-50%);width:max-content;box-sizing:border-box;max-width:calc(100vw - 24px);background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:12px 16px;box-shadow:0 3px 18px #0004}',
    '.banner[hidden]{display:none}.banner p{margin:0 0 8px}.banner button{background:var(--tint);color:var(--accent);border:0;border-radius:8px;padding:5px 8px;margin-right:6px}.banner textarea{display:block;width:100%;box-sizing:border-box;margin:6px 0;font:inherit;max-height:32vh}',
  ].join('\n')
  shadow.append(style)

  const pill = document.createElement('div')
  pill.className = 'pill'
  pill.setAttribute('role', 'group')
  pill.setAttribute('aria-label', 'Gemini Synapse · 对话 ⇄ 地图')
  function makeButton(text, title = text) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text
    button.title = title
    return button
  }
  const grip = makeButton('⠿', '移动开关 · 双击重置 · 方向键微调')
  grip.className = 'grip'
  grip.setAttribute('aria-label', grip.title)
  const conversationButton = makeButton('对话')
  const mapButton = makeButton('地图')
  conversationButton.setAttribute('aria-pressed', 'true')
  mapButton.setAttribute('aria-pressed', 'false')
  const arrow = document.createElement('span')
  arrow.textContent = '⇄'
  arrow.setAttribute('aria-hidden', 'true')
  pill.append(grip, conversationButton, arrow, mapButton)
  const overlay = document.createElement('div')
  overlay.className = 'overlay'
  overlay.hidden = true
  const banner = document.createElement('aside')
  banner.className = 'banner'
  banner.hidden = true
  banner.setAttribute('aria-label', 'Gemini Synapse 状态')
  shadow.append(overlay, banner, pill)
  document.documentElement.append(root)

  let savedPosition = null
  try {
    const saved = JSON.parse(localStorage.getItem(POSITION_KEY))
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) savedPosition = saved
  } catch { /* Restricted local storage. */ }
  const clamp = (n, max) => Math.max(0, Math.min(n, max))
  function applyPosition() {
    if (!savedPosition) {
      pill.style.removeProperty('top')
      pill.style.removeProperty('left')
      pill.style.removeProperty('transform')
      return
    }
    pill.style.top = clamp(savedPosition.y, innerHeight - pill.offsetHeight) + 'px'
    pill.style.left = clamp(savedPosition.x, innerWidth - pill.offsetWidth) + 'px'
    pill.style.transform = 'none'
  }
  function savePosition() {
    try {
      if (savedPosition) localStorage.setItem(POSITION_KEY, JSON.stringify(savedPosition))
      else localStorage.removeItem(POSITION_KEY)
    } catch { /* The switch still works without persistence. */ }
  }
  let drag = null
  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    const { left, top } = pill.getBoundingClientRect()
    drag = { pointerId: event.pointerId, dx: event.clientX - left, dy: event.clientY - top }
    grip.setPointerCapture(event.pointerId)
  })
  grip.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointerId) return
    savedPosition = { x: clamp(event.clientX - drag.dx, innerWidth - pill.offsetWidth), y: clamp(event.clientY - drag.dy, innerHeight - pill.offsetHeight) }
    applyPosition()
  })
  grip.addEventListener('lostpointercapture', () => { drag = null; savePosition() })
  grip.addEventListener('dblclick', () => { savedPosition = null; applyPosition(); savePosition() })
  grip.addEventListener('keydown', event => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
    if (!direction) return
    event.preventDefault()
    event.stopPropagation()
    const step = event.shiftKey ? 20 : 5
    const { left, top } = pill.getBoundingClientRect()
    savedPosition = { x: clamp(left + direction[0] * step, innerWidth - pill.offsetWidth), y: clamp(top + direction[1] * step, innerHeight - pill.offsetHeight) }
    applyPosition()
    savePosition()
  })
  window.addEventListener('resize', applyPosition, { passive: true })
  applyPosition()

  let frame = null
  let frameOnline = false
  let mapInteractive = false
  let openId = 0
  let recoveryBanner = null
  let openTimer = 0
  function post(type, payload = {}) {
    if (!frameOnline || !frame?.contentWindow) return
    frame.contentWindow.postMessage({ source: SOURCE, type, ...payload }, MAP_ORIGIN)
  }
  function makeFrame() {
    if (frame) return
    frame = document.createElement('iframe')
    frame.title = 'Gemini Synapse · 网状思维地图'
    frame.allow = 'clipboard-read; clipboard-write'
    frame.src = MAP_URL
    overlay.append(frame)
  }
  function revealMap(id) {
    if (overlay.hidden || id !== openId || mapInteractive) return
    clearTimeout(openTimer)
    mapInteractive = true
    overlay.classList.remove('is-opening')
    frame?.focus()
  }
  function openMap() {
    if (!overlay.hidden) return
    recoveryBanner?.remove()
    recoveryBanner = null
    mapInteractive = false
    const id = ++openId
    lastDiagnostic = ''
    overlay.classList.add('is-opening')
    overlay.hidden = false
    mapButton.setAttribute('aria-pressed', 'true')
    conversationButton.setAttribute('aria-pressed', 'false')
    makeFrame()
    if (frameOnline) post('synapse:map-opened', { openId, session: identity(location.href) })
    refreshTheme(true)
    lastCommittedSignature = ''
    scheduleSnapshot(0)
    openTimer = window.setTimeout(() => {
      if (overlay.hidden || id !== openId || mapInteractive) return
      closeMap()
      for (const [syncId, request] of inFlight) {
        clearTimeout(request.timer)
        inFlight.delete(syncId)
      }
      frame?.remove()
      frame = null
      frameOnline = false
      recoveryBanner = document.createElement('aside')
      recoveryBanner.className = 'banner'
      const message = document.createElement('p')
      message.setAttribute('role', 'alert')
      message.textContent = '地图未能加载。你可以重试或继续使用 Gemini。'
      const retry = makeButton('重试地图')
      const dismiss = makeButton('关闭')
      retry.addEventListener('click', openMap)
      dismiss.addEventListener('click', () => { recoveryBanner.remove(); recoveryBanner = null })
      recoveryBanner.append(message, retry, dismiss)
      shadow.append(recoveryBanner)
      retry.focus()
    }, 5000)
  }
  function closeMap() {
    try { sessionStorage.removeItem(MAP_LAUNCH_KEY) } catch { /* Restricted session storage. */ }
    if (overlay.hidden) return
    clearTimeout(openTimer)
    overlay.hidden = true
    mapInteractive = false
    overlay.classList.remove('is-opening')
    mapButton.setAttribute('aria-pressed', 'false')
    conversationButton.setAttribute('aria-pressed', 'true')
    post('synapse:map-closed')
    conversationButton.focus({ preventScroll: true })
  }
  conversationButton.addEventListener('click', closeMap)
  mapButton.addEventListener('click', openMap)
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id && message?.type === 'synapse:toggle-map') {
      if (overlay.hidden) openMap()
      else closeMap()
    }
  })
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !overlay.hidden) {
      event.preventDefault()
      event.stopPropagation()
      if (mapInteractive) post('synapse:escape')
      else closeMap()
    }
  }, true)

  const mediaTheme = matchMedia('(prefers-color-scheme: dark)')
  let dark = null
  function detectDark() {
    for (const element of [document.body, document.documentElement]) {
      if (!element) continue
      const theme = String(element.getAttribute('data-theme') || element.getAttribute('theme') || '').toLowerCase()
      if (theme === 'dark' || element.matches('.dark, .dark-theme, .theme-dark')) return true
      if (theme === 'light' || element.matches('.light, .light-theme, .theme-light')) return false
    }
    const computed = document.body && getComputedStyle(document.body)
    if (computed?.colorScheme === 'dark' || computed?.colorScheme === 'light') return computed.colorScheme === 'dark'
    const rgb = computed?.backgroundColor.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/)
    return rgb ? 0.2126 * +rgb[1] + 0.7152 * +rgb[2] + 0.0722 * +rgb[3] < 128 : mediaTheme.matches
  }
  function refreshTheme(force = false) {
    const next = detectDark()
    if (!force && dark === next) return
    dark = next
    root.toggleAttribute('data-dark', dark)
    post('synapse:theme', { dark })
  }
  mediaTheme.addEventListener('change', () => refreshTheme(true))
  refreshTheme()

  function identity(raw) {
    let url
    try { url = new URL(raw) } catch { return null }
    if (url.origin !== GEMINI || url.username || url.password) return null
    const match = /^\/(?:u\/\d+\/)?(?:app\/([a-z0-9_-]+)|gem\/[a-z0-9_-]+\/([a-z0-9_-]+)|notebooks\/([a-z0-9_-]+)(?:\/([a-z0-9_-]+))?)\/?$/i.exec(url.pathname)
    if (!match || /^(?:create|new)$/i.test(match[3] ?? '')) return null
    return { id: match[1] ?? match[2] ?? match[4] ?? match[3], geminiUrl: GEMINI + url.pathname.replace(/\/$/, '') }
  }
  const normalize = value => String(value ?? '').replace(/[\s\u200b\u200e\u200f]+/g, ' ').trim()
  const visible = el => Boolean(el.getClientRects().length) && getComputedStyle(el).visibility === 'visible'
  const editorSelectors = [
    'rich-textarea [contenteditable="true"]', '.ql-editor[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'input-container [contenteditable="true"]', 'textarea',
  ]
  function findEditor() {
    for (const selector of editorSelectors) {
      const editor = [...document.querySelectorAll(selector)].find(el => visible(el) && !el.disabled && !el.readOnly)
      if (editor) return editor
    }
    return null
  }
  const buttonLabel = button => ['aria-label', 'title', 'data-tooltip', 'mattooltip'].map(attr => button.getAttribute(attr) || '').join(' ').trim()
  const stopButton = button => button.matches('.stop-button, [data-test-id="stop-button"]') || /^(?:stop(?:\s+generat\w*)?\b|停止(?:生成|回答)?|中止)/i.test(buttonLabel(button))
  function isGenerating() {
    return [...document.querySelectorAll('button, [role="button"]')].some(button => stopButton(button) && visible(button))
  }
  function findSendButton(editor) {
    const scope = editor.closest('input-container, .input-area, .input-area-container, .text-input-field') ?? document
    const buttons = [...new Set([...scope.querySelectorAll('button'), ...document.querySelectorAll('button.send-button, button[data-test-id="send-button"], button[aria-label^="Send"], button[aria-label^="发送"]')])]
    return buttons.find(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true' && !stopButton(button) && visible(button)
      && (button.matches('.send-button, [data-test-id="send-button"]') || /^(?:send|submit)(?:\s|$)|^(?:发送|提交)/i.test(buttonLabel(button))))
  }
  const USER_ROOT = 'user-query, [data-test-id="user-query"], .user-query-container, .query-content'
  const MODEL_BLOCKS = 'structured-content-container, .structured-content-container, .markdown-main-panel, [data-test-id="response-content"], .response-content, message-content, .model-response-text'
  const MODEL_ROOT = 'model-response, [data-test-id="model-response"], response-container, .response-container, ' + MODEL_BLOCKS
  const MODEL_BODY = MODEL_BLOCKS + ', .markdown, model-response-content, .collapsible-content-wrapper, response-element'
  const USER_BODY = '.query-text, [data-test-id="user-query-text"], .query-content, .user-query-text, .user-query-bubble-with-background, .query-bubble-anchor'
  const PROMPT_PROSE = '.query-text, .query-text-line, [data-test-id="user-query-text"], .user-query-text, .user-query-bubble-with-background'
  const PROSE = PROMPT_PROSE + ', message-content, response-element, .markdown, p'
  const stoppedLabel = /^(?:You stopped this response[.!]?|你已停止(?:此|这条)?回复[。！]?)$/i
  const speakerLabel = /^(?:You said|你说)[：:]?$/i
  const speakerPrefix = /^(?:You said|你说)(?:[：:]\s*|\s+)(?=\S)/i
  const OMIT = [
    'button, gem-icon-button, .luminous-actions-container, message-actions, .response-actions, [role="toolbar"]',
    '.citation-footer, sources-carousel-inline, source-footnote, source-inline-chip, .source-inline-chip-container, sources-list',
    'thinking-panel, thinking-overlay, model-thoughts, .thinking-panel, .thoughts-container, [data-test-id*="thought"]',
    '.model-response-label-announcer, .response-container-header, .response-container-footer, .response-footer',
    'model-response-disclaimers, freemium-rag-disclaimer, sensitive-memories-banner',
    // Gemini marks visible prompt lines aria-hidden and provides a separate screen-reader label.
    '.cdk-visually-hidden, .sr-only, .visually-hidden, [class*="visually-hidden"], [hidden]',
    '.screen-reader-user-query-label, .screen-reader-model-response-label',
    '.material-icons, .material-symbols-outlined, .material-symbols-rounded, .google-symbols',
    '.mdc-button__ripple, .mat-mdc-button-touch-target, svg, mat-icon, gem-icon, script, style, details',
  ].join(', ')
  const turnRoots = USER_ROOT + ', ' + MODEL_ROOT
  const composedParent = element => element.assignedSlot ?? element.parentElement ?? element.getRootNode().host
  function omitElement(element) {
    if (element.matches(OMIT)) return true
    if (!element.matches('[role="button"]')) return false
    // Luminous uses button semantics on expandable prose, including plain text inside the bubble.
    if (element.matches(PROSE) || element.querySelector(PROSE)) return false
    return !element.closest(PROMPT_PROSE) || !element.textContent.trim()
  }
  function isClipped(style) {
    return style.width === '1px' && style.height === '1px' && style.overflow === 'hidden' &&
      (/^rect\(0px(?:,? 0px){3}\)$/.test(style.clip) || /^inset\(50%(?: 50%){0,3}\)$/.test(style.clipPath))
  }
  function inClippedTree(element) {
    for (let node = element; node; node = composedParent(node)) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || isClipped(style)) return true
    }
    return false
  }
  function childrenOf(node) {
    if (node.shadowRoot) {
      observeConversation(node.shadowRoot)
      return node.shadowRoot.childNodes
    }
    if (node instanceof HTMLSlotElement) {
      const assigned = node.assignedNodes({ flatten: true })
      if (assigned.length) return assigned
    }
    return node.childNodes
  }
  function* elementsIn(node) {
    for (const child of childrenOf(node)) {
      if (!(child instanceof Element) || child === root || omitElement(child)) continue
      yield child
      yield* elementsIn(child)
    }
  }
  function hasVisibleBody(element) {
    if (omitElement(element)) return false
    if (visible(element)) return true
    for (const child of elementsIn(element)) if (visible(child)) return true
    if (getComputedStyle(element).display === 'contents' && getComputedStyle(element).visibility === 'visible') {
      const range = document.createRange()
      for (const child of childrenOf(element)) {
        if (child.nodeType !== Node.TEXT_NODE || !child.nodeValue.trim()) continue
        range.selectNodeContents(child)
        if (range.getClientRects().length) return true
      }
    }
    return false
  }
  function selectBody(element, selectors, assistant = false) {
    const blocks = new Map()
    for (const candidate of elementsIn(element)) {
      if (!candidate.matches(selectors) || !hasVisibleBody(candidate) || inClippedTree(candidate)) continue
      let covered = false
      for (let parent = composedParent(candidate); parent && parent !== element; parent = composedParent(parent)) {
        if (blocks.has(parent)) { covered = true; break }
      }
      if (covered) continue
      const text = cleanText(candidate, assistant)
      if (text) blocks.set(candidate, text)
    }
    if (!blocks.size && hasVisibleBody(element)) {
      const text = cleanText(element, assistant)
      if (text) blocks.set(element, text)
    }
    if (!blocks.size) return null
    const text = [...blocks.values()].join(assistant ? '\n\n' : '\n')
    return { element: blocks.keys().next().value, text: assistant ? text : text.replace(speakerPrefix, '') }
  }
  function cleanText(element, assistant = false) {
    if (!element) return ''
    // Walk the rendered tree without controls, preserving Markdown structure.
    let leading = true
    const isBlockResponse = (node, style) => node.nodeName === 'RESPONSE-ELEMENT' && (style ?? getComputedStyle(node)).display === 'block'
    const isBlock = node => /^(?:DIV|P|H[1-6]|PRE|TABLE|UL|OL|LI|SECTION|BLOCKQUOTE)$/.test(node.nodeName) || isBlockResponse(node)
    function collect(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue ?? ''
        if (text.trim()) leading = false
        if (assistant && /^[\t\r\n ]+$/.test(text) && text.includes('\n')) {
          if (!node.previousSibling || !node.nextSibling || isBlock(node.previousSibling) || isBlock(node.nextSibling)) return ''
          return ' '
        }
        return text
      }
      if (!(node instanceof Element) || omitElement(node)) return ''
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility !== 'visible' || isClipped(style)) return ''
      if (!assistant && leading && node.tagName === 'SPAN' && speakerLabel.test(node.textContent.trim()) &&
          node.matches('[aria-label], [role="presentation"], [class*="screen-reader"], [class*="sr-only"]')) return ''
      if (assistant && stoppedLabel.test(node.textContent.trim())) return ''
      if (node.tagName === 'BR') return '\n'
      if (node.tagName === 'PRE') return assistant ? '\n\n\x60\x60\x60\n' + (node.querySelector('code') ?? node).textContent.trimEnd() + '\n\x60\x60\x60\n\n' : node.textContent
      if (assistant && node.tagName === 'TABLE') {
        const rows = [...node.rows].map(row => [...row.cells].map(cell => cell.textContent.trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')))
        const rowText = row => '| ' + row.join(' | ') + ' |'
        return rows.length ? '\n\n' + [rowText(rows[0]), rowText(rows[0].map(() => '---')), ...rows.slice(1).map(rowText)].join('\n') + '\n\n' : ''
      }
      const text = [...childrenOf(node)].map(collect).join('')
      if (!assistant) return /^(P|DIV|LI)$/.test(node.tagName) ? text + '\n' : text
      if (!text.trim()) return ''
      if (/^H[1-6]$/.test(node.tagName)) return '\n\n' + '#'.repeat(Number(node.tagName[1])) + ' ' + text.trim() + '\n\n'
      if (node.tagName === 'LI') return '\n- ' + text.trim() + '\n'
      if (node.tagName === 'STRONG' || node.tagName === 'B') return text.trim() ? '**' + text.trim() + '**' : text
      if (node.tagName === 'CODE') return '\x60' + text + '\x60'
      return /^(P|DIV|UL|OL|BLOCKQUOTE|SECTION)$/.test(node.tagName) || isBlockResponse(node, style) ? text + '\n\n' : text
    }
    return collect(element).replace(/\n{3,}/g, '\n\n').trim()
  }
  const turnContainer = 'div.conversation-container'
  const sharedContainer = 'infinite-scroller, chat-history, main, [role="main"], body'
  const userIdAttributes = ['data-turn-id', 'data-message-id', 'data-query-id', 'data-user-query-id']
  function containingTurn(element) {
    for (let node = composedParent(element); node; node = composedParent(node)) {
      if (node.matches(turnContainer)) return node
      if (node.matches(sharedContainer)) break
    }
    return null
  }
  function stableTurnId(body, wrapper, container) {
    const end = container ?? wrapper
    for (let node = body; node; node = composedParent(node)) {
      if (node.matches(sharedContainer)) break
      for (const attribute of userIdAttributes) {
        const id = node.getAttribute(attribute)
        if (id && id.length <= 256) return id
      }
      if (/^(?:user-query|turn|message)[-_:].+/i.test(node.id) && node.id.length <= 256) return node.id
      if (node === end) break
    }
    return undefined
  }
  function extractTurns() {
    const turns = []
    const responses = []
    const accepted = new Set()
    const byContainer = new Map()
    for (const element of elementsIn(document)) {
      if (!element.matches(turnRoots) || inClippedTree(element)) continue
      let duplicate = false
      for (let node = element; node; node = composedParent(node)) {
        if (accepted.has(node)) { duplicate = true; break }
      }
      if (duplicate) continue
      const container = containingTurn(element)
      if (element.matches(USER_ROOT)) {
        const body = selectBody(element, USER_BODY)
        if (!body) continue
        accepted.add(element)
        const turn = { user: body.text, assistant: '', turnId: stableTurnId(body.element, element, container),
          userElement: body.element, userRoot: element, container, responseElement: null }
        turns.push(turn)
        if (container) {
          if (!byContainer.has(container)) byContainer.set(container, [])
          byContainer.get(container).push(turn)
        }
      } else if (![...elementsIn(element)].some(node => node.matches(USER_ROOT))) {
        const body = selectBody(element, MODEL_BODY, true)
        if (!body) continue
        accepted.add(element)
        responses.push({ container, body, preceding: turns.at(-1) })
      }
    }
    // Resolve container-owned replies before the document-order fallback.
    responses.sort((a, b) => Number(Boolean(b.container)) - Number(Boolean(a.container)))
    for (const { container, body, preceding } of responses) {
      const owners = container ? byContainer.get(container) : null
      const turn = owners?.length === 1 ? owners[0] : owners?.includes(preceding) || !container ? preceding : null
      if (!turn || (!container && turn.container && turn.responseElement)) continue
      turn.assistant += (turn.assistant ? '\n\n' : '') + body.text
      turn.responseElement ??= body.element
    }
    const counts = new Map()
    for (const { turnId } of turns) if (turnId) counts.set(turnId, (counts.get(turnId) ?? 0) + 1)
    for (const turn of turns) if (counts.get(turn.turnId) > 1) turn.turnId = undefined
    return turns
  }

  let captureUrl = null
  let routeTurns = new Map()
  let previousRouteTurns = null
  function routeCapture(current, turns) {
    if (current?.geminiUrl !== captureUrl) {
      if (routeTurns.size) previousRouteTurns = routeTurns
      routeTurns = new Map()
      captureUrl = current?.geminiUrl
    }
    if (!current || !turns.length) return false
    // During SPA navigation Gemini can keep the old conversation mounted
    // after changing the address. Wait for those rendered prompts to leave.
    if (previousRouteTurns && turns.some(turn =>
      previousRouteTurns.get(turn.userRoot) === normalize(turn.user) ||
      (turn.container && previousRouteTurns.get(turn.container) === normalize(turn.user)))) return false
    previousRouteTurns = null
    routeTurns = new Map(turns.flatMap(turn => [[turn.userRoot, normalize(turn.user)],
      ...(turn.container ? [[turn.container, normalize(turn.user)]] : [])]))
    return true
  }
  function snapshot() {
    const current = identity(location.href)
    const extracted = current ? extractTurns() : []
    if (!routeCapture(current, extracted)) return current ? { ...current, turns: [], routePending: Boolean(previousRouteTurns) } : null
    const turns = extracted.map(({ user, assistant, turnId }) => ({ user, assistant, turnId }))
    const active = '.selected, .active, [aria-current="page"], [aria-current="true"], [aria-selected="true"]'
    const notebook = '.notebook-title, [data-test-id="notebook-title"], .notebook-name'
    const titleSelectors = [
      '.conversation.selected .conversation-title, [aria-current="page"] .conversation-title, main [data-test-id="conversation-title"]',
      ':is(' + notebook + '):is(header *, main *, [role="banner"] *)',
      ':is(' + active + ') :is(' + notebook + '), :is(' + notebook + '):is(' + active + ')',
    ]
    const selectedTitle = titleSelectors.flatMap(selector => [...document.querySelectorAll(selector)])
      .filter(visible).map(element => cleanText(element)).find(Boolean)
    const pageTitle = document.title.replace(/^Google Gemini$|^Gemini$|\s*[-–|·]\s*(?:Google )?Gemini$/i, '').trim()
    return { ...current, title: selectedTitle || pageTitle || turns[0]?.user.slice(0, 100), turns, isGenerating: isGenerating(), observedAt: observedAt = Math.max(Date.now(), observedAt + 1) }
  }

  let snapshotTimer = 0
  let snapshotQueuedAt = 0
  let lastLocation = location.href
  let lastSessionSignature = ''
  let lastCommittedSignature = ''
  let lastSnapshotAt = 0
  let lastSnapshotIncomplete = false
  let lastFullWrite = 0
  let nextSyncId = 0
  const inFlight = new Map()
  let lastDiagnostic = ''
  let failedCapture = null
  let lastAckId = 0
  let retryTimer = 0
  let latestStoreRevision = ''
  let observedAt = 0
  let editedBinding = null
  function syncStatus(message) {
    if (!frameOnline || overlay.hidden || message === lastDiagnostic) return
    lastDiagnostic = message
    post('synapse:sync-status', { message })
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  function scheduleSnapshot(ms = 280) {
    const now = Date.now()
    snapshotQueuedAt ||= now
    clearTimeout(snapshotTimer)
    snapshotTimer = setTimeout(() => {
      snapshotQueuedAt = 0
      void publishSnapshot().catch(reportFailure)
    }, Math.max(0, Math.min(ms, 1000 - (now - snapshotQueuedAt))))
  }
  function reportFailure(error) { console.warn('Gemini Synapse:', error?.message ?? error) }

  function launchPromptKey(value) {
    const text = String(value ?? '').normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    return normalize(/^(?:>[ \t]*)?引用:[ \t]*(?:\r?\n|$)/.test(text) ? text.replace(/^[ \t]*>[ \t]*/gm, '') : text)
  }
  function launchTurnIndex(current, record) {
    if (!current?.turns.length || !record || record.phase === 'waiting') return -1
    const prompt = launchPromptKey(record.packagedPrompt)
    if (record.mode !== 'continue') {
      return current.id !== record.sourceSessionId && launchPromptKey(current.turns[0]?.user) === prompt ? 0 : -1
    }
    if (current.geminiUrl !== record.targetUrl) return -1
    if (!Array.isArray(record.knownTurns)) {
      return launchPromptKey(current.turns[record.turnCount]?.user) === prompt ? record.turnCount : -1
    }
    const knownIds = new Set(record.knownTurns.map(turn => turn.turnId).filter(Boolean))
    const knownPrompts = record.knownTurns.map(turn => launchPromptKey(turn.prompt))
    const before = knownPrompts.filter(key => key === prompt).length
    const matches = current.turns.flatMap((turn, index) => launchPromptKey(turn.user) === prompt ? [index] : [])
    if (!matches.length) return -1
    const index = matches.at(-1)
    const candidate = current.turns[index]
    if (candidate.turnId && knownIds.has(candidate.turnId)) return -1
    if (matches.length > before) return index
    // With virtualization, a new occurrence can replace an old visible one.
    // A known predecessor and a new ID provide evidence independent of index.
    const otherPrompts = new Set(knownPrompts.filter(key => key !== prompt))
    if (candidate.turnId && current.turns.slice(0, index).some(turn =>
      knownIds.has(turn.turnId) || otherPrompts.has(launchPromptKey(turn.user)))) return index
    return -1
  }
  function launchMatches(current, record) {
    return launchTurnIndex(current, record) >= 0
  }
  function markCaptureFailed(request) {
    const count = failedCapture?.signature === request.signature ? failedCapture.count + 1 : 1
    const wait = Math.min(15_000, 500 * 2 ** Math.min(count - 1, 5))
    failedCapture = { signature: request.signature, count, until: Date.now() + wait }
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => scheduleSnapshot(0), wait)
  }
  function retrySync(request, message, currentAck) {
    if (!currentAck) {
      if (request.requestId) commandError(request.requestId, '同步请求已过期，请重试。')
      else if (identity(location.href)?.id === request.sessionId) scheduleSnapshot(0)
      return
    }
    syncStatus(message)
    if (!request.requestId) {
      markCaptureFailed(request)
      return
    }
    if (request.attempt === 0) {
      setTimeout(() => {
        if (identity(location.href)?.id === request.sessionId) {
          void publishSnapshot({ requestId: request.requestId, latestOnly: request.latestOnly, realignSessionId: request.realignSessionId, attempt: 1 })
            .catch(error => commandError(request.requestId, error.message))
        } else commandError(request.requestId, 'Gemini 对话已切换，请重新同步。')
      }, 450)
    } else commandError(request.requestId, message)
  }
  async function publishSnapshot({ requestId, latestOnly = false, realignSessionId, attempt = 0 } = {}) {
    await pendingReady
    checkNavigation()
    if (overlay.hidden && !pending && !identity(location.href)) return
    const current = snapshot()
    lastSnapshotAt = Date.now()
    lastSnapshotIncomplete = current?.isGenerating === true || current?.turns.at(-1)?.assistant === ''
    const manual = typeof requestId === 'string'
    if (manual && realignSessionId && current?.id !== realignSessionId) {
      commandError(requestId, 'Gemini 对话已切换，请重新同步。')
      return
    }
    const sessionSignature = JSON.stringify([current?.id, current?.title, current?.isGenerating])
    if (frameOnline && sessionSignature !== lastSessionSignature) {
      lastSessionSignature = sessionSignature
      post('synapse:current-session', { session: current ? { id: current.id, title: current.title, geminiUrl: current.geminiUrl } : null })
    }
    const recovering = manual && realignSessionId === current?.id && !latestOnly
    if (recovering && pending && (pending.targetUrl === current?.geminiUrl ||
        (pending.mode === 'new' && current?.id !== pending.sourceSessionId && ['clicked', 'submitted', 'filled', 'fallback'].includes(pending.phase)))) {
      await clearLaunch(pending.id)
      if (identity(location.href)?.id !== current.id) { commandError(requestId, 'Gemini 对话已切换，请重新同步。'); return }
    }
    // Let send confirmation persist before a matching turn can be saved
    // without its launch metadata.
    if (!manual && pending?.phase === 'clicked' && launchMatches(current, pending)) { scheduleSnapshot(); return }
    const record = !recovering && pending && ['submitted', 'filled', 'fallback'].includes(pending.phase) &&
      Date.now() - pending.createdAt < LAUNCH_TTL ? pending : null
    const launchIndex = launchTurnIndex(current, record)
    const exactMatch = launchIndex >= 0
    const editedCandidate = !exactMatch && current?.turns[0] && record?.mode === 'new'
      && ['filled', 'fallback'].includes(record.phase) && current.id !== record.sourceSessionId
    const approved = editedCandidate && editedBinding?.id === record.id && editedBinding.sessionId === current.id
      && editedBinding.prompt === normalize(current.turns[0].user)
    const matched = exactMatch || approved
    if (editedCandidate && !approved) {
      if (banner.dataset.editedSession !== current.id || banner.hidden) {
        showBanner('首条提示词已编辑。请选择是否收录到待处理的分支。', [
          ['将当前对话绑定到待收录分支', () => {
            if (pending?.id !== record.id || identity(location.href)?.id !== current.id) return
            editedBinding = { id: record.id, sessionId: current.id, prompt: normalize(snapshot()?.turns[0]?.user) }
            showBanner('已选择绑定，等待 Gemini 首条回复。', [
              ['放弃待收录分支', () => { void clearLaunch(record.id).catch(reportFailure) }],
            ])
            scheduleSnapshot(0)
          }],
          ['放弃待收录分支', () => { void clearLaunch(record.id).then(() => scheduleSnapshot(0)).catch(reportFailure) }],
        ])
        banner.dataset.editedSession = current.id
      }
      const message = 'Gemini 会话 ' + current.id + ' · 提取 ' + current.turns.length + ' 轮 · 等待选择分支绑定。'
      syncStatus(message)
      if (manual) commandError(requestId, message)
      return
    }
    if (current?.turns.length && frameOnline && !overlay.hidden) {
      const tail = current.turns.at(-1)
      post('synapse:live-reply', { sessionId: current.id, text: tail.assistant, user: tail.user, turnId: tail.turnId, running: current.isGenerating })
    }
    if (!current?.turns.length || (latestOnly && !current.turns.at(-1).assistant)) {
      const message = current
        ? 'Gemini 会话 ' + current.id + ' · ' + (current.turns.length ? '最新回复尚未生成。' : '未提取到对话（0 轮）。请等对话加载后，点击「同步当前对话」重试。')
        : '当前页面没有打开 Gemini 对话。'
      syncStatus(message)
      if (manual) commandError(requestId, message)
      return
    }
    makeFrame()
    if (!frameOnline) return
    const launch = approved ? { ...record, userQuestion: current.turns[0].user }
      : matched ? { ...record, visibleIndex: launchIndex } : undefined
    const signature = JSON.stringify([current.id, current.title, current.turns, current.isGenerating, launch?.id])
    if (!manual) {
      if (signature === lastCommittedSignature) return
      if (failedCapture?.signature === signature && Date.now() < failedCapture.until) return
      if ([...inFlight.values()].some(request => request.signature === signature || (launch && request.launchId === launch.id))) return
      if (current.isGenerating && !matched && Date.now() - lastFullWrite < 1200) { scheduleSnapshot(600); return }
      lastFullWrite = Date.now()
    }
    const syncId = ++nextSyncId
    const stage = 'Gemini 会话 ' + current.id + ' · 提取 ' + current.turns.length + ' 轮 · '
    syncStatus(stage + (attempt ? '正在重试保存…' : '正在保存…'))
    const request = { requestId, signature, launchId: launch?.id, latestOnly, realignSessionId,
      sessionId: current.id, attempt, stage, revision: latestStoreRevision }
    request.timer = setTimeout(() => {
      inFlight.delete(syncId)
      const currentAck = syncId === nextSyncId && identity(location.href)?.id === request.sessionId
      retrySync(request, stage + '保存超时。', currentAck)
    }, 7_000)
    inFlight.set(syncId, request)
    post('synapse:session-snapshot', { syncId, snapshot: current, launch, manual, latestOnly, realign: recovering })
  }

  let pending = null
  let pendingKey
  let workingLaunch = false
  let readerFollowup = null
  const pendingReady = chrome.runtime.sendMessage({ type: 'synapse:tab-id' }).then(async response => {
    if (!Number.isInteger(response?.tabId)) return
    pendingKey = 'pendingLaunch:' + response.tabId
    pending = (await chrome.storage.local.get(pendingKey))[pendingKey] ?? null
    if (pending && Date.now() - pending.createdAt >= LAUNCH_TTL) await clearLaunch(pending.id)
    try {
      const mapLaunch = JSON.parse(sessionStorage.getItem(MAP_LAUNCH_KEY))
      if (pending?.stayInMap && mapLaunch?.stayInMap && mapLaunch.id === pending.id) {
        if (pending.readerCardId && launchPageReady(pending)) {
          readerFollowup = { cardId: pending.readerCardId, launchId: pending.id }
        }
        openMap()
      }
    } catch { /* Restricted session storage. */ }
    if (pending?.phase === 'fallback') showFallback(pending)
    if (pending?.phase === 'filled' && launchPageReady(pending)) {
      const editor = findEditor()
      if (editor && normalize(readEditor(editor)) === normalize(pending.packagedPrompt)) showFilled(pending)
    }
    void processLaunch().catch(reportFailure)
    scheduleSnapshot(0)
  }).catch(reportFailure)
  async function persistLaunch(record) {
    if (!pendingKey) throw new Error('无法访问此标签页的分支状态，请刷新 Gemini。')
    await chrome.storage.local.set({ [pendingKey]: record })
    pending = record
  }
  async function clearLaunch(id) {
    if (pending?.id !== id) return
    await chrome.storage.local.remove(pendingKey)
    if (pending?.id === id) {
      pending = null
      editedBinding = null
      banner.hidden = true
      try { sessionStorage.removeItem(MAP_LAUNCH_KEY) } catch { /* Restricted session storage. */ }
    }
  }
  function commandError(requestId, message) { post('synapse:bridge-error', { requestId, message }) }
  function commandResult(requestId, payload = {}) { post('synapse:command-result', { requestId, ...payload }) }

  function showBanner(message, buttons = [], prompt) {
    delete banner.dataset.editedSession
    banner.replaceChildren()
    const body = document.createElement('p')
    body.setAttribute('role', 'status')
    body.textContent = message
    banner.append(body)
    if (prompt) {
      const input = document.createElement('textarea')
      input.readOnly = true
      input.rows = 3
      input.value = prompt
      input.setAttribute('aria-label', '上下文提示词')
      banner.append(input)
    }
    for (const [label, action] of buttons) {
      const button = makeButton(label)
      button.addEventListener('click', action)
      banner.append(button)
    }
    const close = makeButton('关闭')
    close.addEventListener('click', () => { banner.hidden = true })
    banner.append(close)
    banner.hidden = false
  }
  function showFilled(record) {
    showBanner('已自动填入上下文，请按 Enter 或点击发送；回复后将自动连线到地图。', [
      ['取消待收录分支', () => { void clearLaunch(record.id).catch(reportFailure) }],
    ])
  }
  function showFallback(record, copied = false) {
    const message = copied ? '已复制上下文提示词，按 Ctrl+V 粘贴发送；回复后可在地图中一键收录。'
      : '无法自动发送。请复制下方上下文提示词，粘贴到 Gemini 输入框后发送。'
    showBanner(message, [
      ['复制提示词', () => { void copyFallback(record) }],
      ['取消待收录分支', () => { void clearLaunch(record.id).catch(reportFailure) }],
    ], copied ? undefined : record.packagedPrompt)
  }
  async function copyFallback(record) {
    try { await navigator.clipboard.writeText(record.packagedPrompt); showFallback(record, true) }
    catch { showFallback(record) }
  }

  const readEditor = editor => editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText || editor.textContent
  function insertText(editor, text) {
    editor.focus()
    if (editor instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, text)
    } else {
      const range = document.createRange()
      range.selectNodeContents(editor)
      const selection = getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      if (document.execCommand('insertText', false, text)) return
      editor.textContent = text
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
  }
  function launchPageReady(record) {
    const current = identity(location.href)
    return record.mode === 'continue' ? current?.geminiUrl === record.targetUrl
      : /^\/(?:u\/\d+\/)?app\/?$/.test(location.pathname) && !extractTurns().length
  }
  function sendConfirmed(record) {
    const turns = extractTurns()
    const expected = launchPromptKey(record.packagedPrompt)
    if (record.mode === 'continue') return launchMatches({ geminiUrl: identity(location.href)?.geminiUrl, turns }, record)
    return launchPromptKey(turns[0]?.user) === expected
  }
  async function processLaunch() {
    if (workingLaunch || !pending || !['waiting', 'clicked'].includes(pending.phase)) return
    let record = pending
    const freshPath = launchPageReady(record)
    if (!freshPath && record.phase !== 'clicked') return
    workingLaunch = true
    try {
      const deadline = Date.now() + EDITOR_TIMEOUT
      let editor = null
      if (record.phase === 'waiting') {
        while (Date.now() < deadline && pending?.id === record.id && launchPageReady(record)) {
          editor = findEditor()
          if (editor && !isGenerating()) break
          editor = null
          await delay(PAUSE)
        }
        if (pending?.id !== record.id) return
        const prompt = normalize(record.packagedPrompt)
        const knownTurns = extractTurns().map(turn => ({ turnId: turn.turnId, prompt: turn.user }))
        record = { ...record, turnCount: knownTurns.length, knownTurns }
        const draft = editor && normalize(readEditor(editor))
        if (!editor || (draft && draft !== prompt)) {
          await fallbackLaunch(record)
          return
        }
        try { insertText(editor, record.packagedPrompt) }
        catch { await fallbackLaunch(record); return }
        const sendDeadline = Math.min(deadline, Date.now() + 2500)
        while (Date.now() < sendDeadline && pending?.id === record.id && launchPageReady(record)) {
          editor = findEditor()
          if (!editor || normalize(readEditor(editor)) !== prompt) {
            await delay(PAUSE)
            continue
          }
          if (record.autoSend !== true) {
            editor.focus()
            record = { ...record, phase: 'filled' }
            await persistLaunch(record)
            showFilled(record)
            scheduleSnapshot(0)
            return
          }
          const send = !isGenerating() && findSendButton(editor)
          if (send) {
            // Persist before clicking because a full navigation can follow Send.
            record = { ...record, phase: 'clicked', clickedAt: Date.now() }
            await persistLaunch(record)
            if (launchPageReady(record) && send.isConnected && !send.disabled && !isGenerating() && normalize(readEditor(editor)) === normalize(record.packagedPrompt)) send.click()
            break
          }
          await delay(PAUSE)
        }
      }
      if (record.phase === 'clicked') {
        const confirmationDeadline = record.clickedAt + 5000
        while (pending?.id === record.id && Date.now() < confirmationDeadline && !sendConfirmed(record)) await delay(PAUSE)
        if (pending?.id !== record.id) return
        if (sendConfirmed(record)) {
          await persistLaunch({ ...record, phase: 'submitted' })
          scheduleSnapshot(0)
          return
        }
      }
      if (pending?.id === record.id) await fallbackLaunch(record)
    } finally { workingLaunch = false }
  }
  async function fallbackLaunch(record) {
    const fallback = { ...record, phase: 'fallback', stayInMap: false }
    await persistLaunch(fallback)
    closeMap()
    await copyFallback(fallback)
  }

  let registering = false
  function checkedLaunch(data) {
    const text = data.packagedPrompt ?? data.text
    const mode = data.type === 'synapse:send-message' ? 'continue' : 'new'
    const targetUrl = mode === 'continue' ? identity(data.geminiUrl)?.geminiUrl : undefined
    if (typeof text !== 'string' || !text.trim() || text.length > 12000 || (mode === 'continue' && !targetUrl)) throw new Error('待发送的 Gemini 提示词无效')
    if (data.type === 'synapse:fork-session' || data.type === 'synapse:merge-branch') {
      if (typeof data.parentThreadId !== 'string' || !Number.isSafeInteger(data.parentSeq)) throw new Error('来源卡片无效')
    }
    const stayInMap = data.stayInMap !== false && data.autoSend !== false
    return {
      id: crypto.randomUUID(), mode, targetUrl, workspaceId: data.workspaceId, parentThreadId: data.parentThreadId,
      parentSeq: data.parentSeq, knownTailSeq: mode === 'continue' && Number.isSafeInteger(data.knownTailSeq) ? data.knownTailSeq : undefined,
      extraParents: Array.isArray(data.extraParents) ? data.extraParents : [], position: data.position,
      packagedPrompt: text, userQuestion: data.userQuestion ?? text, title: data.title,
      quote: typeof data.quote === 'string' && data.quote.trim() ? data.quote : undefined,
      quotes: Array.isArray(data.quotes) ? data.quotes : undefined,
      segments: Array.isArray(data.segments) ? data.segments : undefined,
      readerCardId: mode === 'continue' && typeof data.readerCardId === 'string' ? data.readerCardId : undefined,
      replyToSeq: mode === 'continue' && Number.isSafeInteger(data.replyToSeq) ? data.replyToSeq : undefined,
      autoSend: stayInMap, stayInMap,
      createdAt: Date.now(), phase: 'waiting', sourceSessionId: identity(location.href)?.id,
    }
  }
  async function startLaunch(data) {
    if (registering) throw new Error('正在准备另一条 Gemini 消息。')
    registering = true
    try {
      await pendingReady
      if (pending && Date.now() - pending.createdAt < LAUNCH_TTL) {
        showBanner('本标签页已有待发送或待收录的分支。', [['取消旧分支', () => { if (pending) void clearLaunch(pending.id).catch(reportFailure) }]])
        throw new Error('此标签页已有待收录分支，请完成它或在对话中取消后重试。')
      }
      const record = checkedLaunch(data)
      await persistLaunch(record)
      if (record.stayInMap) {
        try { sessionStorage.setItem(MAP_LAUNCH_KEY, JSON.stringify({ id: record.id, stayInMap: true })) } catch { /* Restricted session storage. */ }
        syncStatus('正在通过 Gemini 发送…')
      } else closeMap()
      commandResult(data.requestId, { launchId: record.id })
      if (record.mode === 'continue' && launchPageReady(record)) {
        void processLaunch().catch(reportFailure)
      } else {
        // Leave the document only after its iframe can receive the command ACK.
        setTimeout(() => {
          const account = /^\/u\/\d+(?=\/)/.exec(location.pathname)?.[0] ?? ''
          const freshUrl = GEMINI + account + '/app'
          if (record.mode === 'new' && location.href === freshUrl) location.reload()
          else location.assign(record.targetUrl ?? freshUrl)
        }, 60)
      }
    } finally { registering = false }
  }

  let scrollTarget = null
  const SCROLL_KEY = SOURCE + ':scroll-target'
  try {
    scrollTarget = JSON.parse(sessionStorage.getItem(SCROLL_KEY))
    sessionStorage.removeItem(SCROLL_KEY)
  } catch { /* Session storage may be unavailable. */ }
  function scrollToTurn() {
    if (!scrollTarget) return
    if (scrollTarget.until < Date.now()) {
      if (identity(location.href)?.geminiUrl === scrollTarget.url && banner.hidden) {
        showBanner('目标消息未加载，已打开 Gemini 对话。', [['关闭', () => { banner.hidden = true }]])
      }
      scrollTarget = null
      return
    }
    if (identity(location.href)?.geminiUrl !== scrollTarget.url) return
    const turns = extractTurns()
    const byId = turns.filter(turn => scrollTarget.turnId && turn.turnId === scrollTarget.turnId)
    const matches = byId.length ? byId : turns.filter(turn => scrollTarget.user && normalize(turn.user) === normalize(scrollTarget.user))
    if (matches.length !== 1) return
    const [turn] = matches
    const element = scrollTarget.seq % 2 ? turn.responseElement ?? turn.userElement : turn.userElement
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    const target = visible(element) ? element : [...elementsIn(element)].find(visible)
    if (!target) return
    target.scrollIntoView({ block: 'center', behavior })
    scrollTarget = null
  }
  function openSession(data) {
    const destination = identity(data.geminiUrl)
    if (!destination) throw new Error('Gemini 对话地址无效。')
    closeMap()
    if (Number.isSafeInteger(data.seq)) scrollTarget = { url: destination.geminiUrl, seq: data.seq, turnId: data.turnId, user: data.user, until: Date.now() + 15_000 }
    else scrollTarget = null
    if (identity(location.href)?.geminiUrl === destination.geminiUrl) {
      scrollToTurn()
      if (scrollTarget) setTimeout(scrollToTurn, 15_050)
    }
    else {
      if (scrollTarget) {
        try { sessionStorage.setItem(SCROLL_KEY, JSON.stringify(scrollTarget)) } catch { /* Scrolling is optional after navigation. */ }
      }
      location.assign(destination.geminiUrl)
    }
  }
  window.addEventListener('message', event => {
    const data = event.data
    if (event.origin !== MAP_ORIGIN || event.source !== frame?.contentWindow || data?.source !== SOURCE) return
    switch (data.type) {
      case 'synapse:request-current': {
        const firstHandshake = !frameOnline
        frameOnline = true
        if (firstHandshake && !overlay.hidden) {
          post('synapse:map-opened', { openId, session: identity(location.href), readerFollowup })
          readerFollowup = null
        }
        lastSessionSignature = ''
        lastCommittedSignature = ''
        lastDiagnostic = ''
        refreshTheme(true)
        scheduleSnapshot(0)
        break
      }
      case 'synapse:map-ready': revealMap(data.openId); break
      case 'synapse:close': closeMap(); break
      case 'synapse:open-session':
        try { openSession(data) } catch (error) { commandError(data.requestId, error.message) }
        break
      case 'synapse:store-revision':
        if (typeof data.revision !== 'string' || data.revision === latestStoreRevision) break
        latestStoreRevision = data.revision
        failedCapture = null
        scheduleSnapshot(0)
        break
      case 'synapse:select-workspace':
        failedCapture = null
        lastCommittedSignature = ''
        scheduleSnapshot(0)
        break
      case 'synapse:sync-request':
        void publishSnapshot({ requestId: data.requestId, latestOnly: data.mode === 'latest', realignSessionId: data.realignSessionId }).catch(error => commandError(data.requestId, error.message))
        break
      case 'synapse:fork-session':
      case 'synapse:merge-branch':
      case 'synapse:create-session':
      case 'synapse:send-message':
        void startLaunch(data).catch(error => commandError(data.requestId, error.message))
        break
      case 'synapse:sync-complete':
      case 'synapse:sync-error': {
        const request = inFlight.get(data.syncId)
        if (!request) break
        clearTimeout(request.timer)
        inFlight.delete(data.syncId)
        const sameSession = identity(location.href)?.id === request.sessionId
        const currentAck = sameSession && data.syncId === nextSyncId
        const newestAck = sameSession && data.syncId > lastAckId
        if (newestAck) lastAckId = data.syncId
        if (data.type === 'synapse:sync-error') {
          retrySync(request, request.stage + data.message, currentAck)
        } else {
          const bound = !request.launchId || data.launchApplied || data.archived || data.suppressed
          const committed = bound && !data.stale && !data.unaligned && (data.stored || data.archived || data.suppressed)
          if (newestAck && committed && !request.latestOnly) {
            lastCommittedSignature = request.signature
            failedCapture = null
          }
          if (request.launchId && (data.launchApplied || data.archived)) {
            void clearLaunch(request.launchId).then(() => scheduleSnapshot(0)).catch(reportFailure)
          } else if (request.launchId && sameSession && !committed) {
            scheduleSnapshot()
          }
          const message = data.unaligned ? '可见轮次与已保存对话无法对齐。请加载更多历史消息后重试。'
            : data.archived ? '当前对话已归档。'
            : data.suppressed ? '当前对话已删除。可点击「同步当前对话」重新收录。'
            : data.stale ? '此快照已被更新的捕获取代。'
            : data.stored && !bound ? '对话已保存，正在重试绑定发送的消息。'
            : data.stored ? '已保存到会话 ' + data.threadId : '未提取到可收录的对话。'
          if (currentAck) {
            syncStatus(request.stage + message)
            if (!committed && !request.requestId) {
              if (request.revision !== latestStoreRevision) scheduleSnapshot(0)
              else markCaptureFailed(request)
            }
          } else if (sameSession && !committed && !request.requestId) scheduleSnapshot(0)
          if (request.requestId) {
            if (!sameSession) commandError(request.requestId, 'Gemini 对话已切换，请重新同步。')
            else if (data.unaligned) commandResult(request.requestId, { unaligned: true, sessionId: request.sessionId, message, diagnostics: data.diagnostics })
            else if (data.stored || data.archived) commandResult(request.requestId, {
              archived: data.archived, threadId: data.threadId, workspaceId: data.workspaceId,
            })
            else commandError(request.requestId, message)
          }
        }
        break
      }
    }
  })

  // Debounce DOM mutations, but cap the delay during continuous streaming.
  const conversationObserver = new MutationObserver(records => {
    if (records.every(record => record.target === root || root.contains(record.target))) return
    refreshTheme()
    scrollToTurn()
    scheduleSnapshot()
  })
  const observedTrees = new WeakSet()
  function observeConversation(tree) {
    if (observedTrees.has(tree)) return
    observedTrees.add(tree)
    conversationObserver.observe(tree, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'id', ...userIdAttributes, 'aria-label', 'aria-disabled', 'data-theme', 'theme', 'hidden'],
    })
  }
  observeConversation(document.documentElement)
  function checkNavigation() {
    if (lastLocation === location.href) return
    lastLocation = location.href
    const current = identity(lastLocation)
    if (current?.geminiUrl !== captureUrl) routeCapture(current, [])
    lastSnapshotIncomplete = false
    lastCommittedSignature = ''
    lastSessionSignature = ''
    lastDiagnostic = ''
    failedCapture = null
    clearTimeout(retryTimer)
    scrollToTurn()
    void processLaunch().catch(reportFailure)
    scheduleSnapshot(0)
  }
  window.addEventListener('popstate', checkNavigation)
  window.addEventListener('pageshow', () => { checkNavigation(); scrollToTurn(); scheduleSnapshot(0) })
  setInterval(() => {
    checkNavigation()
    const now = Date.now()
    if (scrollTarget?.until < now) scrollToTurn()
    const launchActive = pending && now - pending.createdAt < LAUNCH_TTL
    // A reply can finish without an observed mutation (e.g. visibility changes
    // via styles). Re-extract while the conversation may still be changing.
    if ((launchActive || lastSnapshotIncomplete) && now - lastSnapshotAt >= 1500 && identity(location.href)) scheduleSnapshot(0)
  }, 500)
  scrollToTurn()
  scheduleSnapshot(0)
})()
