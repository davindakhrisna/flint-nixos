{
  flake.nixosModules.homelab-server = {self, ...}: {
    imports = with self.nixosModules; [
      homelab-tailscale
      homelab-nas
      homelab-tmpfiles
      homelab-services
      homelab-couchdb
      homelab-glance
      homelab-torrents
      homelab-browser
      homelab-secrets
    ];
  };
}
