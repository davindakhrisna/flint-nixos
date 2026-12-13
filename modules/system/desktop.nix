{
  flake.nixosModules.desktop = {
    config,
    lib,
    pkgs,
    ...
  }: let
    browserHomepage = config.var.browserHomepage;
    browserPolicyJson = builtins.toJSON {
      HomepageIsNewTabPage = false;
      HomepageLocation = browserHomepage;
      ShowHomeButton = true;
      RestoreOnStartup = 4;
      RestoreOnStartupURLs = [browserHomepage];
    };
  in {
    config = lib.mkIf config.var.features.desktop {
      programs = {
        # Hyprland UWSM
        hyprland = {
          enable = true;
          withUWSM = true;
          xwayland.enable = true;
        };

        chromium.enable = true;

        # AppImage execution (FUSE + binfmt via appimage-run)
        appimage = {
          enable = true;
          binfmt = true;
        };
      };

      # Display Manager
      services.displayManager.ly.enable = true;

      # Hyprland owns Wayland capture. GTK is retained only as the fallback
      xdg.portal = {
        enable = true;
        xdgOpenUsePortal = true;
        config.hyprland = {
          default = ["hyprland" "gtk"];
          "org.freedesktop.impl.portal.ScreenCast" = ["hyprland"];
          "org.freedesktop.impl.portal.RemoteDesktop" = ["hyprland"];
          "org.freedesktop.impl.portal.FileChooser" = ["gtk"];
        };
      };

      # Wayland session flags & display manager
      environment.sessionVariables = {
        NIXOS_OZONE_WL = "1";
        ELECTRON_OZONE_PLATFORM_HINT = "auto";
        GTK_THEME = "adw-gtk3-dark";
        QT_QPA_PLATFORMTHEME = "gtk3";
        QT_STYLE_OVERRIDE = "adwaita-dark";
      };

      # PAM authentication for Hyprlock
      security.pam.services.hyprlock = {};

      hardware.bluetooth = {
        enable = config.var.features.bluetooth;
        powerOnBoot = false;
      };

      # Keep the Intel BT controller out of USB runtime suspend; idle
      # autosuspend is a common cause of headset link drops.
      boot.kernelParams = lib.optional config.var.features.bluetooth "btusb.enable_autosuspend=0";

      # Browser Enterprise Policies (System-wide for Chromium/Helium)
      environment.etc = lib.mkIf (browserHomepage != null) {
        "chromium/policies/managed/helium.json".text = browserPolicyJson;
        "helium/policies/managed/helium.json".text = browserPolicyJson;
      };

      # Global Fonts & Glyphs
      fonts = {
        fontconfig = {
          enable = true;
          defaultFonts = {
            monospace = ["Iosevka Nerd Font Mono"];
            sansSerif = ["Noto Sans"];
            serif = ["Noto Serif"];
            emoji = ["Noto Color Emoji"];
          };
        };
        packages = with pkgs; [
          nerd-fonts.iosevka
          noto-fonts
          noto-fonts-cjk-sans
          noto-fonts-color-emoji
          font-awesome
          nerd-fonts.symbols-only
        ];
      };
    };
  };
}
