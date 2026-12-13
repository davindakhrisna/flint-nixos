{self, ...}: {
  flake.homeModules.shell = {...}: {
    imports = with self.homeModules; [
      shell-zsh
      shell-starship
      shell-cli
    ];
  };
}
