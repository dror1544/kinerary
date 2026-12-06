#!/bin/bash
# risk-class-paths.sh — does this change set carry a risk-class change?
#
# Reads changed paths from stdin, one per line. Prints every path that is
# risk class and exits 0 when there is at least one; exits 1 when there is
# none. No model runs: this is a path list.
#
# Risk class (CLAUDE.md, "Faster delivery"): a migration, an auth or boundary
# path, or relay behaviour. Those are the changes the release-time regression
# plan must look at hardest, and where the owner may be asked for a manual
# test before the deploy (owner's decision, 2026-12-06: assess before the
# deploy, not per PR).
#
# .github/workflows/regression-assessment.yml calls it on every PR and puts
# the `risk-class` label on a match, so a risky PR is visible on the PR list
# without a model run. The list errs toward flagging: a false label costs a
# glance, a missed one costs a release that was not looked at.
#
# bash 3.2 compatible on purpose (tests/scripts/test_shell_scripts_parse.py).

set -euo pipefail

found=0
while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  case "$path" in
    control-plane/db/migrations/*|shared/*|mcp/*|\
    server/server.js|server/control-plane-auth.js|server/photo-strip.js|server/trip-mcp/*|\
    control-plane/api/src/relay/*|control-plane/api/src/model-runner.ts|control-plane/api/src/identity.ts|\
    control-plane/api/src/*auth*.ts)
      # A test file under one of those directories is not itself a change of
      # behaviour.
      case "${path##*/}" in
        *.test.*|*.spec.*) continue ;;
      esac
      printf '%s\n' "$path"
      found=1
      ;;
  esac
done

[ "$found" -eq 1 ]
