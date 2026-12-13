#!/bin/sh
# Polls (every ~200ms) all files under the given dirs and logs size/line changes with ms timestamps.
# Usage: watch-files.sh <outlog> <dir>... ; stop by killing the process.
OUT="$1"; shift
exec perl -MTime::HiRes=time,sleep -e '
  my %last; my @dirs=@ARGV;
  while (1) {
    my @files;
    for my $d (@dirs) { next unless -d $d; push @files, split /\n/, `find "$d" -type f \\( -name "*.jsonl" -o -name "*.output" -o -name "*.json" -o -name "*.txt" \\) 2>/dev/null`; }
    for my $f (@files) {
      my $s = -s $f // 0;
      if (!defined $last{$f} || $last{$f} != $s) {
        my $n = 0; if (open my $fh, "<", $f) { $n++ while <$fh>; close $fh }
        printf "%d\t%s\tsize=%d\tlines=%d\n", time()*1000, $f, $s, $n;
        $last{$f} = $s;
      }
    }
    $|=1; sleep 0.2;
  }' "$@" >> "$OUT"
