{
  flake.homeModules.agents = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.agents or false;

    skillsDir = ./config/instructions/skills;
    rulesDir = ./config/instructions/rules;

    ruleFiles = lib.filterAttrs (
      name: type: type == "regular" && lib.hasSuffix ".md" name
    ) (builtins.readDir rulesDir);

    combinedRules = lib.concatMapStringsSep "\n\n---\n\n" (
      name: builtins.readFile (rulesDir + "/${name}")
    ) (builtins.attrNames ruleFiles);

    dshPkgs = pkgs.callPackage ../../system/packages/_dsh.nix {};

    updateAiTools = pkgs.writeShellApplication {
      name = "update-ai-tools";
      runtimeInputs = with pkgs; [
        coreutils
        curl
        findutils
        gawk
        git
        gnugrep
        gnused
        gnutar
        gzip
        nodejs
        patchelf
        pnpm
        util-linux
      ];
      text = ''
        export PATH="$HOME/.local/bin:$PATH"
        export PNPM_HOME="$HOME/.local/share/pnpm"
        mkdir -p "$HOME/.local/bin" "$HOME/.cache" "$PNPM_HOME"

        exec 9>"$HOME/.cache/update-ai-tools.lock"
        flock -n 9 || exit 0

        # 1. Codex + seed MCP servers into writable ~/.codex/config.toml
        if curl -fsSL https://chatgpt.com/codex/install.sh |
            CODEX_NON_INTERACTIVE=1 CODEX_INSTALL_DIR="$HOME/.local/bin" sh; then
          mkdir -p "$HOME/.codex"
          touch "$HOME/.codex/config.toml"
          if ! grep -q "\[mcp_servers.codebase-memory\]" "$HOME/.codex/config.toml"; then
            cat >> "$HOME/.codex/config.toml" << 'EOF'

        [features]
        hooks = true

        [mcp_servers.codebase-memory]
        command = "codebase-memory-mcp"

        [mcp_servers.serena]
        command = "serena-mcp"
        startup_timeout_sec = 30
        EOF
          fi
        else
          echo "Warning: Codex installation failed or was skipped" >&2
        fi

        # 2. Antigravity CLI
        if curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir "$HOME/.local/bin"; then
          if [[ -f "$HOME/.local/bin/agy" ]]; then
            tmp_agy=$(mktemp "$HOME/.local/bin/agy.tmp.XXXXXX")
            cp "$HOME/.local/bin/agy" "$tmp_agy"
            patchelf --set-interpreter ${lib.escapeShellArg pkgs.stdenv.cc.bintools.dynamicLinker} "$tmp_agy"
            chmod +x "$tmp_agy"
            mv -f "$tmp_agy" "$HOME/.local/bin/agy"
          fi
        else
          echo "Warning: Antigravity installation failed or was skipped" >&2
        fi

        if npm install -g --prefix "$HOME/.local" --force @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui; then
          "${dshPkgs.patchDsh}/bin/dsh-patch"

          dsh_bin="$HOME/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
          if [[ -f "$dsh_bin" ]]; then
            # Write a regular launcher script (not a /nix/store symlink) using $basedir
            # so dsh-tui's resolveLauncherPath() resolves @deepseek-ai/dsh cleanly.
            rm -f "$HOME/.local/bin/dsh"
            cat > "$HOME/.local/bin/dsh" <<'EOF'
        #!/usr/bin/env bash
        basedir=$(dirname "$0")
        : "$basedir/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
        exec "${dshPkgs.dsh}/bin/dsh" "$@"
        EOF
            chmod +x "$HOME/.local/bin/dsh"
          fi

          dsh_tui_bin="$HOME/.local/lib/node_modules/@deepseek-harness-tui/dsh-tui/bin/dsh-tui.js"
          if [[ -f "$dsh_tui_bin" ]]; then
            rm -f "$HOME/.local/bin/dsh-tui" "$HOME/.local/bin/dst"
            ln -sf "${dshPkgs.dshTui}/bin/dsh-tui" "$HOME/.local/bin/dsh-tui"
            ln -sf "${dshPkgs.dst}/bin/dst" "$HOME/.local/bin/dst"
          fi

          # Keep dsh-tui profile in sync with the global launcher version
          tui_pkg="$HOME/.local/lib/node_modules/@deepseek-harness-tui/dsh-tui/package.json"
          profile_pkg="$HOME/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/package.json"
          if [[ -x "$HOME/.local/bin/dsh" ]] && [[ -f "$tui_pkg" ]]; then
            tui_version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$tui_pkg")
            profile_version=""
            if [[ -f "$profile_pkg" ]]; then
              profile_version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$profile_pkg")
            fi
            if [[ "$profile_version" != "$tui_version" ]]; then
              "$HOME/.local/bin/dsh" plugin --profile dsh-tui add "@deepseek-harness-tui/dsh-tui@$tui_version" || true
              "${dshPkgs.patchDsh}/bin/dsh-patch"
            fi
          fi
        else
          echo "Warning: DeepSeek Harness npm update failed or was skipped" >&2
        fi
      '';
    };
  in {
    config = lib.mkIf enabled {
      home = {
        sessionPath = [
          "$HOME/.local/bin"
          "$HOME/.local/share/pnpm"
        ];
        sessionVariables = {
          PNPM_HOME = "$HOME/.local/share/pnpm";
        };
        packages = [
          updateAiTools
          pkgs.nodejs
          pkgs.pnpm
          dshPkgs.dsh
          dshPkgs.dshTui
          dshPkgs.dst
        ];

        file = {
          ".codex/AGENTS.md".text = combinedRules;
          ".dsh/AGENTS.md".text = combinedRules;
          ".gemini/GEMINI.md".text = combinedRules;

          ".agents/rules" = {
            source = rulesDir;
            recursive = true;
          };
          ".gemini/antigravity-cli/rules" = {
            source = rulesDir;
            recursive = true;
          };

          ".agents/skills" = {
            source = skillsDir;
            recursive = true;
          };
          ".gemini/antigravity-cli/skills" = {
            source = skillsDir;
            recursive = true;
          };
        };

        activation.updateAiTools = lib.hm.dag.entryAfter ["reloadSystemd"] ''
          if [[ ! -v DRY_RUN ]] && [[ -n "''${XDG_RUNTIME_DIR:-}" ]] && [[ -S "''${XDG_RUNTIME_DIR}/bus" ]]; then
            ${pkgs.systemd}/bin/systemctl --user start --no-block update-ai-tools.service || true
          fi
        '';
      };

      systemd.user = {
        services.update-ai-tools = {
          Unit.Description = "Install and update AI CLI tools";
          Service = {
            Type = "oneshot";
            TimeoutStartSec = "5min";
            ExecStart = lib.getExe updateAiTools;
          };
        };

        timers.update-ai-tools = {
          Unit.Description = "Keep AI CLI tools current";
          Timer = {
            OnStartupSec = "1m";
            OnUnitActiveSec = "1h";
            Persistent = true;
          };
          Install.WantedBy = ["timers.target"];
        };
      };
    };
  };
}
