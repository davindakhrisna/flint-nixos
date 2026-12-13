{
  flake.nixosModules.default = {
    self,
    inputs,
    ...
  }: {
    imports =
      [
        inputs.home-manager.nixosModules.home-manager
      ]
      ++ (with self.nixosModules; [
        options
        overlays
        base
        boot
        security
        networking
        audio
        containers
        compute
        gaming
        hardware
        desktop
      ]);
  };

  # Backwards-compatible alias for hosts referencing self.nixosModules.system
  flake.nixosModules.system = {self, ...}: {
    imports = [self.nixosModules.default];
  };
}
