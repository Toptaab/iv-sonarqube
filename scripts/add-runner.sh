#!/usr/bin/env bash
# Register one GitHub Actions self-hosted runner for ONE repo (personal accounts have no org-level runners).
# Run once per repo:
#   sudo bash scripts/add-runner.sh <owner/repo> <registration-token>
# Token: repo > Settings > Actions > Runners > New self-hosted runner (valid ~1 hour).
# Remove later:
#   sudo bash scripts/add-runner.sh --remove <owner/repo> <removal-token>
set -euo pipefail

RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"   # latest on 2026-12-11; runner auto-updates afterwards
RUNNER_USER="${RUNNER_USER:-gha}"
LABELS="${LABELS:-sonar}"                    # self-hosted,linux,x64 are added automatically
BASE=/opt/gha-runners

[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }

REMOVE=0
if [[ "${1:-}" == "--remove" ]]; then REMOVE=1; shift; fi
REPO="${1:?usage: add-runner.sh [--remove] <owner/repo> <token>}"
TOKEN="${2:?missing token}"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "Bad repo: $REPO"; exit 1; }

DIR="$BASE/${REPO//\//__}"
NAME="$(hostname -s)-${REPO//\//-}"
as_runner() { sudo -u "$RUNNER_USER" -H bash -c "cd '$DIR' && $*"; }

if [[ $REMOVE -eq 1 ]]; then
  cd "$DIR"
  ./svc.sh stop || true
  ./svc.sh uninstall || true
  as_runner "./config.sh remove --token '$TOKEN'"
  echo "Runner unregistered. Directory left in place: $DIR (delete it yourself if you want)."
  exit 0
fi

case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64) ARCH=arm64 ;;
  *) echo "Unsupported arch"; exit 1 ;;
esac

mkdir -p "$DIR"
chown "$RUNNER_USER:$RUNNER_USER" "$DIR"

if [[ ! -f "$DIR/config.sh" ]]; then
  TARBALL="actions-runner-linux-${ARCH}-${RUNNER_VERSION}.tar.gz"
  as_runner "curl -fsSL -o '$TARBALL' 'https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${TARBALL}' && tar xzf '$TARBALL' && rm '$TARBALL'"
  # Amazon Linux may not be recognised by this helper; setup-ec2.sh already installed libicu there.
  "$DIR/bin/installdependencies.sh" || echo "WARN: installdependencies.sh failed; make sure libicu is installed"
fi

as_runner "./config.sh --unattended --replace \
  --url 'https://github.com/${REPO}' \
  --token '$TOKEN' \
  --name '$NAME' \
  --labels '$LABELS' \
  --work _work"

cd "$DIR"
./svc.sh install "$RUNNER_USER"
./svc.sh start
./svc.sh status | head -5

echo
echo "Runner '$NAME' registered for $REPO with labels: self-hosted, linux, ${ARCH}, ${LABELS}"
