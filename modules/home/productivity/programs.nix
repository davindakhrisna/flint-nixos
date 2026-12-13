{
  flake.homeModules.productivity = {
    lib,
    osConfig ? {},
    pkgs,
    ...
  }: let
    enabled = osConfig.var.features.desktop or false;
  in {
    config = lib.mkIf enabled {
      home.packages = with pkgs; [
        obs-studio
        obsidian
        xournalpp
        onlyoffice-desktopeditors
        freecad
      ];
    };
  };
}
