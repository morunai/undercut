#!/bin/sh
# Fixture "original statusline": transforms stdin, writes stderr, odd exit code.
in=$(cat; printf x); in=${in%x}
printf "[orig] %s bytes=%s\n" "$(printf %s "$in" | tr a-z A-Z)" "$(printf %s "$in" | wc -c | tr -d " ")"
printf "orig-stderr\n" >&2
exit 3
