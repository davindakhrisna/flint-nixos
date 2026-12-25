{
  self,
  lib,
  ...
}: {
  flake.nixosModules.node-hermes-quant = {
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
        mt5_portal_public_url=${lib.escapeShellArg (
          if cfg.mt5.serve
          then "https://${cfg.mt5.domain}"
          else ""
        )}
        trading_mode=${lib.escapeShellArg cfg.tradingMode}
        mt5_xvfb_screen=${lib.escapeShellArg cfg.mt5.xvfbScreen}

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

        docker_gid="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo 0)"
        (
          umask 077
          awk '!/^(MT5_ENABLE_VNC|HERMES_WEBAPP_PUBLIC_URL|MT5_PORTAL_PUBLIC_URL|DOCKER_GID|TRADING_MODE|MT5_XVFB_SCREEN)=/' "$env_file" >"$repo_dir/.env.tmp"
          printf 'MT5_ENABLE_VNC=%s\nHERMES_WEBAPP_PUBLIC_URL=%s\nMT5_PORTAL_PUBLIC_URL=%s\nDOCKER_GID=%s\nTRADING_MODE=%s\nMT5_XVFB_SCREEN=%s\n' \
            "$mt5_enable_vnc" \
            "$hermes_webapp_public_url" \
            "$mt5_portal_public_url" \
            "$docker_gid" \
            "$trading_mode" \
            "$mt5_xvfb_screen" >>"$repo_dir/.env.tmp"
          mv "$repo_dir/.env.tmp" "$repo_dir/.env"
        )
        install -d -o 1000 -g 1000 -m 0755 \
          "$repo_dir/config" \
          "$repo_dir/data/hermes" \
          "$repo_dir/backups"
        chown -R 1000:1000 "$repo_dir/data/hermes"

        cat >"$repo_dir/compose.override.yaml" <<'YAML'
        services:
          mt5:
            tmpfs:
              - /tmp
        YAML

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

        if [ "$plugins_changed" = "changed" ] || { [ -n "$old_rev" ] && [ "$old_rev" != "$new_rev" ]; }; then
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

      tradingMode = lib.mkOption {
        type = lib.types.enum ["NORMAL" "HERETIC"];
        default = "NORMAL";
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

        xvfbScreen = lib.mkOption {
          type = lib.types.str;
          default = "1280x800x24";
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
            header X-Robots-Tag "noindex, nofollow"
            reverse_proxy 127.0.0.1:${toString cfg.hermesPort}
          '';
        }
        // lib.optionalAttrs cfg.mt5.serve {
          ${cfg.mt5.domain}.extraConfig = ''
            header X-Robots-Tag "noindex, nofollow"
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
      cfg = self.nixosConfigurations.node.config;
      hq = cfg.services.hermes-quant;
      vhosts = cfg.services.caddy.virtualHosts;
      execStart = cfg.systemd.services.hermes-quant.serviceConfig.ExecStart;
      syncBin = builtins.head (lib.splitString " " execStart);
    in
      assert hq.enable;
      assert (
        if hq.mt5.serve
        then builtins.hasAttr hq.mt5.domain vhosts
        else !builtins.hasAttr hq.mt5.domain vhosts
      );
      assert hq.rsi.model == "deepseek-v4.1-flash";
      assert hq.rsi.provider == "opencode-go";
      assert hq.rsi.reasoningEffort == "high";
      assert builtins.hasAttr hq.hermesDomain vhosts;
      assert lib.hasInfix "127.0.0.1:${toString hq.hermesPort}" vhosts.${hq.hermesDomain}.extraConfig;
        pkgs.runCommand "hermes-quant-config-check" {} ''
          set -euo pipefail
          grep -Fq "mt5_enable_vnc=${
            if hq.mt5.serve
            then "1"
            else "0"
          }" ${syncBin}
          grep -Fq "hermes_webapp_public_url=https://${hq.hermesDomain}" ${syncBin}
          grep -Fq "mt5_portal_public_url=${
            if hq.mt5.serve
            then "https://${hq.mt5.domain}"
            else ""
          }" ${syncBin}
          grep -Fq "trading_mode=${hq.tradingMode}" ${syncBin}
          grep -Fq "mt5_xvfb_screen=${hq.mt5.xvfbScreen}" ${syncBin}
          grep -Fq "rsi_model=deepseek-v4.1-flash" ${syncBin}
          grep -Fq "rsi_provider=opencode-go" ${syncBin}
          grep -Fq "rsi_reasoning_effort=high" ${syncBin}
          grep -Fq 'MT5_ENABLE_VNC=' ${syncBin}
          grep -Fq 'HERMES_WEBAPP_PUBLIC_URL=' ${syncBin}
          grep -Fq 'MT5_PORTAL_PUBLIC_URL=' ${syncBin}
          grep -Fq 'DOCKER_GID=' ${syncBin}
          grep -Fq 'TRADING_MODE=' ${syncBin}
          grep -Fq 'MT5_XVFB_SCREEN=' ${syncBin}
          grep -Fq 'setup-cron.sh' ${syncBin}
          grep -Eq '^export PATH="[^"]*-bash(-interactive)?-[0-9][^:"]*/bin(:|")' ${syncBin}
          ${lib.getExe' pkgs.coreutils "touch"} "$out"
        '';
  };
}
