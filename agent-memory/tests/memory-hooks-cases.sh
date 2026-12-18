#!/bin/bash
# Регрессионные сценарии memory-trigger.js. Проверку создания записей покрывает tests/write-guard.test.cjs
# Запуск из корня плагина: bash tests/memory-hooks-cases.sh
# Хуки копируются во временный runtime; HOME и каталог состояния подменяются, настоящие данные не трогаются.
set -eu
SRC=$(cd "$(dirname "$0")/../scripts" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/hooks/memory/claude-code" "$T/hooks/memory/common" "$T/memory/projects/demo" "$T/memory/harness/claude" "$T/memory/shared" "$T/memory/tasks" "$T/tmp"
cp "$SRC/claude-code/memory-trigger.js" "$T/hooks/memory/claude-code/"
cp "$SRC/common/paths.cjs" "$T/hooks/memory/common/paths.cjs"
cp "$SRC/common/markdown.cjs" "$T/hooks/memory/common/markdown.cjs"
cp "$SRC/common/filesystem-paths.cjs" "$T/hooks/memory/common/filesystem-paths.cjs"
cp -r "$SRC/common/vendor" "$T/hooks/memory/common/vendor"
printf '{}\n' > "$T/settings.json"
export AGENT_MEMORY_SETTINGS="$T/settings.json"
export MEMORY_ROOT="$T/memory"
TR=$T/hooks/memory/claude-code/memory-trigger.js
export HOME_T=$T/home
PR=$T/memory/projects/demo; HA=$T/memory/harness/claude
mkdir -p "$HOME_T"
echo existing > "$PR/existing.md"
cat > "$HA/rec_hook.md" <<'EOF'
---
name: rec-hook
description: запись про хук
metadata:
  paths:
    - ~/.claude/hooks/route-context.js
    - codebase-index.json
  type: project
---
тело
EOF
cat > "$HA/rec_dir.md" <<'EOF'
---
name: rec-dir
description: запись про каталог скиллов
metadata:
  paths:
    - ~/.claude/skills/
  type: project
---
EOF
printf -- '---\nname: no-paths\nmetadata:\n  type: project\n---\n' > "$HA/rec_nopaths.md"
pass=0; fail=0
check() { if [ "$1" = "$2" ]; then pass=$((pass+1)); else fail=$((fail+1)); printf 'FAIL ждали %-6s получили %-6s | %s\n' "$1" "$2" "$3"; fi; }

# memory-trigger: expected(имена через пробел или -) session tool target
trg() { out=$(python3 -I -c '
import json,sys
tool,target,sess=sys.argv[1:4]
ti={"command":target} if tool=="Bash" else {"file_path":target}
print(json.dumps({"tool_name":tool,"session_id":sess,"tool_input":ti}))' "$3" "$4" "$2" | HOME=$HOME_T MEMORY_TRIGGER_STATE_DIR=$T/state node "$TR")
  got=$(echo "$out" | grep -o 'rec-[a-z]*' | sort | tr '\n' ' ' | sed 's/ $//'); [ -z "$got" ] && got=-; check "$1" "$got" "trigger $3 $4 [$2]"; }
trg rec-hook  s1 Read  "$HOME_T/.claude/hooks/route-context.js"
trg -         s1 Edit  "$HOME_T/.claude/hooks/route-context.js"
trg rec-hook  s2 Bash  "node ~/.claude/hooks/route-context.js < x"
trg rec-hook  s3 Bash  "sed -n 1p $HOME_T/.claude/hooks/route-context.js"
trg rec-hook  s4 Write "/some/repo/.claude/codebase-index.json"
trg rec-dir   s5 Edit  "$HOME_T/.claude/skills/add-grpc-method/SKILL.md"
trg -         s6 Edit  "$HOME_T/.claude/skills-old/x.md"
trg -         s6 Read  "$HOME_T/.claude/hooks/guard-git.js"
trg -         s6 Bash  "ls"
echo '{"tool_name":"Read"' | HOME=$HOME_T node "$TR"; check 0 $? "trigger: битый JSON — fail-open"
echo "PASS $pass, FAIL $fail"; [ "$fail" -eq 0 ]
