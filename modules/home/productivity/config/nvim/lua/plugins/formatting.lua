return {
	{
		"stevearc/conform.nvim",
		opts = {
			default_format_opts = {
				timeout_ms = 3000,
				async = false,
				quiet = false,
				lsp_format = "fallback",
			},
			formatters_by_ft = {
				c = { "clang_format" },
				cpp = { "clang_format" },
				nix = { "alejandra" },
				lua = { "stylua" },
				python = { "ruff_format" },
				sh = { "shfmt" },
				bash = { "shfmt" },
				javascript = { "biome" },
				typescript = { "biome" },
				javascriptreact = { "biome" },
				typescriptreact = { "biome" },
				json = { "biome" },
				jsonc = { "biome" },
				css = { "biome" },
				html = { "biome" },
			},
		},
	},
}
