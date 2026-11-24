import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { load, type CheerioAPI } from 'cheerio/slim'
import { SteamDbHistoryImporter } from '../src/bun/steamdb-history-import.ts'
import { steamDbHistoryCaptureScript } from '../src/bun/steamdb-history-capture.ts'
import { parseHistoryHtml } from '../src/backend/apps/build-history/sources.ts'

const appId = 2379780
const url = `https://steamdb.info/app/${appId}/history/?filterkey=2`
const sample = await readFile(
  new URL('./data/build-history-partial.html', import.meta.url),
  'utf8',
)
const historyPage = sample.replace(
  '</body>',
  `
  <div id="history-controls" hidden>
    <a id="js-history-signin" hidden>Sign in to view older history</a>
    <div id="js-history-loading" hidden></div>
    <button id="js-history-load">Load older history</button>
  </div>
</body>`,
)

function setupImporter(loadError?: Error) {
  const events = new EventEmitter()
  const windows: Array<{
    id: number
    webviewId: number
    closed: boolean
    activated: boolean
    preload: string
  }> = []
  const importer = new SteamDbHistoryImporter((options) => {
    const state = {
      id: windows.length + 1,
      webviewId: windows.length + 10,
      closed: false,
      activated: false,
      preload: options.preload!,
    }
    windows.push(state)
    return {
      ...state,
      close() {
        state.closed = true
        events.emit(`close-${state.id}`)
      },
      activate() {
        state.activated = true
      },
      webview: {
        loadURL() {
          if (loadError) throw loadError
        },
      },
    }
  }, events)
  const send = (detail: unknown, viewId = windows[0]!.webviewId) =>
    events.emit(`host-message-${viewId}`, { data: { detail } })
  return { importer, windows, events, send }
}

test('capture accepts only its import window and expected app URL, then closes and removes listeners', async () => {
  const { importer, windows, events, send } = setupImporter()
  const pending = importer.open(appId)
  const page = capturePage(historyPage, url, false, windows[0]!.preload)
  page.loaded()
  const message = page.messages[0]!
  send(message, 999)
  send({ ...message, url: 'https://steamdb.info/app/1/history/?filterkey=2' })
  send({ ...message, html: 42 })
  send({ type: 'steamdb-history', url, html: sample })
  send({ ...message, captureToken: 'untrusted document' })
  send({ type: 'unexpected' })
  expect(windows[0]!.closed).toBe(false)
  send(message)
  expect(await pending).toBe(message.html)
  expect(windows[0]!.closed).toBe(true)
  expect(events.eventNames()).toEqual([])
})

test('closing cancels without importing; repeating an open focuses the existing window', async () => {
  const { importer, windows, events } = setupImporter()
  const pending = importer.open(appId)
  expect(importer.open(appId)).toBe(pending)
  expect(windows).toHaveLength(1)
  expect(windows[0]!.activated).toBe(true)
  events.emit(`close-${windows[0]!.id}`)
  expect(await pending).toBeNull()
  expect(events.eventNames()).toEqual([])
  const retry = importer.open(appId)
  expect(windows).toHaveLength(2)
  importer.dispose()
  expect(await retry).toBeNull()
})

test('a capture from an earlier window is not accepted by a new import', async () => {
  const { importer, windows, events, send } = setupImporter()
  const first = importer.open(appId)
  const capture = capturePage(historyPage, url, false, windows[0]!.preload)
  capture.loaded()
  events.emit(`close-${windows[0]!.id}`)
  expect(await first).toBeNull()

  const second = importer.open(appId)
  send(capture.messages[0]!, windows[1]!.webviewId)
  expect(windows[1]!.closed).toBe(false)
  importer.dispose()
  expect(await second).toBeNull()
})

test('shutdown closes pending import windows and prevents new imports', async () => {
  const { importer, windows, events } = setupImporter()
  const pending = [importer.open(appId), importer.open(730)]
  importer.dispose()
  expect(await Promise.all(pending)).toEqual([null, null])
  expect(windows.every((window) => window.closed)).toBe(true)
  expect(events.eventNames()).toEqual([])
  expect(() => importer.open(appId)).toThrow('shutting down')
})

test('failed navigation releases the import window and allows a retry', async () => {
  const { importer, windows, events } = setupImporter(
    new Error('Navigation failed'),
  )
  await expect(importer.open(appId)).rejects.toThrow('Navigation failed')
  expect(windows[0]!.closed).toBe(true)
  expect(events.eventNames()).toEqual([])
  await expect(importer.open(appId)).rejects.toThrow('Navigation failed')
  expect(windows).toHaveLength(2)
})

interface SnapshotElement {
  outerHTML: string
  hidden: boolean
  disabled: boolean
  parentElement: SnapshotElement | null
  click(): void
  classList: { contains(name: string): boolean }
  getAttribute(name: string): string | undefined
  setAttribute(name: string, value: string): void
  cloneNode(deep: boolean): SnapshotElement | null
  querySelector(selector: string): SnapshotElement | null
  querySelectorAll(selector: string): SnapshotElement[]
  closest(selector: string): SnapshotElement | null
}

// A DOM adapter for the capture's serialization contract; native loading is tested manually.
function capturePage(
  initialHtml: string,
  pageUrl = url,
  subframe = false,
  preload = steamDbHistoryCaptureScript(appId, 'test window capability'),
) {
  let $ = load(initialHtml)
  let loadRequests = 0
  function wrap(node: ReturnType<CheerioAPI>): SnapshotElement | null {
    if (!node.length) return null
    return {
      get outerHTML() {
        return $.html(node)
      },
      get hidden() {
        return node.attr('hidden') !== undefined
      },
      get disabled() {
        return node.attr('disabled') !== undefined
      },
      get parentElement() {
        return wrap(node.parent())
      },
      click() {
        if (
          node.attr('id') !== 'js-history-load' ||
          node.attr('disabled') !== undefined
        )
          return
        loadRequests++
        node.attr('disabled', '').addClass('app-history-loading')
        $('#js-history-loading').removeAttr('hidden')
      },
      classList: { contains: (name) => node.hasClass(name) },
      getAttribute: (name) => node.attr(name),
      setAttribute: (name, value) => {
        node.attr(name, value)
      },
      cloneNode: () => wrap(node.clone()),
      querySelector: (selector) =>
        wrap(
          selector.startsWith(':scope > ')
            ? node.children(selector.slice(9)).first()
            : node.find(selector).first(),
        ),
      querySelectorAll: (selector) =>
        node
          .find(selector)
          .toArray()
          .map((child) => wrap($(child))!),
      closest: (selector) => wrap(node.closest(selector)),
    }
  }
  const messages: Array<{
    type: string
    captureToken: string
    url: string
    html: string
  }> = []
  const redirects: string[] = []
  let onLoad = () => {}
  let onMutation = () => {}
  const document = {
    readyState: 'loading',
    querySelector: (selector: string) => wrap($(selector).first()),
  }
  const location = Object.assign(new URL(pageUrl), {
    replace: (target: string) => redirects.push(target),
  })
  const window = {
    top: null as unknown,
    location,
    __electrobunSendToHost: (message: (typeof messages)[number]) =>
      messages.push(message),
    addEventListener: (_event: string, callback: () => void) => {
      onLoad = callback
    },
  }
  window.top = subframe ? {} : window
  runInNewContext(preload, {
    window,
    document,
    location,
    URL,
    MutationObserver: class {
      constructor(callback: () => void) {
        onMutation = callback
      }
      observe() {}
      disconnect() {
        onMutation = () => {}
      }
    },
  })
  return {
    messages,
    redirects,
    get loadRequests() {
      return loadRequests
    },
    mutate() {
      onMutation()
    },
    loaded() {
      document.readyState = 'complete'
      onLoad()
    },
    update(html: string) {
      $ = load(html)
      onMutation()
    },
  }
}

test('capture waits for a loaded history and preserves replay/anchor evidence without account UI', () => {
  const page = capturePage(
    '<html><body>Verification</body></html>',
    `${url}#main`,
  )
  page.loaded()
  expect(page.messages).toEqual([])
  page.update(
    historyPage.replace(
      '<body>',
      '<body><nav>private-account-ui</nav><script>private-script</script>',
    ),
  )
  expect(page.messages).toHaveLength(1)
  const snapshot = page.messages[0]!
  expect(snapshot.url).toBe(url)
  expect(snapshot.html).not.toContain('private-account-ui')
  expect(snapshot.html).not.toContain('private-script')
  expect(parseHistoryHtml(appId, snapshot.html)).toEqual(
    parseHistoryHtml(appId, sample),
  )
  page.update(historyPage)
  expect(page.messages).toHaveLength(1)
})

test('capture does not send a partly loaded document', () => {
  const page = capturePage(historyPage)
  page.update(historyPage)
  expect(page.messages).toEqual([])
  page.loaded()
  expect(page.messages).toHaveLength(1)
})

test('capture waits for every history panel to contain its change list', () => {
  const page = capturePage(
    historyPage.replace('ul class="app-history"', 'ul class="loading"'),
  )
  page.loaded()
  expect(page.messages).toEqual([])
  page.update(historyPage)
  expect(page.messages).toHaveLength(1)
})

test.each([
  ['https://example.com/app/2379780/history/?filterkey=2', false],
  ['https://steamcommunity.com/openid/login', false],
  ['https://challenges.cloudflare.com/turnstile/', false],
  ['https://steamdb.info/app/1/history/?filterkey=2', false],
  ['https://steamdb.info/app/2379780/history/?filterkey=1', false],
  [url, true],
] as const)(
  'capture ignores other origins, games, filters and subframes: %s',
  (pageUrl, subframe) => {
    const page = capturePage(historyPage, pageUrl, subframe)
    page.loaded()
    expect(page.messages).toEqual([])
  },
)

test('login return restores the depot filter without restarting the importer', () => {
  const page = capturePage(
    historyPage,
    `https://steamdb.info/app/${appId}/history/`,
  )
  page.loaded()
  page.loaded()
  expect(page.redirects).toEqual([url])
  expect(page.messages).toEqual([])
})

test.each([
  historyPage
    .replace('id="js-history-loading" hidden', 'id="js-history-loading"')
    .replace('id="history-controls" hidden', 'id="history-controls"'),
  historyPage.replace(
    'id="js-history-load"',
    'id="js-history-load" class="app-history-loading"',
  ),
])(
  'capture waits for AJAX loading to finish even when panels already exist',
  (html) => {
    const page = capturePage(html)
    page.loaded()
    expect(page.messages).toEqual([])
    page.update(historyPage)
    expect(page.messages).toHaveLength(1)
  },
)

test('loads older batches sequentially and imports all history only at exhaustion', () => {
  const batch = (count: number) => {
    const $ = load(historyPage)
    $('#history-controls').removeAttr('hidden')
    $('.history-container > .panel-history').slice(count).remove()
    return $.html()
  }
  const page = capturePage(batch(1))
  page.loaded()
  expect(page.loadRequests).toBe(1)
  expect(page.messages).toEqual([])
  page.mutate()
  expect(page.loadRequests).toBe(1)

  page.update(batch(2))
  expect(page.loadRequests).toBe(2)
  expect(page.messages).toEqual([])
  page.mutate()
  expect(page.loadRequests).toBe(2)

  page.update(historyPage)
  expect(page.messages).toHaveLength(1)
  expect(parseHistoryHtml(appId, page.messages[0]!.html)).toEqual(
    parseHistoryHtml(appId, sample),
  )
  page.mutate()
  expect(page.messages).toHaveLength(1)
  expect(page.loadRequests).toBe(2)
})

test('an empty final batch completes even if its spinner remains inside hidden controls', () => {
  const page = capturePage(
    historyPage.replace(
      'id="history-controls" hidden',
      'id="history-controls"',
    ),
  )
  page.loaded()
  expect(page.messages).toEqual([])
  page.update(
    historyPage.replace(
      'id="js-history-loading" hidden',
      'id="js-history-loading"',
    ),
  )
  expect(page.messages).toHaveLength(1)
})

test.each([
  historyPage.replace(
    'id="js-history-load"',
    'id="js-history-load" disabled class="app-history-loading"',
  ),
  historyPage.replace('id="js-history-load"', 'id="js-history-load" disabled'),
  historyPage.replace(
    'id="js-history-signin" hidden',
    'id="js-history-signin"',
  ),
])('failed or login-gated pagination never imports partial history', (html) => {
  const page = capturePage(html)
  page.loaded()
  page.mutate()
  expect(page.messages).toEqual([])
  expect(page.loadRequests).toBe(0)
  page.update(historyPage)
  expect(page.messages).toHaveLength(1)
})

test('relative source links retain the loaded URL and current-revision coverage', () => {
  const $ = load(historyPage)
  $('#js-skip-main').attr('href', '#main')
  $('a[href="https://steamdb.info/faq/#changenumber"]').attr(
    'href',
    '/faq/#changenumber',
  )
  const page = capturePage($.html())
  page.loaded()
  expect(page.messages).toHaveLength(1)
  const expected = parseHistoryHtml(appId, sample).currentChangeId
  expect(expected).not.toBeNull()
  expect(parseHistoryHtml(appId, page.messages[0]!.html).currentChangeId).toBe(
    expected,
  )
  expect(page.messages[0]!.html).toContain(`${url}#main`)
})
