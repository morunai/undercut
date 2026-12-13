#!/bin/sh
# Emits a --settings JSON that registers hook-logger.sh for the events under test.
# Usage: make-settings.sh /abs/path/hook-logger.sh > settings.json
H="$1"
jq -n --arg h "$H" '
  def reg($e; $m): [{matcher:$m, hooks:[{type:"command", command:($h+" "+$e)}]}];
  {hooks:{
    SessionStart:     reg("SessionStart";"*"),
    UserPromptSubmit: reg("UserPromptSubmit";"*"),
    PreToolUse:       reg("PreToolUse";"*"),
    PostToolUse:      reg("PostToolUse";"*"),
    PostToolUseFailure: reg("PostToolUseFailure";"*"),
    SubagentStart:    reg("SubagentStart";"*"),
    SubagentStop:     reg("SubagentStop";"*"),
    Notification:     reg("Notification";"*"),
    Stop:             reg("Stop";"*"),
    SessionEnd:       reg("SessionEnd";"*")
  }}'
