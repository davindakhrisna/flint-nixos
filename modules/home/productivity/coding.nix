{
  flake.homeModules.coding = {
    lib,
    config,
    osConfig ? {},
    pkgs,
    ...
  }: let
    enabled = osConfig.var.features.coding or false;
    gitName = osConfig.var.git.name or null;
    gitEmail = osConfig.var.git.email or null;
  in {
    imports = [
      ./config/_lazyvim.nix
      ./config/_mkenv.nix
    ];

    config = lib.mkIf enabled {
      programs = {
        git = {
          enable = true;
          ignores = [
            ".flint-tools/"
          ];
          settings =
            {
              init.defaultBranch = "main";
              safe.directory = [
                (osConfig.var.flakePath or "${config.home.homeDirectory}/.config/flint")
              ];
            }
            // lib.optionalAttrs (gitName != null || gitEmail != null) {
              user =
                lib.optionalAttrs (gitName != null) {name = gitName;}
                // lib.optionalAttrs (gitEmail != null) {email = gitEmail;};
            };
        };

        gh = {
          enable = true;
          gitCredentialHelper.enable = true;
        };

        direnv = {
          enable = true;
          nix-direnv.enable = true;
        };
      };

      home = {
        sessionPath = [
          "$HOME/.local/bin"
          "${config.home.profileDirectory}/bin"
        ];

        packages = with pkgs; [
          lazygit
          bubblewrap
          lazydocker
          pgadmin4-desktopmode
        ];
      };
    };
  };
}
