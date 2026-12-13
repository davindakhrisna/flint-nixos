{
  flake.nixosModules.overlays = {inputs, ...}: {
    nixpkgs.overlays = [
      (final: prev: {
        areofyl-fetch = inputs.areofyl-fetch.packages.${final.stdenv.hostPlatform.system}.default;
        netpala = inputs.netpala.packages.${final.stdenv.hostPlatform.system}.default;

        waybar = prev.waybar.overrideAttrs (oldAttrs: {
          version = "0.16.0";
          src = final.fetchFromGitHub {
            owner = "Alexays";
            repo = "Waybar";
            rev = "5be86bc23f09cb9ae8d73cff5c56aa50c669e1cc";
            hash = "sha256-nLSYwV0n3lexgcA67nP1pPP0WDMaiV6vWQ9g7fgUrOM=";
          };
          buildInputs = (oldAttrs.buildInputs or []) ++ [final.modemmanager];
          mesonFlags = (oldAttrs.mesonFlags or []) ++ ["-Dcava=disabled"];
        });

        gearlever = prev.gearlever.overrideAttrs (oldAttrs: {
          postInstall =
            (oldAttrs.postInstall or "")
            + ''
              substituteInPlace ../build-aux/get_appimage_offset.sh \
                --replace-fail 'readelf -h $1' '${final.bintools}/bin/readelf -h -- "$1"' \
                --replace-fail 'grep -oP' '${final.gnugrep}/bin/grep -oP'
              install -Dm755 ../build-aux/get_appimage_offset.sh $out/bin/get_appimage_offset
            '';
        });
      })
    ];
  };
}
