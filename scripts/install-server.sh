#!/usr/bin/env bash
set -euo pipefail

if ((EUID != 0)); then
	exec sudo -- "$0" "$@"
fi

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
install_user="${SUDO_USER:-kryisnn}"
age_key="${SOPS_AGE_KEY_FILE:-/home/${install_user}/.config/sops/age/server.key}"

if [[ ! -f "$age_key" ]]; then
	printf 'Missing SOPS age key: %s\n' "$age_key" >&2
	exit 1
fi

target="$(nix eval --raw "path:${repo_dir}#nixosConfigurations.server.config.disko.devices.disk.main.device")"
target_real="$(realpath -m "$target")"

if [[ ! -b "$target" ]]; then
	printf 'Target disk not found: %s\n' "$target" >&2
	exit 1
fi

root_src="$(findmnt -rn -o SOURCE /)"
root_disk=""
if [[ -b "$root_src" ]]; then
	root_real="$(realpath "$root_src")"
	root_parent="$(lsblk -no PKNAME "$root_real" | head -n 1 || true)"
	if [[ -n "$root_parent" ]]; then
		root_disk="/dev/$root_parent"
	else
		root_disk="$root_real"
	fi
fi

if [[ "$root_disk" == "$target_real" || "$root_src" == "$target_real" ]]; then
	printf 'Refusing to wipe current root disk %s. Run this from a live USB on the portable machine.\n' "$target_real" >&2
	exit 1
fi

while read -r part; do
	swapoff "$part" 2>/dev/null || true
	umount "$part" 2>/dev/null || true
done < <(lsblk -nrpo NAME "$target_real" | tail -n +2)

for target_mount in /mnt/boot /mnt; do
	umount "$target_mount" 2>/dev/null || umount -l "$target_mount" 2>/dev/null || true
done

if mountpoint -q /mnt; then
	printf '/mnt is still mounted; unmount it first.\n' >&2
	exit 1
fi

mkdir -p /mnt
nix shell nixpkgs#e2fsprogs -c chattr -R -i /mnt 2>/dev/null || true
find /mnt -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +

cd "$repo_dir"

nix run github:nix-community/disko -- \
	--mode destroy,format,mount \
	--yes-wipe-all-disks \
	--flake "path:${repo_dir}#server"

install -Dm600 -o root -g root "$age_key" /mnt/var/lib/sops-nix/key.txt
nixos-install --flake "path:${repo_dir}#server" --no-root-password

sync
umount -R /mnt
printf 'Installed host server on %s.\n' "$target"
