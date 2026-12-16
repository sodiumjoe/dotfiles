local M = {}
local Control = require("sodium.agency.control")
local List = require("sodium.agency.session_list")

local DIM = "AgencySwitcherDim"
local ranks = { ["needs approval"] = 1, ["waiting for input"] = 2, working = 3 }
local busy = { working = true, starting = true, stopping = true }

local function present(value) return value ~= nil and value ~= vim.NIL end

local function switchable(view)
    if type(view) ~= "table" or type(view.tmux) ~= "table" then return false end
    local socket, pane = view.tmux.socket, view.tmux.pane
    return type(socket) == "string" and vim.fs.basename(socket) == "default" and type(pane) == "string" and pane:match("^%%[0-9]+$") ~= nil
end

local function pick(views)
    if type(views) ~= "table" then return end
    for _, focused in ipairs({ true, false }) do
        for _, view in ipairs(views) do
            if switchable(view) and (view.focused == true) == focused then return view end
        end
    end
end

local function state(live)
    if not live then return "waiting for input" end
    if type(live.pendingApprovals) == "number" and live.pendingApprovals > 0 then return "needs approval" end
    return busy[live.activity] and "working" or "waiting for input"
end

local function label(host)
    if type(host.name) == "string" and host.name ~= "" then return host.name end
    return type(host.hostname) == "string" and (host.hostname:match("^[^.]+") or host.hostname) or "unknown"
end

local function row(raw, host, here)
    local live = type(raw.live) == "table" and raw.live or nil
    local view = live and pick(live.views)
    local current = state(live)
    return { hostId = host and host.hostId or nil, label = host and label(host) or "local", hostname = host and host.hostname or nil,
        agentId = raw.agentId, title = List.item(Control.view(raw), {}).title, state = current,
        approvals = live and type(live.pendingApprovals) == "number" and live.pendingApprovals or 0,
        view = view and vim.deepcopy(view) or nil, selectable = view ~= nil,
        here = view ~= nil and here ~= nil and view.nvim == here.servername and raw.agentId == here.agentId, agent = vim.deepcopy(raw) }
end

function M.rows(local_rows, hosts, here)
    local rows, notes = {}, {}
    for _, raw in ipairs(local_rows or {}) do rows[#rows + 1] = row(raw, nil, here) end
    for _, host in ipairs(hosts or {}) do
        if host.state ~= "online" then notes[#notes + 1] = label(host) .. ": unavailable"
        else
            for _, raw in ipairs(type(host.agents) == "table" and host.agents or {}) do rows[#rows + 1] = row(raw, host, here) end
        end
    end
    table.sort(rows, function(a, b)
        if a.selectable ~= b.selectable then return a.selectable end
        if ranks[a.state] ~= ranks[b.state] then return ranks[a.state] < ranks[b.state] end
        if a.title ~= b.title then return a.title < b.title end
        if a.label ~= b.label then return a.label < b.label end
        return a.agentId < b.agentId
    end)
    return rows, notes
end

local function location(row)
    local view = row.view
    if not view then return "Not open in a tmux pane that can be switched to" end
    local tmux = view.tmux
    local place = present(tmux.session) and present(tmux.window) and " (" .. tostring(tmux.session) .. ":" .. tostring(tmux.window) .. ")" or ""
    return (row.hostname and row.label or "laptop") .. " pane " .. tmux.pane .. place
end

local function item(entry)
    local result = List.item(Control.view(entry.agent), { label = entry.label, status = entry.state, id = (entry.hostId or "local") .. ":" .. entry.agentId })
    result.excerpt.hostId = entry.hostId
    result.preview[#result.preview + 1] = string.format("%-14s%s", "Location:", location(entry))
    if entry.hostname then result.preview[#result.preview + 1] = string.format("%-14s%s", "Host:", entry.hostname) end
    if entry.here then result.preview[#result.preview + 1] = string.format("%-14s%s", "Here:", "this Neovim, current tab") end
    result.row, result.view = entry, nil
    result.text = "[" .. entry.label .. "]  " .. entry.state .. "  " .. entry.title
    result.group = entry.selectable and 0 or 1
    return result
end

local function note(text) return { text = text, note = true, group = 2, preview = { text } } end

local function format(entry, picker)
    if entry.note then return { { entry.text, "DiagnosticWarn" } } end
    local row = entry.row
    local dim = not row.selectable and DIM or nil
    local width = picker and picker._agency_switcher_width or 7
    local status = ({ ["needs approval"] = "DiagnosticWarn", working = "DiagnosticInfo" })[row.state]
    local chunks = { { List.column("[" .. row.label .. "]", width), dim or "Identifier" }, { "  ", dim }, { List.column(row.state, 17), dim or status },
        { "  ", dim }, { row.title, dim } }
    if row.here then chunks[#chunks + 1] = { "  (here)", dim or "SnacksPickerComment" } end
    return chunks
end

local function current_here()
    local manager = require("agentic.session_registry").visible_here()
    return { servername = vim.v.servername, agentId = manager and Control.agent_id(manager.session_id) or nil }
end

function M.open(controller, deps)
    deps = deps or {}
    local notify = deps.notify or controller.notify
    if vim.uv.os_uname().sysname ~= "Darwin" then notify("The session switcher works from the laptop"); return end
    vim.api.nvim_set_hl(0, DIM, { link = "Comment", default = true })
    local base, here = "Agency sessions", deps.here or current_here()
    local picker, closed, chosen
    local function render(err, result)
        if closed or not picker then return end
        List.loading(picker, base, false)
        local items = {}
        local rows, notes = {}, {}
        if err then notes = { "local: " .. tostring(err.message or err.code) }
        else rows, notes = M.rows(result.local_rows, result.hosts, here) end
        if not err and result.remotes_error then notes[#notes + 1] = "remotes: " .. tostring(result.remotes_error.message or result.remotes_error.code) end
        picker._agency_switcher_width = 7
        for _, entry in ipairs(rows) do
            items[#items + 1] = item(entry)
            picker._agency_switcher_width = math.max(picker._agency_switcher_width, vim.fn.strdisplaywidth(entry.label) + 2)
        end
        for _, text in ipairs(notes) do items[#items + 1] = note(text) end
        picker.opts.items = items
        picker:find({ refresh = true })
    end
    picker = Snacks.picker({
        title = base, items = {}, show_empty = true, format = format, preview = List.preview(controller.excerpt),
        sort = { fields = { "group", "score:desc", "idx" } },
        confirm = function(p, selected)
            if chosen or not selected or not selected.row or not selected.row.selectable then return end
            chosen = true
            local entry = vim.deepcopy(selected.row)
            p:close()
            vim.schedule(function() deps.switch(entry) end)
        end,
        on_close = function() closed = true end,
    })
    List.loading(picker, base, true)
    controller.sessions(function(err, result) render(err, result) end)
    return picker
end

return M