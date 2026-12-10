local utils = require("sodium.utils")

utils.map({
    { "n", "j", "gj" },
    { "n", "k", "gk" },
    { "n", [[<leader>cr]], [[:let @+ = expand("%:.")<cr>]] },
    { "n", [[<leader>cf]], [[:let @+ = expand("%:p")<cr>]] },
})

vim.keymap.set("n", "-", "<Plug>(nvim-dir-up)")

require("sodium.review_ui").setup()
require("sodium.annotations").setup()
