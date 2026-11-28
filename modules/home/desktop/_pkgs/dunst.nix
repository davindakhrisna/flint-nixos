{pkgs, ...}: {
  services.dunst = {
    enable = true;
    configFile = pkgs.writeText "dunstrc" (builtins.readFile ./config/dunst/dunstrc);
  };
}
