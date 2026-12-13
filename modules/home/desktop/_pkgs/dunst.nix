{
  lib,
  osConfig ? {},
  ...
}: let
  enabled = osConfig.var.features.desktop or false;
in {
  config = lib.mkIf enabled {
    services.dunst = {
      enable = true;
      configFile = ./config/dunst/dunstrc;
    };
  };
}
