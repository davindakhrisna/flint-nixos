{self, ...}: {
  flake.homeModules.default = {...}: {
    imports = with self.homeModules; [
      home-manager
      desktop
      shell
      productivity
      entertainment-social
      entertainment-gaming
      coding
      tools
      creative
      agents
      complementary
      dictation
    ];
  };
}
