{
  self,
  inputs,
  ...
}: {
  flake.nixosConfigurations.server = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {inherit inputs self;};
    modules = [
      ./_hardware.nix
      ./_disko.nix
      inputs.disko.nixosModules.disko
      self.nixosModules.system
      self.nixosModules.server-secrets
      self.nixosModules.server-caddy
      self.nixosModules.server-hermes-quant

      ({
        config,
        lib,
        pkgs,
        ...
      }: {
        networking.hostName = "server";
        time.timeZone = "Asia/Jakarta";
        i18n.defaultLocale = "en_US.UTF-8";

        boot = {
          kernelParams = ["console=tty1" "consoleblank=0" "nomodeset"];
          blacklistedKernelModules = [
            "i915"
            "xe"
            "amdgpu"
            "radeon"
            "nouveau"
            "nvidia"
            "nvidia_drm"
            "nvidia_modeset"
            "nvidia_uvm"
            "virtio_gpu"
            "vmwgfx"
          ];
          consoleLogLevel = 7;
          initrd.systemd.tpm2.enable = false;
        };
        systemd.tpm2.enable = false;

        hardware.enableAllFirmware = true;

        security.sudo.wheelNeedsPassword = false;
        networking = {
          firewall = {
            enable = true;
            interfaces.tailscale0.allowedTCPPorts = [22];
          };
          networkmanager.ensureProfiles = {
            environmentFiles = [config.sops.secrets."server/wifi.env".path];
            profiles."kost-vania" = {
              connection = {
                id = "KOST VANIA";
                type = "wifi";
                autoconnect = "true";
                autoconnect-priority = "100";
              };
              wifi = {
                ssid = "KOST VANIA";
                mode = "infrastructure";
              };
              wifi-security = {
                key-mgmt = "wpa-psk";
                psk = "$KOST_VANIA_PSK";
              };
              ipv4.method = "auto";
              ipv6.method = "auto";
            };
          };
        };

        systemd.settings.Manager = {
          DefaultTimeoutStartSec = "infinity";
          DefaultTimeoutStopSec = "infinity";
          DefaultTimeoutAbortSec = "infinity";
          DefaultDeviceTimeoutSec = "infinity";
        };

        services = {
          samba-wsdd.enable = lib.mkForce false;
          gvfs.enable = lib.mkForce false;

          getty.autologinUser = "kryisnn";

          openssh = {
            enable = true;
            openFirewall = true;
            settings = {
              PasswordAuthentication = false;
              KbdInteractiveAuthentication = false;
              PermitRootLogin = "no";
              AllowUsers = ["kryisnn"];
            };
          };

          tailscale = {
            enable = true;
            openFirewall = true;
          };

          hermes-quant = {
            enable = true;
            hermesDomain = "hermes.kryisnn.my.id";
            mt5 = {
              serve = true;
              domain = "mt5.kryisnn.my.id";
            };
          };
        };

        users.mutableUsers = false;
        users.users.kryisnn = {
          isNormalUser = true;
          hashedPassword = "!";
          linger = true;
          shell = pkgs.zsh;
          extraGroups = ["wheel" "docker"];
          openssh.authorizedKeys.keys = [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHJ3+ZpCxGeaBJne7/hSsTTOYEshY5kDrzS7k9dK/uvM kryisnn@powerhouse"
          ];
        };

        virtualisation.docker = {
          autoPrune = {
            enable = true;
            dates = "weekly";
            flags = ["--all" "--filter=until=168h"];
          };
          daemon.settings = {
            log-driver = "json-file";
            log-opts = {
              max-size = "10m";
              max-file = "3";
            };
          };
        };
        environment.systemPackages = [pkgs.docker-compose];

        var = {
          flakePath = "/home/kryisnn/.config/flint";
          git = {
            name = "davindakhrisna";
            email = "arpeggio.gns@gmail.com";
          };
          cpu = null;
          gpu = null;
          features = {
            desktop = false;
            developerKernelAccess = false;
            audio = false;
            bluetooth = false;
            tailscale = true;
            ollama = false;
            docker = true;
            waydroid = false;
            libvirt = false;
            gaming = false;
            steamLocalTransfers = false;
            coding = true;
            tools = true;
            creative = false;
            agents = true;
            dictation = false;
          };
          extra = {
            xinu = false;
            stealth = false;
          };
        };

        home-manager.users.kryisnn = {
          lib,
          pkgs,
          ...
        }: {
          imports = [self.homeModules.default];
          programs.zsh.initContent = lib.mkAfter ''
            if [[ -t 0 && -t 1 && "$(tty)" == "/dev/tty1" && -z "''${SSH_CONNECTION:-}" ]]; then
              exec ${pkgs.htop}/bin/htop
            fi
          '';
        };

        system.stateVersion = "26.05";
      })
    ];
  };
}
