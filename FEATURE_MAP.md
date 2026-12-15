# Feature Map

## Flake Entry & Hosts
- `flake.nix`: Flake-parts + `import-tree` entrypoint exposing `nixosConfigurations` and `homeModules.default`.
- `hosts/powerhouse/`: Primary laptop (`Acer Nitro AN515-57`, Intel CPU + NVIDIA dGPU, Disko Btrfs + 32G swap `/dev/disk/by-partlabel/disk-main-swap`, `boot.resumeDevice`, S3 input wakeup udev rules).
- `hosts/portable/`: Portable AMD laptop (`cpu = "amd"`, `gpu = "amd"`, Disko layout).
- `hosts/homelab/`: Always-on AMD server/desktop (`HandleLidSwitch = "ignore"`, `hypridle` disabled, `hosts/homelab/server/` services for NAS, Tailscale, Glance, CouchDB, torrents).
- `hosts/template/`: Starter host template.

## System Modules (`modules/system/`)
- `options.nix`: `var` option schema (`cpu`, `gpu`, `nvidia`, `dualBoot`, `features`, `extra`).
- `base.nix`: Home Manager wiring, `nh`, `nix` settings, `power-profiles-daemon`, `systemd.sleep.settings.Sleep`.
- `boot.nix`: `linuxPackages_zen`, Limine EFI bootloader, dual-boot entry, RTC local-time toggle.
- `hardware.nix`: CPU microcode, Intel/AMD/NVIDIA graphics (`powerManagement.enable`), VA-API/QuickSync, OpenTabletDriver.
- `desktop.nix`: Hyprland with UWSM, `ly` display manager, XDG portals, `hyprlock` PAM, Bluetooth (`btusb.enable_autosuspend=0`), fonts.
- `audio.nix`, `compute.nix`, `containers.nix`, `gaming.nix`, `networking.nix`, `overlays.nix`, `security.nix`: Subsystem modules.

## Home Modules (`modules/home/`)
- `desktop/_pkgs/`: Hyprland (`hyprland.nix`, `config/hypr/`), `hypridle` + `hyprlock` (`lockscreen.nix`, `hypridle.conf`, `hyprlock.conf`), `waybar`, `dunst`, `wallpaper`.
- `productivity/`: `coding.nix`, `creative.nix`, `tools.nix`, `programs.nix`, `templates/`, and `agentic/` (`agents.nix`, `complementary.nix`, `harness/`, `rules/`, `tests/`).
- `entertainment/`: `gaming.nix`, `social.nix`.
- `shell/`: `zsh.nix`, `starship.nix`, `cli.nix`.

## Validation & Maintenance (`scripts/`)
- `scripts/check.sh`: Repo check script (Git visibility, whitespace, `alejandra`, templates, `shellcheck`, Python AST, `biome`, harness evals/tests, Lua/Waybar syntax, `deadnix`, `statix`, `nix flake check`, host dry-builds).
- `scripts/test-sleep-config.sh`: Targeted assertions for `hypridle.conf` suspend/DPMS settings and `powerhouse` `boot.resumeDevice` / wakeup udev rules (wired via `.flint-verify.json`).
