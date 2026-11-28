{
  flake.homeModules.desktop = {
    lib,
    pkgs,
    ...
  }: {
    imports = [
      ./_pkgs/base.nix
      ./_pkgs/hyprland.nix
      ./_pkgs/waybar.nix
      ./_pkgs/wallpaper.nix
      ./_pkgs/lockscreen.nix
      ./_pkgs/dunst.nix
    ];

    home.activation.reloadDesktop = lib.hm.dag.entryAfter ["writeBoundary" "reloadSystemd"] ''
      if [[ ! -v DRY_RUN ]] && [[ -n "''${XDG_RUNTIME_DIR:-}" ]] && [[ -S "''${XDG_RUNTIME_DIR}/bus" ]]; then
        if [[ -x "$HOME/.config/hypr/scripts/reload-desktop.sh" ]]; then
          PATH="${lib.makeBinPath [pkgs.coreutils pkgs.libnotify pkgs.procps pkgs.systemd]}:$PATH" \
            "$HOME/.config/hypr/scripts/reload-desktop.sh" || true
        fi
      fi
    '';
  };
}
