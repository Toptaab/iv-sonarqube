#!/usr/bin/env bash
# Register a GitHub Actions self-hosted runner (label: sonar) and run it as a systemd service.
#
#   sudo bash scripts/add-runner.sh <target> <registration-token>
#
# <target> can be any of:
#   owner/repo                              repo-level runner (personal accounts: one per repo)
#   https://github.com/owner/repo           same, full URL
#   https://github.com/my-org               org-level runner: ONE runner shared by every repo in the org
# Token: Settings > Actions > Runners > New self-hosted runner (the value after --token, valid ~1 hour).
# GitHub's own "--url X --token Y" style is accepted too.
#
# Remove later:
#   sudo bash scripts/add-runner.sh --remove <target> <removal-token>
set -euo pipefail

RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"   # latest on 2026-12-11; the runner auto-updates afterwards
RUNNER_USER="${RUNNER_USER:-gha}"
LABELS="${LABELS:-sonar}"                    # self-hosted,linux,x64 are added automatically
BASE=/opt/gha-runners

[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }
id "$RUNNER_USER" >/dev/null 2>&1 || { echo "User $RUNNER_USER missing: run scripts/setup-ec2.sh first"; exit 1; }

usage() { echo "usage: add-runner.sh [--remove] <owner/repo | https://github.com/owner[/repo]> <token>"; exit 1; }

REMOVE=0 TARGET="" TOKEN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --remove) REMOVE=1 ;;
    --url)    TARGET="${2:-}"; shift ;;
    --token)  TOKEN="${2:-}"; shift ;;
    -h|--help) usage ;;
    *) if [[ -z "$TARGET" ]]; then TARGET="$1"; elif [[ -z "$TOKEN" ]]; then TOKEN="$1"; else usage; fi ;;
  esac
  shift
done

# Strip whitespace / CR that sneaks in when pasting into a Session Manager window.
TARGET="$(printf '%s' "$TARGET" | tr -d '[:space:]')"
TOKEN="$(printf '%s' "$TOKEN" | tr -d '[:space:]')"
[[ -n "$TARGET" && -n "$TOKEN" ]] || usage

PATH_PART="${TARGET#https://github.com/}"
PATH_PART="${PATH_PART%.git}"
PATH_PART="${PATH_PART%/}"
[[ "$PATH_PART" =~ ^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)?$ ]] || { echo "Bad target: $TARGET"; exit 1; }
URL="https://github.com/${PATH_PART}"

DIR="$BASE/${PATH_PART//\//__}"
NAME="$(hostname -s)-${PATH_PART//\//-}"

# Run a command as the runner user inside $DIR, passing arguments as-is (no string re-parsing).
as_runner() { (cd "$DIR" && sudo -u "$RUNNER_USER" -H -- "$@"); }

if [[ $REMOVE -eq 1 ]]; then
  [[ -d "$DIR" ]] || { echo "No runner directory $DIR"; exit 1; }
  (cd "$DIR" && ./svc.sh stop || true; ./svc.sh uninstall || true)
  as_runner ./config.sh remove --token "$TOKEN"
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
  as_runner curl -fsSL -o "$TARBALL" "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${TARBALL}"
  as_runner tar xzf "$TARBALL"
  rm -f "$DIR/$TARBALL"
  # Amazon Linux may not be recognised by this helper; setup-ec2.sh already installed libicu there.
  "$DIR/bin/installdependencies.sh" || echo "WARN: installdependencies.sh failed; make sure libicu is installed"
fi

echo "==> Registering $NAME -> $URL"
as_runner ./config.sh --unattended --replace \
  --url "$URL" \
  --token "$TOKEN" \
  --name "$NAME" \
  --labels "$LABELS" \
  --work _work

(cd "$DIR" && ./svc.sh install "$RUNNER_USER" && ./svc.sh start && ./svc.sh status | head -5)

echo
echo "Runner '$NAME' registered for $URL with labels: self-hosted, linux, ${ARCH}, ${LABELS}"
