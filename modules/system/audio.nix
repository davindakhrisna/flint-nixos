{
  flake.nixosModules.audio = {
    config,
    lib,
    pkgs,
    ...
  }: {
    config = lib.mkIf config.var.features.audio {
      boot.extraModprobeConfig = ''
        options snd_hda_intel power_save=0 power_save_controller=N
      '';

      environment.sessionVariables.LD_LIBRARY_PATH = [
        "${pkgs.alsa-lib}/lib"
        "${pkgs.libpulseaudio}/lib"
      ];

      security.rtkit.enable = true;
      services = {
        pulseaudio.enable = false;
        pipewire = {
          enable = true;
          alsa.enable = true;
          alsa.support32Bit = true;
          pulse.enable = true;
          jack.enable = true;

          extraConfig.pipewire."92-audio-stability" = {
            "context.properties" = {
              "default.clock.rate" = 48000;
              "default.clock.allowed-rates" = [44100 48000];
              "default.clock.quantum" = 1024;
              "default.clock.min-quantum" = 256;
              "default.clock.max-quantum" = 2048;
            };
          };

          wireplumber.extraConfig."51-alsa-stability" = {
            "monitor.alsa.rules" = [
              {
                matches = [
                  {"node.name" = "~alsa_input.*";}
                  {"node.name" = "~alsa_output.*";}
                ];
                actions = {
                  update-props = {
                    "session.suspend-timeout-seconds" = 0;
                    "api.alsa.headroom" = 1024;
                  };
                };
              }
            ];
          };
        };
      };
    };
  };
}
