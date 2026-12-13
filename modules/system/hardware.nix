{
  flake.nixosModules.hardware = {
    config,
    lib,
    pkgs,
    ...
  }: let
    cfg = config.var;
  in {
    config = lib.mkMerge [
      {
        services.udisks2.enable = true;
        assertions = [
          {
            assertion =
              cfg.gpu
              != "nvidia"
              || cfg.nvidia.mode == "desktop"
              || (
                cfg.nvidia.nvidiaBusId
                != ""
                && (
                  (cfg.nvidia.igpu == "intel" && cfg.nvidia.intelBusId != "")
                  || (cfg.nvidia.igpu == "amd" && cfg.nvidia.amdgpuBusId != "")
                )
              );
            message = "Nvidia offload requires explicit dGPU and matching Intel/AMD iGPU PRIME bus IDs.";
          }
        ];
      }

      # CPU: Intel
      (lib.mkIf (cfg.cpu == "intel") {
        hardware.cpu.intel.updateMicrocode = true;
        services.thermald.enable = true;
      })

      # CPU: AMD
      (lib.mkIf (cfg.cpu == "amd") {
        hardware.cpu.amd.updateMicrocode = true;
      })

      # GPU: Nvidia
      (lib.mkIf (cfg.gpu == "nvidia") {
        services.xserver.videoDrivers =
          lib.optionals (cfg.nvidia.mode == "offload") [
            (
              if cfg.nvidia.igpu == "intel"
              then "modesetting"
              else "amdgpu"
            )
          ]
          ++ ["nvidia"];
        hardware.graphics.enable = true;
        hardware.nvidia = {
          open = cfg.nvidia.open;
          modesetting.enable = true;
          package = config.boot.kernelPackages.nvidiaPackages.stable;
          powerManagement.enable = true;
          powerManagement.finegrained = cfg.nvidia.mode == "offload";
          nvidiaPersistenced = cfg.nvidia.mode != "offload";
          videoAcceleration = true;

          prime = lib.mkIf (cfg.nvidia.mode == "offload") {
            offload = {
              enable = true;
              enableOffloadCmd = true;
            };
            inherit (cfg.nvidia) nvidiaBusId;
            intelBusId = lib.optionalString (cfg.nvidia.igpu == "intel") cfg.nvidia.intelBusId;
            amdgpuBusId = lib.optionalString (cfg.nvidia.igpu == "amd") cfg.nvidia.amdgpuBusId;
          };
        };
        # Preserve VRAM across suspend without consuming tmpfs-backed /tmp.
        boot.kernelParams = ["nvidia.NVreg_TemporaryFilePath=/var/tmp"];
      })

      # GPU: AMD
      (lib.mkIf (cfg.gpu == "amd") {
        services.xserver.videoDrivers = ["amdgpu"];
        hardware.graphics.enable = true;
      })

      # GPU: Intel (Mesa is provided by hardware.graphics).
      (lib.mkIf (cfg.gpu == "intel") {
        hardware.graphics.enable = true;
      })

      # Video Acceleration: Intel VA-API & QuickSync
      (lib.mkIf (cfg.gpu == "intel" || (cfg.gpu == "nvidia" && cfg.nvidia.igpu == "intel") || cfg.cpu == "intel") {
        hardware.graphics = {
          enable = true;
          extraPackages = with pkgs; [
            intel-media-driver # LIBVA / VA-API (iHD) driver for modern Intel GPUs
            vpl-gpu-rt # oneVPL runtime for Intel QuickSync Video
          ];
        };
        boot.kernelParams = ["i915.enable_psr=0"];
      })

      (lib.mkIf cfg.features.opentabletdriver {
        hardware.opentabletdriver = {
          enable = true;
          daemon.enable = true;
        };
        hardware.uinput.enable = true;
        services.udev.extraRules = ''
          KERNEL=="uinput", SUBSYSTEM=="misc", OPTIONS+="static_node=uinput", TAG+="uaccess"
        '';
      })
    ];
  };
}
