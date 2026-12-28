import { Timestamp } from '@bufbuild/protobuf'
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect'
import {
  type DidDocument,
  type IdResolver,
  PoorlyFormattedDidDocumentError,
  getDid,
  getHandle,
} from '@atproto/identity'
import type { Service } from '../../../proto/bsky_connect.js'
import type { Database } from '../db/index.js'

export default (
  _db: Database,
  idResolver: IdResolver,
): Partial<ServiceImpl<typeof Service>> => ({
  async getIdentityByDid(req) {
    let doc: DidDocument | null
    try {
      doc = await idResolver.did.resolve(req.did, req.forceRefresh)
    } catch (err) {
      if (
        err instanceof PoorlyFormattedDidDocumentError &&
        req.did.startsWith('did:web:')
      ) {
        return getServicesOnlyResult(req.did, err.doc)
      }
      throw err
    }
    if (!doc) {
      throw new ConnectError('identity not found', Code.NotFound)
    }
    return getResultFromDoc(doc)
  },

  async getIdentityByHandle(req) {
    const did = await idResolver.handle.resolve(req.handle)
    if (!did) {
      throw new ConnectError('identity not found', Code.NotFound)
    }
    const doc = await idResolver.did.resolve(did)
    if (!doc || did !== getDid(doc)) {
      throw new ConnectError('identity not found', Code.NotFound)
    }
    return getResultFromDoc(doc)
  },
})

const getResultFromDoc = (doc: DidDocument) => {
  const keys: Record<string, { Type: string; PublicKeyMultibase: string }> = {}
  doc.verificationMethod?.forEach((method) => {
    const id = method.id.split('#').at(1)
    if (!id) return
    keys[id] = {
      Type: method.type,
      PublicKeyMultibase: method.publicKeyMultibase || '',
    }
  })
  const services: Record<string, { Type: string; URL: string }> = {}
  doc.service?.forEach((service) => {
    const id = service.id.split('#').at(1)
    if (!id) return
    if (typeof service.serviceEndpoint !== 'string') return
    services[id] = {
      Type: service.type,
      URL: service.serviceEndpoint,
    }
  })
  return {
    did: getDid(doc),
    handle: getHandle(doc),
    keys: Buffer.from(JSON.stringify(keys)),
    services: Buffer.from(JSON.stringify(services)),
    updated: Timestamp.fromDate(new Date()),
  }
}

/**
 * The services of a did:web document that failed the strict check, such as
 * one whose `id` names another DID, or one with `"authentication": null`.
 * Bluesky's AppView serves feeds whose generator has such a document, and a
 * did:web document is whatever its domain serves, so the services it names
 * are the domain owner's. Nothing else is kept: no keys, so nothing is
 * verified against the document, and no handle. The endpoints still go
 * through the AppView's guarded fetch.
 */
const getServicesOnlyResult = (did: string, doc: unknown) => {
  const services: Record<string, { Type: string; URL: string }> = {}
  const entries = isObject(doc) && Array.isArray(doc.service) ? doc.service : []
  for (const service of entries) {
    if (!isObject(service)) continue
    const { id, type, serviceEndpoint } = service
    if (
      typeof id !== 'string' ||
      typeof type !== 'string' ||
      typeof serviceEndpoint !== 'string'
    ) {
      continue
    }
    const key = id.split('#').at(1)
    if (!key) continue
    services[key] = { Type: type, URL: serviceEndpoint }
  }
  return {
    did,
    keys: Buffer.from(JSON.stringify({})),
    services: Buffer.from(JSON.stringify(services)),
    updated: Timestamp.fromDate(new Date()),
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null
