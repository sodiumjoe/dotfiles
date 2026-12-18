package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
require("snacks").setup({ picker = { enabled = true } })
local List = require("sodium.agency.session_list")

describe("Agency active-agent snapshot", function()
    local pickers

    local function row(id)
        return {
            live = true,
            record = {
                version = 3,
                definition = { agentId = id, backendId = "codex-acp", cwd = "/tmp" },
                settings = {},
                phase = "ready",
                launch = { handlerGeneration = "handler", providerGeneration = "provider-" .. id },
            },
            display = { title = id },
        }
    end

    local function open(controller)
        controller.snapshot = function() return nil end
        local picker = require("sodium.agency.picker").open(controller)
        pickers[#pickers + 1] = picker
        return picker
    end

    local function settle(picker, count)
        assert.is_true(vim.wait(1000, function()
            return picker.list:count() == count and not picker:is_active()
                and picker.list.win.win ~= nil and vim.api.nvim_win_is_valid(picker.list.win.win)
        end))
    end

    local function drain(picker)
        assert.is_true(vim.wait(1000, function() return picker.closed == true end, 5))
        local done = false
        vim.schedule(function() done = true end)
        assert.is_true(vim.wait(1000, function() return done end, 5))
    end

    before_each(function() pickers = {} end)
    after_each(function()
        for _, picker in ipairs(pickers) do picker:close() end
    end)

    local function stop_mapping(picker, window, mode)
        local buffer = picker[window].win.buf
        for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(buffer, mode)) do
            if mapping.lhs:lower() == "<c-s>" then return mapping.callback end
        end
        error("missing Control-S mapping")
    end

    local function local_controller(extra)
        return vim.tbl_extend("force", {
            page = function(_, callback)
                callback(nil, { agents = { row("agent-a"), row("agent-b") }, handlerGeneration = "handler" })
            end,
            notify = function() end,
            attach = function() end,
        }, extra or {})
    end

    for _, context in ipairs({ { "input", "n" }, { "input", "i" }, { "list", "n" } }) do
        it("stops the highlighted row after closing windows from " .. context[1] .. " " .. context[2], function()
            local stopped, windows, closed_at_stop = {}, {}, false
            local picker = open(local_controller({ stop = function(selected)
                stopped[#stopped + 1] = selected
                closed_at_stop = true
                for _, win in ipairs(windows) do
                    if vim.api.nvim_win_is_valid(win) then closed_at_stop = false end
                end
            end }))
            settle(picker, 2)
            picker.list:view(2)
            for _, win in ipairs(picker.layout:get_wins()) do
                if win.win then windows[#windows + 1] = win.win end
                if win.backdrop and win.backdrop.win then windows[#windows + 1] = win.backdrop.win end
            end
            local selected = picker:current()
            vim.api.nvim_set_current_win(picker[context[1]].win.win)
            stop_mapping(picker, context[1], context[2])()
            selected.view.record.definition.agentId = "changed-after-selection"
            assert.is_true(vim.wait(1000, function() return #stopped == 1 end))
            assert.are.equal("agent-b", stopped[1].record.definition.agentId)
            assert.are.equal("provider-agent-b", stopped[1].record.launch.providerGeneration)
            assert.is_true(closed_at_stop)
        end)
    end

    it("cancels scheduled Stop when the guard changes", function()
        local valid, stopped = true, 0
        local picker = open(local_controller({
            selection_guard = function() return function() return valid end end,
            stop = function() stopped = stopped + 1 end,
        }))
        settle(picker, 2)
        stop_mapping(picker, "input", "n")()
        valid = false
        drain(picker)
        assert.are.equal(0, stopped)
    end)

    it("cancels scheduled Stop when another session becomes current", function()
        local f, control, Registry = require("fixtures.agency_native").new(), require("fixtures.agency_control"), require("agentic.session_registry")
        local ok, failure = pcall(function()
            package.loaded["sodium.agency"] = nil
            local api, stopped = require("sodium.agency").setup({ notify = function() end }), 0
            local other = api.open(control.agent(control.target_b))
            f.flush()
            local load = f.request("session/load")
            f.client:_handle_message({ id = load.id, result = { sessionId = load.params.sessionId, _meta = { agency = { version = 1,
                binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
            f.flush()
            Registry.show_session(f.manager.session_key)
            assert.are.equal(f.manager, Registry.current())
            local picker = open(local_controller({ selection_guard = api.selection_guard, stop = function() stopped = stopped + 1 end }))
            settle(picker, 2)
            stop_mapping(picker, "input", "n")()
            Registry.show_session(other.session_key)
            drain(picker)
            assert.are.equal(other, Registry.current())
            assert.are.equal(0, stopped)
        end)
        f.close()
        assert.is_true(ok, failure)
    end)

    it("the agent picker lists only local sessions", function()
        local roster_calls = 0
        local picker = open(local_controller({
            read_roster = function(callback)
                roster_calls = roster_calls + 1
                callback(nil, { state = "roster", hosts = { {
                    hostId = "remote", hostname = "devbox.example", name = "devbox", state = "online",
                    handlerGeneration = "handler", agents = { row("agent-c") },
                } } })
            end,
        }))
        settle(picker, 2)
        local labels = {}
        for index = 1, picker:count() do labels[#labels + 1] = picker.list:get(index).text:match("^%[(.-)%]") end
        assert.are.same({ "local", "local" }, labels)
        assert.are.equal(0, roster_calls)
        assert.is_nil(picker.list:get(1).remote_ref)
    end)

    local function rendered(picker)
        local lines = {}
        for _, line in ipairs(vim.api.nvim_buf_get_lines(picker.list.win.buf, 0, -1, false)) do
            if vim.trim(line) ~= "" then lines[#lines + 1] = line end
        end
        return lines
    end

    local function resize(picker, width)
        vim.api.nvim_win_set_width(picker.list.win.win, width)
        picker.list:update({ force = true })
    end

    for _, width in ipairs({ 40, 80 }) do
        it("fits aligned labels, Unicode titles and status in a " .. width .. " column list", function()
            local long = row("agent-c")
            long.record.settings = { configValues = { model = "gpt-6.1-sol" } }
            long.display = { title = string.rep("界面🙂 long title ", 12) .. "uniquetitlesuffix", activity = "working" }
            local picker = open(local_controller({
                page = function(_, callback) callback(nil, { agents = { row("agent-a"), row("agent-b"), long }, handlerGeneration = "handler" }) end,
            }))
            settle(picker, 3)
            resize(picker, width)
            local list_width = vim.api.nvim_win_get_width(picker.list.win.win)
            local lines = rendered(picker)
            local status_column
            for _, line in ipairs(lines) do
                assert.is_true(vim.fn.strdisplaywidth(line) <= list_width)
                assert.is_truthy(line:match("^ %[.-%]"))
                local position = line:find("Working", 1, true) or line:find("Running", 1, true)
                assert.is_number(position)
                local column = vim.fn.strdisplaywidth(line:sub(1, position - 1))
                if status_column then assert.are.equal(status_column, column) else status_column = column end
                if width >= 80 then assert.is_truthy(line:find("Codex", 1, true)) else assert.is_falsy(line:find("gpt-6.1-sol", 1, true)) end
            end
            local item
            for index = 1, picker:count() do
                if picker.list:get(index).id == "agent-c" then item = picker.list:get(index) end
            end
            assert.is_truthy(item.text:find("uniquetitlesuffix", 1, true))
            assert.is_truthy(item.text:find("gpt-6.1-sol", 1, true))
            picker.input:set("uniquetitlesuffix")
            picker:find({ refresh = false })
            settle(picker, 1)
            assert.are.equal("agent-c", picker:current().id)
        end)
    end

    it("shows a current conversation by its title and backend", function()
        local current = require("sodium.agency.picker").current({ row("agent-a") }, function() end)
        pickers[#pickers + 1] = current
        settle(current, 1)
        assert.is_truthy(current:current().text:find("agent-a · Codex", 1, true))
    end)

    it("attaches the selected local row", function()
        local attached = {}
        local picker = open(local_controller({
            attach = function(id, _, selected) attached[#attached + 1] = { id = id, row = selected } end,
        }))
        settle(picker, 2)
        picker.list:view(2)
        picker.opts.confirm(picker, picker:current())
        assert.is_true(vim.wait(1000, function() return #attached == 1 end))
        assert.are.equal("agent-b", attached[1].id)
        assert.are.same(row("agent-b"), attached[1].row)
    end)

    it("shows only the local error row after a failed local read", function()
        local picker = open({
            page = function(_, callback) callback({ code = "UNAVAILABLE", message = "Local unavailable" }) end,
            notify = function() end,
        })
        settle(picker, 1)
        assert.is_table(picker.list:get(1).issue)
        assert.are.equal("local", picker.list:get(1).label)
        assert.are.equal("Local unavailable", picker.list:get(1).title)
    end)

    it("shows an agent's name before its title for local rows", function()
        local named = row("agent-n")
        named.name, named.display.title = "hubble", "task"
        local picker = open(local_controller({
            page = function(_, callback) callback(nil, { agents = { named }, handlerGeneration = "handler" }) end,
        }))
        settle(picker, 1)
        local item = picker.list:get(1)
        assert.are.equal("hubble", item.title)
        assert.are.equal("task", item.preview[1])
        assert.is_truthy(item.text:find("task", 1, true))
        assert.is_true(vim.tbl_contains(item.preview, string.format("%-14s%s", "Name:", "hubble")))
    end)

    it("gets fresh data on reopening", function()
        local rows = { row("agent-a"), row("agent-b"), row("agent-c") }
        local controller = {
            page = function(_, callback)
                callback(nil, { agents = rows, handlerGeneration = "handler" })
            end,
        }
        local picker = open(controller)
        settle(picker, 3)
        picker.list:view(3)
        assert.are.equal("agent-c", picker:current().id)
        rows = { row("agent-d") }
        picker:close()
        local reopened = open(controller)
        settle(reopened, 1)
        assert.are.equal("agent-d", reopened:current().id)
    end)

    it("opens before any data with a loading title and orders sessions by recent activity", function()
        local pending
        local controller = local_controller({ page = function(_, callback) pending = callback end })
        local picker = open(controller)
        assert.is_true(vim.wait(1000, function() return picker.title == "Agency sessions (loading…)" end))
        local a, b, c = row("agent-a"), row("agent-b"), row("agent-c")
        a.record.lastActivityAt, b.record.lastActivityAt = "2026-11-12T00:00:00Z", "2026-11-13T00:00:00Z"
        pending(nil, { agents = { a, b, c }, handlerGeneration = "handler" })
        settle(picker, 3)
        assert.are.equal("Agency sessions", picker.title)
        assert.are.same({ "agent-b", "agent-a", "agent-c" }, { picker.list:get(1).id, picker.list:get(2).id, picker.list:get(3).id })
    end)

    local function stopped_row(id, activity)
        local value = row(id)
        value.live, value.record.phase, value.record.launch = false, "stopped", vim.NIL
        value.record.lastActivityAt = activity
        return value
    end

    local function ids(picker)
        local list = {}
        for index = 1, picker:count() do list[#list + 1] = picker.list:get(index).id end
        return list
    end

    it("lists open sessions before stopped ones regardless of recency", function()
        local open_old, open_new = row("open-old"), row("open-new")
        open_old.record.lastActivityAt, open_new.record.lastActivityAt = "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"
        local picker = open(local_controller({
            page = function(_, callback)
                callback(nil, { handlerGeneration = "handler", agents = {
                    stopped_row("stopped-new", "2026-11-20T00:00:00Z"), open_old,
                    stopped_row("stopped-old", "2026-11-10T00:00:00Z"), open_new,
                } })
            end,
        }))
        settle(picker, 4)
        assert.are.same({ "open-new", "open-old", "stopped-new", "stopped-old" }, ids(picker))
        assert.are.equal("Stopped", picker.list:get(3).status)
        assert.are.equal(0, picker.list:get(1).group)
        assert.are.equal(1, picker.list:get(3).group)
    end)

    it("keeps open sessions above stopped ones while filtering", function()
        local picker = open(local_controller({
            page = function(_, callback)
                callback(nil, { handlerGeneration = "handler", agents = { stopped_row("shared-stopped", "2026-11-20T00:00:00Z"), row("shared-open") } })
            end,
        }))
        settle(picker, 2)
        picker.input:set("shared")
        picker:find({ refresh = false })
        settle(picker, 2)
        assert.are.same({ "shared-open", "shared-stopped" }, ids(picker))
    end)

    local function stopped_controller(extra)
        local calls = { restored = {}, stopped = {}, attached = {} }
        local controller = local_controller(vim.tbl_extend("force", {
            page = function(_, callback)
                callback(nil, { handlerGeneration = "handler", agents = { row("live"), stopped_row("closed", "2026-11-13T00:00:00Z") } })
            end,
            restore = function(id) calls.restored[#calls.restored + 1] = id end,
            stop = function(selected) calls.stopped[#calls.stopped + 1] = selected end,
            attach = function(id) calls.attached[#calls.attached + 1] = id end,
        }, extra or {}))
        return controller, calls
    end

    local function ask(answer)
        local prompts = {}
        local original = vim.ui.select
        vim.ui.select = function(choices, options, callback)
            prompts[#prompts + 1] = { choices = choices, prompt = options.prompt }
            callback(answer)
        end
        return prompts, function() vim.ui.select = original end
    end

    it("asks before restoring a stopped session and restores on Restore", function()
        local controller, calls = stopped_controller()
        local prompts, reset = ask("Restore")
        local picker = open(controller)
        settle(picker, 2)
        picker.list:view(2)
        picker.opts.confirm(picker, picker:current())
        local ok, failure = pcall(function()
            assert.is_true(vim.wait(1000, function() return #calls.restored == 1 end))
            assert.are.equal("closed", calls.restored[1])
            assert.are.equal("Restore saved session with a new provider process?", prompts[1].prompt)
            assert.are.same({ "Cancel", "Restore" }, prompts[1].choices)
            assert.are.equal(0, #calls.attached)
        end)
        reset()
        assert.is_true(ok, failure)
    end)

    it("does not restore a stopped session on Cancel", function()
        local controller, calls = stopped_controller()
        local prompts, reset = ask("Cancel")
        local picker = open(controller)
        settle(picker, 2)
        picker.list:view(2)
        picker.opts.confirm(picker, picker:current())
        local ok, failure = pcall(function()
            assert.is_true(vim.wait(1000, function() return #prompts == 1 end))
            drain(picker)
            assert.are.equal(0, #calls.restored)
            assert.are.equal(0, #calls.attached)
        end)
        reset()
        assert.is_true(ok, failure)
    end)

    it("still attaches a ready row without asking to restore", function()
        local controller, calls = stopped_controller()
        local prompts, reset = ask("Restore")
        local picker = open(controller)
        settle(picker, 2)
        picker.opts.confirm(picker, picker:current())
        local ok, failure = pcall(function()
            assert.is_true(vim.wait(1000, function() return #calls.attached == 1 end))
            assert.are.equal("live", calls.attached[1])
            assert.are.equal(0, #prompts)
            assert.are.equal(0, #calls.restored)
        end)
        reset()
        assert.is_true(ok, failure)
    end)

    it("does not stop a stopped row", function()
        local inspected = {}
        local controller, calls = stopped_controller({ notify = function(message) inspected[#inspected + 1] = message end })
        local picker = open(controller)
        settle(picker, 2)
        picker.list:view(2)
        assert.are.equal("closed", picker:current().id)
        stop_mapping(picker, "input", "n")()
        local done = false
        vim.schedule(function() done = true end)
        assert.is_true(vim.wait(1000, function() return done end, 5))
        assert.are.equal(0, #calls.stopped)
        assert.are.equal(1, #inspected)
        assert.is_false(picker.closed == true)
    end)

    it("lists stopped agents from one roster read without cancelling a pending attach", function()
        local control = require("fixtures.agency_control")
        local transport = control.operations()
        local attached
        transport.operations.attach(control.target_a, function(err, manager) attached = { err = err, manager = manager } end)
        local picker = open({ page = transport.operations.page, excerpt = function() end, notify = function() end })
        local roster = control.roster({ control.row(control.target_a), control.row(control.target_b, false) })
        local reads = vim.tbl_filter(function(call) return call.argv[1] == "agents" end, transport.calls)
        reads[#reads].answered = true
        reads[#reads].callback(nil, { handlerGeneration = vim.NIL, result = roster })
        assert.is_true(vim.wait(1000, function() return picker.list:count() >= 1 and not picker:is_active() end))
        assert.is_nil(attached)
        while transport.pending("agents") do transport.answer("agents", roster) end
        assert.is_nil(attached.err)
        assert.are.equal(1, #transport.opened)
        for _, call in ipairs(transport.calls) do assert.is_false(vim.tbl_contains({ "status", "start", "restore" }, call.argv[1])) end
    end)

    it("previews the conversation through the controller and ignores replies after close", function()
        local requests = {}
        local picker = open(local_controller({ excerpt = function(excerpt, callback) requests[#requests + 1] = { excerpt = excerpt, callback = callback } end }))
        settle(picker, 2)
        assert.is_true(vim.wait(1000, function() return #requests >= 1 end))
        assert.is_nil(requests[1].excerpt.hostId)
        requests[1].callback(nil, { state = "excerpt", source = "live", turns = { { role = "agent", text = "hi there" } }, reason = vim.NIL })
        assert.is_true(vim.wait(1000, function()
            return table.concat(vim.api.nvim_buf_get_lines(picker.preview.win.buf, 0, -1, false), "\n"):find("‹ agent: hi there", 1, true) ~= nil
        end))
        picker:close()
        local late_callback
        local late = open(local_controller({ page = function(_, callback) late_callback = callback end }))
        local title = late.title
        late:close()
        late_callback(nil, { agents = { row("agent-z") }, handlerGeneration = "handler" })
        drain(late)
        assert.are.equal(title, late.title)
        assert.are.equal(0, late.list:count())
    end)

    local function tab_mapping(picker, window, mode)
        for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(picker[window].win.buf, mode)) do
            if mapping.lhs:lower() == "<tab>" then return mapping.callback end
        end
        error("missing Tab mapping")
    end

    local function tab_case(choice, extra, name)
        local edits = { names = {}, renamed = {}, projects = {}, notes = {}, roster = 0, prompts = {} }
        local rows = { row("live"), stopped_row("closed", "2026-11-13T00:00:00Z") }
        rows[1].name = name
        local controller = local_controller(vim.tbl_extend("force", {
            page = function(_, callback) callback(nil, { handlerGeneration = "handler", agents = rows }) end,
            notify = function(message) edits.notes[#edits.notes + 1] = message end,
            roster = function() edits.roster = edits.roster + 1 end,
            set_project = function(id, slug, callback)
                edits.projects[#edits.projects + 1] = { id, slug }
                callback(nil)
            end,
            edit_deps = {
                names = function(callback) callback({ "taken", name or "own" }) end,
                name = function(id, value, callback)
                    edits.renamed[#edits.renamed + 1] = { id, value }
                    callback(nil)
                end,
                input = function(opts, callback)
                    edits.prompt = opts
                    callback(edits.answer)
                end,
                list_projects = function(callback) callback({}) end,
                pick = function(_, done) done(edits.picked) end,
            },
        }, extra or {}))
        local original = vim.ui.select
        vim.ui.select = function(choices, options, callback)
            edits.prompts[#edits.prompts + 1] = { choices = choices, prompt = options.prompt }
            callback(choice)
        end
        local picker = open(controller)
        settle(picker, 2)
        return picker, edits, function() vim.ui.select = original end
    end

    local function press_tab(picker, edits)
        tab_mapping(picker, "input", "n")()
        assert.is_true(vim.wait(1000, function() return edits.roster > 0 or #edits.notes > 0 or #edits.renamed > 0 end, 5))
    end

    it("Tab Rename sends agency/name with the new name", function()
        local picker, edits, restore = tab_case("Rename", nil, "old")
        edits.answer = "fresh"
        press_tab(picker, edits)
        restore()
        assert.are.same({ { choices = { "Rename", "Set project" }, prompt = "Change session" } }, edits.prompts)
        assert.are.equal("old", edits.prompt.default)
        assert.are.same({ { "live", "fresh" } }, edits.renamed)
        assert.are.equal(1, edits.roster)
    end)

    it("Tab Rename with an empty line clears the name", function()
        local picker, edits, restore = tab_case("Rename", nil, "old")
        edits.answer = ""
        press_tab(picker, edits)
        restore()
        assert.are.equal(1, #edits.renamed)
        assert.are.equal("live", edits.renamed[1][1])
        assert.are.equal(vim.NIL, edits.renamed[1][2])
    end)

    it("Tab Rename lets the session keep its own name", function()
        local picker, edits, restore = tab_case("Rename", nil, "old")
        edits.answer = "old"
        press_tab(picker, edits)
        restore()
        assert.are.same({ { "live", "old" } }, edits.renamed)
    end)

    it("Tab Rename with Esc changes nothing", function()
        local picker, edits, restore = tab_case("Rename", nil, "old")
        tab_mapping(picker, "input", "n")()
        vim.wait(200, function() return edits.prompt ~= nil end, 5)
        restore()
        assert.are.equal(0, #edits.renamed)
        assert.are.equal(0, edits.roster)
    end)

    it("Tab Set project sends agency/project and notifies for an open session", function()
        local picker, edits, restore = tab_case("Set project")
        edits.picked = { text = "alpha", slug = "alpha" }
        press_tab(picker, edits)
        restore()
        assert.are.same({ { "live", "alpha" } }, edits.projects)
        assert.are.same({ "Project set; the agent sees it after its next restore" }, edits.notes)
        assert.are.equal(1, edits.roster)
    end)

    it("Tab Set project with No project clears it", function()
        local picker, edits, restore = tab_case("Set project")
        edits.picked = { text = "No project", choice = "none" }
        press_tab(picker, edits)
        restore()
        assert.are.same({ { "live", nil } }, edits.projects)
    end)

    it("Tab on a stopped session works without the notification", function()
        local picker, edits, restore = tab_case("Set project")
        picker.list:view(2)
        assert.are.equal("closed", picker:current().id)
        edits.picked = { text = "alpha", slug = "alpha" }
        press_tab(picker, edits)
        restore()
        assert.are.same({ { "closed", "alpha" } }, edits.projects)
        assert.are.equal(0, #edits.notes)
        assert.are.equal(1, edits.roster)
    end)

    it("Tab reports a failure and does not reopen", function()
        local picker, edits, restore = tab_case("Set project", {
            set_project = function(_, _, callback) callback({ message = "boom" }) end,
        })
        edits.picked = { text = "alpha", slug = "alpha" }
        press_tab(picker, edits)
        restore()
        assert.are.same({ "boom" }, edits.notes)
        assert.are.equal(0, edits.roster)
    end)

    it("Tab on a diagnostic row does nothing", function()
        local edits = { prompts = 0 }
        local original = vim.ui.select
        vim.ui.select = function() edits.prompts = edits.prompts + 1 end
        local picker = open(local_controller({
            page = function(_, callback) callback({ code = "down", message = "down" }) end,
        }))
        settle(picker, 1)
        assert.is_truthy(picker:current().issue)
        tab_mapping(picker, "input", "n")()
        local done = false
        vim.schedule(function() done = true end)
        assert.is_true(vim.wait(1000, function() return done end, 5))
        vim.ui.select = original
        assert.are.equal(0, edits.prompts)
        assert.is_false(picker.closed == true)
    end)
end)