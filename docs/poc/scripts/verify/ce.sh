#!/bin/bash
# strip parent Claude Code env so experiment claude behaves like a plain-terminal session
for v in $(env | grep -oE '^(CLAUDE[A-Z_]*|ORCA[A-Z_]*)'); do unset "$v"; done
exec "$@"
