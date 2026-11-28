{
  lib,
  osConfig ? {},
  pkgs,
  ...
}: let
  enabled = osConfig.var.features.coding or false;
in {
  config = lib.mkIf enabled {
    home.sessionVariables = {
      EDITOR = "nvim";
      VISUAL = "nvim";
    };

    programs.neovim = {
      enable = true;
      defaultEditor = true;
      viAlias = true;
      vimAlias = true;
      withNodeJs = true;
      withPython3 = true;
      withRuby = false;

      extraPackages = with pkgs; [
        # Core LazyVim tools
        git
        glib # gio: system Trash and safe restore for the file explorer
        gcc
        gnumake
        ripgrep
        fd
        unzip
        curl
        wl-clipboard
        xclip
        tree-sitter

        # Language Servers
        nil # Nix LSP
        lua-language-server
        clang-tools # clangd, clang-format
        bash-language-server
        gopls
        pyright
        rust-analyzer
        taplo
        yaml-language-server
        vscode-langservers-extracted # html, css, json
        typescript-language-server

        # Formatters & Linters
        alejandra # Nix formatter
        stylua # Lua formatter
        prettier
      ];
    };

    xdg = {
      configFile."nvim" = {
        source = ./nvim;
        recursive = true;
        force = true;
      };

      # Override nixpkgs's Terminal=true nvim.desktop ("Neovim wrapper") so
      # file managers like Dolphin launch Neovim directly in Kitty.
      dataFile."applications/nvim.desktop" = {
        force = true;
        text = ''
          [Desktop Entry]
          Name=Neovim
          GenericName=Text Editor
          Comment=Edit text files
          TryExec=nvim
          Exec=kitty -o window_padding_width=0 -o background_opacity=1 -e nvim %F
          Terminal=false
          Type=Application
          Keywords=Text;editor;
          Icon=nvim
          Categories=Utility;TextEditor;Development;
          StartupNotify=true
          MimeType=text/english;text/plain;text/x-makefile;text/x-c++hdr;text/x-c++src;text/x-chdr;text/x-csrc;text/x-java;text/x-moc;text/x-pascal;text/x-tcl;text/x-tex;application/x-shellscript;text/x-c;text/x-c++;
        '';
      };

      mimeApps.defaultApplications = {
        "text/plain" = "nvim.desktop";
        "text/x-c++src" = "nvim.desktop";
        "text/x-c++hdr" = "nvim.desktop";
        "text/x-csrc" = "nvim.desktop";
        "text/x-chdr" = "nvim.desktop";
        "text/x-makefile" = "nvim.desktop";
        "application/x-shellscript" = "nvim.desktop";
      };
    };
  };
}
