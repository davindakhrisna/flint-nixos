# This is my Homelab configured to be portable
# You might want to change it since its not true-headless
{
  self,
  inputs,
  ...
}: {
  flake.nixosConfigurations.homelab = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {inherit inputs self;};
    modules = [
      ./_hardware.nix
      ./_disko.nix
      inputs.disko.nixosModules.disko
      self.nixosModules.system
      self.nixosModules.homelab-server

      ({
        pkgs,
        lib,
        config,
        ...
      }: {
        boot.kernelPackages = lib.mkForce pkgs.linuxPackages_6_18;

        security.sudo.wheelNeedsPassword = false;
        networking.hostName = "homelab";
        time.timeZone = "Asia/Jakarta";
        i18n.defaultLocale = "en_US.UTF-8";

        users.users.kryisnn = {
          isNormalUser = true;
          uid = 1001;
          shell = pkgs.zsh;
          hashedPasswordFile = config.sops.secrets.user_password_hash.path;
          extraGroups = [
            "seat"
            "wheel"
            "networkmanager"
            "docker"
            "adbusers"
            "libvirtd"
          ];
        };

        services.logind.settings.Login = {
          HandleLidSwitch = "ignore";
          HandleLidSwitchExternalPower = "ignore";
          HandleLidSwitchDocked = "ignore";
        };

        var = {
          flakePath = "/home/kryisnn/.config/flint";
          browserHomepage = "https://homelab.auxois-searobin.ts.net/";
          git = {
            name = "davindakhrisna";
            email = "arpeggio.gns@gmail.com";
          };
          cpu = "amd";
          gpu = "amd";
          features = {
            # Desktop
            desktop = true;
            developerKernelAccess = true;
            audio = true;
            bluetooth = false;

            # Mesh VPN
            tailscale = true;

            # AI
            ollama = false;

            # Virtualization
            docker = true;
            waydroid = false;
            libvirt = true;

            # Gaming
            gaming = false;
            steamLocalTransfers = false;

            # Coding
            coding = true;
            tools = true;
            creative = false;

            # Agents (includes complementary harness)
            agents = true;
            dictation = true;
          };

          extra = {
            xinu = false;
            stealth = false;
          };
        };

        home-manager.users.kryisnn = {lib, ...}: {
          imports = [self.homeModules.default];

          services.hypridle.enable = lib.mkForce false;
          xdg.configFile."hypr/modules/lid.lua".text = ''
            hl.bind("switch:on:Lid Switch", hl.dsp.dpms({ action = "off" }), { locked = true })
            hl.bind("switch:off:Lid Switch", hl.dsp.dpms({ action = "on" }), { locked = true })
          '';
        };

        system.stateVersion = "26.05";
      })
    ];
  };
}
