local M = {}
local List = require("sodium.agency.session_list")
local Control = require("sodium.agency.control")

local function agent_preview(ctx)
    ctx.preview:reset()
    if not ctx.item then return end
    local lines = ctx.item.preview or vim.split(vim.inspect(ctx.item.issue), "\n")
    ctx.preview:set_lines(lines)
end

local function fields(row)
    local record = row.record
    return record.definition.agentId,
        record.definition.backendId,
        (record.settings.configValues or {}).model or record.settings.modelId or "",
        record.definition.cwd,
        record.phase
end

local function row_item(row, active)
    local id, provider, model, cwd, phase = fields(row)
    local display = type(row.display) == "table" and row.display or {}
    local target = active and Control.target(row)
    local same = active and active.target.agentId == id
        and active.target.handlerGeneration == target.handlerGeneration
        and active.target.providerGeneration == target.providerGeneration
    local activity = display.activity or (same and (active.busy and "working" or "idle") or nil)
    local status = ({ starting = "Starting", stopping = "Stopping" })[phase]
        or (activity == "working" and "Working" or activity == "idle" and "Waiting for input" or "Running")
    local location = same and (active.connected and "Open in this session" or "Editor disconnected") or "Available to open"
    local backend = List.labels[provider] or provider
    local item = List.item(row, { status = status == "Waiting for input" and "Idle" or status, status_detail = status })
    item.preview[#item.preview + 1] = string.format("%-14s%s", "Connection:", location)
    local details = table.concat({ backend .. (model ~= "" and "/" .. model or ""), vim.fn.fnamemodify(cwd, ":~"), status, location }, " · ")
    local short = vim.fn.strchars(item.title) > 72 and vim.fn.strcharpart(item.title, 0, 71) .. "…" or item.title
    local search = { item.title }
    if item.preview[1] ~= item.title then search[#search + 1] = item.preview[1] end
    if item.project then search[#search + 1] = item.project end
    item.search_text, item.text = table.concat(search, " · ") .. " · " .. details, short .. " · " .. details
    return item
end

local function diagnostic_item(name, message, issue)
    local preview = { "[" .. name .. "]", message, "" }
    vim.list_extend(preview, vim.split(vim.inspect(issue), "\n"))
    return { label = name, title = message, status = "Issue", preview = preview, issue = vim.deepcopy(issue),
        text = table.concat({ name, message, vim.inspect(issue) }, " ") }
end

local function after_close(picker, valid, callback, notify)
    local windows = {}
    if picker.layout then
        for _, win in ipairs(picker.layout:get_wins()) do
            if win.win then windows[#windows + 1] = win.win end
            if win.backdrop and win.backdrop.win then windows[#windows + 1] = win.backdrop.win end
        end
    end
    local deadline = vim.uv.hrtime() + 2000000000
    picker:close()
    local function finish()
        if not valid() then return end
        for _, win in ipairs(windows) do
            if vim.api.nvim_win_is_valid(win) then
                if vim.uv.hrtime() < deadline then vim.defer_fn(finish, 10)
                elseif notify then notify("Picker windows did not close; action cancelled") end
                return
            end
        end
        callback()
    end
    vim.schedule(finish)
end

function M.current(agents, callback)
    local confirmed, completed = false, false
    local function complete(view)
        if completed then return end
        completed = true
        callback(view)
    end
    local items = {}
    for _, row in ipairs(agents) do items[#items + 1] = row_item(row) end
    return Snacks.picker({
        title = "Agency conversations", items = items, format = "text", preview = agent_preview,
        confirm = function(picker, item)
            if not item or confirmed or completed then return end
            confirmed = true
            local view = vim.deepcopy(item.view)
            after_close(picker, function() return not completed end, function() complete(view) end, function(message)
                vim.notify("Agency: " .. message)
                complete(nil)
            end)
        end,
        on_close = function()
            if not confirmed then vim.schedule(function() complete(nil) end) end
        end,
    })
end

function M.open(controller)
    local base = "Agency sessions"
    local closed, local_pending = false, true
    local picker, local_generation, publication
    local local_rows, local_error = {}, nil
    local function progress() List.loading(picker, base, local_pending) end
    local function render()
        progress()
        if closed or local_pending or not picker then return end
        local items, stopped, diagnostics, active = {}, {}, {}, controller.snapshot()
        for _, row in ipairs(local_rows) do
            local target = Control.target(row)
            if row.record.phase == "stopped" then
                stopped[#stopped + 1] = List.item(row, { status = "Stopped" })
            elseif (row.record.phase == "ready" and row.live or vim.tbl_contains({ "starting", "stopping" }, row.record.phase))
                and target and target.handlerGeneration == local_generation then
                local item = row_item(row, active)
                item.text = "[local] · " .. item.search_text .. " · " .. item.status
                items[#items + 1] = item
            end
        end
        if local_error then
            diagnostics[#diagnostics + 1] = diagnostic_item("local", local_error.message or local_error.code or "Unavailable", local_error)
        end
        List.order(items)
        List.order(stopped)
        for _, item in ipairs(stopped) do item.stopped = true end
        vim.list_extend(items, stopped)
        vim.list_extend(items, diagnostics)
        picker._agency_label_width = 7
        picker._agency_project_width = 0
        for _, item in ipairs(items) do
            item.group = item.issue and 2 or item.stopped and 1 or 0
            picker._agency_label_width = math.max(picker._agency_label_width, vim.fn.strdisplaywidth(item.label) + 2)
            picker._agency_project_width = math.max(picker._agency_project_width, vim.fn.strdisplaywidth(item.project or ""))
        end
        local selected = picker.list.win:valid() and picker:current()
        publication = selected and { key = selected.id or selected.text,
            pattern = picker.input.filter.pattern, search = picker.input.filter.search } or nil
        picker.opts.items = items
        picker:find({ refresh = true })
    end
    local function load_local()
        controller.page({}, function(err, result)
            if closed then return end
            if err then local_rows, local_error = {}, err
            else local_rows, local_error, local_generation = result.agents, nil, result.handlerGeneration end
            local_pending = false
            render()
        end)
    end
    local function inspect(item) controller.notify(vim.inspect(item and (item.view or item.issue))) end
    local function actionable(item)
        return item and item.view ~= nil
    end
    local function restore(p, item)
        local id = item.view.record.definition.agentId
        local valid = controller.selection_guard and controller.selection_guard() or function() return true end
        after_close(p, valid, function()
            vim.ui.select({ "Cancel", "Restore" }, { prompt = "Restore saved session with a new provider process?" }, vim.schedule_wrap(function(choice)
                if choice ~= "Restore" or not valid() then return end
                controller.restore(id)
            end))
        end, controller.notify)
    end
    local function attach(p, item)
        if publication then return end
        local row = item and item.view
        if not actionable(item) then inspect(item); return end
        if item.stopped then restore(p, item); return end
        if row.record.phase == "ready" and row.live then
            local id, selected = row.record.definition.agentId, vim.deepcopy(row)
            local valid = controller.selection_guard and controller.selection_guard() or function() return true end
            after_close(p, valid,
                function() controller.attach(id, nil, selected) end, controller.notify)
        else inspect(item) end
    end
    local function edit(p, item)
        if not actionable(item) then return end
        local row = item.view
        local id, name, stopped = row.record.definition.agentId, type(row.name) == "string" and row.name or nil, item.stopped
        local NewSession = require("sodium.agency.new_session")
        local deps = vim.tbl_extend("force", NewSession.defaults, controller.edit_deps or {})
        local valid = controller.selection_guard and controller.selection_guard() or function() return true end
        local function finished(err)
            if err then
                controller.notify(err.message or err.code or tostring(err))
                return
            end
            if not valid() then return end
            controller.roster()
        end
        local function rename()
            deps.names(function(taken)
                for index, taken_name in ipairs(taken) do
                    if taken_name == name then table.remove(taken, index); break end
                end
                NewSession.ask_name(taken, name, function(value, cancelled)
                    if cancelled then return end
                    deps.name(id, value or vim.NIL, finished)
                end, deps)
            end)
        end
        local function set_project()
            NewSession.pick_project(function(slug, cleared)
                if not slug and not cleared then return end
                controller.set_project(id, slug, function(err)
                    if not err and not stopped then
                        controller.notify("Project set; the agent sees it after its next restore")
                    end
                    finished(err)
                end)
            end, deps)
        end
        after_close(p, valid, function()
            vim.ui.select({ "Rename", "Set project" }, { prompt = "Change session" }, vim.schedule_wrap(function(choice)
                if not valid() then return end
                if choice == "Rename" then rename() elseif choice == "Set project" then set_project() end
            end))
        end, controller.notify)
    end
    picker = Snacks.picker({
        title = base, items = {}, show_empty = true, format = List.format, preview = List.preview(controller.excerpt), confirm = attach,
        sort = { fields = { "group", "score:desc", "epoch:desc", "idx" } },
        matcher = { on_done = function()
            if closed or not picker or picker:is_active() then return end
            local prior = publication
            publication = nil
            if prior and prior.key and prior.pattern == picker.input.filter.pattern and prior.search == picker.input.filter.search then
                for index = 1, picker.list:count() do
                    local item = picker.list:get(index)
                    if (item.id or item.text) == prior.key then picker.list:view(index); return end
                end
            end
            if not picker.list.reverse then return end
            local selected = picker:current()
            if not selected or not selected.issue then return end
            for index = 1, picker.list:count() do
                if not picker.list:get(index).issue then picker.list:view(index); return end
            end
        end },
        actions = {
            attach = function(p) attach(p, p:current()) end,
            stop = function(p)
                local item = p:current()
                if actionable(item) and not item.stopped then
                    if publication then return end
                    local selected = vim.deepcopy(item.view)
                    local valid = controller.selection_guard and controller.selection_guard() or function() return true end
                    after_close(p, valid,
                        function() controller.stop(selected) end, controller.notify)
                else inspect(item) end
            end,
            edit = function(p) edit(p, p:current()) end,
            help = function() controller.notify("Enter/C-a attach ready or restore stopped; C-s stop local selected; Tab rename or set project; ? help. Reopen <leader>af for a fresh snapshot. Disconnected, transitional and stopped-row stop requests only inspect. New session: <leader>an.") end,
        },
        win = { input = { keys = { ["<C-a>"] = { "attach", mode = { "n", "i" } }, ["<C-s>"] = { "stop", mode = { "n", "i" } },
            ["<Tab>"] = { "edit", mode = { "n", "i" } }, ["?"] = { "help", mode = "n" } } }, list = { keys = { ["<C-s>"] = "stop", ["<Tab>"] = "edit" } } },
        on_close = function()
            closed = true
        end,
    })
    progress()
    load_local()
    return picker
end

return M