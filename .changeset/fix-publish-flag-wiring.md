---
monopi-group: patch
---

# Fix the GitHub release publish flag wiring

The `PublishRelease` step checked `inputs.publish_release` after the release input was renamed to `publish`, so passing `--publish` never created the GitHub release object. The condition now follows the declared input, and the CI changeset check also skips release-preparation PR titles (`chore: release` / `chore(release):`).
