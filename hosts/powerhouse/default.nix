{
  self,
  inputs,
  ...
}: {
  flake.nixosConfigurations.powerhouse = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {inherit inputs self;};
    modules = [
      ./_hardware.nix
      ./_disko.nix
      inputs.disko.nixosModules.disko
      self.nixosModules.system

      ({pkgs, ...}: let
        enableUsbWakeup = pkgs.writeShellScript "enable-usb-wakeup" ''
          if [ -w "$1" ]; then
            echo enabled > "$1"
          fi
        '';
      in {
        networking.hostName = "powerhouse";
        time.timeZone = "Asia/Jakarta";
        i18n.defaultLocale = "en_US.UTF-8";

        boot.resumeDevice = "/dev/disk/by-partlabel/disk-main-swap";

        services.udev.extraRules = ''
          ACTION=="add|change", SUBSYSTEM=="serio", ATTR{description}=="i8042 KBD port", TEST=="power/wakeup", ATTR{power/wakeup}="enabled"
          ACTION=="add|change", SUBSYSTEM=="usb", ATTR{bDeviceClass}=="09", TEST=="power/wakeup", ATTR{power/wakeup}="enabled"
          ACTION=="add|bind", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_interface", ATTR{bInterfaceClass}=="03", RUN+="${enableUsbWakeup} %S%p/../power/wakeup"
        '';

        users.users.kryisnn = {
          isNormalUser = true;
          shell = pkgs.zsh;
          extraGroups = [
            "seat"
            "wheel"
            "networkmanager"
            "docker"
            "adbusers"
            "libvirtd"
            "uinput"
            "input"
          ];
        };

        var = {
          flakePath = "/home/kryisnn/.config/flint";
          browserHomepage = "https://homelab.auxois-searobin.ts.net/";
          git = {
            name = "davindakhrisna";
            email = "arpeggio.gns@gmail.com";
          };
          cpu = "intel";
          gpu = "nvidia";
          nvidia = {
            open = true;
            mode = "desktop";
            intelBusId = "PCI:0:2:0";
            nvidiaBusId = "PCI:1:0:0";
          };
          dualBoot = {
            enable = true;
            windowsEntry = "uuid(c2d18c1e-1fce-4a17-a96e-576793f7ae50):/EFI/Microsoft/Boot/bootmgfw.efi";
          };
          features = {
            # Desktop
            desktop = true;
            developerKernelAccess = true;
            audio = true;
            bluetooth = true;
            opentabletdriver = true;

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
            creative = true;

            # Agents (includes complementary harness)
            agents = true;
            dictation = false;
          };

          extra = {
            xinu = true;
            stealth = true;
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
