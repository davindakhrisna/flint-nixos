#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$repo_dir"

./scripts/check.sh homelab

echo "==> Checking homelab server configuration"
test "$(nix eval --raw .#nixosConfigurations.homelab.config.networking.hostName)" = homelab
test "$(nix eval --json .#nixosConfigurations.homelab.config.var.features.desktop)" = true
test "$(nix eval --json .#nixosConfigurations.homelab.config.var.features.creative)" = false
test "$(nix eval --json .#nixosConfigurations.homelab.config.services.tailscale.enable)" = true
