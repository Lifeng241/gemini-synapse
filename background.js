const GEMINI = 'https://gemini.google.com'
const pendingKey = tabId => 'pendingLaunch:' + tabId

function onGemini(url) {
  try { return new URL(url).origin === GEMINI } catch { return false }
}

chrome.action.onClicked.addListener(async tab => {
  try {
    if (tab.id !== undefined && onGemini(tab.url)) {
      await chrome.tabs.sendMessage(tab.id, { type: 'synapse:toggle-map' })
    } else {
      await chrome.tabs.create({ url: GEMINI + '/app' })
    }
  } catch (error) {
    console.warn('Gemini Synapse: 无法打开地图。请刷新 Gemini 标签页后重试。', error)
  }
})

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'synapse:tab-id' || sender.frameId !== 0 || !onGemini(sender.url) || sender.tab?.id === undefined) return
  respond({ tabId: sender.tab.id })
})

chrome.tabs.onRemoved.addListener(tabId => { void chrome.storage.local.remove(pendingKey(tabId)).catch(console.warn) })
