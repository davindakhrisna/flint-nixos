{
  flake.nixosModules.options = {
    config,
    lib,
    ...
  }: {
    options.var = {
      flakePath = lib.mkOption {
        type = lib.types.str;
        default = "/etc/nixos";
        description = "Path to the NixOS configuration flake directory";
      };

      browserHomepage = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional managed homepage and startup URL for Chromium/Helium";
      };

      git = {
        name = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Default Git user.name for Home Manager";
        };
        email = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Default Git user.email for Home Manager";
        };
      };

      cpu = lib.mkOption {
        type = lib.types.nullOr (lib.types.enum ["intel" "amd"]);
        default = null;
        description = "CPU type: intel or amd";
      };

      gpu = lib.mkOption {
        type = lib.types.nullOr (lib.types.enum ["nvidia" "amd" "intel"]);
        default = null;
        description = "GPU type: nvidia, amd, or intel";
      };

      nvidia = {
        open = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Use Nvidia's open kernel modules; recommended for Turing and newer GPUs";
        };
        mode = lib.mkOption {
          type = lib.types.enum ["desktop" "offload"];
          default = "desktop";
          description = "Nvidia mode for Hyprland Wayland: dedicated desktop GPU or hybrid PRIME offload";
        };
        igpu = lib.mkOption {
          type = lib.types.enum ["intel" "amd"];
          default = "intel";
          description = "Integrated GPU vendor used with Nvidia PRIME offload";
        };
        intelBusId = lib.mkOption {
          type = lib.types.str;
          default = "";
          description = "Intel iGPU PCI Bus ID for PRIME";
        };
        nvidiaBusId = lib.mkOption {
          type = lib.types.str;
          default = "";
          description = "Nvidia GPU PCI Bus ID for PRIME";
        };
        amdgpuBusId = lib.mkOption {
          type = lib.types.str;
          default = "";
          description = "AMD integrated GPU PCI Bus ID for PRIME";
        };
      };

      dualBoot = {
        enable = lib.mkEnableOption "Windows dual-boot support";
        windowsEntry = lib.mkOption {
          type = lib.types.str;
          default = "boot():/EFI/Microsoft/Boot/bootmgfw.efi";
          description = "Path or UUID to the Windows EFI bootloader in Limine format";
        };
      };

      features = {
        desktop = lib.mkEnableOption "the UWSM-managed Hyprland Wayland workstation";
        audio = lib.mkEnableOption "PipeWire audio";
        bluetooth = lib.mkEnableOption "Bluetooth support";
        developerKernelAccess = lib.mkEnableOption "debugging and performance profiling";
        tailscale = lib.mkEnableOption "Tailscale networking";
        ollama = lib.mkEnableOption "the Ollama model server";
        docker = lib.mkEnableOption "Docker containers";
        waydroid = lib.mkEnableOption "Waydroid Android containers";
        libvirt = lib.mkEnableOption "Libvirt daemon and Virt-Manager for KVM virtualization";
        gaming = lib.mkEnableOption "Steam and system gaming support";
        steamRemotePlay = lib.mkEnableOption "Steam Remote Play firewall ports";
        steamDedicatedServer = lib.mkEnableOption "Steam dedicated-server firewall ports";
        steamLocalTransfers = lib.mkEnableOption "Steam local-transfer firewall ports";
        opentabletdriver = lib.mkEnableOption "OpenTabletDriver daemon and udev rules for drawing tablets";
        coding = lib.mkEnableOption "coding environment (git, dev tools, and editors)";
        tools = lib.mkEnableOption "developer tools";
        creative = lib.mkEnableOption "creative software (Godot, Blender, LibreSprite)";
        agents = lib.mkEnableOption "AI agent CLIs, skills, extensions, and complementary harness engineering";
        dictation = lib.mkEnableOption "offline voice dictation with Voxtype";
      };

      extra = {
        xinu = lib.mkEnableOption "Xinu virtualization environment";
        stealth = lib.mkEnableOption "Stealth screenshot solver and Hyprland keybinds";
      };
    };

    config.assertions = [
      {
        assertion = !config.var.features.steamRemotePlay || config.var.features.gaming;
        message = "var.features.steamRemotePlay requires var.features.gaming.";
      }
      {
        assertion = !config.var.features.steamDedicatedServer || config.var.features.gaming;
        message = "var.features.steamDedicatedServer requires var.features.gaming.";
      }
      {
        assertion = !config.var.features.steamLocalTransfers || config.var.features.gaming;
        message = "var.features.steamLocalTransfers requires var.features.gaming.";
      }
      {
        assertion = !config.var.features.waydroid || config.var.features.desktop;
        message = "var.features.waydroid requires var.features.desktop.";
      }
      {
        assertion = !config.var.features.bluetooth || config.var.features.desktop;
        message = "var.features.bluetooth requires var.features.desktop.";
      }
      {
        assertion = !config.var.features.opentabletdriver || config.var.features.desktop;
        message = "var.features.opentabletdriver requires var.features.desktop.";
      }
      {
        assertion = !config.var.features.dictation || config.var.features.desktop;
        message = "var.features.dictation requires var.features.desktop.";
      }
    ];
  };
}
