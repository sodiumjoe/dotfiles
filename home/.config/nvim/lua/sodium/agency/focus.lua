local M = {}
local sent = setmetatable({}, { __mode = "k" })
local state = _G.AgencyFocusState or { terminal = false, attached = false }
_G.AgencyFocusState = state

local function stop(handle)
    if handle and not handle:is_closing() then
        handle:stop()
        handle:close()
    end
end

local function capable(client)
    local meta = type(client) == "table" and type(client.agent_capabilities) == "table" and client.agent_capabilities._meta
    return type(meta) == "table" and type(meta.agency) == "table" and meta.agency.focus == true
end

local function focused()
    if not state.terminal or vim.env.TMUX and not state.attached then return nil end
    local manager = require("sodium.agency.screen").manager()
    if manager and manager.widget:get_visible_tab_id() == vim.api.nvim_get_current_tabpage() then return manager end
end

function M.report()
    local Rebind, subsets = require("sodium.agency.rebind"), {}
    for _, manager in pairs(require("agentic.session_registry").sessions) do
        if Rebind.agency(manager) and capable(manager.agent) and manager.agent.state == "ready" then
            subsets[manager.agent] = subsets[manager.agent] or {}
        end
    end
    local manager = focused()
    local ids = manager and type(manager.session_id) == "string" and subsets[manager.agent]
    if ids then ids[1] = manager.session_id end
    for client, subset in pairs(subsets) do
        if not vim.deep_equal(sent[client], subset) then
            sent[client] = subset
            local ok, err = pcall(client._send_notification, client, "agency/focus", { sessionIds = subset })
            if not ok then
                sent[client] = nil
                require("agentic.utils.logger").debug("Agency focus report failed: " .. tostring(err))
            end
        end
    end
end

function M.reset(client)
    sent[client] = nil
    vim.schedule(function() require("sodium.agency.focus").report() end)
end

local function check()
    if not vim.env.TMUX then return M.report() end
    local command = { "tmux", "display", "-p" }
    if vim.env.TMUX_PANE then vim.list_extend(command, { "-t", vim.env.TMUX_PANE }) end
    command[#command + 1] = "#{session_attached}"
    local function settle(count)
        state.attached = (count or 0) ~= 0
        M.report()
    end
    local ok = pcall(vim.system, command, { text = true, timeout = 1000 }, function(result)
        local count = result.code == 0 and tonumber(vim.trim(result.stdout or "")) or nil
        vim.schedule(function() settle(count) end)
    end)
    if not ok then settle(nil) end
end

local function soon()
    vim.schedule(M.report)
end

function M.setup()
    stop(_G.AgencyFocusTimer)
    local group = vim.api.nvim_create_augroup("AgencyFocus", { clear = true })
    vim.api.nvim_create_autocmd("FocusGained", { group = group, callback = function()
        stop(state.lost)
        state.lost = nil
        state.terminal = true
        check()
    end })
    vim.api.nvim_create_autocmd("FocusLost", { group = group, callback = function()
        stop(state.lost)
        local timer = assert(vim.uv.new_timer())
        state.lost = timer
        timer:start(300, 0, vim.schedule_wrap(function()
            stop(timer)
            if state.lost ~= timer then return end
            state.lost = nil
            state.terminal = false
            require("sodium.agency.focus").report()
        end))
    end })
    vim.api.nvim_create_autocmd({ "TabEnter", "WinNew", "WinClosed", "BufWinEnter" }, { group = group, callback = soon })
    local timer = assert(vim.uv.new_timer())
    timer:start(3000, 3000, vim.schedule_wrap(function()
        if state.terminal then check() end
    end))
    _G.AgencyFocusTimer = timer
end

function M.teardown()
    stop(_G.AgencyFocusTimer)
    _G.AgencyFocusTimer = nil
    stop(state.lost)
    state.lost, state.terminal, state.attached = nil, false, false
    pcall(vim.api.nvim_del_augroup_by_name, "AgencyFocus")
end

return M