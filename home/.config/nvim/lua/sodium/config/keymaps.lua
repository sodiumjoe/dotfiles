local utils = require("sodium.utils")

utils.map({
    { "n", "j", "gj" },
    { "n", "k", "gk" },
    { "n", [[<leader>cr]], [[:let @+ = expand("%:.")<cr>]] },
    { "n", [[<leader>cf]], [[:let @+ = expand("%:p")<cr>]] },
})

if vim.fn.has("nvim-0.13") == 1 then
    vim.keymap.set("n", "-", "<Plug>(nvim-dir-up)")
end

require("sodium.review_ui").setup()
require("sodium.annotations").setup()
