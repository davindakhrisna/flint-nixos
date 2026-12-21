{
  self,
  lib,
  ...
}: {
  flake.nixosModules.server-hermes-quant = {
    config,
    lib,
    pkgs,
    ...
  }: let
    cfg = config.services.hermes-quant;

    syncScript = pkgs.writeShellApplication {
      name = "hermes-quant-sync";
      runtimeInputs = with pkgs; [
        bash
        coreutils
        docker
        docker-compose
        gawk
        git
        python3
        systemd
        util-linux
      ];
      text = ''
                mode="''${1:-start}"
                state_dir=${lib.escapeShellArg cfg.stateDir}
                repo_dir="$state_dir/repo"
                repo_url=${lib.escapeShellArg cfg.repoUrl}
                branch=${lib.escapeShellArg cfg.branch}
                env_file=${lib.escapeShellArg cfg.envFile}
                byok_env_file=${lib.escapeShellArg cfg.byokEnvFile}
                model_default=${lib.escapeShellArg cfg.modelDefault}
                model_provider=${lib.escapeShellArg cfg.modelProvider}
                rsi_model=${lib.escapeShellArg cfg.rsi.model}
                rsi_provider=${lib.escapeShellArg cfg.rsi.provider}
                rsi_reasoning_effort=${lib.escapeShellArg cfg.rsi.reasoningEffort}
                mt5_enable_vnc=${lib.escapeShellArg (
          if cfg.mt5.serve
          then "1"
          else "0"
        )}
                hermes_port=${lib.escapeShellArg (toString cfg.hermesPort)}
                hermes_webapp_public_url=${lib.escapeShellArg "https://${cfg.hermesDomain}"}

                install -d -m 0750 "$state_dir"

                if [ "$mode" = "start" ]; then
                  if [ ! -s "$env_file" ]; then
                    printf 'hermes-quant: missing SOPS env file %s\n' "$env_file" >&2
                    exit 1
                  fi
                  # Trigger update without holding the sync lock so SOPS restarts or
                  # `nh os switch` never block behind a long image pull.
                  systemctl start --no-block hermes-quant-update.service
                  exit 0
                fi

                exec 9>"$state_dir/.sync.lock"
                flock 9

                if [ "$mode" = "stop" ]; then
                  if [ -d "$repo_dir" ]; then
                    cd "$repo_dir"
                    docker-compose --profile hermes stop
                  fi
                  exit 0
                fi

                if [ ! -s "$env_file" ]; then
                  printf 'hermes-quant: missing SOPS env file %s\n' "$env_file" >&2
                  exit 1
                fi

                # Refuse initial image pull if root filesystem lacks headroom for slim MT5 + Hermes (~12 GiB).
                if ! docker image inspect ghcr.io/davindakhrisna/hermes-quant/mt5:latest >/dev/null 2>&1; then
                  avail_kb="$(df -Pk /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}')"
                  if [ -n "$avail_kb" ] && [ "$avail_kb" -lt 12582912 ]; then
                    printf 'hermes-quant: need at least 12 GiB free for initial image pull (available: %s KiB)\n' "$avail_kb" >&2
                    exit 1
                  fi
                fi

                old_rev=""
                if [ -d "$repo_dir/.git" ]; then
                  old_rev="$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null || true)"
                  git -C "$repo_dir" fetch --depth=1 origin "$branch"
                  git -C "$repo_dir" reset --hard "origin/$branch"
                else
                  git clone --depth=1 --branch "$branch" --single-branch "$repo_url" "$repo_dir"
                fi
                new_rev="$(git -C "$repo_dir" rev-parse HEAD)"

                (
                  umask 077
                  awk '!/^(MT5_ENABLE_VNC|HERMES_WEBAPP_PUBLIC_URL)=/' "$env_file" >"$repo_dir/.env.tmp"
                  printf 'MT5_ENABLE_VNC=%s\nHERMES_WEBAPP_PUBLIC_URL=%s\n' \
                    "$mt5_enable_vnc" \
                    "$hermes_webapp_public_url" >>"$repo_dir/.env.tmp"
                  mv "$repo_dir/.env.tmp" "$repo_dir/.env"
                )
                install -d -o 1000 -g 1000 -m 0755 \
                  "$repo_dir/config" \
                  "$repo_dir/data/hermes" \
                  "$repo_dir/backups"

                cd "$repo_dir"
                docker-compose --profile hermes pull
                docker-compose --profile hermes up -d --no-build --remove-orphans

                plugins_changed=""
                if [ -x "$repo_dir/scripts/ops/ensure-hermes-plugins.sh" ]; then
                  plugins_changed="$(
                    HERMES_PORT="$hermes_port" \
                    HERMES_WEBAPP_PUBLIC_URL="$hermes_webapp_public_url" \
                    "$repo_dir/scripts/ops/ensure-hermes-plugins.sh" "$repo_dir/data/hermes/config.yaml" || true
                  )"
                fi

                byok_changed=""
                if [ -s "$byok_env_file" ] && [ -s "$repo_dir/data/hermes/config.yaml" ]; then
                  byok_changed="$(python3 - "$byok_env_file" "$repo_dir/data/hermes/.env" "$repo_dir/data/hermes/config.yaml" "$model_default" "$model_provider" "$repo_dir/data/hermes/.byok-sops-state.json" <<'PY'
        import hashlib
        import json
        import os
        import pathlib
        import re
        import sys

        src_env, dst_env, cfg_path, model_default, model_provider, state_path = sys.argv[1:7]
        changed = False

        # 1. Reconcile SOPS BYOK keys with Hermes .env without clobbering runtime
        # rotations: apply SOPS on first seed or when its value changes, otherwise
        # preserve the value managed through Hermes Webapp/CLI.
        src_lines = [
            ln.strip()
            for ln in pathlib.Path(src_env).read_text(encoding="utf-8").splitlines()
            if ln.strip() and not ln.strip().startswith("#") and "=" in ln
        ]
        dst = pathlib.Path(dst_env)
        existing = dst.read_text(encoding="utf-8") if dst.exists() else ""
        out_env = existing
        state = pathlib.Path(state_path)
        try:
            applied = json.loads(state.read_text(encoding="utf-8")) if state.exists() else {}
        except (OSError, ValueError):
            applied = {}
        if not isinstance(applied, dict):
            applied = {}
        orig_applied = dict(applied)
        for entry in src_lines:
            key = entry.split("=", 1)[0].strip()
            entry_hash = hashlib.sha256(entry.encode("utf-8")).hexdigest()
            pat = re.compile(rf"^{re.escape(key)}=.*$", re.M)
            if pat.search(out_env):
                if applied.get(key) == entry_hash:
                    continue
                new_env = pat.sub(lambda _m, e=entry: e, out_env, count=1)
            else:
                sep = "" if (not out_env or out_env.endswith("\n")) else "\n"
                new_env = out_env + sep + entry + "\n"
            if new_env != out_env:
                out_env = new_env
                changed = True
            applied[key] = entry_hash

        if changed or not dst.exists():
            dst.write_text(out_env, encoding="utf-8")
            os.chmod(dst, 0o600)
            os.chown(dst, 1000, 1000)
        if applied != orig_applied or not state.exists():
            state.write_text(json.dumps(applied, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            os.chmod(state, 0o600)
            os.chown(state, 1000, 1000)

        # 2. Seed model.default and model.provider only when unset in config.yaml
        # so runtime model choices from Hermes Webapp/CLI persist across deploys.
        cfg = pathlib.Path(cfg_path)
        txt = cfg.read_text(encoding="utf-8")
        orig_txt = txt

        def get_model_field(text: str, field: str) -> str:
            m = re.search(r"(^model:[ \t]*\n)([\s\S]*?)(?=^\S|\Z)", text, re.M)
            if not m:
                return ""
            fpat = re.search(rf"^[ \t]+{re.escape(field)}:[ \t]*(.*?)[ \t]*$", m.group(2), re.M)
            if not fpat:
                return ""
            val = fpat.group(1).split("#", 1)[0].strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                val = val[1:-1].strip()
            return val

        def set_model_field(text: str, field: str, rendered: str) -> str:
            m = re.search(r"(^model:[ \t]*\n)([\s\S]*?)(?=^\S|\Z)", text, re.M)
            if not m:
                return text.rstrip("\n") + f"\n\nmodel:\n  {field}: {rendered}\n"
            head, body = m.group(1), m.group(2)
            fpat = re.compile(rf"^([ \t]+{re.escape(field)}:[ \t]*).*$", re.M)
            if fpat.search(body):
                new_body = fpat.sub(lambda mm: mm.group(1) + rendered, body, count=1)
            else:
                new_body = f"  {field}: {rendered}\n" + body
            return text[:m.start()] + head + new_body + text[m.end():]

        current_default = get_model_field(txt, "default") or get_model_field(txt, "model")
        if not current_default:
            if model_default:
                txt = set_model_field(txt, "default", f'"{model_default}"')
            if model_provider:
                txt = set_model_field(txt, "provider", f'"{model_provider}"')
                txt = set_model_field(txt, "base_url", '""')
            if any(ln.startswith("OPENCODE_GO_API_KEY=") for ln in src_lines):
                txt = re.sub(r"^  api_key:.*\n", "", txt, count=1, flags=re.M)

        if txt != orig_txt:
            cfg.write_text(txt, encoding="utf-8")
            changed = True

        if changed:
            print("changed")
        PY
                  )"
                fi

                if [ "$plugins_changed" = "changed" ] || [ "$byok_changed" = "changed" ] || { [ -n "$old_rev" ] && [ "$old_rev" != "$new_rev" ]; }; then
                  docker-compose --profile hermes restart hermes
                fi

                if [ -x "$repo_dir/scripts/agent/setup-cron.sh" ]; then
                  ENV_FILE="$repo_dir/.env" \
                  RSI_MODEL="$rsi_model" \
                  RSI_PROVIDER="$rsi_provider" \
                  RSI_REASONING_EFFORT="$rsi_reasoning_effort" \
                  "$repo_dir/scripts/agent/setup-cron.sh"
                fi
      '';
    };
  in {
    options.services.hermes-quant = {
      enable = lib.mkEnableOption "Hermes Quant trading stack";

      hermesDomain = lib.mkOption {
        type = lib.types.str;
        default = "hermes.kryisnn.my.id";
      };

      hermesPort = lib.mkOption {
        type = lib.types.port;
        default = 9119;
      };

      mt5 = {
        serve = lib.mkEnableOption "Expose MT5 noVNC desktop via Caddy";

        domain = lib.mkOption {
          type = lib.types.str;
          default = "mt5.kryisnn.my.id";
        };

        vncPort = lib.mkOption {
          type = lib.types.port;
          default = 3100;
        };
      };

      repoUrl = lib.mkOption {
        type = lib.types.str;
        default = "https://github.com/davindakhrisna/hermes-quant.git";
      };

      branch = lib.mkOption {
        type = lib.types.str;
        default = "main";
      };

      stateDir = lib.mkOption {
        type = lib.types.str;
        default = "/var/lib/hermes-quant";
      };

      envFile = lib.mkOption {
        type = lib.types.str;
        default = "/run/secrets/hermes-quant/hermes-quant.env";
      };

      byokEnvFile = lib.mkOption {
        type = lib.types.str;
        default = "/run/secrets/hermes-quant/hermes-byok.env";
      };

      modelDefault = lib.mkOption {
        type = lib.types.str;
        default = "deepseek-v4.1-flash";
      };

      modelProvider = lib.mkOption {
        type = lib.types.str;
        default = "opencode-go";
      };

      rsi = {
        model = lib.mkOption {
          type = lib.types.str;
          default = "deepseek-v4.1-flash";
        };

        provider = lib.mkOption {
          type = lib.types.str;
          default = "opencode-go";
        };

        reasoningEffort = lib.mkOption {
          type = lib.types.str;
          default = "high";
        };
      };
    };

    config = lib.mkIf cfg.enable {
      services.caddy.virtualHosts =
        {
          ${cfg.hermesDomain}.extraConfig = ''
            reverse_proxy 127.0.0.1:${toString cfg.hermesPort}
          '';
        }
        // lib.optionalAttrs cfg.mt5.serve {
          ${cfg.mt5.domain}.extraConfig = ''
            basic_auth {
              {$MT5_BASIC_AUTH_USER} {$MT5_BASIC_AUTH_HASH}
            }
            reverse_proxy 127.0.0.1:${toString cfg.mt5.vncPort} {
              header_up -Authorization
            }
          '';
        };

      systemd.services = {
        caddy.serviceConfig.EnvironmentFile = lib.optional cfg.mt5.serve "/run/secrets/hermes-quant/caddy-auth.env";

        hermes-quant = {
          description = "Hermes Quant autonomous and Co-Pilot trading stack";
          after = [
            "docker.service"
            "network-online.target"
          ];
          wants = ["network-online.target"];
          requires = ["docker.service"];
          wantedBy = ["multi-user.target"];
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            TimeoutStartSec = "15min";
            ExecStart = "${syncScript}/bin/hermes-quant-sync start";
            ExecStop = "${syncScript}/bin/hermes-quant-sync stop";
          };
        };

        hermes-quant-update = {
          description = "Pull latest hermes-quant repo and GHCR images";
          after = [
            "docker.service"
            "network-online.target"
            "hermes-quant.service"
          ];
          wants = ["network-online.target"];
          requires = ["docker.service"];
          serviceConfig = {
            Type = "oneshot";
            TimeoutStartSec = "30min";
            ExecStart = "${syncScript}/bin/hermes-quant-sync update";
          };
        };
      };
      system.activationScripts.hermes-quant-update = lib.stringAfter ["users" "etc"] ''
        if [ -d /run/systemd/system ] && ${pkgs.systemd}/bin/systemctl is-active --quiet hermes-quant.service 2>/dev/null; then
          ${pkgs.systemd}/bin/systemctl start --no-block hermes-quant-update.service || true
        fi
      '';
    };
  };

  perSystem = {pkgs, ...}: {
    checks.hermes-quant-config = let
      cfg = self.nixosConfigurations.server.config;
      hq = cfg.services.hermes-quant;
      vhosts = cfg.services.caddy.virtualHosts;
      execStart = cfg.systemd.services.hermes-quant.serviceConfig.ExecStart;
      syncBin = builtins.head (lib.splitString " " execStart);
    in
      assert hq.enable;
      assert !hq.mt5.serve;
      assert hq.rsi.model == "deepseek-v4.1-flash";
      assert hq.rsi.provider == "opencode-go";
      assert hq.rsi.reasoningEffort == "high";
      assert builtins.hasAttr hq.hermesDomain vhosts;
      assert !builtins.hasAttr hq.mt5.domain vhosts;
      assert lib.hasInfix "127.0.0.1:${toString hq.hermesPort}" vhosts.${hq.hermesDomain}.extraConfig;
        pkgs.runCommand "hermes-quant-config-check" {} ''
          set -euo pipefail
          grep -Fq "mt5_enable_vnc=0" ${syncBin}
          grep -Fq "hermes_webapp_public_url=https://${hq.hermesDomain}" ${syncBin}
          grep -Fq "rsi_model=deepseek-v4.1-flash" ${syncBin}
          grep -Fq "rsi_provider=opencode-go" ${syncBin}
          grep -Fq "rsi_reasoning_effort=high" ${syncBin}
          grep -Fq 'if not current_default:' ${syncBin}
          grep -Fq 'applied.get(key) == entry_hash' ${syncBin}
          grep -Fq '.byok-sops-state.json' ${syncBin}
          grep -Fq 'MT5_ENABLE_VNC=' ${syncBin}
          grep -Fq 'HERMES_WEBAPP_PUBLIC_URL=' ${syncBin}
          grep -Fq 'setup-cron.sh' ${syncBin}
          grep -Eq '^export PATH="[^"]*-bash(-interactive)?-[0-9][^:"]*/bin(:|")' ${syncBin}
          ${lib.getExe' pkgs.coreutils "touch"} "$out"
        '';
  };
}
