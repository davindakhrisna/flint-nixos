{
  flake.homeModules.complementary = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.complementary or false;
    customExtensionsDir = ./extensions;

    updatePiExtensions = pkgs.writeShellApplication {
      name = "update-pi-extensions";
      runtimeInputs = with pkgs; [
        coreutils
        git
        nodejs
        util-linux
      ];
      text = ''
        mkdir -p "$HOME/.cache" "$HOME/.pi/agent/extensions" "$HOME/.pi/agent/agents" "$HOME/.pi/agent/prompts"

        exec 9>"$HOME/.cache/update-pi-extensions.lock"
        flock -n 9 || exit 0

        # Clean legacy Home Manager /nix/store symlinks so imperative writes succeed
        for target in \
          "$HOME/.pi/agent/extensions" \
          "$HOME/.pi/agent/extensions/plan-mode" \
          "$HOME/.pi/agent/extensions/subagent" \
          "$HOME/.pi/agent/agents" \
          "$HOME/.pi/agent/prompts"; do
          if [[ -L "$target" ]] && [[ "$(readlink -f "$target" || true)" == /nix/store/* ]]; then
            rm -f "$target"
          fi
        done

        mkdir -p "$HOME/.pi/agent/extensions" "$HOME/.pi/agent/agents" "$HOME/.pi/agent/prompts"

        # Upstream Pi example extensions (imperative via npx giget)
        npx -y giget@latest gh:earendil-works/pi/packages/coding-agent/examples/extensions/plan-mode \
          "$HOME/.pi/agent/extensions/plan-mode" --force || \
          echo "Warning: failed to update Pi plan-mode extension" >&2

        if npx -y giget@latest gh:earendil-works/pi/packages/coding-agent/examples/extensions/subagent \
          "$HOME/.pi/agent/extensions/subagent" --force; then
          if [[ -d "$HOME/.pi/agent/extensions/subagent/agents" ]]; then
            cp -rf "$HOME/.pi/agent/extensions/subagent/agents/." "$HOME/.pi/agent/agents/"
          fi
          if [[ -d "$HOME/.pi/agent/extensions/subagent/prompts" ]]; then
            cp -rf "$HOME/.pi/agent/extensions/subagent/prompts/." "$HOME/.pi/agent/prompts/"
          fi
        else
          echo "Warning: failed to update Pi subagent extension" >&2
        fi

        # Sync Flint's custom TypeScript extensions imperatively (writable copies)
        for ext in "${customExtensionsDir}"/*.ts; do
          [[ -f "$ext" ]] || continue
          dest="$HOME/.pi/agent/extensions/$(basename "$ext")"
          if [[ -L "$dest" ]]; then
            rm -f "$dest"
          fi
          install -Dm644 "$ext" "$dest"
        done
      '';
    };
  in {
    config = lib.mkIf enabled {
      home = {
        packages = with pkgs; [
          codebase-memory-mcp
          alejandra
          biome
          deadnix
          libnotify
          ruff
          selene
          shellcheck
          shfmt
          statix
          stylua
          updatePiExtensions
        ];

        activation = {
          seedPiMcp = lib.hm.dag.entryAfter ["writeBoundary"] ''
            if [[ ! -v DRY_RUN ]] && [[ ! -f "$HOME/.pi/agent/mcp.json" ]]; then
              mkdir -p "$HOME/.pi/agent"
              cat > "$HOME/.pi/agent/mcp.json" <<'EOF'
            {
              "mcpServers": {
                "codebase-memory": {
                  "command": "codebase-memory-mcp",
                  "args": []
                }
              }
            }
            EOF
            fi
          '';

          updatePiExtensions = lib.hm.dag.entryAfter ["reloadSystemd"] ''
            if [[ ! -v DRY_RUN ]] && [[ -n "''${XDG_RUNTIME_DIR:-}" ]] && [[ -S "''${XDG_RUNTIME_DIR}/bus" ]]; then
              ${pkgs.systemd}/bin/systemctl --user start --no-block update-pi-extensions.service || true
            fi
          '';
        };
      };

      systemd.user = {
        services.update-pi-extensions = {
          Service = {
            Type = "oneshot";
            TimeoutStartSec = "5min";
            ExecStart = lib.getExe updatePiExtensions;
          };
        };

        timers.update-pi-extensions = {
          Timer = {
            OnStartupSec = "2m";
            OnUnitActiveSec = "1h";
            Persistent = true;
          };
          Install.WantedBy = ["timers.target"];
        };
      };
    };
  };
}
