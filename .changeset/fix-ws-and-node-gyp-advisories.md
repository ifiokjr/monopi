---
monopi-group: patch
---

# Patch ws and node-gyp tar security advisories

Update `ws` to `8.23.2` in the workspace and the published web-server manifest to address GHSA-37g9-w4hg-h9qr. Update the development dependency `node-gyp` to `^13.2.0` to resolve `tar` at `8.0.2` or later and address its security advisories. Public `@earendil-works/pi-*` peer floors remain `>=0.84.1`. Raising them is a separate breaking migration.
