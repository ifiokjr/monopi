---
monopi-group: major
---

# Require Pi 1.8.0 or later

Upgrade Pi from 0.84.1 to at least 1.8.0 before installing these packages. Pi 1.8.0 replaces the vulnerable cross-spawn 7.0.6 dependency (GHSA-ghv9-86vm-4v8m) with 7.1.2 in downstream installations. The routing, diagnostics, Cursor, and Ollama extensions use the Pi 1.8.0 turn and provider APIs.
