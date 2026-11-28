return {
	{
		"LazyVim/LazyVim",
		opts = {
			colorscheme = "tokyonight",
		},
	},
	{
		"folke/tokyonight.nvim",
		lazy = true,
		opts = {
			transparent = false,
			styles = {
				sidebars = "dark",
				floats = "dark",
			},
		},
	},
}
