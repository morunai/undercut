#!/bin/sh
# tmo.sh SECONDS cmd... : run cmd with a hard timeout (macOS has no coreutils timeout)
secs=$1; shift
exec perl -e 'my $s=shift; my $pid=fork; if(!$pid){exec @ARGV or exit 127} local $SIG{ALRM}=sub{kill "TERM",$pid; sleep 2; kill "KILL",$pid; exit 124}; alarm $s; waitpid($pid,0); exit($?>>8)' "$secs" "$@"
