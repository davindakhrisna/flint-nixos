#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
validation_tmp="$(mktemp -d)"
trap 'rm -rf -- "$validation_tmp"' EXIT

if (($# > 0)); then
	hosts=("$@")
else
	mapfile -t hosts < <(nix eval --json .#nixosConfigurations --apply builtins.attrNames | jq -r '.[]')
fi

echo "==> Checking Git visibility"
untracked_files="$(git ls-files --others --exclude-standard | grep -vxF 'TODO.md' || true)"
if [[ -n "$untracked_files" ]]; then
	echo "Error: Git-backed flakes cannot see these untracked files:" >&2
	printf '%s\n' "$untracked_files" >&2
	echo "Stage them or add an intentional ignore rule before evaluation." >&2
	exit 1
fi

echo "==> Checking whitespace"
git diff --check
git diff --cached --check

echo "==> Checking formatting and templates"
alejandra --check .
for template in modules/home/productivity/templates/*/flake.nix.template; do
	stack="$(basename "$(dirname "$template")")"
	stack_dir="$validation_tmp/$stack"
	mkdir -p "$stack_dir"
	cp "$template" "$stack_dir/flake.nix"
	printf 'use flake\n' >"$stack_dir/.envrc"
	alejandra --check "$stack_dir/flake.nix"
	nix-instantiate --parse "$template" >/dev/null
	deadnix --fail "$stack_dir/flake.nix"
	statix check "$stack_dir/flake.nix"
	nix flake check "path:$stack_dir" --no-build --all-systems
done

echo "==> Checking shell scripts"
find scripts -type f -name '*.sh' -print0 | xargs -0 shellcheck
find hosts/homelab/server/scripts -type f -name '*.sh' -print0 | xargs -0 shellcheck
find hosts/homelab/server/config -type f -name '*.sh' -print0 | xargs -0 shellcheck
find modules/home -type f -name '*.sh' -print0 | xargs -0 shellcheck

echo "==> Checking Python scripts"
if command -v python3 >/dev/null 2>&1; then
	find hosts -type f -name '*.py' -print0 | xargs -0 -r python3 -B -c '
import ast, pathlib, sys
for p in sys.argv[1:]:
    ast.parse(pathlib.Path(p).read_text(encoding="utf-8"), filename=p)
'
fi

echo "==> Checking agentic harness (Biome + Trajectory Evals + Tests)"
if command -v biome >/dev/null 2>&1; then
	biome check modules/home/productivity/agentic/harness/ modules/home/productivity/agentic/tests/
fi
if command -v node >/dev/null 2>&1; then
	node modules/home/productivity/agentic/harness/cli.mjs eval
	node --test modules/home/productivity/agentic/tests/harness-runtime.test.mjs
fi

echo "==> Checking Lua and Waybar configuration syntax"
find modules/home -type f -name '*.lua' -print0 | xargs -0 luac -p
sed -E 's@^[[:space:]]*//.*$@@; s@([},])[[:space:]]*//.*$@\1@' \
	modules/home/desktop/_pkgs/config/waybar/config.jsonc | jq empty

echo "==> Checking dead code"
deadnix --fail .

echo "==> Running static analysis"
statix check .

echo "==> Evaluating flake outputs"
nix flake check --no-build

for host in "${hosts[@]}"; do
	echo "==> Dry-building $host"
	nix build ".#nixosConfigurations.$host.config.system.build.toplevel" --dry-run
done

echo "==> All checks passed"
