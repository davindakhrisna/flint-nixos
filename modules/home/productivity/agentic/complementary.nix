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
        export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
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
        export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
        exec node "${harnessDir}/mcp-codemode-proxy.mjs" "$@"
      '';
    };

    syncOpencodeHarnessPluginScript = ''
      oc_plugin_dir="$HOME/.config/opencode/plugins/flint-harness"
      mkdir -p "$oc_plugin_dir"
      if [[ -L "$oc_plugin_dir/index.js" ]]; then
        rm -f "$oc_plugin_dir/index.js"
      fi
      install -Dm644 "${harnessDir}/opencode-plugin.mjs" "$oc_plugin_dir/index.js"
      cat > "$oc_plugin_dir/package.json" <<'EOF'
      {
        "name": "flint-harness",
        "type": "module",
        "main": "./index.js"
      }
      EOF
    '';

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
        export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$PATH"
        mkdir -p "$HOME/.local/bin" "$HOME/.cache" "$HOME/.config/opencode/plugins"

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

        # 3. Sync OpenCode V2 harness plugin imperatively (keep ~/.config/opencode writable)
        ${syncOpencodeHarnessPluginScript}

        # 4. Link flint-harness plugin into T3 Code's isolated Antigravity ACP profile(s)
        ${syncT3AntigravityHarnessScript}
      '';
    };

    agyPluginJson = builtins.toJSON {
      name = "flint-harness";
      version = "1.0.0";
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
                timeout = 120;
              }
            ];
          }
        ];
        Stop = [
          {
            type = "command";
            command = "${lib.getExe flintHarness} agy-stop";
            timeout = 300;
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
      - If the user explicitly asked to change the global default, omit `--session`:
        `flint-harness loop <mode>`
      - Use `/flint-reviewer` when the user wants an interactive enable/disable dialog.
      - Report the returned JSON state concisely in one line.
    '';

    flintReviewerSkill = ''
      ---
      name: flint-reviewer
      description: Enable or disable the Flint AI reviewer (verification loop) for this conversation via an interactive Yes/No dialog.
      ---

      If the user did not include an explicit mode (`on`, `off`, `ask`, or `status`), call the `ask_question` tool to open a Yes/No dialog asking:
      "Aktifkan Flint AI reviewer (compiler/tests + fresh-context adversarial review) untuk conversation ini?"

      Do not ask that question in plain text; use the tool dialog. Then apply the answer to this conversation:
      - Yes: `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" on`
      - No: `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" off`

      If the user already passed `on`, `off`, `ask`, or `status`, skip the dialog and run:
      `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" <mode>`

      Report the returned JSON state concisely in one line.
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
      description: Show the Flint harness workflow guide, 5 human-intervention points, commands, TUI dashboard, and current session verification status.
      ---

      Run `flint-harness guide`, `flint-harness trust`, and `flint-harness loop --session "$ANTIGRAVITY_CONVERSATION_ID" status`, then present the workflow guide, trust metrics, TUI hint (`flint-harness`), and current loop/lastStop status concisely.
    '';

    flintModeSkill = ''
      ---
      name: flint-mode
      description: Rigorous Flint engineering mode (explore -> architect -> edit minimal -> runtime prove -> review) aligned with Trust Pyramid, explicit subagent gate, and evidence discipline.
      ---

      Follow this sequence without skipping steps:
      1. Explore first (`how`, `why`, `blast-radius`, TokenSave via `flint-codemode`) before editing.
      2. Design boundaries and types (`architect`), subtracting unnecessary abstractions before adding code.
      3. Implement the smallest clean root-cause diff in verifiable units (no quick fixes, suppressions, or unrequested comments/markdown).
      4. Prove it works at runtime after your last edit (real tests, build, check, smoke/e2e, or `.flint-verify.json` `runtimeChecks` exiting 0).
      5. Report concisely with empirical evidence (command + exit code + key output) and pass prose through `unslop` discipline.
      6. Respect `no-unasked-subagents` (never auto-spawn subagents unless the user explicitly triggers them) and `verify-loop ask`.
    '';

    howSkill = ''
      ---
      name: how
      description: Explain how existing code works using a single-agent structural pass (TokenSave, live LSP, blast-radius, targeted slices) without auto-spawning subagents.
      ---

      Explore the codebase directly (single-agent by default — do NOT spawn subagents unless the user explicitly asks):
      1. Query TokenSave / LSP via `flint-codemode` (`mcp_exec`) to map entrypoints, symbols, and call graphs.
      2. Run `flint-harness blast-radius <file>` when assessing change coupling.
      3. Read targeted slices (<= 80 lines) to confirm runtime behavior and invariants.
      4. Explain concisely: data flow, key invariants, edge cases, and exact `file:line` references.
    '';

    showMeYourWorkSkill = ''
      ---
      name: show-me-your-work
      description: Maintain a concise decision and evidence audit trail at .tmp/decisions.tsv (gitignored) without auto-spawning cross-vendor subagents.
      ---

      Keep a tab-separated audit log at `.tmp/decisions.tsv` (create `.tmp/` if needed; keep it gitignored) with columns:
      `ts	phase	decision	reason	evidence	result`

      Append a row for every major design decision, edit milestone, verification command, and failure/recovery. Before handback, review the TSV top-to-bottom alongside `git diff` and highlight concrete evidence pointers (commands, exit codes, artifacts). Do NOT spawn a cross-vendor subagent automatically; only invoke one if the user explicitly asks or runs `/interrogate`.
    '';

    createVerificationSkill = ''
      ---
      name: create-verification-skill
      description: Interview the repository and scaffold .flint-verify.json runtime checks (plus optional .tmp/verify-<app>.md notes) so stop-hook can prove real behavior.
      ---

      Inspect the repository directly (only ask the user what cannot be observed):
      1. Identify surface (web UI, CLI/TUI, API, NixOS flake, library), startup command, drive method, observable evidence, and isolation constraints.
      2. Create or update `.flint-verify.json` at the repo root with concrete `runtimeChecks` entries (`[{"label":"...","cmd":"...","args":["..."]}]`) that exercise real behavior (not just compilation).
      3. Only write runbook notes at `.tmp/verify-<app>.md` (gitignored) when the user explicitly requests notes or a project verification runbook.
      4. Run the scaffolded check(s) once and verify exit code 0 before finishing.
    '';

    interrogateSkill = ''
      ---
      name: interrogate
      description: Explicit user-triggered adversarial stress-test that tries to break the current diff and proof; uses subagent confirmation gate with single-agent fresh-context fallback.
      ---

      Adversarially try to break the current working tree diff and recorded runtime evidence:
      1. Inform the user that invoking a read-only adversarial subagent will trigger the `force_ask` confirmation gate.
      2. If approved, inspect `git diff`, edge cases, concurrency/state assumptions, runtime proof gaps, and quick-fix smells via a fresh adversarial pass.
      3. If the user declines subagent execution, perform the same adversarial checklist yourself in single-agent mode or suggest `flint-harness speculate` / `stop-hook` fresh-context review.
      4. Report concrete findings with `file:line`, failure scenario, and root-cause fix — or `PASS` if none exist.
    '';
    opencodeCommand = desc: body: ''
      ---
      description: ${desc}
      ---

      ${body}
    '';

    opencodeVerifyLoopCmd =
      opencodeCommand
      "Toggle or inspect the Flint verification loop (on, off, ask, status)."
      ''
        Run `flint-harness loop` to inspect or change the verification loop setting:
        - Per-conversation (default): run `flint-harness loop --session "$OPENCODE_SESSION_ID" <mode>` using `$ARGUMENTS` (use `status` when no arguments were given).
        - Change the global default only when the user explicitly asks for it: `flint-harness loop <mode>`.
        - Use `/flint-reviewer` when the user wants an interactive enable/disable dialog.
        Report the returned JSON concisely in one line.
      '';

    opencodeFlintReviewerCmd =
      opencodeCommand
      "Enable or disable the Flint AI reviewer (verification loop) for this conversation via an interactive question dialog."
      ''
        If `$ARGUMENTS` does not contain an explicit mode (`on`, `off`, `ask`, or `status`), you MUST call the `question` tool to open a dialog asking whether to enable or disable the Flint AI reviewer (compiler/tests + fresh-context adversarial review) for this conversation. Offer explicit Enable and Disable options instead of asking in plain text.

        Then apply the chosen mode to the current OpenCode session using `OPENCODE_SESSION_ID` in the shell:
        - Enable: `flint-harness loop --session "$OPENCODE_SESSION_ID" on`
        - Disable: `flint-harness loop --session "$OPENCODE_SESSION_ID" off`
        - Ask each new conversation: `flint-harness loop --session "$OPENCODE_SESSION_ID" ask`

        If `$ARGUMENTS` already contains `on`, `off`, `ask`, or `status`, skip the dialog and run that action for this conversation. Report the returned JSON state concisely.
      '';

    opencodeSpeculateCmd =
      opencodeCommand
      "Run Best-of-N parallel git worktree speculative execution."
      ''
        Parse optional `<N>` (2-4, default 2) and task from `$ARGUMENTS`, then execute:
        `flint-harness speculate -n <N> --harness opencode "<task>"`

        Report the scoreboard, winning branch, judge reason (if tied), and whether the winning patch was applied.
      '';

    opencodeBlastRadiusCmd =
      opencodeCommand
      "Inspect historical git co-change coupling and blast radius for a target file."
      ''
        Run `flint-harness blast-radius $ARGUMENTS` and summarize the coupled files and coupling percentages concisely.
      '';

    opencodeEvalCmd =
      opencodeCommand
      "Run the Flint harness trajectory evaluation suite (pass --llm for replay)."
      ''
        Run `flint-harness eval --harness opencode $ARGUMENTS` and report pass/fail results concisely.
      '';

    opencodeFeedbackCmd =
      opencodeCommand
      "Mine recorded harness failure traces and propose guardrail improvements."
      ''
        Run `flint-harness feedback --harness opencode $ARGUMENTS` and present the proposed guardrails without modifying files unless approved.
      '';

    opencodeFlintCmd =
      opencodeCommand
      "Show the Flint harness workflow guide, trust metrics, TUI hint, and current verification configuration."
      ''
        Run `flint-harness guide`, `flint-harness trust`, and `flint-harness loop --session "$OPENCODE_SESSION_ID" status`, then summarize the workflow guide, trust metrics, TUI command (`flint-harness`), and verification defaults concisely.
      '';

    opencodeFlintModeCmd =
      opencodeCommand
      "Run rigorous Flint engineering mode (explore -> architect -> edit minimal -> runtime prove -> review)."
      ''
        Execute `$ARGUMENTS` following this strict sequence:
        1. Explore first (`how`, `why`, `blast-radius`, TokenSave via `flint-codemode`).
        2. Design types and boundaries (`architect`), subtracting before adding.
        3. Make the smallest clean root-cause edit in verifiable units (no quick fixes, suppressions, or unrequested comments/markdown).
        4. Prove behavior at runtime after your last edit (tests, build, check, smoke/e2e, or `.flint-verify.json` `runtimeChecks` exiting 0).
        5. Summarize concisely with empirical evidence (command + exit code + output); avoid AI filler.
        Respect `no-unasked-subagents` (never auto-spawn subagents unless explicitly requested) and `verify-loop ask`.
      '';

    opencodeHowCmd =
      opencodeCommand
      "Explain how existing code works in single-agent mode (no auto-subagents)."
      ''
        Answer `$ARGUMENTS` in single-agent mode (do NOT spawn subagents unless explicitly asked):
        1. Query TokenSave / LSP via `flint-codemode` (`mcp_exec`) to map entrypoints and call graphs.
        2. Run `flint-harness blast-radius <file>` when relevant.
        3. Read targeted slices (<= 80 lines) to confirm behavior.
        4. Explain data flow, invariants, edge cases, and `file:line` pointers concisely.
      '';

    opencodeShowMeYourWorkCmd =
      opencodeCommand
      "Maintain a decision and evidence audit trail at .tmp/decisions.tsv (gitignored)."
      ''
        Maintain `.tmp/decisions.tsv` (gitignored) with columns `ts	phase	decision	reason	evidence	result` for `$ARGUMENTS`.
        Append rows for decisions, edits, verification runs, and failures. Review the TSV with `git diff` before handback. Do NOT auto-spawn cross-vendor subagents unless explicitly requested.
      '';

    opencodeCreateVerificationCmd =
      opencodeCommand
      "Interview the repo and scaffold .flint-verify.json runtime checks (+ optional .tmp/verify-<app>.md)."
      ''
        Inspect the repo for `$ARGUMENTS` (surface, startup, drive method, evidence, isolation), then scaffold `.flint-verify.json` with real `runtimeChecks` (`[{"label":"...","cmd":"...","args":["..."]}]`). Only write runbook notes in `.tmp/verify-<app>.md` (gitignored) if the user explicitly requests them. Run the scaffolded check(s) once and verify exit code 0.
      '';

    opencodeInterrogateCmd =
      opencodeCommand
      "Explicitly run an adversarial stress-test on the current diff and runtime evidence."
      ''
        Stress-test `$ARGUMENTS` (or the current `git diff` and recorded runtime evidence) adversarially.
        If spawning a read-only subagent, let the `force_ask` confirmation gate prompt the user first; if declined, run the adversarial checklist directly in single-agent mode. Report concrete findings with `file:line`, failure mode, and root-cause fix — or `PASS`.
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
          # and exposes /verify-loop, /flint-reviewer, /speculate, /blast-radius, /harness-eval, /harness-feedback)
          ".gemini/config/plugins/flint-harness/plugin.json".text = agyPluginJson;
          ".gemini/config/plugins/flint-harness/hooks.json".text = agyHooksJson;
          ".gemini/config/plugins/flint-harness/mcp_config.json".text = codemodeMcpJson;
          ".gemini/config/plugins/flint-harness/rules/AGENTS.md".text = combinedRules;
          ".gemini/config/plugins/flint-harness/skills/verify-loop/SKILL.md".text = verifyLoopSkill;
          ".gemini/config/plugins/flint-harness/skills/flint-reviewer/SKILL.md".text = flintReviewerSkill;
          ".gemini/config/plugins/flint-harness/skills/speculate/SKILL.md".text = speculateSkill;
          ".gemini/config/plugins/flint-harness/skills/blast-radius/SKILL.md".text = blastRadiusSkill;
          ".gemini/config/plugins/flint-harness/skills/harness-eval/SKILL.md".text = harnessEvalSkill;
          ".gemini/config/plugins/flint-harness/skills/harness-feedback/SKILL.md".text = harnessFeedbackSkill;
          ".gemini/config/plugins/flint-harness/skills/flint/SKILL.md".text = flintSkill;
          ".gemini/config/plugins/flint-harness/skills/flint-mode/SKILL.md".text = flintModeSkill;
          ".gemini/config/plugins/flint-harness/skills/how/SKILL.md".text = howSkill;
          ".gemini/config/plugins/flint-harness/skills/show-me-your-work/SKILL.md".text = showMeYourWorkSkill;
          ".gemini/config/plugins/flint-harness/skills/create-verification-skill/SKILL.md".text = createVerificationSkill;
          ".gemini/config/plugins/flint-harness/skills/interrogate/SKILL.md".text = interrogateSkill;

          # OpenCode V2 rules & native slash commands (MCP + config.json remain mutable in ~/.config/opencode/)
          ".config/opencode/AGENTS.md".text = combinedRules;
          ".config/opencode/commands/verify-loop.md".text = opencodeVerifyLoopCmd;
          ".config/opencode/commands/flint-reviewer.md".text = opencodeFlintReviewerCmd;
          ".config/opencode/commands/speculate.md".text = opencodeSpeculateCmd;
          ".config/opencode/commands/blast-radius.md".text = opencodeBlastRadiusCmd;
          ".config/opencode/commands/harness-eval.md".text = opencodeEvalCmd;
          ".config/opencode/commands/harness-feedback.md".text = opencodeFeedbackCmd;
          ".config/opencode/commands/flint.md".text = opencodeFlintCmd;
          ".config/opencode/commands/flint-mode.md".text = opencodeFlintModeCmd;
          ".config/opencode/commands/how.md".text = opencodeHowCmd;
          ".config/opencode/commands/show-me-your-work.md".text = opencodeShowMeYourWorkCmd;
          ".config/opencode/commands/create-verification-skill.md".text = opencodeCreateVerificationCmd;
          ".config/opencode/commands/interrogate.md".text = opencodeInterrogateCmd;
        };

        activation = {
          seedFlintHarnessConfig = lib.hm.dag.entryAfter ["writeBoundary"] ''
            if [[ ! -v DRY_RUN ]]; then
              mkdir -p "$HOME/.config/flint-harness" "$HOME/.config/opencode"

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

              mcp_cfg="$HOME/.config/flint-harness/mcp-servers.json"
              if [[ ! -f "$mcp_cfg" ]]; then
                echo '{}' > "$mcp_cfg"
              fi
              mcp_tmp=$(mktemp "$mcp_cfg.tmp.XXXXXX")
              if ${pkgs.jq}/bin/jq '
                .mcpServers = (.mcpServers // {})
                | .mcpServers.tokensave = (.mcpServers.tokensave // {"command":"tokensave","args":["serve"]})
                | .mcpServers.exa = (.mcpServers.exa // {"type":"http","url":"https://mcp.exa.ai/mcp"})
              ' "$mcp_cfg" > "$mcp_tmp"; then
                mv -f "$mcp_tmp" "$mcp_cfg"
              else
                rm -f "$mcp_tmp"
                echo "Warning: skipping $mcp_cfg update (could not parse as JSON)" >&2
              fi

              oc_cfg="$HOME/.config/opencode/opencode.json"
              if [[ -L "$oc_cfg" ]]; then
                rm -f "$oc_cfg"
              fi
              if [[ ! -f "$oc_cfg" ]]; then
                echo '{}' > "$oc_cfg"
              fi
              oc_tmp=$(mktemp "$HOME/.config/opencode/opencode.json.tmp.XXXXXX")
              if ${pkgs.jq}/bin/jq \
                --arg cmd ${lib.escapeShellArg (lib.getExe flintMcpCodemode)} \
                '."$schema" = (."$schema" // "https://opencode.ai/config.json") | .mcp = (.mcp // {}) | .mcp.servers = (.mcp.servers // {}) | .mcp.servers["flint-codemode"] = {"type":"local","command":[$cmd],"codemode":false}' \
                "$oc_cfg" > "$oc_tmp"; then
                mv -f "$oc_tmp" "$oc_cfg"
              else
                rm -f "$oc_tmp"
                echo "Warning: skipping $oc_cfg update (could not parse as JSON)" >&2
              fi

              ${syncOpencodeHarnessPluginScript}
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
