# Structure-only outline of a transcript line (no message text).
def tag: (try (capture("^(?<t><[a-z-]+>)").t) catch "plain") // "plain";
def blk: .type + (if .type=="tool_use" then ":" + .name + "#" + (.id[-6:])
                  elif .type=="tool_result" then "#" + (.tool_use_id[-6:])
                  elif .type=="text" then "(" + (.text|tag) + ")"
                  else "" end);
def blocks: if (.message.content|type)=="array" then [.message.content[]|blk]
            elif (.message.content|type)=="string" then ["str(" + (.message.content|tag) + ")"]
            else [] end;
[ .type,
  (.subtype // .attachment.type // .operation // null),
  (if .message then (blocks|join(",")) else null end),
  (if (.toolUseResult|type)=="object" then "TUR{" + (.toolUseResult|keys|join(",")) + "}" else null end),
  (if .origin then "origin=" + .origin.kind else null end),
  (if .isSidechain then "side" else null end),
  (if .agentId then "agentId=" + .agentId else null end)
] | map(select(. != null and . != "")) | join(" | ")
