local M = {}
local Control = require("sodium.agency.control")

local MARK = "󰌗 "
local SHOW = 'require("sodium.agency").show_agent(_A)'
local LIST = "#{pane_id}\t#{@remote_host}\t#{@remote_control_path}\t#{window_activity}\t#{pane_title}"
local SHOW_FAILED = "Switched, but could not show the session"

local function quote(value) return "'" .. (value:gsub("'", "'\\''")) .. "'" end
local function path(value) return type(value) == "string" and #value <= 1024 and value:match("^/[^%c]*$") ~= nil end
local function pane(value) return type(value) == "string" and value:match("^%%[0-9]+$") ~= nil end
local function host(value) return type(value) == "string" and #value <= 253 and value:match("^%w[%w%.%-]*$") ~= nil end

function M.expression(agent_id) return "luaeval('" .. SHOW .. "', '" .. agent_id .. "')" end

function M.remote_tmux(socket, target)
    return '"$HOME"/bin/tmux -S ' .. quote(socket) .. " select-window -t " .. quote(target) .. " \\; select-pane -t " .. quote(target)
end

function M.remote_nvim(server, agent_id)
    return '"$HOME"/bin/nvim --server ' .. quote(server) .. " --remote-expr " .. quote(M.expression(agent_id))
end

function M.ssh(control, hostname, remote)
    return { "ssh", "-n", "-S", control, "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes", hostname, remote }
end

function M.laptop_pane(stdout, hostname)
    local best, latest
    for line in (stdout or ""):gmatch("[^\n]+") do
        local id, remote, control, activity, title = line:match("^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t(.*)$")
        local value = tonumber(activity)
        if id and pane(id) and remote == hostname and control ~= "" and not control:find("%", 1, true) and not control:find("%c")
            and title:find(MARK, 1, true) and value and (latest == nil or value > latest) then
            best, latest = { pane = id, control = control }, value
        end
    end
    return best
end

function M.run(argv, callback)
    local ok = pcall(vim.system, argv, { text = true, timeout = 5000 }, function(result)
        vim.schedule(function() callback(result.code, result.stdout or "") end)
    end)
    if not ok then vim.schedule(function() callback(-1, "") end) end
end

local function valid(row)
    local view = type(row) == "table" and row.view
    local tmux = type(view) == "table" and view.tmux
    if type(tmux) ~= "table" or not Control.valid_id(row.agentId) or not pane(tmux.pane) then return false end
    if row.hostname == nil then return view.nvim == vim.v.servername or path(view.nvim) end
    return host(row.hostname) and path(tmux.socket) and path(view.nvim)
end

function M.new(deps)
    local run, notify, show_here = deps.run or M.run, deps.notify, deps.show_here
    local function chain(steps, done)
        local index = 0
        local function step()
            index = index + 1
            local current = steps[index]
            if not current then done(); return end
            run(current.argv, function(code)
                if code ~= 0 then notify("Could not switch: " .. current.name); return end
                step()
            end)
        end
        step()
    end
    local function show(argv)
        run(argv, function(code, stdout)
            if code ~= 0 or vim.trim(stdout or "") ~= "true" then notify(SHOW_FAILED) end
        end)
    end
    local function laptop(target)
        return { { name = "tmux switch-client", argv = { "tmux", "switch-client", "-t", target } },
            { name = "tmux select-window", argv = { "tmux", "select-window", "-t", target } },
            { name = "tmux select-pane", argv = { "tmux", "select-pane", "-t", target } } }
    end
    local function switch_local(row)
        local view = row.view
        chain(laptop(view.tmux.pane), function()
            if view.nvim == vim.v.servername then
                if show_here(row.agentId) ~= true then notify(SHOW_FAILED) end
                return
            end
            show({ "nvim", "--server", view.nvim, "--remote-expr", M.expression(row.agentId) })
        end)
    end
    local function switch_devbox(row)
        local view = row.view
        run({ "tmux", "list-panes", "-a", "-F", LIST }, function(code, stdout)
            if code ~= 0 then notify("Could not switch: tmux list-panes"); return end
            local found = M.laptop_pane(stdout, row.hostname)
            if not found then notify("No open window for " .. tostring(row.label)); return end
            local steps = laptop(found.pane)
            steps[#steps + 1] = { name = "devbox tmux", argv = M.ssh(found.control, row.hostname, M.remote_tmux(view.tmux.socket, view.tmux.pane)) }
            chain(steps, function() show(M.ssh(found.control, row.hostname, M.remote_nvim(view.nvim, row.agentId))) end)
        end)
    end
    local function switch(row)
        if type(row) == "table" and row.here then return end
        if not valid(row) then notify("Could not switch: invalid session location"); return end
        if row.hostname == nil then switch_local(row) else switch_devbox(row) end
    end
    return { switch = switch }
end

return M