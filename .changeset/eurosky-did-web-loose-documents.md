---
'@atproto/bsky': patch
---

Eurosky: `getIdentityByDid` keeps the services of a did:web document that fails the strict check (an `id` naming another DID, `"authentication": null`), with no keys and no handle, so feeds whose generator has such a document are served instead of failing with a 500.
