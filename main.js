// tweetbar: post to X without the paid API by driving your real, logged-in
// Google Chrome through Apple Events (one background tab, reused).
const { app, BrowserWindow, Notification, dialog, globalShortcut, ipcMain, screen, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const http = require('http')
const { execFile } = require('child_process')
const { createDrafter } = require('./drafts')

const HOTKEY = 'CommandOrControl+Shift+X'
const API_PORT = 4777
const DRAFT_EVERY_MS = 60 * 60 * 1000

let ui, bar, drafter, handle = null, quitting = false
const cacheFile = () => path.join(app.getPath('userData'), 'tweets.json')
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json')
const settings = {
  read() { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) } catch { return {} } },
  write(patch) { try { fs.writeFileSync(settingsFile(), JSON.stringify({ ...settings.read(), ...patch })) } catch {} },
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// --- Chrome driver ----------------------------------------------------------

// Every x.com action navigates the same Chrome tab, so run them one at a time.
let chain = Promise.resolve()
const queued = fn => (chain = chain.catch(() => {}).then(fn))

// Other tools (Remotion, Puppeteer, Playwright) launch hidden copies of Chrome,
// and scripting "Google Chrome" by name can reach one of those instead of yours.
// So find your own Chrome's pid and script that process directly.
let chromePid = 0
const REAL_CHROME = /\/Google Chrome\.app\/Contents\/MacOS\/Google Chrome( |$)/
const AUTOMATED_CHROME = /--(headless|enable-automation|remote-debugging-port|remote-debugging-pipe)/

async function realChromePid() {
  if (chromePid) try { process.kill(chromePid, 0); return chromePid } catch {}
  const ps = await new Promise((resolve, reject) =>
    execFile('ps', ['-axo', 'pid=,command='], { maxBuffer: 1e7 }, (err, out) => (err ? reject(err) : resolve(out))))
  const line = ps.split('\n').find(l => REAL_CHROME.test(l) && !AUTOMATED_CHROME.test(l))
  if (!line) throw new Error('Open Google Chrome first')
  chromePid = Number(line.trim().split(' ')[0])
  return chromePid
}

// Runs a JavaScript for Automation script whose run() gets (chrome, ...args).
async function osa(script, ...args) {
  const pid = await realChromePid()
  const src = `function run([pid, ...args]) { return (${script})(Application(Number(pid)), ...args) }`
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', src, String(pid), ...args], (err, out, errOut) => {
      if (!err) return resolve(out.trim())
      const msg = String(errOut || err.message)
      if (msg.includes('turned off')) return reject(new Error('In Chrome, turn on View → Developer → Allow JavaScript from Apple Events'))
      if (msg.includes('-1743')) return reject(new Error('Allow tweetbar to control Chrome: System Settings → Privacy & Security → Automation'))
      if (msg.includes("can't be found")) chromePid = 0
      reject(new Error(msg.replace(/^.*execution error: (Error: )*/s, '').replace(/ \(-\d+\)$/, '').trim()))
    })
  })
}

// Chrome's scripting can't pick the profile for a new window, but a tab
// always belongs to its window's profile. So you pick one of your windows that
// is logged in to X, and we add one background tab at its end. That tab's id
// is saved and reused across reloads and restarts.
const NEED_PROFILE = 'NEED_PROFILE'

const GOTO = `(c, winId, tabId, url, sourceId) => {
  try {
    c.windows.byId(Number(winId)).tabs.byId(Number(tabId)).url = url
    return winId + ',' + tabId
  } catch (e) {}
  const w = c.windows.byId(Number(sourceId))
  if (!w.exists()) throw new Error('${NEED_PROFILE}')
  const prev = w.activeTabIndex()
  const t = c.Tab({ url })
  w.tabs.push(t)
  const id = t.id()
  w.activeTabIndex = prev
  return sourceId + ',' + id
}`

const EXEC = `(c, winId, tabId, js) => c.execute(c.windows.byId(Number(winId)).tabs.byId(Number(tabId)), { javascript: js })`

const CLOSE_TAB = `(c, winId, tabId) => { c.windows.byId(Number(winId)).tabs.byId(Number(tabId)).close() }`

// Lists your windows and whether each one's profile allows scripting.
const LIST_WINDOWS = `c => JSON.stringify(c.windows().map(w => {
  let scriptable = true
  try { c.execute(w.activeTab(), { javascript: '1' }) } catch (e) { if (/turned off/.test(e.message)) scriptable = false }
  return { id: w.id(), scriptable, tabs: w.tabs.length, title: w.activeTab().title() }
}))`

async function listChromeWindows() {
  return JSON.parse((await osa(LIST_WINDOWS)) || '[]').map(w => ({ ...w, id: Number(w.id) }))
}

const tabRef = () => settings.read().tab || { win: 0, tab: 0 }

async function closeOurTab() {
  const { win, tab } = tabRef()
  if (tab) await osa(CLOSE_TAB, String(win), String(tab)).catch(() => {})
  settings.write({ tab: null })
}

async function goto(url) {
  const { win, tab } = tabRef()
  const out = await osa(GOTO, String(win), String(tab), url, String(settings.read().sourceWindowId || 0))
  const [w, t] = out.split(',').map(Number)
  if (w !== win || t !== tab) settings.write({ tab: { win: w, tab: t } })
  await sleep(1000)
}

async function exec(js) {
  const { win, tab } = tabRef()
  const out = await osa(EXEC, String(win), String(tab), `JSON.stringify(${js}) ?? 'null'`)
  try { return JSON.parse(out) } catch { return null }
}

async function waitFor(js, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await exec(js)
    if (v) return v
    await sleep(400)
  }
  throw new Error('Timed out waiting for x.com')
}

// X's web app comes in two layouts: the old one (data-testid markers, Draft.js
// editor) and the late-2026 redesign (no testids, a plain textarea). Every
// selector below tries the old marker first, then the redesign's.
const NAV_ROUTES = ['home', 'explore', 'notifications', 'messages', 'search', 'settings', 'compose', 'i', 'jobs']
const DETECT_HANDLE = `(() => {
  const a = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')
  if (a) return a.getAttribute('href').slice(1)
  // Redesign: your profile is the one nav link that is a bare /<handle>.
  const own = [...document.querySelectorAll('nav a[href]')].map(a => a.getAttribute('href'))
    .find(h => /^\\/[A-Za-z0-9_]{1,15}$/.test(h) && !${JSON.stringify(NAV_ROUTES)}.includes(h.slice(1).toLowerCase()))
  if (own) return own.slice(1)
  // Logged out, /home redirects to the "/" landing page (or a login flow).
  const landing = location.pathname === '/' && document.body.innerText.trim().length > 20
  if (landing || /login|\\/i\\/flow/.test(location.pathname)) return '__LOGGED_OUT__'
  return null
})()`

async function detectHandle() {
  await goto('https://x.com/home')
  const h = await waitFor(DETECT_HANDLE, 20000)
  handle = h === '__LOGGED_OUT__' ? null : h
  return handle
}

// Finds the composer on /home. Old layout: Draft.js editor + tweetButtonInline.
// Redesign: a <textarea> in a form whose only button with visible text is Post.
const COMPOSER = `(() => {
  const old = document.querySelector('[data-testid="tweetTextarea_0"]')
  if (old) return { el: old, button: document.querySelector('[data-testid="tweetButtonInline"]'), old: true }
  const el = document.querySelector('form textarea')
  if (!el) return null
  const button = [...el.closest('form').querySelectorAll('button')].filter(b => b.innerText.trim() && !b.getAttribute('aria-label')).pop()
  return { el, button, old: false }
})()`
const composerText = `(c => c && (c.old ? c.el.innerText : c.el.value).trim())(${COMPOSER})`

async function postTweet(text) {
  if (!handle) throw new Error('Not logged in to X')
  await goto('https://x.com/home')
  await waitFor(`!!${COMPOSER}`)
  await exec(`(() => {
    const c = ${COMPOSER}
    c.el.focus()
    if (c.old) {
      // A synthetic paste is what Draft.js handles most reliably (keeps newlines).
      const dt = new DataTransfer()
      dt.setData('text/plain', ${JSON.stringify(text)})
      c.el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    } else {
      // React tracks the textarea's value, so set it through the native setter.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(c.el, ${JSON.stringify(text)})
      c.el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })()`)
  await waitFor(`(c => c && c.button && !c.button.disabled && c.button.getAttribute('aria-disabled') !== 'true')(${COMPOSER})`, 5000)
    .catch(() => { throw new Error('X did not accept the text (its composer may have changed)') })
  await exec(`${COMPOSER}.button.click()`)
  // Success = X clears the composer. A failure (duplicate, rate limit) leaves it and shows a toast.
  try {
    await waitFor(`${composerText} === ''`, 15000)
  } catch {
    const toast = await exec(`(document.querySelector('[data-testid="toast"], [role="alert"], [role="status"]')?.innerText || '').trim()`).catch(() => '')
    throw new Error(toast || 'Post did not go through')
  }
}

// A tweet id is a snowflake: its top bits are milliseconds since X's epoch, so
// the post time is exact even when the page shows only "6m" or "Nov 16".
const SNOWFLAKE_TIME = `id => new Date(Number(BigInt(id) >> 22n) + 1288834974657).toISOString()`

async function fetchMyTweets() {
  if (!handle) return []
  await goto(`https://x.com/${handle}`)
  await waitFor(`document.querySelectorAll('article').length > 0`).catch(() => {})
  await sleep(800) // let the first batch finish rendering
  const own = `/${handle.toLowerCase()}/status/`
  const tweets = (await exec(`[...document.querySelectorAll('article')].map(a => {
    const href = (a.querySelector('time')?.closest('a') || a.querySelector('a[href*="/status/"]'))?.getAttribute('href') || ''
    const id = (href.match(/\\/status\\/(\\d+)/) || [])[1]
    const body = a.querySelector('[data-testid="tweetText"]') || a.querySelector('[lang]') || a.querySelector('div.text-body.font-normal.text-primary')
    return { text: body?.innerText || '', at: id ? (${SNOWFLAKE_TIME})(id) : null, url: 'https://x.com' + href.replace(/\\/(photo|video|analytics).*$/, '') }
  }).filter(t => t.url.toLowerCase().includes(${JSON.stringify(own)}))`)) || []
  tweets.sort((a, b) => (b.at || '').localeCompare(a.at || ''))
  // Nothing on the page when the cache has tweets means the profile didn't load
  // (slow x.com, rate limit, stalled tab), not that you deleted them all. Keep
  // the cache: it drives the streak, the drafts' voice, and the daily nudge.
  if (!tweets.length && readCache().length) throw new Error('Could not read your profile; showing cached tweets')
  try { fs.writeFileSync(cacheFile(), JSON.stringify(tweets)) } catch {}
  return tweets
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(cacheFile(), 'utf8')) } catch { return [] }
}

const send = (ch, data) => ui && !ui.isDestroyed() && ui.webContents.send(ch, data)

function refresh() {
  return queued(fetchMyTweets)
    .then(tweets => send('tweets', tweets))
    .catch(err => send('status', { error: err.message }))
}

// Only pop a system notification when you aren't looking at the log window.
function notify(title, body) {
  if (ui.isFocused() || !Notification.isSupported()) return
  new Notification({ title, body, silent: true }).show()
}

// Every post (log window, quick bar, or the agent API) flows through here, so
// the log window always shows it live.
function post(text) {
  text = String(text || '').trim()
  if (!text) return Promise.reject(new Error('Empty tweet'))
  send('posting', { text })
  return queued(() => postTweet(text)).then(() => {
    send('posted', { text })
    notify('Shipped ✓', text)
    refresh()
    return { ok: true }
  }, err => {
    send('failed', { text, error: err.message })
    notify('Post failed', err.message)
    throw err
  })
}

const disconnect = () => { handle = null; send('status', { handle: null }) }

// Ask which Chrome window (profile) to use. `reason` is shown above the list.
// Opening the picker alone keeps you connected; callers that lost X drop it first.
async function askForProfile(reason) {
  const windows = await listChromeWindows()
  send('pick', { reason, windows })
}

// Find out who is logged in to x.com in Chrome, then load their tweets.
function connect() {
  return queued(detectHandle).then(async h => {
    if (h) {
      send('status', { handle: h })
      return refresh()
    }
    // Our tab is in a profile that isn't logged in to X: drop it and ask.
    await closeOurTab()
    settings.write({ sourceWindowId: 0 })
    disconnect()
    await askForProfile('That Chrome profile isn’t logged in to X. Pick another window.')
  }).catch(err => {
    if (err.message.includes(NEED_PROFILE)) { disconnect(); return askForProfile('Which Chrome window is logged in to X?') }
    send('status', { error: err.message })
  }).catch(err => send('status', { error: err.message }))
}

function pickChromeWindow(id) {
  return queued(closeOurTab).then(() => {
    settings.write({ sourceWindowId: Number(id) })
    return connect()
  })
}

// --- windows ----------------------------------------------------------------

const openLinksExternally = win => win.webContents.setWindowOpenHandler(({ url }) => {
  if (url.startsWith('https://x.com/')) shell.openExternal(url)
  return { action: 'deny' }
})

function createWindow() {
  ui = new BrowserWindow({
    width: 600, height: 820, minWidth: 440, minHeight: 480, title: 'tweetbar',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 20 },
    vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  })
  openLinksExternally(ui)
  ui.loadFile('index.html')
  // Closing hides instead of destroying, so the dock icon and notifications can bring it back.
  ui.on('close', e => { if (!quitting) { e.preventDefault(); ui.hide() } })
}

// The quick bar: a floating Spotlight-style composer summoned by the hotkey.
const BAR_WIDTH = 680
function createBar() {
  bar = new BrowserWindow({
    width: BAR_WIDTH, height: 120, show: false, frame: false, transparent: true,
    resizable: false, movable: false, alwaysOnTop: true, skipTaskbar: true,
    fullscreenable: false, hasShadow: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  })
  // By default this turns the app into a dock-less UI element; keep the dock icon.
  bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  bar.loadFile('index.html', { hash: 'bar' })
  bar.on('blur', () => bar.hide())
}

function toggleBar() {
  if (bar.isVisible()) return bar.hide()
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  bar.setPosition(Math.round(workArea.x + (workArea.width - BAR_WIDTH) / 2), Math.round(workArea.y + workArea.height * 0.24))
  bar.show(); bar.focus(); bar.webContents.send('focus')
}

ipcMain.handle('init', () => {
  connect()
  return { tweets: readCache(), drafts: drafter.list(), hotkey: HOTKEY }
})
ipcMain.handle('post', (_e, text) => post(text).catch(err => ({ error: err.message })))
ipcMain.handle('refresh', () => (handle ? refresh() : connect()))
ipcMain.handle('chrome:switch', () => queued(() => askForProfile('Which Chrome window is logged in to X?')).catch(err => send('status', { error: err.message })))
ipcMain.handle('chrome:pick', (_e, id) => pickChromeWindow(id))
ipcMain.handle('chrome:windows', () => listChromeWindows())
ipcMain.handle('bar:hide', () => bar.hide())
ipcMain.handle('drafts:scan', () => runDraftScan({ force: true }))
ipcMain.handle('drafts:dismiss', (_e, id) => drafter.remove(id))
ipcMain.handle('drafts:post', (_e, id) => {
  const d = drafter.get(id)
  if (!d) return { error: 'Draft not found' }
  return post(d.text).then(() => { drafter.remove(id); return { ok: true } }, err => ({ error: err.message }))
})
ipcMain.handle('repos:list', () => settings.read().draftRepos || [])
ipcMain.handle('repos:add', async () => {
  const r = await dialog.showOpenDialog(ui, { title: 'Draft tweets from this repo', properties: ['openDirectory'] })
  if (r.canceled || !r.filePaths[0]) return settings.read().draftRepos || []
  const repos = [...new Set([...(settings.read().draftRepos || []), r.filePaths[0]])]
  settings.write({ draftRepos: repos })
  return repos
})
ipcMain.handle('repos:remove', (_e, repo) => {
  const repos = (settings.read().draftRepos || []).filter(r => r !== repo)
  settings.write({ draftRepos: repos })
  return repos
})
ipcMain.handle('github:status', () => drafter.githubStatus())
ipcMain.handle('github:toggle', (_e, on) => {
  settings.write({ githubOn: Boolean(on) })
  if (on) runDraftScan()
  return drafter.githubStatus()
})
ipcMain.handle('bar:height', (_e, h) => bar.setSize(BAR_WIDTH, Math.max(80, Math.min(420, Math.round(h)))))

// --- drafts -------------------------------------------------------------------

function setupDrafter() {
  // Default allowlist is this app's own repo when run from source; the packaged
  // app starts empty and you add repos from the sources panel.
  if (!settings.read().draftRepos) settings.write({ draftRepos: app.isPackaged ? [] : [__dirname] })
  drafter = createDrafter({
    dir: app.getPath('userData'),
    settings,
    getContext: () => ({ handle, pastTweets: readCache().slice(0, 30).map(t => t.text) }),
    onChange: drafts => send('drafts', drafts),
  })
}

// At most one nudge a day, and only when you haven't tweeted today.
function nudge(added) {
  const today = new Date().toDateString()
  const tweetedToday = readCache().some(t => t.at && new Date(t.at).toDateString() === today)
  if (!added || tweetedToday || settings.read().lastNudge === today || ui.isFocused() || !Notification.isSupported()) return
  settings.write({ lastNudge: today })
  const n = new Notification({ title: 'You shipped today', body: `${added} tweet draft${added > 1 ? 's' : ''} ready from your commits.`, silent: true })
  n.on('click', () => { ui.show(); ui.focus() })
  n.show()
}

function runDraftScan(opts) {
  send('drafting', true)
  return drafter.scan(opts)
    .then(added => { nudge(added); return { added } }, err => ({ error: err.message }))
    .finally(() => send('drafting', false))
}

// --- local API for agents (curl / Claude Code) --------------------------------
// Bound to 127.0.0.1 and rejects any request carrying an Origin header, so a web
// page in your browser can't tweet on your behalf.

function startApi() {
  http.createServer((req, res) => {
    const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.headers.origin) return reply(403, { error: 'browser requests not allowed' })
    if (req.method === 'GET' && req.url === '/tweets') return reply(200, { handle, tweets: readCache() })
    if (req.method === 'POST' && req.url === '/tweet') {
      let body = ''
      req.on('data', c => { body += c; if (body.length > 1e5) req.destroy() })
      req.on('end', () => {
        let text
        try { text = JSON.parse(body).text } catch { return reply(400, { error: 'send JSON {"text": "..."}' }) }
        post(text).then(r => reply(200, r), err => reply(500, { error: err.message }))
      })
      return
    }
    if (req.method === 'POST' && req.url === '/draft') {
      let body = ''
      req.on('data', c => { body += c; if (body.length > 1e5) req.destroy() })
      req.on('end', () => {
        let data
        try { data = JSON.parse(body) } catch { return reply(400, { error: 'send JSON {"text": "...", "source": "..."}' }) }
        if (!String(data.text || '').trim()) return reply(400, { error: 'empty draft' })
        drafter.add(data.text, data.source || 'agent')
        reply(200, { ok: true })
      })
      return
    }
    reply(404, { error: 'GET /tweets, POST /tweet, or POST /draft' })
  }).on('error', err => send('status', { error: `API port ${API_PORT}: ${err.message}` }))
    .listen(API_PORT, '127.0.0.1')
}

app.whenReady().then(() => {
  setupDrafter()
  createWindow()
  createBar()
  startApi()
  setTimeout(() => runDraftScan(), 15000)
  setInterval(() => runDraftScan(), DRAFT_EVERY_MS)
  globalShortcut.register(HOTKEY, toggleBar)
})

app.on('activate', () => ui && ui.show())
app.on('before-quit', () => { quitting = true })
app.on('before-quit', () => { app.isQuitting = true })
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => {}) // stay alive in the dock for the hotkey
