{
  flake.nixosModules.node-caddy = {
    services.caddy = {
      enable = true;
      globalConfig = "local_certs";
    };
    networking.firewall.allowedTCPPorts = [80 443];
  };
}
