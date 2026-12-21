{inputs, ...}: {
  flake.nixosModules.node-secrets = {
    config,
    lib,
    ...
  }: {
    imports = [
      inputs.sops-nix.nixosModules.sops
    ];

    sops = {
      defaultSopsFile = ./secrets.yaml;
      defaultSopsFormat = "yaml";
      age = {
        sshKeyPaths = [
          "/etc/ssh/ssh_host_ed25519_key"
        ];
        keyFile = "/var/lib/sops-nix/key.txt";
      };

      secrets = {
        "cloudflared/credentials.json" = {
          key = "cloudflared-credentials.json";
          mode = "0400";
          restartUnits = ["cloudflared-tunnel-38957240-f25b-492f-a429-6a297ce274f3.service"];
        };

        "node/wifi.env" = {
          key = "wifi-kost-vania.env";
          mode = "0400";
          restartUnits = ["NetworkManager-ensure-profiles.service"];
        };

        "hermes-quant/hermes-quant.env" = {
          key = "hermes-quant.env";
          mode = "0600";
          restartUnits = lib.optional config.services.hermes-quant.enable "hermes-quant.service";
        };

        "hermes-quant/caddy-auth.env" = {
          key = "caddy-auth.env";
          restartUnits = lib.optional (config.services.hermes-quant.enable && config.services.hermes-quant.mt5.serve) "caddy.service";
        };
      };
    };
  };
}
