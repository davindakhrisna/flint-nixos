{
  flake.homeModules.home-manager = {
    config,
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    flakePath = osConfig.var.flakePath or "${config.home.homeDirectory}/.config/flint";
    desktop = osConfig.var.features.desktop or false;
  in {
    xdg.enable = true;

    home = {
      stateVersion = "26.05";

      sessionVariables =
        {
          # Tool configs
          WGETRC = "$HOME/.config/wgetrc";
          DOCKER_CONFIG = "$HOME/.config/docker";
        }
        // lib.optionalAttrs desktop {
          # NVIDIA & OpenGL cache
          CUDA_CACHE_PATH = "$HOME/.cache/nv";
          __GL_SHADER_DISK_CACHE_PATH = "$HOME/.cache/nv";

          # Xwayland compatibility cache. Hyprland remains the only session.
          XCOMPOSECACHE = "$HOME/.cache/X11/compose";
        };

      pointerCursor = lib.mkIf desktop {
        enable = true;
        name = "Bibata-Modern-Classic";
        package = pkgs.bibata-cursors;
        size = 24;
        gtk.enable = true;
        x11.enable = true; # Cursor support for Xwayland clients only.
        hyprcursor.enable = true;
      };

      # Prevent Home Manager from linking legacy dotfiles directly in $HOME root
      file = {
        ".zshenv".enable = false;
      };

      activation.setupExtra = lib.hm.dag.entryAfter ["writeBoundary"] ''
        if [[ ! -v DRY_RUN ]]; then
          export PATH="/run/current-system/sw/bin:${lib.makeBinPath [pkgs.git pkgs.nix pkgs.bash pkgs.coreutils]}:$PATH:$HOME/.local/bin"
          ${lib.optionalString (osConfig.var.extra.xinu or false) ''
          if [[ -x "${flakePath}/scripts/extra/xinu.sh" ]]; then
            echo "==> Running extra/xinu.sh..."
            "${flakePath}/scripts/extra/xinu.sh" || true
          fi
        ''}
          ${lib.optionalString (osConfig.var.extra.stealth or false) ''
          if [[ -x "${flakePath}/scripts/extra/stealth.sh" ]]; then
            echo "==> Running extra/stealth.sh..."
            "${flakePath}/scripts/extra/stealth.sh" || true
          fi
        ''}
        fi
      '';
    };

    # Relocate .gtkrc-2.0 and .Xresources away from $HOME
    gtk = lib.mkIf desktop {
      enable = true;
      theme = {
        name = "adw-gtk3-dark";
        package = pkgs.adw-gtk3;
      };
      iconTheme = {
        name = "Papirus-Dark";
        package = pkgs.papirus-icon-theme;
      };
      cursorTheme = {
        name = "Bibata-Modern-Classic";
        package = pkgs.bibata-cursors;
        size = 24;
      };
      font = {
        name = "Noto Sans";
        size = 11;
      };
      gtk2.configLocation = "${config.xdg.configHome}/gtk-2.0/gtkrc";
      gtk2.force = true;
      gtk3.extraConfig = {
        gtk-application-prefer-dark-theme = 1;
      };
      gtk3.extraCss = ''
        decoration,
        window.csd,
        window.solid-csd,
        .window-frame,
        .window-frame:backdrop {
          box-shadow: none;
          margin: 0;
          padding: 0;
        }
      '';
      gtk4.extraConfig = {
        gtk-application-prefer-dark-theme = 1;
      };
      gtk4.extraCss = ''
        window.csd,
        window.solid-csd,
        decoration {
          box-shadow: none;
          margin: 0;
          padding: 0;
        }
      '';
    };

    dconf.settings = lib.mkIf desktop {
      "org/gnome/desktop/interface" = {
        color-scheme = "prefer-dark";
        gtk-theme = "adw-gtk3-dark";
        icon-theme = "Papirus-Dark";
        cursor-theme = "Bibata-Modern-Classic";
        cursor-size = 24;
        font-name = "Noto Sans 11";
        document-font-name = "Noto Serif 11";
        monospace-font-name = "Iosevka Nerd Font 12";
      };

      "org/gtk/settings/file-chooser" = {
        show-hidden = true;
      };
      "org/gtk/gtk4/settings/file-chooser" = {
        show-hidden = true;
      };
    };

    qt = lib.mkIf desktop {
      enable = true;
      platformTheme.name = "gtk3";
      style.name = "adwaita-dark";
    };

    xresources.path = lib.mkIf desktop "${config.xdg.configHome}/X11/Xresources";

    programs.home-manager.enable = true;
  };
}
