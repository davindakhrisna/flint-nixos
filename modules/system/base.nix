{
  flake.nixosModules.base = {
    config,
    inputs,
    pkgs,
    self,
    ...
  }: {
    home-manager = {
      useGlobalPkgs = true;
      useUserPackages = true;
      extraSpecialArgs = {inherit inputs self;};
      backupFileExtension = "backup";
    };

    services.power-profiles-daemon.enable = true;

    systemd.sleep.settings.Sleep = {
      HibernateDelaySec = "45min";
    };

    programs = {
      nh = {
        enable = true;
        flake = config.var.flakePath;
      };
      zsh.enable = true;
      git.enable = true;
      nix-ld.enable = true;
    };

    environment = {
      sessionVariables = {
        ZDOTDIR = "$HOME/.config/zsh";
        FLINT_DIR = config.var.flakePath;
        NH_FLAKE = config.var.flakePath;
      };

      systemPackages = with pkgs; [
        htop
        nix-index
        unzip
        wget
        tmux
        psmisc
      ];
    };

    nixpkgs.config = {
      allowUnfree = true;
      allowBroken = false;
      permittedInsecurePackages = ["electron-40.10.5"];
    };

    nix = {
      nixPath = ["nixpkgs=${inputs.nixpkgs}"];
      channel.enable = false;
      settings = {
        warn-dirty = true;
        download-buffer-size = 262144000;
        auto-optimise-store = true;
        experimental-features = [
          "nix-command"
          "flakes"
        ];
        substituters = [
          "https://nix-community.cachix.org"
        ];
        trusted-public-keys = [
          "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
        ];
      };
      gc = {
        automatic = true;
        persistent = true;
        dates = "weekly";
        options = "--delete-older-than 7d";
      };
    };
  };
}
