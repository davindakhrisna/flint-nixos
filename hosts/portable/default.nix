{
  self,
  inputs,
  ...
}: {
  flake.nixosConfigurations.portable = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {inherit inputs self;};
    modules = [
      ./_hardware.nix
      ./_disko.nix
      inputs.disko.nixosModules.disko
      self.nixosModules.system

      ({pkgs, ...}: {
        networking.hostName = "portable";
        time.timeZone = "Asia/Jakarta";
        i18n.defaultLocale = "en_US.UTF-8";

        users.users.kryisnn = {
          isNormalUser = true;
          uid = 1001;
          shell = pkgs.zsh;
          extraGroups = [
            "seat"
            "wheel"
            "networkmanager"
            "docker"
            "adbusers"
            "libvirtd"
          ];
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
            bluetooth = true;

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
            xinu = true;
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
