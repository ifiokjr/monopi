---
monopi-group: patch
---

# Patch audit advisories and Node 24 switcher tests

Override vulnerable `es-toolkit` versions reached through `recharts` to 1.53.1 to address GHSA-mc5p-3gj7-h877, and vulnerable `parse5` versions reached through `jsdom` to 8.1.1 to address GHSA-wp8c-jm64-5g84. Update `pi-source-switch` tests to apply environment overrides to the existing `process.env` object so child processes inherit the fake `pi` and `pnpm` executables on Node 24.24 and later.
