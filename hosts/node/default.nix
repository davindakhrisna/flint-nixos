{
  self,
  inputs,
  ...
}: {
  flake.nixosConfigurations.node = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {inherit inputs self;};
    modules = [
      ./_hardware.nix
      ./_disko.nix
      inputs.disko.nixosModules.disko
      self.nixosModules.system
      self.nixosModules.node-secrets
      self.nixosModules.node-caddy
      self.nixosModules.node-hermes-quant

      ({
        config,
        lib,
        pkgs,
        ...
      }: {
        networking.hostName = "node";
        time.timeZone = "Asia/Jakarta";
        i18n.defaultLocale = "en_US.UTF-8";

        boot = {
          kernelParams = ["console=tty1" "consoleblank=1"];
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
            environmentFiles = [config.sops.secrets."node/wifi.env".path];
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
          cloudflared = {
            enable = true;
            tunnels."38957240-f25b-492f-a429-6a297ce274f3" = {
              credentialsFile = config.sops.secrets."cloudflared/credentials.json".path;
              default = "http_status:404";
              ingress = {
                "hermes.kryisnn.my.id" = {
                  service = "https://localhost:443";
                  originRequest = {
                    noTLSVerify = true;
                    originServerName = "hermes.kryisnn.my.id";
                  };
                };
                "mt5.kryisnn.my.id" = {
                  service = "https://localhost:443";
                  originRequest = {
                    noTLSVerify = true;
                    originServerName = "mt5.kryisnn.my.id";
                  };
                };
              };
            };
          };

          samba-wsdd.enable = lib.mkForce false;
          gvfs.enable = lib.mkForce false;

          logind.settings.Login = {
            HandleLidSwitch = "ignore";
            HandleLidSwitchExternalPower = "ignore";
            HandleLidSwitchDocked = "ignore";
          };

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
            tradingMode = "HERETIC";
            mt5 = {
              serve = true;
              domain = "mt5.kryisnn.my.id";
            };
          };
        };

        users.mutableUsers = false;
        users.users.kryisnn = {
          isNormalUser = true;
          uid = 1001;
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
          cpu = "amd";
          gpu = "amd";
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
          imports = [self.homeModules.default];
        };

        system.stateVersion = "26.05";
      })
    ];
  };
}
