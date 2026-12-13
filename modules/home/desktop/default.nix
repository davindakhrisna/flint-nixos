{
  flake.homeModules.desktop = {
    lib,
    osConfig ? {},
    pkgs,
    ...
  }: let
    enabled = osConfig.var.features.desktop or false;
  in {
    imports = [
      ./_pkgs/base.nix
      ./_pkgs/hyprland.nix
      ./_pkgs/waybar.nix
      ./_pkgs/wallpaper.nix
      ./_pkgs/lockscreen.nix
      ./_pkgs/dunst.nix
    ];

    config = lib.mkIf enabled {
      home.activation.reloadDesktop = lib.hm.dag.entryAfter ["writeBoundary" "reloadSystemd"] ''
        if [[ ! -v DRY_RUN ]] && [[ -n "''${XDG_RUNTIME_DIR:-}" ]] && [[ -S "''${XDG_RUNTIME_DIR}/bus" ]]; then
          if [[ -x "$HOME/.config/hypr/scripts/reload-desktop.sh" ]]; then
            PATH="${lib.makeBinPath [pkgs.coreutils pkgs.libnotify pkgs.procps pkgs.systemd]}:$PATH" \
              "$HOME/.config/hypr/scripts/reload-desktop.sh" || true
          fi
        fi
      '';
    };
  };
}
