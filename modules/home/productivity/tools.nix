{
  flake.homeModules.tools = {
    lib,
    pkgs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.tools or false;
    lspPackages = import ./config/_lsp.nix pkgs;
  in {
    config = lib.mkIf enabled {
      home.packages =
        lspPackages
        ++ (with pkgs; [
          # Code Search & Analysis
          ast-grep
          semgrep
          tree-sitter
          universal-ctags

          # CLI Utilities
          yq-go
          typos
        ]);
    };
  };
}
