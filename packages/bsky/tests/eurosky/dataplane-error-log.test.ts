import type { AddressInfo } from 'node:net'
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect'
import { Code, ConnectError, createPromiseClient } from '@connectrpc/connect'
import { createGrpcTransport } from '@connectrpc/connect-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DidDocument, IdResolver } from '@atproto/identity'
import type { Database } from '../../src/data-plane/server/db/index.js'
import { DataPlaneServer } from '../../src/data-plane/server/index.js'
import createRoutes from '../../src/data-plane/server/routes/index.js'
import { dataplaneLogger } from '../../src/logger.js'
import { Service } from '../../src/proto/bsky_connect.js'
import { GetIdentityByDidRequest } from '../../src/proto/bsky_pb.js'

// On juice the dataplane answered ~700 requests a day with a bare Connect
// "internal error" (2026-12-28): a handler that throws anything but a
// ConnectError reaches the AppView as code 13 with the message replaced, and
// the dataplane wrote nothing to its own log. These tests hold the dataplane
// to logging such an error, with the method that threw, before passing it on.

type Impl = Record<
  string,
  (req: unknown, ctx: HandlerContext) => Promise<unknown>
>

const routesWith = (resolve: IdResolver['did']['resolve']): Impl => {
  const idResolver = { did: { resolve } } as unknown as IdResolver
  let impl: Impl | undefined
  const router = {
    service: (_service: unknown, serviceImpl: Impl) => {
      impl = serviceImpl
      return router
    },
  } as unknown as ConnectRouter
  createRoutes({} as Database, idResolver)(router)
  if (!impl) throw new Error('createRoutes registered no service')
  return impl
}

const ctx = {} as HandlerContext

describe('eurosky: the dataplane logs the errors it did not raise on purpose', () => {
  let logError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logError = vi.spyOn(dataplaneLogger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    logError.mockRestore()
  })

  it('logs an unexpected error with the method that threw, then passes it on', async () => {
    const boom = new Error('boom')
    const impl = routesWith(async () => {
      throw boom
    })

    await expect(
      impl.getIdentityByDid(
        new GetIdentityByDidRequest({ did: 'did:plc:abc' }),
        ctx,
      ),
    ).rejects.toBe(boom)

    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      { err: boom, method: 'getIdentityByDid' },
      'dataplane method failed',
    )
  })

  it('does not log a ConnectError a method raises on purpose', async () => {
    const impl = routesWith(async () => null)

    const err = await impl
      .getIdentityByDid(
        new GetIdentityByDidRequest({ did: 'did:plc:abc' }),
        ctx,
      )
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ConnectError)
    expect((err as ConnectError).code).toBe(Code.NotFound)
    expect(logError).not.toHaveBeenCalled()
  })

  it('returns answers unchanged', async () => {
    const doc: DidDocument = {
      id: 'did:plc:abc',
      alsoKnownAs: ['at://abc.test'],
      service: [
        {
          id: '#atproto_pds',
          type: 'AtprotoPersonalDataServer',
          serviceEndpoint: 'https://pds.test',
        },
      ],
    }
    const impl = routesWith(async () => doc)

    const res = (await impl.getIdentityByDid(
      new GetIdentityByDidRequest({ did: 'did:plc:abc' }),
      ctx,
    )) as { did: string; handle: string }

    expect(res.did).toBe('did:plc:abc')
    expect(res.handle).toBe('abc.test')
    await expect(impl.ping({}, ctx)).resolves.toEqual({})
    expect(logError).not.toHaveBeenCalled()
  })

  it('still answers the AppView with an internal error, now with a log line saying why', async () => {
    const server = await DataPlaneServer.create({
      db: {} as Database,
      port: 0,
      plcUrl: 'https://plc.test',
      fetch: async () => {
        throw new TypeError('fetch failed')
      },
    })
    const { port } = server.server.address() as AddressInfo
    try {
      const client = createPromiseClient(
        Service,
        createGrpcTransport({
          baseUrl: `http://localhost:${port}`,
          httpVersion: '1.1',
        }),
      )
      const err = await client
        .getIdentityByDid({ did: 'did:plc:abc' })
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ConnectError)
      expect((err as ConnectError).code).toBe(Code.Internal)
      expect(logError).toHaveBeenCalledTimes(1)
      const [fields, msg] = logError.mock.calls[0]
      expect(msg).toBe('dataplane method failed')
      expect(fields).toMatchObject({ method: 'getIdentityByDid' })
      expect((fields as { err: Error }).err.message).toBe('fetch failed')
    } finally {
      await server.destroy()
    }
  })
})
