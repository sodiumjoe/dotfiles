local M = {}
local Control = require("sodium.agency.control")
local List = require("sodium.agency.session_list")

local DIM = "AgencySwitcherDim"
local busy = { working = true, starting = true, stopping = true }

local function present(value) return value ~= nil and value ~= vim.NIL end

local function parse_time(value)
    if type(value) ~= "string" then return nil end
    local y, mo, d, h, mi, sec, frac = value:match("^(%d%d%d%d)-(%d%d)-(%d%d)T(%d%d):(%d%d):(%d%d)(%.?%d*)Z$")
    if not y then return nil end
    y, mo, d = tonumber(y), tonumber(mo), tonumber(d)
    if mo <= 2 then y = y - 1 end
    local era = math.floor(y / 400)
    local yoe = y - era * 400
    local doy = math.floor((153 * (mo + (mo > 2 and -3 or 9)) + 2) / 5) + d - 1
    local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
    local days = era * 146097 + doe - 719468
    local seconds = days * 86400 + tonumber(h) * 3600 + tonumber(mi) * 60 + tonumber(sec)
    return seconds * 1000 + (frac ~= "" and math.floor((tonumber("0" .. frac) or 0) * 1000) or 0)
end

local function focus_time(live)
    if not live then return nil end
    for _, view in ipairs(type(live.views) == "table" and live.views or {}) do
        if type(view) == "table" and view.focused == true then return os.time() * 1000 end
    end
    return parse_time(live.lastFocusedAt)
end

local function switchable(view)
    return type(view) == "table" and view.jumpable == true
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
        focus_time = focus_time(live), created = parse_time(raw.createdAt),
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
        if (a.focus_time ~= nil) ~= (b.focus_time ~= nil) then return a.focus_time ~= nil end
        if a.focus_time and a.focus_time ~= b.focus_time then return a.focus_time > b.focus_time end
        if not a.focus_time and (a.created or -math.huge) ~= (b.created or -math.huge) then return (a.created or -math.huge) > (b.created or -math.huge) end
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
    result.text = "[" .. entry.label .. "]  " .. entry.state .. "  " .. entry.title .. (result.preview[1] ~= entry.title and "  " .. result.preview[1] or "") .. (result.project and "  " .. result.project or "")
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
    if entry.project then chunks[#chunks + 1] = { " · " .. entry.project, dim or "SnacksPickerComment" } end
    if row.here then chunks[#chunks + 1] = { "  (here)", dim or "SnacksPickerComment" } end
    return chunks
end

local function current_here()
    local manager = require("agentic.session_registry").visible_here()
    return { servername = vim.v.servername, agentId = manager and Control.agent_id(manager.session_id) or nil }
end

local FAILED = "Update Agency (agy switch failed)"

function M.switch(entry, deps)
    deps = deps or {}
    local notify = deps.notify
    if entry.here then return end
    local ok, started = pcall(deps.system or vim.system, { "agy", "switch", entry.agentId, "--json" }, { text = true }, function(result)
        vim.schedule(function()
            local decoded
            if type(result.stdout) == "string" and result.stdout ~= "" then
                local parsed, value = pcall(vim.json.decode, result.stdout)
                if parsed and type(value) == "table" and value.protocol == "agency-request/1" then decoded = value end
            end
            if decoded and decoded.ok == true and type(decoded.result) == "table" then
                if decoded.result.outcome == "switched_not_shown" then notify("Switched, but could not show the session") end
            elseif decoded and decoded.ok == false and type(decoded.error) == "table" and type(decoded.error.message) == "string" then
                notify(decoded.error.message)
            else
                local line = type(result.stderr) == "string" and result.stderr:match("^[^\n]+")
                notify(line and FAILED .. "\n" .. line or FAILED)
            end
        end)
    end)
    if not ok then notify(FAILED) end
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
            vim.schedule(function() M.switch(entry, { system = deps.system, notify = notify }) end)
        end,
        on_close = function() closed = true end,
    })
    List.loading(picker, base, true)
    controller.sessions(function(err, result) render(err, result) end)
    return picker
end

return M