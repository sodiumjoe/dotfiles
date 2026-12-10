return {
    {
        -- standalone sodium colorscheme — no external plugin needed
        -- using a dummy dir entry so lazy.nvim has something to load
        dir = vim.fn.stdpath("config"),
        name = "sodium-colorscheme",
        priority = 1000,
        config = function()
            local utils = require("sodium.utils")
            local colorscheme = require("sodium.config.colorscheme")

            colorscheme.apply()

            local no_number = { "dirvish", "directory", "help" }
            local line_nr_autocmd = utils.augroup("LineNr", { clear = true })
            line_nr_autocmd("FileType", {
                pattern = no_number,
                callback = function()
                    vim.wo[0][0].number = false
                end,
            })
            line_nr_autocmd({ "BufNewFile", "BufRead", "BufEnter" }, {
                pattern = "*",
                callback = function()
                    local bo_ft = vim.bo.filetype
                    if bo_ft and bo_ft:match("^Agentic") then
                        return
                    end
                    if vim.tbl_contains(no_number, bo_ft) then
                        vim.wo[0][0].number = false
                        return
                    end
                    local ft = vim.filetype.match({ buf = 0 })
                    if ft == nil then
                        vim.wo[0][0].number = false
                    else
                        vim.wo[0][0].number = true
                    end
                end,
            })

            local cursorline_autocomd = utils.augroup("CurrentBufferCursorline", { clear = true })
            cursorline_autocomd({ "VimEnter", "WinEnter", "BufWinEnter" }, {
                pattern = "*",
                callback = function()
                    vim.wo[0][0].cursorline = true
                end,
            })
            cursorline_autocomd({ "WinLeave" }, {
                pattern = "*",
                callback = function()
                    vim.wo[0][0].cursorline = false
                end,
            })
        end,
    },
}
