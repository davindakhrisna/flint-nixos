{
  flake.homeModules.entertainment-social = {
    lib,
    osConfig ? {},
    pkgs,
    ...
  }: {
    config = lib.mkIf (osConfig.var.features.desktop or false) {
      home.packages = [
        pkgs.vesktop
        pkgs.spotify
      ];
    };
  };
}
