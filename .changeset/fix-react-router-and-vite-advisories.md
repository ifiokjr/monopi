---
monopi-group: patch
---

# Patch react-router and Vite security advisories

Update the documentation site to `react-router` 8.5.3, which includes the 8.5.1 fix for GHSA-2rq8-3rm6-2w8f / CVE-2026-139995 (unbounded server route-manifest expansion). Pin every resolved Vite copy on the 8.1 line to 8.1.7, the fixed release for CVE-2026-140097. Pin vulnerable `cross-spawn` 7.0.x copies to 7.1.2 so GHSA-ghv9-86vm-4v8m no longer fails the production audit.
