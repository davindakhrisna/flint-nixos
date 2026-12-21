{inputs, ...}: {
  flake.nixosModules.server-secrets = {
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
        "hermes-quant/hermes-quant.env" = {
          key = "hermes-quant.env";
          mode = "0600";
          restartUnits = lib.optional config.services.hermes-quant.enable "hermes-quant.service";
        };

        "hermes-quant/caddy-auth.env" = {
          key = "caddy-auth.env";
          restartUnits = lib.optional (config.services.hermes-quant.enable && config.services.hermes-quant.mt5.serve) "caddy.service";
        };

        "hermes-quant/hermes-byok.env" = {
          key = "hermes-byok.env";
          mode = "0600";
          restartUnits = lib.optional config.services.hermes-quant.enable "hermes-quant.service";
        };
      };
    };
  };
}
