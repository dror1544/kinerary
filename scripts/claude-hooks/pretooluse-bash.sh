#!/usr/bin/env bash
# PreToolUse/Bash — enforces CLAUDE.md hard rules 1 and 2 without a permission prompt.
#
# Until 2026-12-06 this hook turned every commit, push, merge and deploy into a
# prompt (permissionDecision "ask"). The owner asked for no approval prompts:
# questions in the conversation are fine, and anything important is explained.
# So a command now gets one of three answers, described where they are defined
# (`decide`, near the end of this file): routine work runs, a
# failed check refuses, and the short list of things that cannot be undone is
# refused with the reason until the session has asked the owner in words.
#
# A commit runs the mechanical checks first, so a violation is refused with the
# reason.
#
# Classification lives in match-command.py, not in a grep here: the words "git"
# and "commit" appear constantly inside heredocs and documentation being
# written BY a command, and matching those refuses real work.
set -uo pipefail

# One time budget for the whole hook (owner decision 2026-11-11). codex-adapter.py runs
# this script under a 20s POLICY_TIMEOUT, and past it an `ask` becomes `deny ...
# TimeoutExpired`. Everything this script does shares that 20s, so it allows itself 15:
# the headroom covers what runs after the vault wait (the repo grep, git, jq, the emit)
# and the clock below being whole seconds. The vault wait is the one step that can
# stall, so it is the one that is capped to what remains (see notes_wait_seconds).
HOOK_BUDGET_SECONDS=15
now_s() {  # whole seconds since the epoch, or fail if the clock cannot be read
  local n
  n="$(date +%s 2>/dev/null)"
  case "$n" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s' "$n"
}
HOOK_START="$(now_s)" || HOOK_START=""
# Test seam, never set in production: act as if this many whole seconds of the budget were
# already spent, so a test can exercise "the budget is nearly gone" without a slow hook.
# Only digits are read, so it can shorten the budget and never lengthen it.
case "${KINERARY_HOOK_TEST_ELAPSED_SECONDS:-}" in
  ''|*[!0-9]*) ;;
  *) [ -n "$HOOK_START" ] && HOOK_START=$((HOOK_START - 10#$KINERARY_HOOK_TEST_ELAPSED_SECONDS)) ;;
esac

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0
CHECKS="$REPO_ROOT/scripts/preflight-checks.sh"
MATCH="$REPO_ROOT/scripts/claude-hooks/match-command.py"

payload="$(cat)"
cmd="$(printf '%s' "$payload" | jq -r '.tool_input.command // empty' 2>/dev/null)"
[ -n "$cmd" ] || exit 0
[ -f "$MATCH" ] || exit 0

kind="$(printf '%s' "$cmd" | python3 "$MATCH" 2>/dev/null)" || exit 0
[ "$kind" != "none" ] || exit 0
# The same command with its inert shapes (a quoted-heredoc message, -q, a trailing
# output filter) rewritten to the plain form; the exemptions below are judged on it.
# Classification above, and every ask, still see the command as typed.
norm="$(printf '%s' "$cmd" | python3 "$MATCH" --normalize 2>/dev/null)" || norm="$cmd"

# WHO is asking. A tool call from a subagent carries agent_type; the lead
# session — the one the person is talking to — carries none. CLAUDE.md says
# no agent can commit or deploy, and docs/agent-team-plan.md (2026-09-20) makes
# every role hand back instead: the change, the verifier report, a proposed
# commit message. An "ask" inside a subagent is a prompt nobody expected and
# nobody may be there to answer, so for a subagent every one of these is a
# refusal with the reason, not a question.
agent="$(printf '%s' "$payload" | jq -r '.agent_type // empty' 2>/dev/null)"

# Has this exact HEAD been risk-assessed?
#
# The CI assessment (.github/workflows/regression-assessment.yml) runs with no
# production access, so it can never answer "which live trips does this touch".
# That half is owed here, at the deploy, which is the only moment it can be
# answered — and the only moment anyone is forced to look. So this does not
# block: it puts the answer in front of the person while they decide.
plan_note_repo() {
  local head short branch dir exact stale
  dir="$REPO_ROOT/docs/test-reports"
  [ -d "$dir" ] || { printf 'No docs/test-reports/ — nothing has been assessed.'; return; }
  head="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)" || return
  short="${head:0:7}"
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)"

  exact="$(grep -rl -- "$short" "$dir"/regression-plan-*.md 2>/dev/null | head -3)"
  if [ -n "$exact" ]; then
    printf 'Assessed at this commit (%s):
%s' "$short" "$exact"
    return
  fi
  stale="$(grep -rl -- "$branch" "$dir"/regression-plan-*.md 2>/dev/null | head -3)"
  if [ -n "$stale" ]; then
    printf 'NO plan for this commit (%s). There is one for an EARLIER commit on %s:
%s

Commits since then are unassessed.' \
      "$short" "$branch" "$stale"
    return
  fi
  printf 'NO regression plan for %s or %s.
Ask for one first: "use the regression-planner agent on this branch" — it reads the live fleet, which CI cannot.' \
    "$short" "$branch"
}

# The same question when KINERARY_NOTES_DIR is set: plans are filed outside the
# repo now (CLAUDE.md, "Notes, handovers and insights live outside the repo"), and
# older ones are still under docs/test-reports, so BOTH are searched and the prompt
# says which. A notes directory that cannot be read is said, never reported as
# "nothing has been assessed". Only file NAMES reach the prompt, never contents (a
# vault file is data), and control characters are stripped from them so a name
# cannot add a line of its own.
first_matches() {  # first_matches <needle> <file>... -> up to 3 names, control characters shown as ?
  local needle="$1" f n=0
  shift
  while IFS= read -r -d '' f; do
    printf '%s\n' "${f//[[:cntrl:]]/?}"
    n=$((n + 1)); [ "$n" -lt 3 ] || break
  done < <(grep -l --null -- "$needle" "$@" 2>/dev/null)
}

plan_note_with_notes() {
  local notes="$1" head short branch legacy vault searched="" note="" exact stale
  local -a globs=()
  legacy="$REPO_ROOT/docs/test-reports"
  vault="$notes/regression-plans"
  head="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)" || return
  short="${head:0:7}"
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)"

  if [ ! -d "$notes" ]; then
    note="KINERARY_NOTES_DIR is set but that directory does not exist, so no plan filed there could be checked."
  elif ! { [ -r "$notes" ] && [ -x "$notes" ] && ls "$notes" >/dev/null 2>&1; }; then
    note="KINERARY_NOTES_DIR is set but that directory could not be read, so no plan filed there could be checked — this is not the same as nothing having been assessed."
  elif [ ! -d "$vault" ]; then
    note="KINERARY_NOTES_DIR has no regression-plans/ folder yet."
  elif ! { [ -r "$vault" ] && [ -x "$vault" ] && ls "$vault" >/dev/null 2>&1; }; then
    note="KINERARY_NOTES_DIR/regression-plans could not be read, so no plan filed there could be checked — this is not the same as nothing having been assessed."
  else
    globs+=("$vault"/*.md)
    searched='$KINERARY_NOTES_DIR/regression-plans'
  fi
  if [ -d "$legacy" ]; then
    globs+=("$legacy"/regression-plan-*.md)
    searched="${searched:+$searched and }docs/test-reports"
  fi
  # Both places are named whatever was found, so an absent one reads as absent.
  [ -d "$legacy" ] || note="${note:+$note }docs/test-reports/ is absent."
  searched="Searched: ${searched:-nothing} (plans are filed in \$KINERARY_NOTES_DIR/regression-plans; earlier ones in docs/test-reports).${note:+ $note}"

  exact="$(first_matches "$short" "${globs[@]}")"
  if [ -n "$exact" ]; then
    printf 'Assessed at this commit (%s):\n%s\n%s' "$short" "$exact" "$searched"
    return
  fi
  stale="$(first_matches "$branch" "${globs[@]}")"
  if [ -n "$stale" ]; then
    printf 'NO plan for this commit (%s). There is one for an EARLIER commit on %s:\n%s\n\nCommits since then are unassessed.\n%s' \
      "$short" "$branch" "$stale" "$searched"
    return
  fi
  printf 'NO regression plan for %s or %s.\nAsk for one first: "use the regression-planner agent on this branch" — it reads the live fleet, which CI cannot.\n%s' \
    "$short" "$branch" "$searched"
}

# The vault read is bounded twice (owner decisions 2026-10-21 and 2026-11-11).
#
# Why: on a machine where the notes folder is a synced, network-backed share a read has
# taken >20s (measured 2026-10-20), which stalls this prompt and, under
# codex-adapter.py's 20s POLICY_TIMEOUT, turned an `ask` into `deny ... TimeoutExpired`.
# So the notes search runs in a background process group with a short limit; past it the
# hook still ASKS, searches the repo only, and says plainly that the vault was not checked.
#
# 1. Per wait, by the CLOCK. Limit: KINERARY_NOTES_READ_TIMEOUT_SECONDS, whole seconds,
#    default 3, clamped 1..10. The first version counted `sleep 0.1` ticks, and under
#    load each tick stretches (the 2026-11-10 nightly: a 10s limit ran 24.25s, a 3s limit
#    7.57s). The wait now ends when `date +%s` reaches its deadline, however slow the
#    ticks are. `date +%s` because it is all macOS has: /bin/bash is 3.2 (no EPOCHREALTIME,
#    no printf %T, no fractional `read -t`) and BSD date has no %N. Whole seconds mean the
#    deadline (the second the clock read at the start, plus the limit) falls between
#    limit-1 and limit seconds after the wait began: never more than the limit, at most
#    one second less. An unreadable clock falls back to counting ticks.
# 2. Per hook. The rest of the hook (the repo grep, match-command.py, git, the best-effort
#    `gh pr view` on a merge) shares the same 20s with that wait. HOOK_BUDGET_SECONDS,
#    set at the top of this file, is the total the hook allows itself; the vault wait gets
#    min(its limit, what remains of it). With nothing remaining the vault read is skipped
#    and the same "could not be checked in time" note is printed, still as an ASK.
# Portable on purpose: `set -m` + a done-marker file + a polling loop, no GNU-only tools
# and no `wait` (a process stuck in uninterruptible network I/O must never be waited for).
notes_read_limit() {
  local v="${KINERARY_NOTES_READ_TIMEOUT_SECONDS:-}"
  if [[ "$v" =~ ^-[0-9]+$ ]]; then
    printf '1'
  elif [[ "$v" =~ ^[0-9]+$ ]]; then
    if [ "${#v}" -gt 3 ] || [ "$((10#$v))" -gt 10 ]; then printf '10'
    elif [ "$((10#$v))" -lt 1 ]; then printf '1'
    else printf '%s' "$((10#$v))"
    fi
  else
    printf '3'
  fi
}

# Whole seconds the vault wait may take: its limit, or what is left of the hook's budget
# if that is less. With no readable clock there is nothing to subtract, so the limit stands.
notes_wait_seconds() {
  local limit="$1" now left
  if [ -n "$HOOK_START" ] && now="$(now_s)"; then
    left=$((HOOK_BUDGET_SECONDS - (now - HOOK_START)))
    [ "$left" -lt 0 ] && left=0
    [ "$left" -lt "$limit" ] && limit="$left"
  fi
  printf '%s' "$limit"
}

plan_note() {
  if [ -z "${KINERARY_NOTES_DIR:-}" ]; then
    plan_note_repo
    return
  fi
  local limit wait_s work="" pid ticks=0 max deadline="" now why=""
  limit="$(notes_read_limit)"
  wait_s="$(notes_wait_seconds "$limit")"
  max=$((wait_s * 10))
  if [ "$wait_s" -lt "$limit" ]; then
    why=" — shortened to ${wait_s}s: the hook's ${HOOK_BUDGET_SECONDS}s time budget was nearly spent"
  fi
  [ "$wait_s" -gt 0 ] && { work="$(mktemp -d 2>/dev/null)" || work=""; }
  if [ -n "$work" ]; then
    # Its own process group (set -m), so one kill reaches the grep under it too. Its
    # stdout/stderr never touch our pipe: a straggler stuck in the kernel must not be
    # able to hold the hook's output open.
    set -m 2>/dev/null
    ( plan_note_with_notes "$KINERARY_NOTES_DIR" >"$work/out" 2>/dev/null; : >"$work/done" ) \
      </dev/null >/dev/null 2>&1 &
    pid=$!
    disown "$pid" 2>/dev/null
    set +m 2>/dev/null
    now="$(now_s)" && deadline=$((now + wait_s))
    while [ ! -e "$work/done" ]; do
      sleep 0.1
      ticks=$((ticks + 1))
      if [ -n "$deadline" ] && now="$(now_s)"; then
        [ "$now" -ge "$deadline" ] && break
      else
        [ "$ticks" -ge "$max" ] && break  # no readable clock: count ticks, the old load-stretched bound
      fi
    done
    if [ -e "$work/done" ]; then
      cat "$work/out" 2>/dev/null
      rm -rf "$work"
      return
    fi
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
    rm -rf "$work"
  fi
  printf 'The notes folder ($KINERARY_NOTES_DIR/regression-plans) could not be checked for a regression plan in time (limit %ss%s) — this is not the same as nothing having been assessed. To wait longer, set KINERARY_NOTES_READ_TIMEOUT_SECONDS (up to 10). Only docs/test-reports could be searched:\n' "$limit" "$why"
  plan_note_repo
}

# One line per decision, so "how many prompts does a change cost" is measured
# rather than inferred (docs/test-reports/process-baseline-2026-09-26.md). Local
# and outside the repository; never the command, which can carry a secret. A log
# that cannot be written must never change a decision, hence the swallowed errors.
# Columns: time, session, lead|<agent type>, kind, decision.
HOOK_LOG="${KINERARY_HOOK_LOG:-${XDG_STATE_HOME:-$HOME/.local/state}/kinerary/hook-decisions.tsv}"
log_decision() {
  local session
  session="$(printf '%s' "$payload" | jq -r '.session_id // "-"' 2>/dev/null)"
  { mkdir -p "$(dirname "$HOOK_LOG")" &&
    printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${session:--}" \
      "${agent:-lead}" "$kind" "$1" >>"$HOOK_LOG"; } 2>/dev/null || true
}

emit() {  # emit <allow|deny|ask> <reason>
  log_decision "$1"
  jq -cn --arg d "$1" --arg r "$2" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:$d,permissionDecisionReason:$r}}'
  exit 0
}

# MVP phase: documentation work needs no per-commit approval.
#
# CLAUDE.md "MVP phase — lighter rules" (2026-09-25, the owner's decision). A
# commit whose every staged path is documentation, and the push of commits that
# are only that, on an integration or docs branch, from the lead session, is
# allowed without a prompt. Code commits, merges, pushes of anything else and
# deploys are untouched.
#
# This hook sees the world BEFORE the command runs, so it vouches only for a
# command that cannot change what it inspected: one plain `git commit` with its
# message from -F <file> or -m '<text>' and nothing else on the line. Anything
# that could stage or widen a commit in the same breath — `git add … && git
# commit`, `-a`, `--amend`, `--no-verify`, another directory — falls through to
# the ordinary prompt. Policy files are not documentation here: CLAUDE.md,
# AGENTS.md, .claude/, .codex/, .githooks/, .github/ and scripts/ always ask.
is_policy_path() {
  case "$1" in
    CLAUDE.md|AGENTS.md|.claude/*|.codex/*|.githooks/*|.github/*|scripts/*|.preflight-allow) return 0 ;;
    *) return 1 ;;
  esac
}

is_docs_path() {
  is_policy_path "$1" && return 1
  case "$1" in
    CHANGELOG.md|FRAMEWORK.md|README.md) return 0 ;;
    docs/*.md) return 0 ;;
    *) return 1 ;;
  esac
}

docs_branch_ok() {
  local branch
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)" || return 1
  case "$branch" in
    integration/sprint-*|docs/*) return 0 ;;
    *) return 1 ;;
  esac
}

RE_DOCS_COMMIT='^git commit( -q| --quiet)*( -F [A-Za-z0-9_./~-]+| -m "[^"$`\\]*"| -m '\''[^'\''$`\\]*'\'')+$'
RE_DOCS_PUSH='^git push( -u| --set-upstream| -q| --quiet)*( origin( [A-Za-z0-9_./-]+)?)?$'

docs_only_commit_ok() {
  local c="$1" f n=0
  c="${c#"cd $REPO_ROOT && "}"
  [[ "$c" =~ $RE_DOCS_COMMIT ]] || return 1
  docs_branch_ok || return 1
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    is_docs_path "$f" || return 1
  done < <(git -C "$REPO_ROOT" diff --cached --name-only 2>/dev/null)
  [ "$n" -gt 0 ]
}

docs_only_push_ok() {
  local c="$1" branch up commits sha files f
  c="${c#"cd $REPO_ROOT && "}"
  [[ "$c" =~ $RE_DOCS_PUSH ]] || return 1
  docs_branch_ok || return 1
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)" || return 1
  # A branch named on the line must be the one checked out, and it must already
  # track its own namesake on origin: nothing here creates or redirects a ref.
  if [ -n "${BASH_REMATCH[3]:-}" ] && [ "${BASH_REMATCH[3]# }" != "$branch" ]; then return 1; fi
  up="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)" || return 1
  [ "$up" = "origin/$branch" ] || return 1
  [ -z "$(git -C "$REPO_ROOT" rev-list --merges "$up..HEAD" 2>/dev/null)" ] || return 1
  commits="$(git -C "$REPO_ROOT" rev-list "$up..HEAD" 2>/dev/null)" || return 1
  [ -n "$commits" ] || return 1
  for sha in $commits; do
    files="$(git -C "$REPO_ROOT" diff-tree --no-commit-id --name-only -r "$sha" 2>/dev/null)"
    [ -n "$files" ] || return 1
    while IFS= read -r f; do
      is_docs_path "$f" || return 1
    done <<<"$files"
  done
  return 0
}

# MVP phase, 2026-09-26: work on a feature branch needs no per-commit or per-push
# approval; the merge into the leading branch is the one prompt.
#
# CLAUDE.md "MVP phase — lighter rules", item 3. The leading branch is
# integration/sprint-N and the production branch is main: neither is ever exempted
# here, and a feature-branch commit reaches nobody until someone merges it. The
# decision moves to the merge, where the integrator's report and CI exist.
#
# Same discipline as the docs exemption above: one plain `git commit` (message from
# -F/-m) or one plain `git push [-u] origin <branch>` naming the checked-out branch,
# from the lead session, nothing else on the line. The one difference is WHERE: a
# feature branch lives in its own worktree, so the command may start with `cd <dir> &&`
# or `git -C <dir>`. <dir> must be a worktree of THIS repository — an unrelated
# repository is not vouched for — and the mechanical checks run against that index.
# `claude/` joined the list on 2026-12-06: it is the branch a cloud session is given,
# and it reaches nobody until merged, exactly like the other four.
RE_FEATURE_BRANCH='^(fix|feat|carry|chore|claude)/[A-Za-z0-9._-]+$'
RE_FEATURE_PUSH='^git push( -u| --set-upstream| -q| --quiet)* origin ([A-Za-z0-9_./-]+)$'

# Split a leading `cd <dir> && ` or `git -C <dir> ` off a command: sets TARGET (the
# directory the command acts on) and REST (the command as if run there).
target_of() {
  local c="$1"
  c="${c#"cd $REPO_ROOT && "}"
  TARGET="$REPO_ROOT"; REST="$c"
  if [[ "$c" =~ ^cd\ ([A-Za-z0-9_./-]+)\ \&\&\ (git\ .*)$ ]]; then
    TARGET="${BASH_REMATCH[1]}"; REST="${BASH_REMATCH[2]}"
  elif [[ "$c" =~ ^git\ -C\ ([A-Za-z0-9_./-]+)\ (.*)$ ]]; then
    TARGET="${BASH_REMATCH[1]}"; REST="git ${BASH_REMATCH[2]}"
  fi
}

same_repo() {
  local a b
  a="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  b="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  [ -n "$a" ] && [ "$a" = "$b" ]
}

feature_branch_of() {  # feature_branch_of <dir> -> prints the branch when it qualifies
  local b
  b="$(git -C "$1" rev-parse --abbrev-ref HEAD 2>/dev/null)" || return 1
  [[ "$b" =~ $RE_FEATURE_BRANCH ]] || return 1
  printf '%s' "$b"
}

feature_commit_ok() {
  local f n=0
  target_of "$1"
  [[ "$REST" =~ $RE_DOCS_COMMIT ]] || return 1
  same_repo "$TARGET" || return 1
  feature_branch_of "$TARGET" >/dev/null || return 1
  # No copy of the checks in that worktree means nothing has inspected its index.
  [ -x "$(git -C "$TARGET" rev-parse --show-toplevel)/scripts/preflight-checks.sh" ] || return 1
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    is_policy_path "$f" && return 1
  done < <(git -C "$TARGET" diff --cached --name-only 2>/dev/null)
  [ "$n" -gt 0 ]
}

feature_push_ok() {
  local named branch
  target_of "$1"
  [[ "$REST" =~ $RE_FEATURE_PUSH ]] || return 1
  named="${BASH_REMATCH[2]}"
  same_repo "$TARGET" || return 1
  branch="$(feature_branch_of "$TARGET")" || return 1
  [ "$named" = "$branch" ]
}

# What the person needs at the moment they approve a merge. Best effort: a GitHub
# that cannot be read must never turn a prompt into a failure.
merge_evidence() {
  local n json base checks draft="" where
  [[ "$1" =~ gh[[:space:]]+pr[[:space:]]+merge[[:space:]]+([0-9]+) ]] || return 0
  n="${BASH_REMATCH[1]}"
  command -v gh >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 || return 0
  if ! json="$(gh pr view "$n" --json baseRefName,isDraft,statusCheckRollup 2>/dev/null)"; then
    printf '\n\nPR #%s: could not read its state from GitHub — look before approving.' "$n"
    return 0
  fi
  base="$(printf '%s' "$json" | jq -r '.baseRefName // "?"')"
  checks="$(printf '%s' "$json" | jq -r '[.statusCheckRollup[]? | (.conclusion // .status // "pending") | ascii_downcase] | group_by(.) | map("\(.[0]) \(length)") | join(", ")')"
  [ -n "$checks" ] || checks="none reported"
  [ "$(printf '%s' "$json" | jq -r '.isDraft')" = "true" ] && draft=" It is a DRAFT."
  case "$base" in
    main) where="main (the PRODUCTION branch — this is the release path)" ;;
    integration/sprint-*) where="$base (the leading branch)" ;;
    *) where="$base" ;;
  esac
  printf '\n\nPR #%s -> %s. Checks: %s.%s' "$n" "$where" "$checks" "$draft"
}

# Merge on green (owner's decision, 2026-12-06: "Go" on aligning with the faster repo).
#
# A merge used to ask every time. Most of those prompts were approved without reading,
# because what the owner would check is what a machine can check: is CI green on the
# commit being merged, and does the change touch anything risky. So the hook checks
# exactly that, and a merge that passes needs no prompt. Everything else still asks.
#
# It vouches only when ALL of this holds, and anything it cannot read is a prompt:
#   - the lead Claude session (a subagent is refused above; Codex keeps asking);
#   - one plain `gh pr merge <n>` or `gh api -X PUT repos/<this repo>/pulls/<n>/merge`,
#     nothing else on the line, no --admin, no --auto;
#   - the sprint lock is open;
#   - the PR is open, not a draft, into main, from a branch of THIS repository
#     (a fork's branch is somebody else's code);
#   - every check run on the PR's head commit has completed as success, skipped or
#     neutral, and there is at least one;
#   - no changed path is risk-class (below), and the file list is complete.
#
# Risk-class is the list CLAUDE.md names for a regression plan and a boundary review
# (a migration, an auth or boundary path, relay behaviour) plus policy and trip data.
# It is a deny-list on purpose kept wide: a name that merely sounds risky asks.
is_risk_path() {
  local lower
  is_policy_path "$1" && return 0
  case "$1" in
    shared/*|server/*|mcp/*|.agents/*|.project/*|trips/*|trip/*|site/modern/*) return 0 ;;
    # By tree, not by filename (owner's decision, 2026-12-06, from #835's assessment, F2):
    # the control plane reaches every live trip at the next VM restart, and a name such
    # as portal-scope.ts says nothing of the visibility rules inside it. A prompt change
    # is live the moment a profile is refreshed.
    control-plane/*|profile-templates/*|companion-control/*) return 0 ;;
  esac
  lower="$(printf '%s' "$1" | tr 'A-Z' 'a-z')"
  case "$lower" in
    *migration*|*auth*|*relay*|*model-runner*|*sanitiz*|*visibility*|*token*|*secret*|*credential*|*password*|*provision*) return 0 ;;
    *dockerfile*|*compose*.yml|*compose*.yaml|*.env|*.env.*) return 0 ;;
  esac
  return 1
}

RE_PR_MERGE='^gh pr merge ([0-9]+)( --merge| --squash| --delete-branch| -d)*$'
RE_API_MERGE='^gh api (-X PUT|--method PUT) /?repos/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pulls/([0-9]+)/merge( -f merge_method=(merge|squash))?$'

# merge_check <command>: 0 = green and safe (MERGE_NOTE), 1 = the owner should be asked
# first (MERGE_WHY says why), 2 = CI is not green on the head commit (MERGE_WHY), which
# nothing here overrides, 3 = not a pull-request merge at all (a local git merge).
merge_check() {
  local c="$1" n named="" slug pr sha files count runs f state
  MERGE_WHY=""; MERGE_NOTE=""
  c="${c#"cd $REPO_ROOT && "}"
  # The owner's-answer marker is a comment, not part of the command being judged.
  if [[ "$c" =~ ^(.*[^[:space:]])[[:space:]]+\#[[:space:]]*owner-confirmed:.*$ ]]; then c="${BASH_REMATCH[1]}"; fi
  if [[ "$c" =~ $RE_PR_MERGE ]]; then
    n="${BASH_REMATCH[1]}"
  elif [[ "$c" =~ $RE_API_MERGE ]]; then
    named="${BASH_REMATCH[2]}"; n="${BASH_REMATCH[3]}"
  elif [[ "$c" =~ (^|[[:space:];&|])gh[[:space:]]+(pr[[:space:]]+merge|api)([[:space:]]|$) ]]; then
    MERGE_WHY="it is not one plain merge command (an --admin, an --auto, another repository, a branch merged without a pull request, or more than one command on the line), so what it lands could not be checked"
    return 1
  else
    return 3
  fi
  if ! { command -v gh >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; }; then
    MERGE_WHY="gh or jq is missing, so CI on PR #$n could not be read"; return 1
  fi
  slug="$(git -C "$REPO_ROOT" remote get-url origin 2>/dev/null | sed -E 's#\.git$##; s#^.*[:/]([^/:]+/[^/]+)$#\1#')"
  if ! [[ "$slug" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    MERGE_WHY="this checkout's origin could not be read, so CI on PR #$n could not be checked"; return 1
  fi
  if [ -n "$named" ] && [ "$named" != "$slug" ]; then
    MERGE_WHY="that merge is in $named, not this repository"; return 1
  fi
  if [ -f "$REPO_ROOT/.project/sprint.json" ] \
     && [ "$(jq -r '.locks.sprint.state // "?"' "$REPO_ROOT/.project/sprint.json" 2>/dev/null)" != "open" ]; then
    MERGE_WHY="the sprint lock is not open: the owner locked the leading branch against merges"; return 1
  fi
  if ! pr="$(gh api "repos/$slug/pulls/$n" 2>/dev/null)"; then
    MERGE_WHY="PR #$n could not be read from GitHub, so its CI is unknown"; return 1
  fi
  state="$(printf '%s' "$pr" | jq -r '[.state, (.draft|tostring), .base.ref, .head.repo.full_name] | join(" ")' 2>/dev/null)"
  sha="$(printf '%s' "$pr" | jq -r '.head.sha // empty' 2>/dev/null)"
  if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    MERGE_WHY="PR #$n could not be read from GitHub, so its CI is unknown"; return 1
  fi
  # CI first: a red check is refused whatever else is true of the PR.
  if ! runs="$(gh api "repos/$slug/commits/$sha/check-runs?per_page=100" 2>/dev/null)"; then
    MERGE_WHY="the checks on ${sha:0:7} (PR #$n) could not be read from GitHub"; return 1
  fi
  case "$(printf '%s' "$runs" | jq -r '
      (.check_runs | length) as $n
      | if ($n == 0) then "none"
        elif any(.check_runs[]; .status != "completed" or (.conclusion | IN("success","skipped","neutral") | not)) then "red"
        elif ($n >= 100 or .total_count != $n) then "partial"
        else "green" end' 2>/dev/null)" in
    green) ;;
    red)  MERGE_WHY="CI is not green on ${sha:0:7}, the head of PR #$n: $(printf '%s' "$runs" | jq -r '[.check_runs[] | select(.status != "completed" or (.conclusion | IN("success","skipped","neutral") | not)) | "\(.name // "check") \(.conclusion // .status)"] | .[0:5] | join(", ")' 2>/dev/null)"; return 2 ;;
    none) MERGE_WHY="no check has run on ${sha:0:7}, the head of PR #$n"; return 2 ;;
    *)    MERGE_WHY="not every check on ${sha:0:7} (PR #$n) could be read"; return 1 ;;
  esac
  if [ "$state" != "open false main $slug" ]; then
    MERGE_WHY="PR #$n is not an open, non-draft pull request into main from a branch of this repository (it is: $(printf '%s' "$state" | tr -cd '[:alnum:] _./-'))"; return 1
  fi
  if ! files="$(gh api "repos/$slug/pulls/$n/files?per_page=100" 2>/dev/null)" \
     || ! count="$(printf '%s' "$files" | jq -r 'length' 2>/dev/null)" \
     || ! [[ "$count" =~ ^[0-9]+$ ]] || [ "$count" -eq 0 ] || [ "$count" -ge 100 ]; then
    # 100 is a full page: there may be more, and an unread path cannot be vouched for.
    MERGE_WHY="the list of files PR #$n changes could not be read whole, so a risk-class path cannot be ruled out"; return 1
  fi
  while IFS= read -r f; do
    if [ -z "$f" ] || is_risk_path "$f"; then
      MERGE_WHY="PR #$n changes a risk-class path ($(printf '%s' "$f" | tr -cd '[:alnum:]_./-')): a migration, an auth or boundary path, relay behaviour, policy, trip data or a compose file. Green CI does not test what those break in production"
      return 1
    fi
  done < <(printf '%s' "$files" | jq -r '.[] | .filename, (.previous_filename // empty)' 2>/dev/null)
  MERGE_NOTE="PR #$n into main: every check on ${sha:0:7} is green ($(printf '%s' "$runs" | jq -r '.check_runs | length') runs), $count changed paths, none risk-class."
  return 0
}

# What a push does beyond publishing a branch under its own name: rewrites history, removes
# a ref, or writes to main. Prints the reason, or nothing.
push_danger() {
  local c="$1" branch
  target_of "$c"
  c="$REST"
  # A variable or a substitution hides where the push goes (`git push origin $BRANCH`
  # with BRANCH=main), and what cannot be read cannot be called routine.
  if [[ "$c" == *'$'* ]] || [[ "$c" == *'`'* ]]; then
    printf 'its target is a variable or a substitution, so where it writes could not be read: name the branch'; return
  fi
  if [[ "$c" =~ (^|[[:space:]])(-f|--force|--force-with-lease[^[:space:]]*|--force-if-includes|--mirror)([[:space:]]|$) ]] \
     || [[ "$c" =~ [[:space:]]\+[^[:space:]]+ ]]; then
    printf 'a force push rewrites what everyone who fetched already has, and the old commits cannot be got back from origin'; return
  fi
  if [[ "$c" =~ (^|[[:space:]])(-d|--delete|--prune)([[:space:]]|$) ]] || [[ "$c" =~ [[:space:]]:[^[:space:]]+ ]]; then
    printf 'it deletes a branch or tag on origin'; return
  fi
  if [[ "$c" =~ (^|[[:space:]]|:)(refs/heads/)?main([[:space:]]|$) ]] || [[ "$c" =~ --all|--tags ]]; then
    printf 'it writes to main (or to every ref) directly: main is production, and work reaches it through a pull request with green CI'; return
  fi
  branch="$(git -C "$TARGET" rev-parse --abbrev-ref HEAD 2>/dev/null)"
  if [ "$branch" = "main" ]; then
    printf 'the checked-out branch is main: main is production, and work reaches it through a pull request with green CI'
  fi
}

# A rollout is approved once, per plan (CLAUDE.md "Faster delivery", 2026-11-14; spec
# docs/specs/sprint-9/568-trip-rollout.md, AC-10). `scripts/trip-rollout.py execute`
# runs exactly the plan file it is given, bound to it by digest, so the prompt READS
# that file and says what the approval covers: the commit, the trips and the steps.
#
# The file is data, written by whoever ran `plan`, and its text reaches a prompt a
# person trusts. So nothing from it is shown unless it matches the shape `plan`
# writes — a full commit id, slugs, a release id, step names — and anything else
# is reported as "not a valid rollout plan", never echoed. A file that is missing,
# unreadable, or whose digest is not the one on the command line is said so plainly:
# the command refuses it, and the prompt must not read as if it would run.
#
# Best effort and bounded: a small file, one jq, one hash. It adds no wait, so it
# sits inside the hook's time budget, and any failure leaves the standard prompt.
rollout_note() {
  local c="$1" args plan_file digest steps_arg base="" path got="" line summary steps_shown="" hex=""
  case "$c" in
    *trip-rollout.py*) ;;
    *setup-mcp.sh*--restart-only*|*restart-trip-mcp.sh*|*restart-all-trip-mcp.sh*|*companion-refresh-prompts.sh*|*'gateway stop'*|*'gateway start'*|*'gateway restart'*|*launchctl*hermes.gateway*)
      printf 'This is one step of a rollout run on its own. A whole rollout is approved once, per plan: scripts/trip-rollout.py plan, then execute.'
      return 0 ;;
    *) return 0 ;;
  esac
  args="$(printf '%s' "$c" | python3 "$MATCH" --rollout-args 2>/dev/null)" || return 0
  [ "${args%%$'\n'*}" = "execute" ] || return 0
  args="${args#execute}"
  { IFS= read -r plan_file; IFS= read -r plan_file; IFS= read -r digest; IFS= read -r steps_arg; } <<EOF
$args
EOF
  if [ -z "$plan_file" ]; then
    printf 'ROLLOUT: no --plan-file on this command, so it runs nothing (the command refuses).'
    return 0
  fi
  case "$plan_file" in
    *'$'*|*'`'*) printf 'ROLLOUT: the plan file path uses shell expansion, so this prompt cannot read it; the command refuses a plan that has changed.'; return 0 ;;
    '~'/*) plan_file="$HOME/${plan_file#\~/}" ;;
  esac
  case "$plan_file" in
    /*) path="$plan_file" ;;
    *)  base="$(printf '%s' "$payload" | jq -r '.cwd // empty' 2>/dev/null)"
        path="${base:-$PWD}/$plan_file" ;;
  esac
  if [ ! -f "$path" ] || [ ! -r "$path" ]; then
    printf 'ROLLOUT: the plan file %s is missing or unreadable, so this prompt cannot say what would run, and the command refuses it.' "${plan_file//[[:cntrl:]]/?}"
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then hex="$(shasum -a 256 "$path" 2>/dev/null | cut -d' ' -f1)"
  elif command -v sha256sum >/dev/null 2>&1; then hex="$(sha256sum "$path" 2>/dev/null | cut -d' ' -f1)"; fi
  summary="$(head -c 262144 "$path" 2>/dev/null | jq -r '
    def slug: type == "string" and length <= 63 and test("^[a-z0-9]+(-[a-z0-9]+)*$");
    if (type == "object" and .format == "trip-rollout-plan/1"
        and (.release | type == "object")
        and (.release.source_revision | type == "string" and test("^[a-f0-9]{40}$"))
        and (.release.id | type == "string" and test("^[A-Za-z0-9_.-]{1,80}$"))
        and (.steps | type == "array" and length > 0 and all(.[]; . == "site" or . == "bridge" or . == "companion" or . == "switches"))
        and (.trips | type == "array" and length > 0 and length <= 200 and all(.[]; (type == "object") and (.slug | slug))))
    then . as $p | "OK\t\(.release.source_revision)\t\(.release.id)\t\(.steps | join(", "))\t\(.trips | map(.slug) | join(", "))\t\([$p.trips[] | select(.target_status == "deprecated" and .previous_release_id == $p.release.id) | .slug] | join(", "))\t\([$p.trips[] | select(.overwrite_edited_companion == true) | .slug] | join(", "))"
    else "BAD" end' 2>/dev/null)" || summary=""
  case "$summary" in
    OK*) ;;
    *) printf 'ROLLOUT: %s is not a valid rollout plan (or this hook cannot read it), so this prompt cannot say what would run; the command refuses it.' "${plan_file//[[:cntrl:]]/?}"
       return 0 ;;
  esac
  line="$(printf '%s' "$summary" | tr '\t' '\n')"
  got="$(printf '%s\n' "$line" | sed -n '2p')"; local release steps trips withdrawn overwrite
  release="$(printf '%s\n' "$line" | sed -n '3p')"
  steps="$(printf '%s\n' "$line" | sed -n '4p')"
  trips="$(printf '%s\n' "$line" | sed -n '5p')"
  withdrawn="$(printf '%s\n' "$line" | sed -n '6p')"
  overwrite="$(printf '%s\n' "$line" | sed -n '7p')"
  if [[ "$steps_arg" =~ ^[a-z]+(,[a-z]+)*$ ]]; then
    steps_shown=" (this command narrows them to: ${steps_arg//,/, })"
  elif [ -n "$steps_arg" ]; then
    steps_shown=" (this command also has a --steps this prompt cannot read)"
  fi
  printf 'ROLLOUT, read from the plan file %s:\n  commit  %s (release %s)\n  trips   %s\n  steps   %s%s\n' \
    "${plan_file//[[:cntrl:]]/?}" "$got" "$release" "$trips" "$steps" "$steps_shown"
  # Two things an approval must not pass over, stated from fields this hook validated (a closed status, a slug list), never
  # from the plan's free text. A rollback to a release withdrawn from new builds (Decision 5, 2026-11-15): allowed only as
  # a trip's own previous release, and said so. And a companion that was edited in place being overwritten (Decision 2).
  if [ -n "$withdrawn" ]; then
    printf '  WARNING: this plan rolls back to release %s, which is DEPRECATED (no longer available for new builds), for: %s. It is accepted only because it is each of those trips'"'"'s own recorded previous release.\n' "$release" "$withdrawn"
  fi
  if [ -n "$overwrite" ]; then
    printf '  WARNING: a companion profile edited in place WILL BE OVERWRITTEN (its files are copied aside first) for: %s.\n' "$overwrite"
  fi
  if [ -z "$digest" ]; then
    printf '  NO --plan-digest on this command: it refuses to run without one.'
  elif [ -n "$hex" ] && [ "$digest" = "sha256:$hex" ]; then
    printf '  This approval covers exactly this plan (digest %s…). A changed plan file is refused by the command and asks again.' "${digest:0:19}"
  else
    printf '  WARNING: the plan file does not have the digest on the command line, so it has changed since `plan` wrote it; the command refuses it.'
  fi
}

# A `feature set <switch> on|off <scope> --live` command (#567): name the switch,
# the scope and the trips in the prompt, because "approve a deploy" alone does not
# say who feels it. Sets FEATURE_NOTE and returns 0 when $1 is such a command, 1
# otherwise (the ordinary deploy prompt then applies). Only printable, harmless
# characters from the command reach the prompt.
feature_live_note() {
  local re rest tok name="" value="" trip="" scope="" next="" words=() i
  re='(feature-cli(\.[jt]s)?|run(-script)?([[:space:]]+-[^[:space:]]+)*[[:space:]]+feature)(([[:space:]]+(--prefix=[^[:space:]]+|(--prefix|-C)[[:space:]]+[^[:space:]]+))*)([[:space:]]+--)?[[:space:]]+set[[:space:]]+([^;&|]*)'
  [[ "$1" =~ $re ]] || return 1
  rest="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"   # the last group, whatever the groups before it are
  read -r -a words <<<"$rest"
  for ((i = 0; i < ${#words[@]}; i++)); do
    tok="$(printf '%s' "${words[$i]}" | tr -cd '[:alnum:]_.:/=-')"
    case "$tok" in
      --all) scope="all" ;;
      --new-trips) scope="new" ;;
      --trip) scope="trip"; trip="$(printf '%s' "${words[$((i + 1))]:-}" | tr -cd '[:alnum:]_.:/-')"; i=$((i + 1)) ;;
      --trip=*) scope="trip"; trip="${tok#--trip=}" ;;
      --by|--database-url) i=$((i + 1)) ;;
      --*) ;;
      *) if [ -z "$name" ]; then name="$tok"; elif [ -z "$value" ]; then value="$tok"; fi ;;
    esac
  done
  case "$scope" in
    all)  next="EVERY trip, present and future — including any trip in use" ;;
    new)  next="trips created from now on (no existing trip changes)" ;;
    trip) next="the trip ${trip:-?} only — it may be in use" ;;
    *)    next="none named: the command will refuse" ;;
  esac
  FEATURE_NOTE="CLAUDE.md hard rule 2 — a feature switch set with --live changes what trips in use do, and that is a deploy: it needs explicit approval, and a commit instruction does not imply it.

Switch: ${name:-?} -> ${value:-?}
Scope:  ${scope:-none}
Trips:  ${next}

Approve only if you meant to change that right now."
  return 0
}

if [ -n "$agent" ]; then
  case "$kind" in
    deploy) rule="hard rule 2 — never deploy a live trip site without explicit approval" ;;
    *)      rule="hard rule 1 — never git commit without explicit user approval; a merge, cherry-pick, revert, rebase, gh pr merge or push is a commit by another name" ;;
  esac
  emit deny "A subagent never commits, merges, pushes or deploys (CLAUDE.md: none can commit or deploy — $rule). You are '$agent'. Hand back instead: the change, the verifier report and a proposed commit message; the lead session runs the command. Classified as: $kind."
fi

# No approval prompts (owner's decision, 2026-12-06: "I do not want a user prompting for
# approval; questions are fine; if something is important explain why").
#
# Everything above still works out WHAT a command is and what a person would want to
# know about it. What changed is the last step. `decide` used to be a permission prompt
# every time; now it is one of three answers and none of them is a prompt:
#
#   routine    no decision: the command runs. A commit, a push of a branch to its own
#              name, a local merge or rebase, a routine deploy. The mechanical checks
#              have already run.
#   important  the short list where a mistake cannot be undone. The command is refused
#              WITH THE REASON, and the session is told to put one question to the owner
#              in the conversation, saying why it matters. When he has answered, the
#              same command runs with a trailing `# owner-confirmed: <what he said>`.
#   (refused)  a failed check — preflight, red CI on a pull request — is `emit deny` as
#              before, and nothing overrides it from here.
#
# The marker is the session's own statement that the owner answered: a speed bump
# against a mistake, not a lock against a session that lies. Every use is in the
# decision log (`confirmed`), and CLAUDE.md says a session writes it only after the
# owner's answer in this conversation.
#
# Prompts are still here for whoever wants them: KINERARY_HOOK_PROMPTS=1 makes every
# `decide` a prompt again, with the same text. Codex always runs that way (its adapter
# turns a prompt into a refusal, as before), and the tests of what each prompt SAYS run
# that way too, so the evidence is still checked.
PROMPTS=""
case "${KINERARY_HOOK_PROMPTS:-}" in ''|0|false|no|off) ;; *) PROMPTS=1 ;; esac
[ -z "${KINERARY_HOOK_CALLER:-}" ] || PROMPTS=1
# An unattended session has nobody to ask (owner's decision, 2026-12-06, #835's
# assessment, F4): a scheduled task, a CI job. There the marker would be the session
# answering its own question, so it is not read at all, and an `important` decision is
# a plain refusal to leave undone and report. Explicit: KINERARY_UNATTENDED=1 in the
# environment such sessions run in. Inferred: CI, or a harness that says the session is
# not attended. Unset means attended, because a person's own terminal sets none of these.
UNATTENDED=""
case "${KINERARY_UNATTENDED:-}" in ''|0|false|no|off) ;; *) UNATTENDED=1 ;; esac
[ -z "${CI:-}${GITHUB_ACTIONS:-}" ] || UNATTENDED=1
case "${CLAUDE_CODE_SESSION_ATTENDED:-unset}" in 0|false|no|off) UNATTENDED=1 ;; esac
CONFIRMED=""
# Only as a trailing shell comment on the last line, outside quotes and heredocs: the
# phrase inside a commit message or a file being written is not the owner's answer.
[ "$(printf '%s' "$cmd" | python3 "$MATCH" --confirmed 2>/dev/null)" = "yes" ] && CONFIRMED=1

decide() {  # decide <routine|important> <reason>
  if [ -n "$PROMPTS" ]; then emit ask "$2"; fi
  if [ "$1" = "routine" ]; then log_decision go; exit 0; fi
  if [ -n "$UNATTENDED" ]; then
    emit deny "Not run: this session is unattended, so there is nobody to ask, and this is on the ask-the-owner-first list.

$2

Leave it undone. Do not look for another way, and do not write an owner-confirmed marker: nobody gave one. Finish what does not depend on it and say plainly in your report what is waiting for the owner and why."
  fi
  if [ -n "$CONFIRMED" ]; then log_decision confirmed; exit 0; fi
  emit deny "Not run yet: ask the owner first.

$2

Do not look for another way to do this. Put ONE question to the owner in the conversation: what you are about to do, why it cannot be undone, and what you checked. When he has answered yes, run the same command with this at the end of the line:
  # owner-confirmed: <his words>"
}

# The owner's standing approval for routine deploys, as an opt-in in his own settings,
# is what quiets a routine deploy when prompts are on. With prompts off it is not
# needed: every routine deploy is `routine`.
standing_deploy_ok() {
  case "${KINERARY_STANDING_DEPLOY_APPROVAL:-}" in ''|0|false|no|off) return 1 ;; esac
  [ "$(printf '%s' "$1" | python3 "$MATCH" --deploy-class 2>/dev/null)" = "routine" ]
}

case "$kind" in
  merge)
    # A pull-request merge lands on main at once, so it is the one that is checked. A
    # local merge, cherry-pick, revert or rebase changes this checkout only; it reaches
    # nobody until it is pushed, and a push to main is asked about below.
    merge_check "$norm"; rc=$?
    if [ "$rc" = 0 ] && [ -z "${KINERARY_HOOK_CALLER:-}" ]; then
      emit allow "Merge on green (CLAUDE.md, 2026-12-06): $MERGE_NOTE The sprint lock is open. A red or missing check, a risk-class path, a draft or a fork would not have been let through."
    fi
    # Unconditional: with prompts on (and for Codex) a red merge is refused too, never
    # turned into a prompt a person could approve.
    if [ "$rc" = 2 ]; then
      emit deny "Merge refused: $MERGE_WHY. Nothing overrides a red or missing check from here: get CI green on that commit (a later push needs a new run), then merge.$(merge_evidence "$cmd")"
    fi
    severity=important; [ "$rc" = 3 ] && severity=routine
    decide "$severity" "CLAUDE.md hard rule 1 — a merge, cherry-pick, revert, rebase or gh pr merge creates commits.${MERGE_WHY:+ This one lands on main, and $MERGE_WHY.}$(merge_evidence "$cmd")"
    ;;
  push)
    if docs_only_push_ok "$norm"; then
      emit allow "Delivery rules (CLAUDE.md, 2026-09-25): pushing docs-only commits on an integration or docs branch, to the branch's own upstream. Every commit being pushed changes only documentation."
    fi
    if feature_push_ok "$norm"; then
      emit allow "Delivery rules (CLAUDE.md, 2026-09-26): pushing a feature branch (fix/, feat/, carry/, chore/, claude/) to its own name on origin; nothing lands until it is merged."
    fi
    danger="$(push_danger "$norm")"
    severity=routine; [ -n "$danger" ] && severity=important
    decide "$severity" "Pushing publishes commits to origin: after this they exist for everyone who fetches, and a force push rewrites what they already had.${danger:+ This push is not a branch published under its own name: $danger.}"
    ;;
  deploy)
    if standing_deploy_ok "$cmd"; then
      log_decision standing
      exit 0
    fi
    # Routine deploys each have a way back (the previous release, the switch off, the
    # same command again), so they run and are reported afterwards. Everything else on
    # the deploy list removes a way back: a shared container (hard rule 7), travellers'
    # data, the VM's version (its migration may be `breaking`), every trip at once.
    severity=important
    [ "$(printf '%s' "$cmd" | python3 "$MATCH" --deploy-class 2>/dev/null)" = "routine" ] && severity=routine
    # A feature switch set with --live names what it changes, because "a deploy" says
    # nothing about which trips feel it (#567).
    if feature_live_note "$cmd"; then
      decide "$severity" "$FEATURE_NOTE"
    fi
    # Deploys do not go through git, so this is the only place to catch them.
    rollout="$(rollout_note "$cmd")"
    why=""
    [ "$severity" = important ] && why="

Why this one is asked about: it is not on the routine deploy list. It removes, stops or recreates a container others may be using, deletes data, changes the VM's version, or reaches every trip at once, and those have no quick way back."
    decide "$severity" "CLAUDE.md hard rule 2 — never deploy a live trip site without explicit approval. A commit instruction does not imply a deploy instruction. Approve only if you meant to deploy right now.
${rollout:+
$rollout
}
$(plan_note)$why"
    ;;
  commit)
    out=""
    # The checks read the index they are run in, so run them where the commit will
    # happen: a feature branch usually lives in a sibling worktree of this repository.
    # preflight-checks.sh inspects the checkout that CONTAINS the script, whatever the
    # working directory, so it is that worktree's own copy that has to run.
    target_of "$norm"
    check_script="$CHECKS"
    if same_repo "$TARGET"; then check_script="$(git -C "$TARGET" rev-parse --show-toplevel)/scripts/preflight-checks.sh"; fi
    if [ -x "$check_script" ]; then
      if ! out="$("$check_script" --staged 2>&1)"; then
        emit deny "Commit refused by scripts/preflight-checks.sh (CLAUDE.md Hard Rules):

$out

Fix the BLOCK lines above, or bypass deliberately with: git commit --no-verify"
      fi
    fi
    # A change to .project/sprint.json — a lock, the baseline, the sprint, an
    # override — is the owner's switch, so it is named, never one more diff.
    changes="$(printf '%s\n' "$out" | grep -E '^warn +state change' || true)"
    if [ -n "$changes" ]; then
      decide important "CLAUDE.md hard rule 1 — never git commit without explicit user approval. Mechanical checks passed. The locks are how the owner says whether the leading branch may be merged and deployed, so a session does not move them on its own.

THIS COMMIT CHANGES THE SPRINT/BASELINE STATE (.project/sprint.json):
$changes"
    fi
    if docs_only_commit_ok "$norm"; then
      emit allow "MVP-phase rule (CLAUDE.md, 2026-09-25): a docs-only commit on an integration or docs branch needs no per-commit approval. Every staged path is documentation and the mechanical checks passed."
    fi
    if feature_commit_ok "$norm"; then
      emit allow "MVP-phase rule (CLAUDE.md, 2026-09-26): a commit on a feature branch (fix/, feat/, carry/, chore/, claude/) needs no per-commit approval. No staged path is policy and the mechanical checks passed; the approval comes at the merge into the leading branch."
    fi
    decide routine "CLAUDE.md hard rule 1 — never git commit without explicit user approval. Mechanical checks passed; this prompt is the approval."
    ;;
esac
exit 0
