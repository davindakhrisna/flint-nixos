{
  lib,
  osConfig ? {},
  pkgs,
  ...
}: let
  enabled = osConfig.var.features.desktop or false;
in {
  config = lib.mkIf enabled {
    home.packages = [
      pkgs.awww
    ];

    xdg = {
      configFile = {
        "awww/init.sh" = {
          source = ./config/awww/init.sh;
          force = true;
        };
        "awww/wallpaper-picker.sh" = {
          source = ./config/awww/wallpaper-picker.sh;
          force = true;
        };
      };

      dataFile."flint/wallpapers" = {
        source = ./config/awww/wallpapers;
        recursive = true;
      };
    };

    systemd.user.services = {
      awww = {
        Unit = {
          Description = "AWWW wallpaper daemon";
          PartOf = ["graphical-session.target"];
          After = ["graphical-session.target"];
          ConditionEnvironment = "WAYLAND_DISPLAY";
        };
        Service = {
          ExecStart = "${pkgs.awww}/bin/awww-daemon";
          Restart = "on-failure";
          RestartSec = 1;
        };
        Install.WantedBy = ["graphical-session.target"];
      };

      awww-restore = {
        Unit = {
          Description = "Restore the selected wallpaper";
          PartOf = ["graphical-session.target"];
          After = [
            "graphical-session.target"
            "awww.service"
          ];
          Requires = ["awww.service"];
          ConditionEnvironment = "WAYLAND_DISPLAY";
        };
        Service = {
          Type = "oneshot";
          ExecStart = "%h/.config/awww/init.sh";
        };
        Install.WantedBy = ["graphical-session.target"];
      };
    };
  };
}
