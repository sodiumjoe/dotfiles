local M = {}

local function owned(name)
    return name == "sodium.agency" or name:match("^sodium%.agency%.") ~= nil
end

local function repository()
    local agy = vim.fn.exepath("agy")
    if agy == "" then return nil end
    return vim.fs.dirname(vim.fs.dirname(vim.fs.dirname(vim.fn.resolve(agy))))
end

local function manifest_digest(path)
    local ok, value = pcall(function() return vim.json.decode(table.concat(vim.fn.readfile(path), "\n")) end)
    return ok and type(value) == "table" and type(value.distDigest) == "string" and value.distDigest or nil
end

local function tail(text)
    local lines = vim.split(vim.trim(text or ""), "\n")
    return table.concat(vim.list_slice(lines, math.max(1, #lines - 20)), "\n")
end

local function install(deps)
    require("sodium.agency.client")
    return require("sodium.agency").setup(deps)
end

function M.reload_modules(deps)
    local previous = {}
    for name, value in pairs(package.loaded) do
        if owned(name) then previous[name] = value end
    end
    for name in pairs(previous) do package.loaded[name] = nil end
    local ok, err = xpcall(function() install(deps) end, debug.traceback)
    if ok then return true end
    for name in pairs(package.loaded) do
        if owned(name) then package.loaded[name] = nil end
    end
    for name, value in pairs(previous) do package.loaded[name] = value end
    local restored, rollback_err = xpcall(function()
        local api = install(deps)
        require("sodium.agency").commands(api)
    end, debug.traceback)
    return false, err, not restored and rollback_err or nil
end

local function unlinked(root, config)
    local base, missing = root .. "/home/.config/nvim", {}
    if not vim.uv.fs_stat(base) then return missing end
    for name, kind in vim.fs.dir(base, { depth = 12 }) do
        if kind == "file" and name:match("%.lua$") and not vim.uv.fs_stat(config .. "/" .. name) then missing[#missing + 1] = name end
    end
    table.sort(missing)
    return missing
end

function M.run(opts)
    opts = opts or {}
    local old = require("sodium.agency").setup()
    local notify = old.notify
    if vim.g.agency_reload_running then notify("A reload is already running"); return end
    local busy = old.busy and old.busy(opts.force)
    if busy == "stop" then notify("An Agency stop is still running; try :AgencyReload again once it finishes"); return end
    if busy then notify("A session start is still waiting for the Handler and stays hidden until it answers; try :AgencyReload again shortly, or run :AgencyReload! to reload anyway"); return end
    local deps = old.deps or {}
    local client = deps.client or require("sodium.agency.control")
    local root = deps.repository or repository()
    if not root then notify("Cannot locate the Agency checkout from agy"); return end
    vim.g.agency_reload_running = true
    local parts, failed, retry = {}, {}, nil
    local progress = { id = "agency_reload", title = "Agency reload" }
    local function stage(text) notify(text .. "…", vim.log.levels.INFO, vim.tbl_extend("force", progress, { timeout = false })) end
    local function finish(message)
        vim.g.agency_reload_running = nil
        if message then parts[#parts + 1] = message end
        if retry then parts[#parts + 1] = retry end
        if #failed > 0 then parts[#parts + 1] = #failed .. " agent" .. (#failed == 1 and "" or "s") .. " not restored (" .. table.concat(failed, ", ") .. ")" end
        notify("Agency reload: " .. table.concat(parts, " · "), vim.log.levels.INFO, progress)
    end
    local function collect(result)
        for _, agent in ipairs(result and result.agents or {}) do
            if agent.outcome == "failed" then
                local failure = type(agent.failure) == "table" and (agent.failure.message or agent.failure.code) or "unknown"
                failed[#failed + 1] = agent.agentId:sub(1, 8) .. ": " .. failure
            end
        end
    end
    local function command(argv, options) return vim.async.await(3, client.command, argv, options) end
    local function expected_digest() return manifest_digest(root .. "/agency/dist/build-manifest.json") end
    local function build()
        local node = deps.node
        local version = "the version in .node-version"
        if not node then
            local ok, lines = pcall(vim.fn.readfile, root .. "/.node-version", "", 1)
            version = ok and vim.trim(lines[1] or "") or ""
            if version == "" then return "build failed: cannot read " .. root .. "/.node-version" end
            node = (vim.env.NODENV_ROOT or (vim.env.HOME .. "/.nodenv")) .. "/versions/" .. version .. "/bin"
        end
        local npm = node .. "/npm"
        if vim.fn.executable(npm) ~= 1 then return "build failed: " .. npm .. " is not executable; install Node " .. version .. " with nodenv" end
        stage("Building Agency")
        local system = deps.system or vim.system
        local result = vim.async.await(function(done)
            return system({ npm, "--prefix", root .. "/agency", "run", "build" }, { text = true, timeout = 600000, env = { PATH = node .. ":" .. (vim.env.PATH or "") } }, vim.schedule_wrap(done))
        end)
        if result.code ~= 0 then return "build failed:\n" .. tail((result.stdout or "") .. "\n" .. (result.stderr or "")) end
        parts[#parts + 1] = "built"
    end
    local function restart()
        stage("Restarting the Agency Handler; it waits up to 5 minutes for running turns")
        local err, envelope = command({ "restart", "--timeout", "300" }, { timeout_ms = 1800000 })
        if err and (err.code == "BUSY" or err.code == "INVALID_PROTOCOL") then return "busy", err end
        if not err then
            parts[#parts + 1] = "Handler restarted"
            collect(envelope.result)
            return "restarted"
        end
        parts[#parts + 1] = "Handler restart failed: " .. (err.message or err.code)
        retry = "run :AgencyReload again to finish the restart"
        local status_err, status = command({ "status" }, {})
        local running = not status_err and status and status.result and status.result.distDigest
        if status_err or type(running) == "string" and running == expected_digest() then return "restarted" end
        parts[#parts + 1] = "Lua was not reloaded because the old Handler is still running"
        return "old"
    end
    local function reload()
        local config = deps.config or vim.fn.stdpath("config")
        local missing = unlinked(root, config)
        if #missing > 0 then
            local shown = table.concat(vim.list_slice(missing, 1, 5), ", ") .. (#missing > 5 and ", …" or "")
            parts[#parts + 1] = #missing == 1 and ("1 config file is not linked into " .. config .. ": " .. shown .. "; run bootstrap.sh to link it")
                or (#missing .. " config files are not linked into " .. config .. ": " .. shown .. "; run bootstrap.sh to link them")
        end
        local ok, err, rollback_err = M.reload_modules(deps)
        if not ok and rollback_err then
            return "Lua reload failed: " .. tostring(err) .. "; restoring the previous Lua also failed: " .. tostring(rollback_err) .. "; restart Neovim"
        end
        if not ok then return "Lua reload failed and was rolled back: " .. tostring(err) end
        parts[#parts + 1] = "reloaded Lua"
    end
    local function rebind()
        local api = require("sodium.agency").setup()
        stage("Rebinding sessions")
        local page_err, page = vim.async.await(2, api.page, {})
        if page_err then return "could not list agents: " .. (page_err.message or page_err.code) end
        local Rebind = require("sodium.agency.rebind")
        local summary = vim.async.await(3, Rebind.run, page.agents, { reconnect = deps.reconnect })
        if summary.timed_out then return "the editor did not reconnect to the Handler; reopen sessions with <leader>af" end
        return Rebind.describe(summary)
    end
    local function steps()
        local failure = build()
        if failure then return failure end
        local err, envelope = command({ "status" }, {})
        if err then return "status failed: " .. (err.message or err.code) end
        local running, handler = envelope.result.distDigest, "unchanged"
        if opts.force or type(running) ~= "string" or running ~= expected_digest() then
            local busy
            handler, busy = restart()
            if handler == "busy" then
                vim.g.agency_reload_running = nil
                notify("Agency reload: " .. (busy.message or "agents are busy") .. "; nothing was reloaded", vim.log.levels.INFO, progress)
                return false
            end
        else
            parts[#parts + 1] = "Handler unchanged"
        end
        if handler ~= "old" then
            failure = reload()
            if failure then return failure end
        end
        return rebind()
    end
    vim.async.run(function()
        local ok, message = xpcall(steps, debug.traceback)
        if not ok then message = "internal error: " .. tostring(message) end
        if message ~= false then finish(message) end
    end)
end

return M