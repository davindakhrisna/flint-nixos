{
  flake.homeModules.shell-cli = {
    lib,
    osConfig ? {},
    pkgs,
    ...
  }: let
    desktop = osConfig.var.features.desktop or false;
  in {
    home.packages = with pkgs;
      [
        # Nix search & system info
        nix-search-tv
        areofyl-fetch

        # Modern CLI replacements
        bat # cat
        duf # df
        ncdu # disk usage analyzer
        eza # ls
        ripgrep # grep
        fd # find
        jq

        # Media CLI
        yt-dlp
        ffmpeg
      ]
      ++ lib.optionals desktop [
        # Desktop Media, Clipboard & Notifications
        playerctl
        brightnessctl
        mpv
        wl-clipboard
        libnotify
      ];

    programs.zoxide = {
      enable = true;
      enableZshIntegration = true;
    };

    services.udiskie = lib.mkIf desktop {
      enable = true;
      notify = true;
      automount = true;
      tray = "never";
    };
  };
}
