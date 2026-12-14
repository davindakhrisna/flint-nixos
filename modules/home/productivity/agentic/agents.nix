{
  flake.homeModules.agents = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.agents or false;

    imperativeSkills = [
      "anthropics/skills@frontend-design"
      "mattpocock/skills@grill-me"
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
          npx -y skills add ${lib.escapeShellArg spec} -g -a antigravity opencode -y || \
            echo "Warning: skill installation failed for ${spec}" >&2
        ''
      )
      imperativeSkills;

    updateAiTools = pkgs.writeShellApplication {
      name = "update-ai-tools";
      runtimeInputs = with pkgs; [
        bash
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
        export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
        mkdir -p "$HOME/.local/bin" "$HOME/.opencode/bin" "$HOME/.cache"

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

        # OpenCode CLI
        if ! curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path; then
          echo "Warning: OpenCode installation failed or was skipped" >&2
        fi

        # T3 Code
        if ! curl -fsSL https://t3.codes/install.sh | sh; then
          echo "Warning: T3 Code installation failed or was skipped" >&2
        fi

        # Clean legacy /nix/store symlinks before imperative skill installation
        for skill_dir in \
          "$HOME/.agents/skills" \
          "$HOME/.gemini/antigravity-cli/skills" \
          "$HOME/.config/opencode/skills"; do
          if [[ -L "$skill_dir" ]] && [[ "$(readlink -f "$skill_dir" || true)" == /nix/store/* ]]; then
            rm -f "$skill_dir"
          fi
        done

        # Imperative agent skills (managed via npx skills)
        ${skillsInstallCommands}
      '';
    };
  in {
    config = lib.mkIf enabled {
      home = {
        sessionPath = [
          "$HOME/.opencode/bin"
          "$HOME/.local/bin"
        ];
        packages = [
          updateAiTools
          pkgs.nodejs
        ];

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
            TimeoutStartSec = "15min";
            ExecStart = lib.getExe updateAiTools;
          };
        };

        timers.update-ai-tools = {
          Timer = {
            OnCalendar = "daily";
            RandomizedDelaySec = "15m";
            Persistent = true;
          };
          Install.WantedBy = ["timers.target"];
        };
      };
    };
  };
}
