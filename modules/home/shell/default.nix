{self, ...}: {
  flake.homeModules = {
    shell = {...}: {
      imports = with self.homeModules; [
        utils-zsh
        utils-starship
        utils-cli
      ];
    };
  };
}
