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
      pkgs.waybar
    ];

    xdg.configFile."waybar" = {
      source = ./config/waybar;
      recursive = true;
      force = true;
    };

    systemd.user.services.waybar = {
      Unit = {
        Description = "Waybar status bar";
        Documentation = ["https://github.com/Alexays/Waybar/wiki"];
        PartOf = ["graphical-session.target"];
        After = ["graphical-session.target"];
        ConditionEnvironment = "WAYLAND_DISPLAY";
      };
      Service = {
        ExecStart = "${pkgs.waybar}/bin/waybar";
        Restart = "on-failure";
        RestartSec = 1;
      };
      Install.WantedBy = ["graphical-session.target"];
    };
  };
}
