{
  pkgs,
  lib,
  osConfig ? {},
  ...
}: let
  enabled = osConfig.var.features.coding or false;
  templatesDir = ../templates;

  stacks = [
    {
      id = "ts";
      aliases = ["typescript" "node" "nodejs" "js"];
      summary = "TypeScript, Node.js, pnpm, Yarn, Bun, Biome";
    }
    {
      id = "go";
      aliases = ["golang"];
      summary = "Go, gopls, Air, golangci-lint, Delve";
    }
    {
      id = "py";
      aliases = ["python" "uv"];
      summary = "Python 3, uv, Ruff, Pyright";
    }
    {
      id = "rust";
      aliases = ["rs" "cargo"];
      summary = "Rust, Cargo, rust-analyzer, Clippy, rustfmt";
    }
    {
      id = "c";
      aliases = ["cpp" "c++"];
      summary = "C/C++, GCC, Make, CMake, clang-tools, GDB, Valgrind";
    }
    {
      id = "flutter";
      aliases = ["dart"];
      summary = "Flutter, Dart, JDK 17, Android tools";
    }
    {
      id = "nix";
      aliases = ["flake"];
      summary = "Alejandra, nil, deadnix, statix, nix-prefetch-github";
    }
  ];

  padRight = width: str: let
    len = builtins.stringLength str;
    pad =
      if len < width
      then lib.concatStrings (builtins.genList (_: " ") (width - len))
      else "";
  in "${str}${pad}";

  helpStackLines =
    lib.concatMapStringsSep "\n" (
      s: "  ${padRight 28 (lib.concatStringsSep ", " ([s.id] ++ s.aliases))} ${s.summary}"
    )
    stacks;

  listStackLines =
    lib.concatMapStringsSep "\n" (
      s: "  ${padRight 8 s.id} (aliases: ${lib.concatStringsSep ", " s.aliases})\n           ${s.summary}"
    )
    stacks;

  fzfStackLines =
    lib.concatMapStringsSep "\n" (
      s: "${padRight 8 s.id} · ${s.summary}"
    )
    stacks;

  aliasCaseLines =
    lib.concatMapStringsSep "\n" (
      s: let
        patterns = lib.concatMapStringsSep "|" (a: ''"${a}"'') ([s.id] ++ s.aliases);
      in ''${patterns}) echo "${s.id}" ;;''
    )
    stacks;

  zshStackEntries =
    lib.concatMapStringsSep "\n" (
      s:
        lib.concatMapStringsSep "\n" (
          name: "    '${name}:${s.summary}'"
        ) ([s.id] ++ s.aliases)
    )
    stacks;

  mkenvScript = pkgs.writeShellApplication {
    name = "mkenv";
    runtimeInputs = with pkgs; [
      fzf
      direnv
      git
      coreutils
      gnugrep
      gawk
    ];
    text = ''
      TEMPLATES_DIR="${templatesDir}"
      USER_TEMPLATES_DIR="''${XDG_CONFIG_HOME:-$HOME/.config}/mkenv/templates"

      show_help() {
        cat <<'EOF'
      mkenv - Bootstrap direnv & standalone Nix Flake development environments

      USAGE:
        mkenv [OPTIONS] [STACK] [DIRECTORY]

      ARGUMENTS:
        STACK         Tech stack to initialize (e.g. ts, go, py, rust, c, flutter, nix).
                      If omitted, an interactive fzf selector will prompt you.
        DIRECTORY     Optional target directory. If specified, it will be created if
                      it does not exist. Defaults to current directory (.).

      OPTIONS:
        -l, --list    List all available stacks and aliases
        -f, --force   Overwrite existing flake.nix or .envrc if they already exist
        -h, --help    Show this help message

      AVAILABLE STACKS:
      ${helpStackLines}

      CUSTOM TEMPLATES:
        Drop a directory containing a flake.nix into:
        ~/.config/mkenv/templates/<stack_name>/
        User custom templates automatically override built-in templates.
      EOF
      }

      user_template_names() {
        if [ -d "$USER_TEMPLATES_DIR" ]; then
          for d in "$USER_TEMPLATES_DIR"/*; do
            if [ -d "$d" ]; then
              basename "$d"
            fi
          done
        fi
      }

      list_stacks() {
        cat <<'EOF'
      Available development stacks:
      ${listStackLines}
      EOF

        custom_list=$(user_template_names)
        if [ -n "$custom_list" ]; then
          echo ""
          echo "User custom templates ($USER_TEMPLATES_DIR):"
          while IFS= read -r name; do
            echo "  * $name"
          done <<< "$custom_list"
        fi
      }

      resolve_alias() {
        case "$1" in
      ${aliasCaseLines}
          *) echo "$1" ;;
        esac
      }

      # Parse command line flags
      FORCE=0
      STACK=""
      TARGET_DIR=""

      while [ $# -gt 0 ]; do
        case "$1" in
          -h|--help)
            show_help
            exit 0
            ;;
          -l|--list)
            list_stacks
            exit 0
            ;;
          -f|--force)
            FORCE=1
            shift
            ;;
          -*)
            echo "Error: Unknown option '$1'" >&2
            echo "Run 'mkenv --help' for usage." >&2
            exit 1
            ;;
          *)
            if [ -z "$STACK" ]; then
              STACK="$1"
            elif [ -z "$TARGET_DIR" ]; then
              TARGET_DIR="$1"
            else
              echo "Error: Unexpected extra argument '$1'" >&2
              exit 1
            fi
            shift
            ;;
        esac
      done

      # Interactive picker if no stack provided
      if [ -z "$STACK" ]; then
        if [ ! -t 0 ]; then
          show_help
          exit 1
        fi

        PICKER_LIST=$(cat <<'EOF'
      ${fzfStackLines}
      EOF
      )
        custom_list=$(user_template_names)
        if [ -n "$custom_list" ]; then
          while IFS= read -r name; do
            PICKER_LIST="$PICKER_LIST"$'\n'"$(printf '%-8s · User custom template' "$name")"
          done <<< "$custom_list"
        fi

        CHOICE=$(printf '%s\n' "$PICKER_LIST" | fzf --prompt="Select Tech Stack > " --height=45% --layout=reverse --border --inline-info || true)

        if [ -z "$CHOICE" ]; then
          echo "No stack selected. Aborting."
          exit 0
        fi

        STACK=$(echo "$CHOICE" | awk '{print $1}')
      fi

      CANONICAL_STACK=$(resolve_alias "$STACK")

      # Find template source
      SRC_DIR=""
      if [ -d "$USER_TEMPLATES_DIR/$CANONICAL_STACK" ]; then
        SRC_DIR="$USER_TEMPLATES_DIR/$CANONICAL_STACK"
      elif [ -d "$USER_TEMPLATES_DIR/$STACK" ]; then
        SRC_DIR="$USER_TEMPLATES_DIR/$STACK"
      elif [ -d "$TEMPLATES_DIR/$CANONICAL_STACK" ]; then
        SRC_DIR="$TEMPLATES_DIR/$CANONICAL_STACK"
      fi

      TEMPLATE_FILE=""
      if [ -n "$SRC_DIR" ]; then
        if [ -f "$SRC_DIR/flake.nix.template" ]; then
          TEMPLATE_FILE="$SRC_DIR/flake.nix.template"
        elif [ -f "$SRC_DIR/flake.nix" ]; then
          TEMPLATE_FILE="$SRC_DIR/flake.nix"
        fi
      fi

      if [ -z "$TEMPLATE_FILE" ]; then
        echo "Error: Tech stack '$STACK' not found." >&2
        echo "Run 'mkenv --list' to see available stacks." >&2
        exit 1
      fi

      # Switch to target directory if provided
      if [ -n "$TARGET_DIR" ]; then
        mkdir -p "$TARGET_DIR"
        cd "$TARGET_DIR"
      fi

      CURRENT_DIR=$(pwd)

      # Safety check for existing files
      if [ "$FORCE" -eq 0 ]; then
        if [ -f "flake.nix" ] || [ -f ".envrc" ]; then
          echo "Error: 'flake.nix' or '.envrc' already exists in $CURRENT_DIR." >&2
          echo "Use --force (-f) to overwrite existing configuration." >&2
          exit 1
        fi
      fi

      echo "🚀 Bootstrapping '$CANONICAL_STACK' environment in $CURRENT_DIR..."

      # Copy template to flake.nix
      cp -f "$TEMPLATE_FILE" ./flake.nix
      chmod 644 ./flake.nix

      # Create .envrc
      cat <<'EOF' > .envrc
      use flake
      EOF

      # Ensure generated state and build results stay untracked.
      append_gitignore() {
        local entry="$1"
        if ! grep -qxF "$entry" .gitignore; then
          if [ -s .gitignore ] && [ "$(tail -c1 .gitignore | wc -l)" -eq 0 ]; then
            printf '\n' >> .gitignore
          fi
          printf '%s\n' "$entry" >> .gitignore
        fi
      }

      if [ -f .gitignore ]; then
        append_gitignore ".direnv/"
        append_gitignore "result"
      else
        cat <<'EOF' > .gitignore
      .direnv/
      result
      EOF
      fi

      # If inside a git repository, add intent for flake.nix
      if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        git add -N flake.nix 2>/dev/null || true
        git add -N .gitignore 2>/dev/null || true
      fi

      # Allow direnv
      if command -v direnv >/dev/null 2>&1; then
        direnv allow .
      fi

      echo "✨ Successfully initialized '$CANONICAL_STACK' environment!"
      echo "   • flake.nix  (isolated Nix flake)"
      echo "   • .envrc     (use flake)"
      echo "   • .gitignore (ignores .direnv/ & result)"
      echo "   • direnv     (allowed)"
    '';
  };

  zshCompletion = pkgs.writeText "_mkenv" ''
    #compdef mkenv

    local -a stacks
    stacks=(
    ${zshStackEntries}
    )

    _arguments -s \
      '(-h --help)'{-h,--help}'[Show help message]' \
      '(-l --list)'{-l,--list}'[List available stacks and aliases]' \
      '(-f --force)'{-f,--force}'[Force overwrite existing flake.nix/.envrc]' \
      '1:stack:((stacks))' \
      '2:directory:_files -/'
  '';

  mkenvPkg = pkgs.symlinkJoin {
    name = "mkenv";
    paths = [mkenvScript];
    postBuild = ''
      mkdir -p $out/share/zsh/site-functions
      cp ${zshCompletion} $out/share/zsh/site-functions/_mkenv
    '';
  };
in {
  config = lib.mkIf enabled {
    home.packages = [mkenvPkg];
  };
}
