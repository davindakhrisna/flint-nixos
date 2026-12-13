-- Keymaps are automatically loaded on the VeryLazy event
-- Default keymaps that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/keymaps.lua

local map = vim.keymap.set

-- Quick save & quit
map("n", "<C-s>", "<cmd>write<CR>", { desc = "Save file" })
map("i", "<C-s>", "<cmd>write<CR><esc>", { desc = "Save file" })
map("n", "<C-q>", "<cmd>confirm quit<CR>", { desc = "Quit (confirm if unsaved)" })
