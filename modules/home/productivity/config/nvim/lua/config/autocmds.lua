-- Autocmds are automatically loaded on the VeryLazy event
-- Default autocmds that are always set: https://github.com/LazyVim/LazyVim/blob/main/lua/lazyvim/config/autocmds.lua

local kitty_listen = vim.env.KITTY_LISTEN_ON
local kitty_win = vim.env.KITTY_WINDOW_ID

if #vim.api.nvim_list_uis() > 0 and kitty_listen and kitty_win and vim.fn.executable("kitten") == 1 then
	local group = vim.api.nvim_create_augroup("flint_kitty_chrome", { clear = true })
	local opacity_locked = false

	local function kitty_cmd(args, wait, on_exit)
		local cmd = { "kitten", "@", "--to=" .. kitty_listen }
		vim.list_extend(cmd, args)
		local proc = vim.system(cmd, nil, on_exit)
		if wait then
			proc:wait(200)
		end
	end

	local function sync_bg()
		if not opacity_locked then
			return
		end
		local normal = vim.api.nvim_get_hl(0, { name = "Normal", link = false })
		if normal.bg then
			vim.api.nvim_ui_send(string.format("\27]11;#%06x\7", normal.bg))
		end
	end

	local function enter_nvim()
		kitty_cmd({ "set-spacing", "--match=id:" .. kitty_win, "padding=0" }, false)
		kitty_cmd({ "set-background-opacity", "--match=id:" .. kitty_win, "1" }, false, function(res)
			if res.code == 0 then
				opacity_locked = true
				vim.schedule(sync_bg)
			end
		end)
	end

	local function leave_nvim()
		if opacity_locked then
			vim.api.nvim_ui_send("\27]111\7")
			opacity_locked = false
			kitty_cmd({ "set-background-opacity", "--match=id:" .. kitty_win, "default" }, true)
		end
		kitty_cmd({ "set-spacing", "--match=id:" .. kitty_win, "padding=default" }, true)
	end

	enter_nvim()

	vim.api.nvim_create_autocmd("ColorScheme", {
		group = group,
		callback = sync_bg,
	})
	vim.api.nvim_create_autocmd("VimResume", {
		group = group,
		callback = enter_nvim,
	})
	vim.api.nvim_create_autocmd({ "VimLeavePre", "VimSuspend" }, {
		group = group,
		callback = leave_nvim,
	})
end
