#!/usr/bin/perl
# to.pl <secs> cmd... : run cmd with a hard timeout (macOS has no `timeout`).
my $t = shift; my $pid = fork(); if ($pid == 0) { exec @ARGV or die "exec: $!" }
local $SIG{ALRM} = sub { kill 'TERM', $pid; print STDERR "TIMEOUT after $t s\n"; }; alarm $t; waitpid($pid, 0); exit($? >> 8);
