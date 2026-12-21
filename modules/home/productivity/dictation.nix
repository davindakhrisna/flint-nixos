{
  flake.homeModules.dictation = {
    config,
    lib,
    pkgs,
    inputs,
    osConfig ? {},
    ...
  }: let
    enabled = osConfig.var.features.dictation or false;

    voxtypePackage = pkgs.stdenvNoCC.mkDerivation rec {
      pname = "voxtype";
      version = "1.3.2";

      src = pkgs.fetchurl {
        url = "https://github.com/peteonrails/voxtype/releases/download/v${version}/voxtype-${version}-linux-x86_64-vulkan";
        hash = "sha256-r4NibXP5iz4jkzlU0AdqJ+OUlVnz1+AmcwD5vCuPiDw=";
      };
      ggufWorker = pkgs.fetchurl {
        url = "https://github.com/peteonrails/voxtype/releases/download/v${version}/voxtype-${version}-linux-x86_64-vulkan.gguf-worker";
        hash = "sha256-jZtuDJMK7v5WxU4OzdOiP1zHOHUdS2c2S22ttNphpzY=";
      };
      osdSrc = pkgs.fetchurl {
        url = "https://github.com/peteonrails/voxtype/releases/download/v${version}/voxtype-${version}-linux-x86_64-osd";
        hash = "sha256-TWCUYiogfqTgHg2p6cx8kKPPG4hARaO+lMH6AWW0qLw=";
      };
      osdGtk4Src = pkgs.fetchurl {
        url = "https://github.com/peteonrails/voxtype/releases/download/v${version}/voxtype-${version}-linux-x86_64-osd-gtk4";
        hash = "sha256-ddFCALx68BRHstpnCBi/LlqGXnlMl/8HwaAm25/8Trk=";
      };

      dontUnpack = true;

      nativeBuildInputs = with pkgs; [
        autoPatchelfHook
        makeWrapper
      ];

      buildInputs = with pkgs; [
        alsa-lib
        cairo
        glib
        gtk4
        gtk4-layer-shell
        stdenv.cc.cc.lib
        vulkan-loader
      ];

      installPhase = ''
        runHook preInstall
        mkdir -p $out/bin
        install -Dm755 $src $out/bin/voxtype
        install -Dm755 $ggufWorker $out/bin/voxtype-gguf-worker
        install -Dm755 $osdSrc $out/bin/voxtype-osd
        install -Dm755 $osdGtk4Src $out/bin/voxtype-osd-gtk4
        install -Dm755 ${inputs.voxtype}/packaging/scripts/voxtype-configure-launcher $out/bin/voxtype-configure-launcher
        install -Dm644 ${inputs.voxtype}/packaging/voxtype-configure.desktop $out/share/applications/voxtype-configure.desktop
        install -Dm644 ${inputs.voxtype}/assets/icon.svg $out/share/icons/hicolor/scalable/apps/voxtype.svg
        install -Dm644 ${inputs.voxtype}/assets/icon.png $out/share/icons/hicolor/128x128/apps/voxtype.png
        runHook postInstall
      '';

      postFixup = ''
        wrapProgram $out/bin/voxtype \
          --prefix PATH : ${
          lib.makeBinPath (with pkgs; [
            wtype
            dotool
            wl-clipboard
            libnotify
            pciutils
            which
          ])
        }
        wrapProgram $out/bin/voxtype-configure-launcher \
          --prefix PATH : "$out/bin:${lib.makeBinPath [pkgs.libnotify]}"
        wrapProgram $out/bin/voxtype-osd-gtk4 \
          --prefix XDG_DATA_DIRS : "${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk4}/share/gsettings-schemas/${pkgs.gtk4.name}"
      '';

      meta = {
        description = "Push-to-talk voice-to-text for Wayland compositors";
        homepage = "https://voxtype.io";
        license = lib.licenses.mit;
        platforms = lib.platforms.linux;
        mainProgram = "voxtype";
      };
    };

    voxtypeModel = pkgs.fetchurl {
      url = "https://models.voxtype.io/gguf/qwen3-asr-1.7b-q8_0-0e0a596e3959c3f3f2ab7d443a5b6f0f4a4bba6f/Qwen3-ASR-1.7B-Q8_0.gguf";
      hash = "sha256-mg2BeS3+otXyeLimPes+puAhOc5CwjAfMuoZxPd1Jrc=";
    };

    voxtypeUnload = pkgs.writeShellScriptBin "voxtype-unload" ''
      exec ${pkgs.systemd}/bin/systemctl --user restart voxtype.service
    '';

    voxtypeExit = pkgs.writeShellScriptBin "voxtype-exit" ''
      exec ${pkgs.systemd}/bin/systemctl --user stop voxtype.service
    '';
  in {
    imports = [inputs.voxtype.homeManagerModules.default];

    config = lib.mkIf enabled {
      home = {
        file.".local/share/voxtype/models/Qwen3-ASR-1.7B-Q8_0.gguf".source = voxtypeModel;
        packages = [
          voxtypeUnload
          voxtypeExit
        ];
      };

      xdg = {
        configFile."hypr/modules/dictation.lua".text = ''
          hl.bind("CTRL + ALT + SPACE", hl.dsp.exec_cmd("voxtype record toggle"), { desc = "Voxtype Toggle Recording" })
        '';

        desktopEntries = {
          voxtype-unload = {
            name = "Voxtype: Unload Model";
            comment = "Restart Voxtype and unload the STT model";
            exec = "${voxtypeUnload}/bin/voxtype-unload";
            categories = ["AudioVideo" "Utility"];
          };
          voxtype-exit = {
            name = "Voxtype: Exit";
            comment = "Stop Voxtype and release the STT model";
            exec = "${voxtypeExit}/bin/voxtype-exit";
            categories = ["AudioVideo" "Utility"];
          };
        };
      };

      programs.voxtype = {
        enable = true;
        package = voxtypePackage;
        service.enable = true;
        settings = {
          engine = "gguf";
          hotkey.enabled = false;
          osd.enabled = true;
          gguf = {
            model = "Qwen3-ASR-1.7B-Q8_0.gguf";
            architecture = "qwen3_asr";
            language = "auto";
            gguf_backend = "cpu_accel";
            on_demand_loading = true;
            streaming = false;
          };
          output = {
            mode = "type";
            fallback_to_clipboard = true;
          };
        };
      };

      systemd.user.services.voxtype.Unit.X-Restart-Triggers = [
        "${config.xdg.configFile."voxtype/config.toml".source}"
      ];
    };
  };
}
