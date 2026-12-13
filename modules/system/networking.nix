{
  flake.nixosModules.networking = {
    config,
    lib,
    ...
  }: {
    networking = {
      nameservers = [
        "9.9.9.9"
        "149.112.112.112"
      ];
      networkmanager = {
        enable = true;
        dns = "systemd-resolved";
        wifi.backend = "wpa_supplicant";
      };
    };
    systemd.services.NetworkManager-wait-online.enable = false;
    systemd.services.wpa_supplicant = {
      wantedBy = lib.mkForce [];
      serviceConfig = {
        Restart = "on-failure";
        RestartSec = "1s";
      };
    };

    services = {
      tailscale.enable = config.var.features.tailscale;
      avahi = {
        enable = true;
        nssmdns4 = true;
        openFirewall = lib.mkDefault true;
      };
      samba-wsdd = {
        enable = true;
        openFirewall = lib.mkDefault true;
      };
      gvfs.enable = true;
      resolved = {
        enable = true;
        settings.Resolve = {
          DNS = "9.9.9.9#dns.quad9.net 149.112.112.112#dns.quad9.net";
          FallbackDNS = "2620:fe::fe#dns.quad9.net 2620:fe::9#dns.quad9.net";
          DNSOverTLS = "opportunistic";
          DNSSEC = true;
          MulticastDNS = false;
        };
      };
    };
  };
}
