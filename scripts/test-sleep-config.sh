#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

hypridle_conf="modules/home/desktop/_pkgs/config/hypr/hypridle.conf"

grep -qxF '    on-timeout = systemctl suspend' "$hypridle_conf"
if grep -q 'suspend-then-hibernate' "$hypridle_conf"; then
	echo "FAIL: hypridle.conf still triggers suspend-then-hibernate" >&2
	exit 1
fi

grep -qF 'before_sleep_cmd = hyprctl dispatch '\''hl.dsp.dpms({action="on"})'\'' || true; loginctl lock-session' "$hypridle_conf"
grep -qF 'after_sleep_cmd = sleep 0.5; hyprctl dispatch '\''hl.dsp.dpms({action="on"})'\''; brightnessctl -r' "$hypridle_conf"

resume_device="$(nix eval --raw .#nixosConfigurations.powerhouse.config.boot.resumeDevice)"
if [[ "$resume_device" != "/dev/disk/by-partlabel/disk-main-swap" ]]; then
	echo "FAIL: unexpected boot.resumeDevice: $resume_device" >&2
	exit 1
fi

kernel_params="$(nix eval --json .#nixosConfigurations.powerhouse.config.boot.kernelParams)"
if ! jq -e 'index("resume=/dev/disk/by-partlabel/disk-main-swap") != null' <<<"$kernel_params" >/dev/null; then
	echo "FAIL: boot.kernelParams missing resume=/dev/disk/by-partlabel/disk-main-swap" >&2
	exit 1
fi

udev_rules="$(nix eval --raw .#nixosConfigurations.powerhouse.config.services.udev.extraRules)"
for pattern in 'i8042 KBD port' 'ATTR{bDeviceClass}=="09"' 'ATTR{bInterfaceClass}=="03"' 'power/wakeup'; do
	if ! grep -qF "$pattern" <<<"$udev_rules"; then
		echo "FAIL: services.udev.extraRules missing $pattern" >&2
		exit 1
	fi
done

tmp_rules="$(mktemp --suffix=.rules)"
trap 'rm -f -- "$tmp_rules"' EXIT
printf '%s\n' "$udev_rules" >"$tmp_rules"
udevadm verify "$tmp_rules"

echo "PASS: sleep, DPMS, resumeDevice, and input wakeup config checks passed"
