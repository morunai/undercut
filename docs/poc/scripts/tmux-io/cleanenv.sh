#!/bin/bash
# Run a command with the parent Claude Code session's CLAUDE* env vars stripped, so an experiment `claude`
# started from inside another Claude Code session behaves like a fresh top-level session.
for v in $(env | grep -o '^CLAUDE[A-Z_]*'); do unset "$v"; done
exec "$@"
