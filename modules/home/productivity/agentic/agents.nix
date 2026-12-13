{
  flake.homeModules.agents = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.agents or false;

    rulesDir = ./rules;

    ruleFiles = lib.filterAttrs (
      name: type: type == "regular" && lib.hasSuffix ".md" name
    ) (builtins.readDir rulesDir);

    combinedRules = lib.concatMapStringsSep "\n\n---\n\n" (
      name: builtins.readFile (rulesDir + "/${name}")
    ) (builtins.attrNames ruleFiles);

    imperativeSkills = [
      "anthropics/skills@frontend-design"
      "mattpocock/skills@grill-with-docs"
      "mattpocock/skills@to-tickets"
      "DietrichGebert/ponytail@ponytail"
      "cloudflare/security-audit-skill@security-audit"
      "brianlovin/agent-config@simplify"
      "obra/superpowers@systematic-debugging"
      "vercel-labs/agent-skills@vercel-composition-patterns"
    ];

    skillsInstallCommands =
      lib.concatMapStringsSep "\n" (
        spec: ''
          npx -y skills add ${lib.escapeShellArg spec} -g -a antigravity pi -y || \
            echo "Warning: skill installation failed for ${spec}" >&2
        ''
      )
      imperativeSkills;

    updateAiTools = pkgs.writeShellApplication {
      name = "update-ai-tools";
      runtimeInputs = with pkgs; [
        coreutils
        curl
        git
        gnugrep
        gnused
        gnutar
        gzip
        nodejs
        patchelf
        util-linux
      ];
      text = ''
        export PATH="$HOME/.local/bin:$PATH"
        mkdir -p "$HOME/.local/bin" "$HOME/.cache"

        exec 9>"$HOME/.cache/update-ai-tools.lock"
        flock -n 9 || exit 0

        # Antigravity CLI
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

        # Pi coding agent
        if curl -fsSL https://pi.dev/install.sh | sh; then
          if [[ ! -f "$HOME/.pi/agent/settings.json" ]]; then
            mkdir -p "$HOME/.pi/agent"
            cat > "$HOME/.pi/agent/settings.json" <<'EOF'
        {
          "defaultProvider": "opencode-go",
          "defaultThinkingLevel": "medium"
        }
        EOF
          fi
        else
          echo "Warning: Pi installation failed or was skipped" >&2
        fi

        # Imperative agent skills (managed via npx skills)
        for skill_dir in \
          "$HOME/.agents/skills" \
          "$HOME/.gemini/antigravity-cli/skills" \
          "$HOME/.pi/agent/skills"; do
          if [[ -L "$skill_dir" ]] && [[ "$(readlink -f "$skill_dir" || true)" == /nix/store/* ]]; then
            rm -f "$skill_dir"
          fi
        done

        ${skillsInstallCommands}
      '';
    };
  in {
    config = lib.mkIf enabled {
      home = {
        sessionPath = [
          "$HOME/.local/bin"
        ];
        packages = [
          updateAiTools
          pkgs.nodejs
        ];

        file = {
          ".gemini/GEMINI.md".text = combinedRules;
          ".pi/agent/AGENTS.md".text = combinedRules;

          ".agents/rules" = {
            source = rulesDir;
            recursive = true;
          };
          ".gemini/antigravity-cli/rules" = {
            source = rulesDir;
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
          Service = {
            Type = "oneshot";
            TimeoutStartSec = "10min";
            ExecStart = lib.getExe updateAiTools;
          };
        };

        timers.update-ai-tools = {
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
