# Flint

A multi-host, dendritic NixOS configuration flake powered by **flake-parts**, **import-tree**, and **Home Manager**.

Module files in `modules/` and `hosts/` are discovered automatically via `import-tree`.

---

## Hosts

| Host | Role | Description |
| :--- | :--- | :--- |
| **`powerhouse`** | Workstation | Intel + NVIDIA, UWSM Hyprland, Dual-boot, Dev, Agents, Extras |
| **`homelab`** | Server | AMD + Disko Btrfs, Desktop + Tailscale Serve, Glance, NAS, Vaultwarden, Media |
| **`portable`** | Laptop | AMD Mobile, Desktop, Dev, Work Laptop |
| **`template`** | Scaffold | Minimal starting point for new machines |

---

## Structure

| Directory | Layer | Purpose |
| :--- | :--- | :--- |
| `modules/system/` | System | Options, overlays, boot (Limine), audio, virtualization, docker, hardware, desktop |
| `modules/home/desktop/` | Desktop | Hyprland (Lua config), UWSM, Waybar, Rofi, Dunst, AWWW |
| `modules/home/shell/` | Shell | Zsh, Starship, fzf, CLI tools |
| `modules/home/entertainment/` | Media & Gaming | Social apps (Vesktop, Spotify), MangoHud, Heroic, Gamescope |
| `modules/home/productivity/` | User Apps & Dev | GUI apps, coding toolchains, LazyVim, `mkenv`, imperative AI agents (`npx` skills/extensions) |
| `hosts/homelab/server/` | Homelab | Glance, Tailscale Serve, Vaultwarden, qBittorrent, Immich, NAS, CouchDB |
| `scripts/extra/` | Extras | Modular standalone tasks (`xinu`, `stealth`) toggled via `var.extra.*` |

---

## Declarative Options

Hosts configure capabilities in `hosts/<name>/default.nix`:

```nix
var = {
  flakePath = "/home/you/.config/flint";
  browserHomepage = "https://your-dashboard.example/";
  git = {
    name = "Your Name";
    email = "you@example.com";
  };
  cpu = "intel";
  gpu = "nvidia";
  features = {
    desktop = true;
    audio = true;
    bluetooth = true;
    tailscale = true;
    docker = true;
    libvirt = true;
    coding = true;
    tools = true;
    creative = true;
    agents = true;
    complementary = true;
  };
  extra = {
    xinu = false;     # QEMU/TFTP Xinu OS lab environment
    stealth = false;  # AI screen solver keybinds (SUPER+Z / X / C)
  };
};
```

---

## Workflow

```bash
# Rebuild and switch system
nh os switch

# Validate code, formatting, ShellCheck, Biome, Lua, and dry-build evaluations
./scripts/check.sh [host]

# Scaffold a project dev environment (via direnv + flakes)
mkenv <template> <project-name>   # c, flutter, go, nix, py, rust, ts
```

### Adding a Machine

1. `cp -r hosts/template hosts/<name>`
2. Edit `hosts/<name>/default.nix` (and `_hardware.nix` / `_disko.nix` as needed).
3. Validate: `./scripts/check.sh <name>`
