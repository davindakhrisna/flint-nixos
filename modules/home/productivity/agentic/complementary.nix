{
  flake.homeModules.complementary = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    # Shipped together with var.features.agents so harness quality is always enforced
    enabled = osConfig.var.features.agents or false;

    harnessDir = ./harness;
    rulesDir = ./rules;
    t3DefaultAntigravityProfile = builtins.hashString "sha256" "antigravity";

    syncT3AntigravityHarnessScript = ''
      t3_agy_root="$HOME/.t3/userdata/providers/antigravity"
      mkdir -p "$t3_agy_root/${t3DefaultAntigravityProfile}"
      chmod 700 "$t3_agy_root/${t3DefaultAntigravityProfile}"
      for t3_profile in "$t3_agy_root"/*; do
        [[ -d "$t3_profile" ]] || continue
        mkdir -p "$t3_profile/config/plugins"
        t3_link="$t3_profile/config/plugins/flint-harness"
        if [[ ! -e "$t3_link" || -L "$t3_link" ]]; then
          ln -sfn "$HOME/.gemini/config/plugins/flint-harness" "$t3_link"
        fi
      done
    '';

    ruleFiles = lib.filterAttrs (
      name: type: type == "regular" && lib.hasSuffix ".md" name
    ) (builtins.readDir rulesDir);

    combinedRules = lib.concatMapStringsSep "\n\n---\n\n" (
      name: builtins.readFile (rulesDir + "/${name}")
    ) (builtins.attrNames ruleFiles);

    flintHarness = pkgs.writeShellApplication {
      name = "flint-harness";
      runtimeInputs = with pkgs; [
        coreutils
        git
        nodejs
      ];
      text = ''
        export PATH="$HOME/.local/bin:$PATH"
        exec node "${harnessDir}/cli.mjs" "$@"
      '';
    };

    flintMcpCodemode = pkgs.writeShellApplication {
      name = "flint-mcp-codemode";
      runtimeInputs = with pkgs; [
        coreutils
        git
        nodejs
      ];
      text = ''
        export PATH="$HOME/.local/bin:$PATH"
        exec node "${harnessDir}/mcp-codemode-proxy.mjs" "$@"
      '';
    };

    updateHarnessTools = pkgs.writeShellApplication {
      name = "update-harness-tools";
      runtimeInputs = with pkgs; [
        coreutils
        curl
        gnugrep
        gnused
        gnutar
        gzip
        patchelf
        util-linux
      ];
      text = ''
        export PATH="$HOME/.local/bin:$PATH"
        mkdir -p "$HOME/.local/bin" "$HOME/.cache" "$HOME/.pi/agent/extensions"

        exec 9>"$HOME/.cache/update-harness-tools.lock"
        flock -n 9 || exit 0

        dyn_linker=${lib.escapeShellArg pkgs.stdenv.cc.bintools.dynamicLinker}

        # 1. RTK (Rust Token Killer) - imperative prebuilt release
        if curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/develop/install.sh | sh; then
          if [[ -f "$HOME/.local/bin/rtk" ]]; then
            patchelf --set-interpreter "$dyn_linker" "$HOME/.local/bin/rtk" 2>/dev/null || true
          fi
        else
          echo "Warning: RTK installation failed or was skipped" >&2
        fi

        # 2. TokenSave - imperative prebuilt Linux x86_64 release tarball
        ts_tag=$(curl -fsSI "https://github.com/tokensave-dev/tokensave-cli/releases/latest" \
          | grep -i '^location:' | sed -E 's@.*/tag/([^[:space:]\r]+).*@\1@' | head -n 1 || true)
        if [[ -n "$ts_tag" ]]; then
          ts_tmp=$(mktemp -d)
          ts_url="https://github.com/tokensave-dev/tokensave-cli/releases/download/''${ts_tag}/tokensave-''${ts_tag}-x86_64-linux.tar.gz"
          if curl -fsSL "$ts_url" -o "$ts_tmp/tokensave.tar.gz"; then
            tar -xzf "$ts_tmp/tokensave.tar.gz" -C "$ts_tmp"
            ts_bin=$(find "$ts_tmp" -maxdepth 3 -type f -name 'tokensave' | head -n 1 || true)
            if [[ -n "$ts_bin" ]]; then
              patchelf --set-interpreter "$dyn_linker" "$ts_bin" 2>/dev/null || true
              install -Dm755 "$ts_bin" "$HOME/.local/bin/tokensave"
            fi
          else
            echo "Warning: TokenSave download failed for $ts_tag" >&2
          fi
          rm -rf "$ts_tmp"
        else
          echo "Warning: Could not resolve latest TokenSave release tag" >&2
        fi

        # 3. Sync thin Pi harness bridge imperatively (keep ~/.pi/agent/extensions writable)
        bridge_dest="$HOME/.pi/agent/extensions/flint-harness.ts"
        if [[ -L "$bridge_dest" ]]; then
          rm -f "$bridge_dest"
        fi
        install -Dm644 "${harnessDir}/pi-bridge.ts" "$bridge_dest"

        # 4. Link flint-harness plugin into T3 Code's isolated Antigravity ACP profile(s)
        ${syncT3AntigravityHarnessScript}
      '';
    };

    agyPluginJson = builtins.toJSON {
      name = "flint-harness";
    };

    agyHooksJson = builtins.toJSON {
      flint-harness = {
        PreToolUse = [
          {
            matcher = "*";
            hooks = [
              {
                type = "command";
                command = "${lib.getExe flintHarness} agy-pre";
                timeout = 15;
              }
            ];
          }
        ];
        PostToolUse = [
          {
            matcher = "*";
            hooks = [
              {
                type = "command";
                command = "${lib.getExe flintHarness} agy-post";
                timeout = 45;
              }
            ];
          }
        ];
        Stop = [
          {
            type = "command";
            command = "${lib.getExe flintHarness} agy-stop";
            timeout = 180;
          }
        ];
      };
    };

    codemodeMcpJson = builtins.toJSON {
      mcpServers = {
        flint-codemode = {
          command = lib.getExe flintMcpCodemode;
          args = [];
        };
      };
    };

    verifyLoopSkill = ''
      ---
      name: verify-loop
      description: Toggle or inspect the Flint verification loop for the current conversation or globally (on, off, ask, status).
      ---

      Run `flint-harness loop` to inspect or change the verification loop setting.

      - If the user passed `on`, `off`, `ask`, or `status` for this conversation, run:
        `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" <mode>`
      - If the user asked to change the global default, omit `--session`:
        `flint-harness loop <mode>`
      - Report the returned JSON state concisely in one line.
    '';

    speculateSkill = ''
      ---
      name: speculate
      description: Run Best-of-N parallel git worktree speculative execution scored by deterministic verifiers and fresh-context tie-breaking.
      ---

      Parse `<N>` (2-4, default 2) and `<task>` from the user request, then execute:
      `flint-harness speculate -n <N> --harness agy "<task>"`

      Report the scoreboard, winning branch, judge reason (if tied), and whether the winning patch was applied.
    '';

    blastRadiusSkill = ''
      ---
      name: blast-radius
      description: Inspect historical git co-change coupling and blast radius for a target file.
      ---

      Run `flint-harness blast-radius <file>` for the target file (or recently edited files if omitted) and summarize the coupled files and coupling percentages concisely.
    '';

    harnessEvalSkill = ''
      ---
      name: harness-eval
      description: Run the Flint harness trajectory evaluation suite (deterministic by default, or pass --llm for transcript replay).
      ---

      Run `flint-harness eval` (append `--llm` only if the user explicitly asked for LLM transcript replay) and report pass/fail results concisely.
    '';

    harnessFeedbackSkill = ''
      ---
      name: harness-feedback
      description: Mine recorded harness failure traces and propose concrete guardrail improvements (pass --analyze for semantic analysis).
      ---

      Run `flint-harness feedback` (append `--analyze` if the user requested semantic trace analysis) and present the proposed guardrails without modifying repository files unless the user approves.
    '';

    flintSkill = ''
      ---
      name: flint
      description: Show the Flint harness workflow guide, 5 human-intervention points, commands, and current session verification status.
      ---

      Run `flint-harness guide` and `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" status`, then present the workflow guide and current loop/lastStop status concisely.
    '';
  in {
    config = lib.mkIf enabled {
      home = {
        packages = with pkgs; [
          flintHarness
          flintMcpCodemode
          updateHarnessTools
          alejandra
          biome
          deadnix
          libnotify
          lua
          ruff
          selene
          shellcheck
          shfmt
          statix
          stylua
        ];

        file = {
          # Antigravity CLI native plugin (keeps ~/.gemini/config/{hooks,mcp_config}.json writable
          # and exposes /verify-loop, /speculate, /blast-radius, /harness-eval, /harness-feedback)
          ".gemini/config/plugins/flint-harness/plugin.json".text = agyPluginJson;
          ".gemini/config/plugins/flint-harness/hooks.json".text = agyHooksJson;
          ".gemini/config/plugins/flint-harness/mcp_config.json".text = codemodeMcpJson;
          ".gemini/config/plugins/flint-harness/rules/AGENTS.md".text = combinedRules;
          ".gemini/config/plugins/flint-harness/skills/verify-loop/SKILL.md".text = verifyLoopSkill;
          ".gemini/config/plugins/flint-harness/skills/speculate/SKILL.md".text = speculateSkill;
          ".gemini/config/plugins/flint-harness/skills/blast-radius/SKILL.md".text = blastRadiusSkill;
          ".gemini/config/plugins/flint-harness/skills/harness-eval/SKILL.md".text = harnessEvalSkill;
          ".gemini/config/plugins/flint-harness/skills/harness-feedback/SKILL.md".text = harnessFeedbackSkill;
          ".gemini/config/plugins/flint-harness/skills/flint/SKILL.md".text = flintSkill;

          # Pi coding agent rules & codemode-only MCP proxy
          ".pi/agent/AGENTS.md".text = combinedRules;
          ".pi/agent/mcp.json".text = codemodeMcpJson;
        };

        activation = {
          seedFlintHarnessConfig = lib.hm.dag.entryAfter ["writeBoundary"] ''
            if [[ ! -v DRY_RUN ]]; then
              mkdir -p "$HOME/.config/flint-harness"

              if [[ ! -f "$HOME/.config/flint-harness/config.json" ]]; then
                cat > "$HOME/.config/flint-harness/config.json" <<'EOF'
            {
              "verifyLoop": "ask",
              "maxRounds": 2,
              "maxRawReadLines": 200,
              "maxSliceLines": 80,
              "doomLoopErrorThreshold": 3,
              "doomLoopEditThreshold": 4,
              "blastRadiusThreshold": 0.4,
              "outputMaxLines": 120,
              "outputMaxChars": 6000,
              "reviewerEffort": "medium"
            }
            EOF
              fi

              if [[ ! -f "$HOME/.config/flint-harness/mcp-servers.json" ]]; then
                cat > "$HOME/.config/flint-harness/mcp-servers.json" <<'EOF'
            {
              "mcpServers": {
                "tokensave": {
                  "command": "tokensave",
                  "args": ["serve"]
                }
              }
            }
            EOF
              fi

              ${syncT3AntigravityHarnessScript}
            fi
          '';

          updateHarnessTools = lib.hm.dag.entryAfter ["reloadSystemd"] ''
            if [[ ! -v DRY_RUN ]] && [[ -n "''${XDG_RUNTIME_DIR:-}" ]] && [[ -S "''${XDG_RUNTIME_DIR}/bus" ]]; then
              ${pkgs.systemd}/bin/systemctl --user start --no-block update-harness-tools.service || true
            fi
          '';
        };
      };

      systemd.user = {
        services.update-harness-tools = {
          Service = {
            Type = "oneshot";
            TimeoutStartSec = "5min";
            ExecStart = lib.getExe updateHarnessTools;
          };
        };

        timers.update-harness-tools = {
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
