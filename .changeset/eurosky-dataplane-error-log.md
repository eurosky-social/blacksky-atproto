---
'@atproto/bsky': patch
---

Eurosky: the dataplane logs each error a method throws other than a ConnectError (`bsky:dp`, "dataplane method failed", with the method's name) before Connect answers it as an internal error.
