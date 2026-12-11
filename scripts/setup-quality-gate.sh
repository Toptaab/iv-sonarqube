#!/usr/bin/env bash
# Create the company Quality Gate "IV Way" and make it the default.
#   SONAR_HOST_URL=http://localhost:9000 SONAR_ADMIN_TOKEN=squ_xxx bash scripts/setup-quality-gate.sh
# Conditions (on new code):
#   coverage >= 70%, duplicated lines < 3%, 0 blocker issues, 0 high/critical issues
# Safe to re-run: existing gate/conditions return an error message that is printed and ignored.
set -uo pipefail

HOST="${SONAR_HOST_URL:-http://localhost:9000}"
TOKEN="${SONAR_ADMIN_TOKEN:?set SONAR_ADMIN_TOKEN (User > My Account > Security, type: User token of an admin)}"
GATE="${GATE_NAME:-IV Way}"

api() { curl -sS -u "${TOKEN}:" -X POST "$HOST/api/qualitygates/$1" "${@:2}"; echo; }

echo "==> create gate '$GATE'"
api create --data-urlencode "name=$GATE"

cond() { echo "==> $1 $2 $3"; api create_condition --data-urlencode "gateName=$GATE" -d "metric=$1" -d "op=$2" -d "error=$3"; }

cond new_coverage                LT 70
cond new_duplicated_lines_density GT 3

# Severity metrics differ by mode. Default since 10.8 is MQR mode; fall back to Standard Experience keys.
out="$(api create_condition --data-urlencode "gateName=$GATE" -d metric=new_software_quality_blocker_issues -d op=GT -d error=0)"
echo "==> blocker (MQR): $out"
if grep -q '"errors"' <<<"$out"; then
  cond new_blocker_violations  GT 0
  cond new_critical_violations GT 0
else
  cond new_software_quality_high_issues GT 0
fi

echo "==> set as default"
api set_as_default --data-urlencode "name=$GATE"

echo "Check: $HOST/quality_gates"
