import { expect, test } from 'bun:test'

import { searchStoreApps } from '../src/backend/steam/store-search.ts'

test('store suggestions keep navigable results even when artwork is missing', async () => {
  const thumbnail = 'https://example.com/thumbnail.jpg'
  const results = await searchStoreApps('game', async () =>
    Response.json({
      items: [
        { type: 'app', id: 2, name: 'A game', tiny_image: thumbnail },
        { type: 'bundle', id: 3, name: 'A bundle' },
        { type: 'app', id: -1, name: 'Invalid app' },
        { type: 'app', id: 4, name: 'Another game', tiny_image: 'not a URL' },
      ],
    }),
  )

  expect(results).toEqual([
    { appId: 2, name: 'A game', thumbnailUrl: thumbnail },
    { appId: 4, name: 'Another game', thumbnailUrl: null },
  ])
})

test('a failed store search is distinguishable from no matches', async () => {
  const noMatches = await searchStoreApps('game', async () =>
    Response.json({ items: [] }),
  )
  expect(noMatches).toEqual([])
  await expect(
    searchStoreApps('game', async () => new Response(null, { status: 503 })),
  ).rejects.toThrow('HTTP 503')
})

test('a stalled Store response stops waiting even after headers arrive', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"items":['))
          },
        }),
      )
    },
  })
  try {
    await expect(
      searchStoreApps('game', async (_url, init) => fetch(server.url, init)),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
  } finally {
    await server.stop(true)
  }
})
