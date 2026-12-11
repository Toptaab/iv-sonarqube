#!/usr/bin/env bash
# One-time host setup for SonarQube + GitHub Actions runners.
# Supports Amazon Linux 2023 and Ubuntu 22.04/24.04. Run as root:  sudo bash scripts/setup-ec2.sh
# Idempotent: safe to re-run.
set -euo pipefail

SWAP_GB="${SWAP_GB:-4}"          # 0 to skip
RUNNER_USER="${RUNNER_USER:-gha}"

[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }
. /etc/os-release

echo "==> Installing Docker + Compose plugin ($ID $VERSION_ID)"
case "$ID" in
  amzn)
    # unzip/tar/git: actions + scanner; libicu: runner; gcc-c++/make/python3: native npm modules (bcrypt)
    dnf install -y docker git jq tar gzip unzip libicu gcc-c++ make python3
    # AL2023 ships gnupg2-minimal (no gpg-agent/dirmngr); sonarqube-scan-action needs full gpg
    # to verify the scanner signature ("No dirmngr" / "failed to start gpg-agent").
    rpm -q gnupg2-full >/dev/null 2>&1 || dnf swap -y gnupg2-minimal gnupg2-full
    if ! docker compose version >/dev/null 2>&1; then
      arch="$(uname -m)"   # x86_64 | aarch64
      mkdir -p /usr/local/lib/docker/cli-plugins
      curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-${arch}" \
        -o /usr/local/lib/docker/cli-plugins/docker-compose
      chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
    fi
    ;;
  ubuntu)
    apt-get update -y
    apt-get install -y ca-certificates curl git jq tar gzip unzip gnupg dirmngr build-essential python3
    if ! command -v docker >/dev/null 2>&1; then
      install -m 0755 -d /etc/apt/keyrings
      curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
      chmod a+r /etc/apt/keyrings/docker.asc
      echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
        > /etc/apt/sources.list.d/docker.list
      apt-get update -y
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    fi
    ;;
  *) echo "Unsupported OS: $ID"; exit 1 ;;
esac
systemctl enable --now docker
docker compose version

echo "==> Kernel settings required by SonarQube's embedded Elasticsearch"
cat > /etc/sysctl.d/99-sonarqube.conf <<'EOF'
vm.max_map_count=524288
fs.file-max=131072
EOF
sysctl --system >/dev/null
sysctl vm.max_map_count fs.file-max

if [[ "$SWAP_GB" -gt 0 && ! -f /swapfile ]]; then
  echo "==> Adding ${SWAP_GB}G swap (safety net for 8 GB instances during builds)"
  fallocate -l "${SWAP_GB}G" /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=$((SWAP_GB*1024))
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Non-root user '${RUNNER_USER}' for GitHub Actions runners (NOT in the docker group on purpose)"
id "$RUNNER_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$RUNNER_USER"
mkdir -p /opt/gha-runners
chown "$RUNNER_USER:$RUNNER_USER" /opt/gha-runners

echo
echo "Done. Next:"
echo "  cp .env.example .env && edit POSTGRES_PASSWORD"
echo "  docker compose up -d && docker compose logs -f sonarqube"
echo "  sudo bash scripts/add-runner.sh <owner/repo> <registration-token>"
