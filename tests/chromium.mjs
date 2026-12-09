import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function findBrowser() {
  if (process.env.SYNAPSE_BROWSER) return process.env.SYNAPSE_BROWSER
  const windows = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
  return [...windows.map(dir => join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ...windows.map(dir => join(dir, 'Google', 'Chrome for Testing', 'Application', 'chrome.exe')),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync)
}

export async function until(check, description, timeout = 10_000) {
  const end = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await delay(60)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for ' + description)
}

class Cdp {
  id = 0
  pending = new Map()
  listeners = new Map()

  constructor(url) {
    this.socket = new WebSocket(url)
    this.open = new Promise((done, fail) => {
      this.socket.addEventListener('open', done, { once: true })
      this.socket.addEventListener('error', fail, { once: true })
    })
    this.socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data)
      if (message.id) {
        const request = this.pending.get(message.id)
        if (!request) return
        this.pending.delete(message.id)
        if (message.error) request.fail(new Error(request.method + ': ' + message.error.message))
        else request.done(message.result)
      } else {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params, message.sessionId)
      }
    })
    this.socket.addEventListener('close', () => {
      for (const { fail } of this.pending.values()) fail(new Error('Chromium closed'))
      this.pending.clear()
    })
  }

  async send(method, params = {}, sessionId) {
    await this.open
    const id = ++this.id
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        fail(new Error('Chromium command timed out: ' + method))
      }, 10_000)
      this.pending.set(id, {
        method,
        done: value => { clearTimeout(timer); done(value) },
        fail: error => { clearTimeout(timer); fail(error) },
      })
      this.socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) ?? []
    this.listeners.set(method, [...listeners, listener])
  }

  async target(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true })
    const send = (method, params) => this.send(method, params, sessionId)
    return {
      send, sessionId,
      async evaluate(expression) {
        const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
        return result.result.value
      },
    }
  }
}

export async function withBrowser(binary, extension, test) {
  const temp = await realpath(tmpdir())
  const profile = await realpath(await mkdtemp(join(temp, 'gemini-synapse-test-')))
  assert.equal(dirname(profile), temp)
  let browser, child, errors = ''
  try {
    child = spawn(binary, [
      '--headless=new', '--remote-debugging-port=0', '--disable-extensions-except=' + extension,
      '--load-extension=' + extension, '--user-data-dir=' + profile, '--window-size=1400,1000',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--enable-logging=stderr', '--disable-gpu',
      '--disable-component-update', '--disable-sync', '--disable-features=Translate',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
      // The fixture runs offline with a fresh profile. Windows and root CI
      // can already be in an outer sandbox that blocks Chromium's broker.
      ...(process.platform === 'win32' || process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let spawnError
    child.once('error', error => { spawnError = error })
    child.stderr.on('data', data => { errors = (errors + data).slice(-3000) })
    const port = await until(async () => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null) throw new Error('Chromium exited: ' + errors)
      return readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
    }, 'Chromium debugging endpoint').catch(error => { throw new Error(error.message + '\n' + errors, { cause: error }) })
    const [number, path] = port.trim().split(/\r?\n/)
    browser = new Cdp('ws://127.0.0.1:' + number + path)
    await test(browser, profile)
  } finally {
    if (browser?.socket.readyState === WebSocket.OPEN) {
      await browser.send('Browser.close').catch(() => {})
      browser.socket.close()
    }
    if (child?.pid && child.exitCode === null) {
      await until(() => child.exitCode !== null || child.signalCode !== null, 'Chromium shutdown', 3000).catch(() => child.kill())
    }
    assert.equal(dirname(resolve(profile)), temp)
    await rm(profile, { force: true, recursive: true, maxRetries: 15, retryDelay: 100 })
  }
}

export async function clickAt(page, x, y) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x, y })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x, y })
}

export async function click(page, target, selector, description = selector) {
  const getPoint = async selector => {
    function hitPoint() {
      const element = document.querySelector(selector)
      if (!element || element.disabled || getComputedStyle(element).visibility !== 'visible') return null
      const rect = element.getBoundingClientRect()
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      return element.contains(document.elementFromPoint(x, y)) ? [x, y] : null
    }
    const before = hitPoint()
    if (!before) return null
    // Let layout/camera changes and the compositor reach the same frame.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const after = hitPoint()
    return after?.every((coordinate, index) => coordinate === before[index]) ? after : null
  }
  const coords = await until(() => target.evaluate('(' + getPoint + ')(' + JSON.stringify(selector) + ')'), description)
  await clickAt(page, ...coords)
}

export async function hostButton(page, label) {
  const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true })
  const find = (node, match) => match(node) ? node : [...(node.children ?? []), ...(node.shadowRoots ?? [])]
    .map(child => find(child, match)).find(Boolean)
  const host = find(root, node => node.attributes?.includes('gemini-synapse-host'))
  const button = host && find(host, node => node.nodeName === 'BUTTON' && node.children?.some(child => child.nodeValue === label))
  if (!button) return false
  try {
    const { model } = await page.send('DOM.getBoxModel', { nodeId: button.nodeId })
    const [left, top, , , right, bottom] = model.content
    return [(left + right) / 2, (top + bottom) / 2]
  } catch { return false }
}
