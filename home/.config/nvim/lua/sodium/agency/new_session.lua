local M = {}
local Control = require("sodium.agency.control")
local agentic_utils = require("sodium.agentic_utils")

local function notify(message, level)
    vim.notify("Agency: " .. message, level or vim.log.levels.WARN)
end

local function request(...)
    return require("sodium.agency.roster").request(...)
end

M.defaults = {
    list_projects = function(callback)
        agentic_utils.list_projects(callback)
    end,
    create_project = function(callback, on_cancel)
        agentic_utils.create_project(callback, on_cancel)
    end,
    input = function(opts, callback)
        vim.ui.input(opts, callback)
    end,
    open = function(file)
        require("sodium.agency.screen").focus_document()
        vim.cmd.edit(file)
    end,
    new = function(callback, opts)
        require("sodium.agency").new(callback, opts)
    end,
    pick = function(opts, done)
        local confirmed = false
        for i, item in ipairs(opts.items) do
            item.sort_idx = i
        end
        Snacks.picker({
            title = opts.title,
            items = opts.items,
            sort = agentic_utils.sort_by_score,
            preview = agentic_utils.file_preview,
            format = agentic_utils.project_format,
            confirm = function(picker, item)
                if not item or confirmed then
                    return
                end
                confirmed = true
                picker:close()
                vim.schedule(function()
                    done(item)
                end)
            end,
            on_close = function()
                if not confirmed then
                    vim.schedule(function()
                        done(nil)
                    end)
                end
            end,
        })
    end,
    names = function(callback)
        local taken, pending = {}, 2
        local function add(rows)
            for _, row in ipairs(rows) do
                if type(row.name) == "string" then
                    taken[#taken + 1] = row.name
                end
            end
        end
        local function settle()
            pending = pending - 1
            if pending == 0 then
                callback(taken)
            end
        end
        request("agency/roster", vim.empty_dict(), function(err, envelope)
            if not err then
                add(envelope.result.agents)
            end
            settle()
        end, { timeout_ms = 10000 })
        request("agency/remotes", vim.empty_dict(), function(err, envelope)
            if not err then
                for _, host in ipairs(envelope.result.hosts) do
                    add(host.agents)
                end
            end
            settle()
        end, { timeout_ms = 10000 })
    end,
    name = function(agent_id, name, callback)
        request("agency/name", { agentId = agent_id, name = name }, function(err)
            callback(err)
        end, { timeout_ms = 15000 })
    end,
}

local function resolve(deps)
    return vim.tbl_extend("force", M.defaults, deps or {})
end

local function valid_slug(slug)
    return type(slug) == "string" and #slug <= 64 and slug:match("^[a-z0-9][a-z0-9-]*$") ~= nil
end

local function valid_name(name)
    return #name <= 32 and name:match("^[a-z][a-z0-9_-]*$") ~= nil
end

local function create(deps, done, cancelled)
    deps.create_project(function(slug, _, file)
        deps.open(file)
        if valid_slug(slug) then
            done(slug, false)
            return
        end
        notify("Project slug " .. tostring(slug) .. " can't be used as a session label")
        done(nil, false)
    end, cancelled or function()
        done(nil, false)
    end)
end

function M.pick_project(done, deps)
    deps = resolve(deps)
    local function show(projects)
        table.sort(projects, function(a, b)
            return a.text:lower() < b.text:lower()
        end)
        local items = { { text = "No project", choice = "none" }, { text = "New project…", choice = "new" } }
        vim.list_extend(items, projects)
        deps.pick({ title = "Project for new session", items = items }, function(item)
            if not item then
                done(nil, false)
            elseif item.choice == "none" then
                done(nil, true)
            elseif item.choice == "new" then
                create(deps, done)
            elseif valid_slug(item.slug) then
                done(item.slug, false)
            else
                notify("Project slug " .. tostring(item.slug) .. " can't be used as a session label")
                done(nil, false)
            end
        end)
    end
    local listed = false
    local ok = pcall(deps.list_projects, function(projects)
        listed = true
        show(projects)
    end)
    if not ok and not listed then
        show({})
    end
end

function M.ask_name(taken, default, done, deps)
    local input = resolve(deps).input
    input({ prompt = "Session name (optional): ", default = default }, function(value)
        if value == nil then
            done(nil, true)
            return
        end
        value = vim.trim(value)
        if value == "" then
            done(nil, false)
            return
        end
        local problem = not valid_name(value) and "use lowercase letters, digits, - and _, up to 32"
            or vim.tbl_contains(taken, value) and "name taken"
        if not problem then
            done(value, false)
            return
        end
        notify(problem)
        vim.schedule(function()
            M.ask_name(taken, value, done, deps)
        end)
    end)
end

function M.start(deps, opts)
    deps = resolve(deps)
    local taken, project_chosen, slug
    local function proceed()
        if not taken or not project_chosen then
            return
        end
        M.ask_name(taken, nil, function(name)
            deps.new(function(err, manager)
                if err or not manager or not name then
                    return
                end
                local agent_id = Control.agent_id(manager.session_id)
                local function failed(reason)
                    notify("Session started unnamed: " .. reason .. ". Rename it with Tab in <leader>af")
                end
                if not agent_id then
                    failed("the session has no agent")
                    return
                end
                deps.name(agent_id, name, function(error)
                    if error then
                        failed(error.message or error.code)
                    end
                end)
            end, slug and { project = slug } or nil)
        end, deps)
    end
    deps.names(function(names)
        taken = names
        proceed()
    end)
    local function chosen(value)
        project_chosen, slug = true, value
        proceed()
    end
    if opts and opts.new_project then
        create(deps, chosen, function() end)
    else
        M.pick_project(chosen, deps)
    end
end

return M