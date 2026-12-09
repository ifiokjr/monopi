---
monopi-group: patch
---

# Pin ws 8.23.1 and node-gyp 13.2.0

Raise the workspace `ws` override and the `@monopi/web-server` dependency from 8.21.0 to 8.23.1. That release fixes GHSA-37g9-w4hg-h9qr, a high-severity memory exhaustion bug in automatic pong responses.

Update `node-gyp` from 13.1.0 to 13.2.0 so the dev audit no longer resolves `tar` 7.5.22. `node-gyp` 13.2.0 depends on `tar` 8.1.5, which is outside the high-severity `tar` advisories that affect every release below 8.
