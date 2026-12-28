import events from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AtUri, type AtpAgent } from '@atproto/api'
import { type SeedClient, TestNetwork, basicSeed } from '@atproto/dev-env'
import { IdResolver, PoorlyFormattedDidDocumentError } from '@atproto/identity'
import type { Database } from '../../src/data-plane/server/db/index.js'
import createRoutes from '../../src/data-plane/server/routes/index.js'
import { GetIdentityByDidRequest } from '../../src/proto/bsky_pb.js'

// Feeds whose generator has a did:web document that fails the strict check
// failed with a 500 on getFeed and getFeedGenerator (juice, 2026-12-28), while
// Bluesky's AppView serves them. The two seen on juice:
//
// - bookmarks.bluecanary.dev: the document's `id` names a did:plc, not the
//   did:web it is served for;
// - track.goodfeeds.co: `"authentication": null`.
//
// A did:web document is whatever its domain serves, so its services are the
// domain owner's to name. The dataplane keeps those and nothing else from a
// document that fails the check: no keys, so nothing is verified against it,
// and no handle.

const idWrong = (did: string) => ({
  '@context': ['https://www.w3.org/ns/did/v1'],
  id: 'did:plc:w6yx4bltuzdmiolooi4kd6zt',
  verificationMethod: [
    {
      id: `${did}#atproto`,
      type: 'Multikey',
      controller: did,
      publicKeyMultibase: 'zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF',
    },
  ],
  service: [
    {
      id: '#bsky_fg',
      serviceEndpoint: 'https://bookmarks.example',
      type: 'BskyFeedGenerator',
    },
    {
      id: '#atproto_labeler',
      serviceEndpoint: 'https://bookmarks.example',
      type: 'AtprotoLabeler',
    },
  ],
})

const authenticationNull = (did: string) => ({
  '@context': ['https://www.w3.org/ns/did/v1'],
  id: did,
  alsoKnownAs: [],
  authentication: null,
  verificationMethod: [],
  service: [
    {
      id: '#bsky_fg',
      type: 'BskyFeedGenerator',
      serviceEndpoint: 'https://track.example',
    },
  ],
})

const ctx = {} as HandlerContext

type GetIdentityByDid = (
  req: GetIdentityByDidRequest,
  ctx: HandlerContext,
) => Promise<{
  did: string
  handle: string
  keys: Uint8Array
  services: Uint8Array
}>

// The dataplane's identity route, over a real IdResolver whose fetch serves
// `doc` for any DID.
const getIdentityByDidServing = (doc: unknown): GetIdentityByDid => {
  const idResolver = new IdResolver({
    plcUrl: 'https://plc.test',
    fetch: async () =>
      new Response(JSON.stringify(doc), {
        headers: { 'content-type': 'application/json' },
      }),
  })
  let impl: Record<string, unknown> | undefined
  const router = {
    service: (_service: unknown, serviceImpl: Record<string, unknown>) => {
      impl = serviceImpl
      return router
    },
  } as unknown as ConnectRouter
  createRoutes({} as Database, idResolver)(router)
  return impl?.getIdentityByDid as GetIdentityByDid
}

const json = (bytes: Uint8Array) =>
  JSON.parse(Buffer.from(bytes).toString('utf8'))

describe('eurosky: did:web documents that fail the strict check', () => {
  describe('dataplane getIdentityByDid', () => {
    const did = 'did:web:feeds.example'

    it('keeps the services of a document whose id names another DID', async () => {
      const getIdentityByDid = getIdentityByDidServing(idWrong(did))
      const res = await getIdentityByDid(
        new GetIdentityByDidRequest({ did }),
        ctx,
      )
      expect(res.did).toBe(did)
      expect(res.handle ?? '').toBe('')
      expect(json(res.services)).toEqual({
        bsky_fg: {
          Type: 'BskyFeedGenerator',
          URL: 'https://bookmarks.example',
        },
        atproto_labeler: {
          Type: 'AtprotoLabeler',
          URL: 'https://bookmarks.example',
        },
      })
      // The document failed the check: nothing is verified against its keys.
      expect(json(res.keys)).toEqual({})
    })

    it('keeps the services of a document with "authentication": null', async () => {
      const getIdentityByDid = getIdentityByDidServing(authenticationNull(did))
      const res = await getIdentityByDid(
        new GetIdentityByDidRequest({ did }),
        ctx,
      )
      expect(res.did).toBe(did)
      expect(json(res.services)).toEqual({
        bsky_fg: { Type: 'BskyFeedGenerator', URL: 'https://track.example' },
      })
      expect(json(res.keys)).toEqual({})
    })

    it('skips service entries that are not plain strings', async () => {
      const doc = {
        ...authenticationNull(did),
        service: [
          { id: '#bsky_fg', type: 'BskyFeedGenerator', serviceEndpoint: {} },
          { id: 'no-fragment', type: 'X', serviceEndpoint: 'https://x.test' },
          { id: '#labeler', type: 7, serviceEndpoint: 'https://y.test' },
          'not an object',
        ],
      }
      const getIdentityByDid = getIdentityByDidServing(doc)
      const res = await getIdentityByDid(
        new GetIdentityByDidRequest({ did }),
        ctx,
      )
      expect(json(res.services)).toEqual({})
    })

    it('still refuses a did:plc document that fails the check', async () => {
      const plcDid = 'did:plc:w6yx4bltuzdmiolooi4kd6zt'
      const getIdentityByDid = getIdentityByDidServing({
        ...authenticationNull(plcDid),
      })
      await expect(
        getIdentityByDid(new GetIdentityByDidRequest({ did: plcDid }), ctx),
      ).rejects.toBeInstanceOf(PoorlyFormattedDidDocumentError)
    })
  })

  describe('getFeedGenerator and getFeed', () => {
    let network: TestNetwork
    let agent: AtpAgent
    let sc: SeedClient
    const servers: http.Server[] = []
    const feeds: Record<string, string> = {}
    let postUri: string

    // A feed generator at did:web:localhost%3A<port> that serves `makeDoc`'s
    // document and a one-post skeleton.
    const startFeedGen = async (
      makeDoc: (did: string, endpoint: string) => unknown,
    ) => {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const port = (server.address() as AddressInfo).port
        const did = `did:web:localhost%3A${port}`
        res.setHeader('content-type', 'application/json')
        if (url.pathname === '/.well-known/did.json') {
          res.end(JSON.stringify(makeDoc(did, `http://localhost:${port}`)))
        } else if (url.pathname === '/xrpc/app.bsky.feed.getFeedSkeleton') {
          res.end(JSON.stringify({ feed: [{ post: postUri }] }))
        } else {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'NotFound' }))
        }
      })
      server.listen(0)
      await events.once(server, 'listening')
      servers.push(server)
      return `did:web:localhost%3A${(server.address() as AddressInfo).port}`
    }

    beforeAll(async () => {
      network = await TestNetwork.create({
        dbPostgresSchema: 'bsky_eurosky_did_web_loose',
      })
      agent = network.bsky.getAgent()
      sc = network.getSeedClient()
      await basicSeed(sc)
      const alice = sc.dids.alice
      postUri = sc.posts[alice][0].ref.uriStr

      const gens = {
        'id-wrong': await startFeedGen((did, endpoint) => ({
          ...idWrong(did),
          service: [
            {
              id: '#bsky_fg',
              type: 'BskyFeedGenerator',
              serviceEndpoint: endpoint,
            },
          ],
        })),
        'authentication-null': await startFeedGen((did, endpoint) => ({
          ...authenticationNull(did),
          service: [
            {
              id: '#bsky_fg',
              type: 'BskyFeedGenerator',
              serviceEndpoint: endpoint,
            },
          ],
        })),
      }
      const pdsAgent = network.pds.getAgent()
      for (const [rkey, did] of Object.entries(gens)) {
        await pdsAgent.api.app.bsky.feed.generator.create(
          { repo: alice, rkey },
          { did, displayName: rkey, createdAt: new Date().toISOString() },
          sc.getHeaders(alice),
        )
        feeds[rkey] = AtUri.make(
          alice,
          'app.bsky.feed.generator',
          rkey,
        ).toString()
      }
      await network.processAll()
    })

    afterAll(async () => {
      for (const server of servers) server.close()
      await network?.close()
    })

    for (const rkey of ['id-wrong', 'authentication-null']) {
      it(`serves the feed whose document has ${rkey}`, async () => {
        const { data: gen } = await agent.app.bsky.feed.getFeedGenerator({
          feed: feeds[rkey],
        })
        expect(gen.view.uri).toBe(feeds[rkey])

        const { data } = await agent.app.bsky.feed.getFeed({
          feed: feeds[rkey],
        })
        expect(data.feed.map((item) => item.post.uri)).toEqual([postUri])
      })
    }
  })
})
