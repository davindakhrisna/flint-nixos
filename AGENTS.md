# Repository Guidelines

## Project Structure & Module Organization

Flint is a multi-host NixOS flake. `flake.nix` uses flake-parts and import-tree to discover module `.nix` files under `modules/` and `hosts/`. Put machine definitions in `hosts/<name>/default.nix`, machine-specific hardware in `hosts/<name>/_hardware.nix`, and Disko layouts in `hosts/<name>/_disko.nix`. Shared system settings live in `modules/system/`; Home Manager settings live in `modules/home/` by area (`desktop/`, `entertainment/`, `productivity/`, `shell/`), bundled via `self.homeModules.default`. Files prefixed with `_` (such as `_lsp.nix`, `_lazyvim.nix`, `_mkenv.nix`, and `_pkgs/`) are skipped by import-tree and imported explicitly. `scripts/` holds maintenance and extra setup commands. There is no separate test directory.

## Build, Test, and Development Commands

- `nix develop` enters the tooling shell; direnv loads it from `.envrc` when available.
- `alejandra .` formats Nix files. `deadnix .` and `statix check .` find unused Nix code and common anti-patterns.
- `./scripts/check.sh` checks Git visibility, formatting, templates, shell/Python/Lua/TypeScript/Waybar syntax, deadnix, statix, flake outputs, and dry-builds all hosts. Pass a host, such as `./scripts/check.sh powerhouse`, to limit dry-builds.
- `nh os switch` builds and activates the local system after validation. Use it only on the intended host.

## Coding Style & Naming Conventions

Follow nearby Nix code: two-space indentation, descriptive option names, and small files grouped by responsibility. Format Nix with Alejandra; the validation script enforces it. Keep shell scripts Bash-compatible and ShellCheck-clean. Keep TypeScript extensions Biome-clean and Lua files StyLua-formatted. Place host-specific and personal values (such as Git identity and managed browser homepages) in `hosts/` rather than shared modules. New `.nix` files must be tracked by Git before flake evaluation can see them.

## Testing Guidelines

This repository has no dedicated unit-test framework or coverage target. Treat `./scripts/check.sh` as the required pre-switch check. For a host change, run the check with that host name; for shared changes, check all hosts.

## Commit & Pull Request Guidelines

Recent commits use short subjects such as `feat(dev): ...`, `fix(waybar): ...`, and `add: ...`. Use a concise verb and scope when useful. In pull requests, explain affected hosts or modules, include the validation command and result, link a relevant issue when one exists, and add screenshots for visible desktop changes. Call out hardware assumptions and any change that requires a system switch.
