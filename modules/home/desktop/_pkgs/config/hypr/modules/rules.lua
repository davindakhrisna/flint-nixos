-- =============================================================================
-- Window Rules & Layer Rules
-- https://wiki.hypr.land/Configuring/Basics/Window-Rules/
-- https://wiki.hypr.land/Configuring/Basics/Workspace-Rules/
-- =============================================================================

---------------------------
---- WINDOW RULES ---------
---------------------------

-- Ignore maximize requests from all apps
hl.window_rule({
	name = "suppress-maximize-events",
	match = { class = ".*" },
	suppress_event = "maximize",
})

-- Fix dragging issues with XWayland
hl.window_rule({
	name = "fix-xwayland-drags",
	match = {
		class = "^$",
		title = "^$",
		xwayland = true,
		float = true,
		fullscreen = false,
		pin = false,
	},
	no_focus = true,
})

-- Clean popups & context menus (no borders, shadows, or background blur)
hl.window_rule({
	name = "clean-xwayland-popups",
	match = {
		class = "^$",
		title = "^$",
		xwayland = true,
		float = true,
	},
	no_shadow = true,
	no_blur = true,
})

hl.window_rule({
	name = "clean-browser-popups",
	match = {
		class = "^([Hh]elium|chromium|google-chrome)$",
		float = true,
	},
	no_shadow = true,
	no_blur = true,
})

-- Hyprland-run floating position
hl.window_rule({
	name = "move-hyprland-run",
	match = { class = "hyprland-run" },
	size = "768 768",
	float = true,
	center = true,
})

-- Floating centered terminal for TUIs (netpala, bluetui, etc.)
hl.window_rule({
	name = "floating-tui-term",
	match = { class = "floating-term" },
	float = true,
	center = true,
	size = "950 620",
})

hl.window_rule({
	name = "center-modal-dialogs",
	match = { modal = true },
	float = true,
	center = true,
})

hl.window_rule({
	name = "center-all-floating",
	match = {
		float = true,
		class = "negative:^([Hh]elium|chromium|google-chrome)$",
	},
	center = true,
})

hl.window_rule({
	name = "center-system-dialogs",
	match = {
		class = "^(xdg-desktop-portal-.*|org\\.freedesktop\\.impl\\.portal\\..*|.*polkit.*|pavucontrol)$",
	},
	float = true,
	center = true,
	no_shadow = true,
	no_blur = true,
})

hl.window_rule({
	name = "center-common-dialogs",
	match = {
		class = "negative:^([Hh]elium|chromium|google-chrome|firefox|kitty|vesktop)$",
		title = "^(Open.*|Save.*|Select.*|Choose.*|Preferences.*|Settings.*|Confirm.*|Properties.*|About.*|Export.*|Insert.*)",
	},
	float = true,
	center = true,
	no_shadow = true,
	no_blur = true,
})

hl.window_rule({
	name = "center-onlyoffice-dialogs",
	match = {
		class = "^(ONLYOFFICE|DesktopEditors)$",
		title = "negative:^(ONLYOFFICE)$",
	},
	float = true,
	center = true,
})

-- Floating centered window rules for screenshot annotation apps (satty, swappy)
hl.window_rule({
	name = "screenshot-annotator",
	match = { class = "^(com\\.gabm\\.satty|satty|swappy)$" },
	float = true,
	center = true,
})

---------------------------
---- LAYER RULES ----------
---------------------------

-- Waybar: preserve proper layer order
hl.layer_rule({
	name = "waybar-order",
	match = { namespace = "waybar" },
	order = 1,
})

-- Rofi: dim background when launched
hl.layer_rule({
	name = "rofi-dim",
	match = { namespace = "^rofi$" },
	dim_around = true,
})

-- Slurp: disable fade-out animation so selection overlay doesn't leak into grim captures
hl.layer_rule({
	name = "slurp-no-anim",
	match = { namespace = "^selection$" },
	no_anim = true,
})
