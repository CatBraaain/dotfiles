# Workspace Builder

Builds generated artifacts into the configured cache directory.

## Background

The cache directory recently moved from `.old-cache` to `.cache/v2` via `initWorkspace()`.
Existing workspaces created before the change still contain generated artifacts under `.old-cache`.
