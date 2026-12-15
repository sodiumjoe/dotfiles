package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
describe("Agency native commands", function()
    local f, api, select_ui, snacks, notifications
    before_each(function()
        f = require("fixtures.agency_native").new()
        package.loaded["sodium.agency"] = nil
        select_ui, snacks, notifications = vim.ui.select, _G.Snacks, {}
        vim.ui.select = function(items, _, callback) callback(items[1]) end
        api = require("sodium.agency").setup({ notify = function(value) notifications[#notifications + 1] = value end })
    end)
    after_each(function() vim.ui.select = select_ui; _G.Snacks = snacks; f.close() end)
    local function respond_fast(frame, result, err)
        local done, ok, failure = false, nil, nil
        local timer = assert(vim.uv.new_timer())
        timer:start(0, 0, function()
            timer:stop(); timer:close()
            ok, failure = pcall(function()
                assert.is_true(vim.in_fast_event())
                f.client:_handle_message({ id = frame.id, result = result, error = err })
            end)
            done = true
        end)
        assert.is_true(vim.wait(1000, function() return done end))
        f.flush()
        assert.is_true(ok, failure)
    end
    local function count(method)
        local n = 0
        for _, frame in ipairs(f.frames) do if frame.method == method then n = n + 1 end end
        return n
    end
    local function choices()
        return { defaultBackendId = "codex-acp", backends = { { id = "codex-acp", discovery = "fresh", defaults = {},
            models = { { id = "model-c", name = "C", selection = { configValues = { model = "model-c" } },
                settings = { { id = "reasoning_effort", name = "Reasoning effort", kind = "config", values = { { value = "medium", name = "medium" } } } } } },
            settings = { { id = "mode", name = "Mode", kind = "config", values = { { value = "read-only", name = "Read only" } } } } } } }
    end

    it("chooses only the model and preserves configured defaults before creation", function()
        local prompts = {}
        vim.ui.select = function(items, opts, callback)
            assert.are.equal(0, count("session/new"))
            assert.is_false(vim.in_fast_event())
            prompts[#prompts + 1] = opts.prompt
            callback(items[2])
        end
        local mappings = require("sodium.plugins.agentic").keys
        local invoke
        for _, mapping in ipairs(mappings) do
            if mapping[1] == "<leader>an" then invoke = mapping[2] end
        end
        assert.is_function(invoke)
        invoke()
        f.flush()
        local result = choices()
        result.backends[1].defaults = { modeId = "agent-full-access", configValues = { reasoning_effort = "medium" } }
        respond_fast(f.request("agency/backends"), result)
        assert.are.same({ "Agency model" }, prompts)
        assert.are.same({ modeId = "agent-full-access", configValues = { model = "model-c", reasoning_effort = "medium" } }, f.request("session/new").params._meta.agency.selection)
    end)

    it("lists every backend's models in one picker", function()
        local prompts, labels = {}, {}
        vim.ui.select = function(items, opts, callback)
            prompts[#prompts + 1] = opts.prompt
            for _, item in ipairs(items) do labels[#labels + 1] = opts.format_item(item) end
            callback(items[#items])
        end
        api.new()
        f.flush()
        local result = choices()
        result.backends[2] = { id = "claude-agent-acp", discovery = "fresh", defaults = { modeId = "default" },
            models = { { id = "opus", name = "Opus", selection = { configValues = { model = "opus" } } } } }
        respond_fast(f.request("agency/backends"), result)
        assert.are.same({ "Agency model" }, prompts)
        assert.are.same({ "Codex · Configured default", "Codex · C", "Claude · Configured default", "Claude · Opus" }, labels)
        local meta = f.request("session/new").params._meta.agency
        assert.are.equal("claude-agent-acp", meta.backendId)
        assert.are.same({ modeId = "default", configValues = { model = "opus" } }, meta.selection)
    end)



    it("previews local and remote agents over the editor connection", function()
        local outcome
        api.excerpt({ agentId = f.row.record.definition.agentId }, function(err, result) outcome = { err = err, result = result } end)
        f.flush()
        local frame = f.request("agency/excerpt")
        assert.are.same({ agentId = f.row.record.definition.agentId, turns = 4 }, frame.params)
        f.client:_handle_message({ id = frame.id, result = { state = "excerpt", source = "live", turns = { { role = "user", text = "hello" } } } })
        assert.is_true(vim.wait(1000, function() return outcome ~= nil end))
        assert.is_nil(outcome.err)
        assert.are.equal("hello", outcome.result.turns[1].text)
        api.excerpt({ agentId = "a1", hostId = string.rep("b", 64) }, function() end)
        f.flush()
        assert.are.same({ agentId = "a1", turns = 4, hostId = string.rep("b", 64) }, f.request("agency/excerpt").params)
    end)

    it("reads remote rosters from the Handler in the picker's host shape", function()
        local outcome
        api.read_roster(function(err, roster) outcome = { err = err, roster = roster } end)
        f.flush()
        local live = { agentId = "00000000-0000-4000-8000-000000000031", backendId = "codex-acp", cwd = "/work/b", createdAt = "2026-11-17T00:00:00.000Z",
            title = "remote work", lastActivityAt = vim.NIL, live = { activity = "idle", handlerGeneration = "00000000-0000-4000-8000-000000000032",
                providerGeneration = "00000000-0000-4000-8000-000000000033", model = vim.NIL, mode = vim.NIL } }
        f.client:_handle_message({ id = f.request("agency/remotes").id, result = { hosts = {
            { hostId = string.rep("b", 64), hostname = "beta.example", name = "beta", state = "online", handlerGeneration = live.live.handlerGeneration, agents = { live } },
            { hostId = string.rep("c", 64), hostname = "gamma.example", name = vim.NIL, state = "offline", since = 1763349120000, handlerGeneration = vim.NIL, agents = {}, error = "BRIDGE_EOF" },
        } } })
        assert.is_true(vim.wait(1000, function() return outcome ~= nil end))
        assert.is_nil(outcome.err)
        local online, offline = outcome.roster.hosts[1], outcome.roster.hosts[2]
        assert.are.same({ "online", live.live.handlerGeneration, 1 }, { online.state, online.handlerGeneration, #online.agents })
        assert.are.equal(string.rep("b", 64), online.agents[1].record.definition.hostId)
        assert.are.same({ "unavailable", "OFFLINE", 1763349120000 }, { offline.state, offline.code, offline.since })
        assert.are.same({ "beta" }, { online.name, offline.name })
        assert.are.equal("BRIDGE_EOF", offline.error)
    end)

    local function fake_requests()
        local calls = {}
        return calls, function(method, params, callback, opts)
            calls[#calls + 1] = { method = method, params = params, callback = callback, opts = opts }
            return function() end
        end
    end

    it("lists and decides routed approvals through the laptop Handler, and says when an outcome is unknown", function()
        local calls, request = fake_requests()
        local notices = {}
        local ref = { hostId = string.rep("b", 64), target = { agentId = "a", handlerGeneration = "h", providerGeneration = "p" }, permissionId = "q", revision = 1 }
        local offer = { ref = ref, title = "Run", originCwd = "/w", subject = {}, options = { { optionId = "allow", name = "Allow" } } }
        local approvals = require("sodium.agency.permissions").new({ request = request, notify = function(value) notices[#notices + 1] = value end,
            select = function(items, _, choose) choose(items[1]) end })
        approvals.open()
        assert.are.equal("agency/approvals", calls[1].method)
        calls[1].callback(nil, { result = { state = "permissions", hosts = { { hostId = ref.hostId, state = "available", value = { hostId = ref.hostId, pending = { offer } } } }, pending = { offer } } })
        assert.are.same({ "agency/decide", { ref = ref, optionId = "allow" } }, { calls[2].method, calls[2].params })
        calls[2].callback({ code = "UNAVAILABLE", message = "host b is unreachable (BRIDGE_EOF)" })
        assert.is_truthy(notices[#notices]:find("Outcome unknown", 1, true))
    end)

    it(":AgencyPermissions lists a request's options in kind order", function()
        local calls, request = fake_requests()
        local ref = { hostId = string.rep("b", 64), target = { agentId = "a", handlerGeneration = "h", providerGeneration = "p" }, permissionId = "q", revision = 1 }
        local offer = { ref = ref, title = "Run", originCwd = "/w", subject = {}, options = {
            { optionId = "reject", name = "Reject", kind = "reject_once" },
            { optionId = "always", name = "Always", kind = "allow_always" },
            { optionId = "once", name = "Once", kind = "allow_once" } } }
        local received
        local approvals = require("sodium.agency.permissions").new({ request = request, notify = function() end,
            select = function(items, opts)
                if opts.prompt == "Agency routed approvals" then return end
                received = items
            end })
        approvals.open()
        calls[1].callback(nil, { result = { state = "permissions", hosts = { { hostId = ref.hostId, state = "available", value = { hostId = ref.hostId, pending = { offer } } } }, pending = { offer } } })
        approvals.choose(ref)
        assert.are.same({ "once", "always", "reject" }, vim.tbl_map(function(option) return option.optionId end, received))
    end)

    it("enters a remote agent through the laptop Handler and explains a stale one", function()
        local calls, request = fake_requests()
        local notices, launched = {}, nil
        local ref = { hostId = string.rep("b", 64), target = { agentId = "a", handlerGeneration = "h", providerGeneration = "p" } }
        local entry = require("sodium.agency.remote").new({ request = request, uuid = function() return "c1" end, launch = function(argv) launched = argv end,
            control_path = function() return "/tmp/cp" end, notify = function(value) notices[#notices + 1] = value end })
        entry.enter(ref)
        assert.are.same({ "agency/entry", { commandId = "c1", hostId = ref.hostId, target = ref.target } }, { calls[1].method, calls[1].params })
        calls[1].callback(nil, { result = { state = "entry", receipt = { commandId = "c1", ref = ref, state = "opened", editor = { editorId = "e", session = "s", pane = "%1", tmuxSocketPath = "/t" } },
            enrollment = { hostId = ref.hostId, hostname = "devbox.example" } } })
        assert.are.equal("devbox.example", launched[#launched - 1])
        entry.enter(ref)
        calls[2].callback(nil, { result = { state = "entry", receipt = { commandId = "c1", ref = ref, state = "stale", editor = vim.NIL }, enrollment = { hostId = ref.hostId, hostname = "devbox.example" } } })
        assert.is_truthy(notices[#notices]:find("no longer running", 1, true))
        local count = #notices
        for index, state in ipairs({ "uncertain", "opening" }) do
            entry.enter(ref)
            calls[2 + index].callback(nil, { result = { state = "entry", receipt = { commandId = "c1", ref = ref, state = state, editor = vim.NIL }, enrollment = { hostId = ref.hostId, hostname = "devbox.example" } } })
        end
        assert.is_truthy(notices[count + 1]:find("could not confirm", 1, true))
        assert.is_truthy(notices[count + 2]:find("still opening", 1, true))
        assert.is_falsy(table.concat(notices, "\n"):find("assertion", 1, true))
    end)

    it("names the request an older Handler does not serve", function()
        local outcome
        api.excerpt({ agentId = f.row.record.definition.agentId }, function(err) outcome = err end)
        f.flush()
        f.client:_handle_message({ id = f.request("agency/excerpt").id, error = { code = -32601, message = "Method not found" } })
        assert.is_true(vim.wait(1000, function() return outcome ~= nil end))
        assert.is_truthy(outcome.message:find("agency/excerpt", 1, true))
        assert.is_truthy(outcome.message:find(":AgencyReload", 1, true))
    end)

    it("submits to the requested session after the current session changes", function()
        local lookups, control = 0, require("fixtures.agency_control")
        api.operations.current = function(_, callback) lookups = lookups + 1; callback({ code = "UNAVAILABLE", message = "unexpected lookup" }) end
        local other = api.open(control.agent(control.target_b))
        f.flush()
        local load = f.request("session/load")
        f.client:_handle_message({ id = load.id, result = { sessionId = load.params.sessionId, _meta = { agency = { version = 1,
            binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        assert.are.equal(other, require("agentic.session_registry").current())
        api.submit_text("review", { session = f.manager.session_key }, function() end)
        local prompt = f.request("session/prompt")
        assert.are.equal(f.manager.session_id, prompt.params.sessionId)
        local texts = {}
        for _, item in ipairs(prompt.params.prompt) do texts[#texts + 1] = item.text end
        assert.is_true(vim.tbl_contains(texts, "review"))
        assert.are.equal(0, lookups)
    end)

    it("shows a session it starts at once with the busy spinner and keeps the previous one alive", function()
        local Registry, control = require("agentic.session_registry"), require("fixtures.agency_control")
        local previous = f.manager
        local manager = api.new(nil, { backend_id = "codex-acp", selection = { configValues = { model = "model-c" } } })
        f.flush()
        local frame = f.request("session/new")
        assert.are_not.equal(previous, manager)
        assert.are.equal(manager, Registry.current())
        assert.is_true(manager.widget:is_open())
        assert.are.equal("busy", manager.status_animation._state)
        assert.are.equal(manager.widget.win_nrs.input, vim.api.nvim_get_current_win())
        vim.cmd.stopinsert()
        assert.is_false(previous.widget:is_open())
        assert.are.equal(previous, Registry.get(previous.session_key))
        assert.are.equal(1, #vim.api.nvim_list_tabpages())
        f.client:_handle_message({ id = frame.id, result = { sessionId = "agency:" .. control.target_b.agentId, _meta = { agency = { version = 1,
            binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        assert.are.equal(manager, Registry.current())
        assert.is_true(manager.widget:is_open())
        assert.are.same(control.target_b, manager._agency_binding)
        assert.is_falsy(previous._destroyed)
    end)

    it("puts the previous session back when a session it starts fails", function()
        local Registry, original, logged = require("agentic.session_registry"), vim.notify, {}
        vim.notify = function(message) logged[#logged + 1] = message end
        local previous = f.manager
        local manager = api.new(nil, { backend_id = "codex-acp", selection = { configValues = { model = "model-c" } } })
        f.flush()
        assert.is_true(manager.widget:is_open())
        f.client:_handle_message({ id = f.request("session/new").id, error = { code = -32000, message = "the provider did not start" } })
        f.flush()
        vim.notify = original
        assert.is_true(manager._destroyed)
        assert.is_nil(Registry.get(manager.session_key))
        assert.are.equal(previous, Registry.current())
        assert.is_true(previous.widget:is_open())
        assert.are.equal(1, #logged)
    end)

    it("puts the previous session back when a session still loading is detached", function()
        local Registry, original, logged = require("agentic.session_registry"), vim.notify, {}
        vim.notify = function(message) logged[#logged + 1] = message end
        local previous = f.manager
        local manager = api.new(nil, { backend_id = "codex-acp", selection = { configValues = { model = "model-c" } } })
        f.flush()
        vim.cmd.stopinsert()
        assert.are.equal(manager, Registry.current())
        api.detach()
        f.flush()
        vim.notify = original
        assert.is_true(manager._destroyed)
        assert.are.equal(previous, Registry.current())
        assert.is_true(previous.widget:is_open())
        assert.is_falsy(previous._destroyed)
        assert.are.same({}, logged)
    end)

    it("keeps the previous session and reports it when a started session cannot be shown", function()
        local Registry = require("agentic.session_registry")
        local previous, show, started = f.manager, Registry.show_session, #Registry.list()
        Registry.show_session = function(key, opts)
            if key ~= previous.session_key then error("no room for the chat window") end
            return show(key, opts)
        end
        local ok, manager = pcall(api.new, nil, { backend_id = "codex-acp", selection = { configValues = { model = "model-c" } } })
        Registry.show_session = show
        f.flush()
        assert.is_true(ok, manager)
        assert.is_nil(manager)
        assert.are.equal(started, #Registry.list())
        assert.are.equal(previous, Registry.current())
        assert.is_true(previous.widget:is_open())
        assert.is_truthy(notifications[#notifications]:find("no room for the chat window", 1, true))
    end)

    it("leaves the session the user switched to when an earlier start fails", function()
        local Registry, control, original = require("agentic.session_registry"), require("fixtures.agency_control"), vim.notify
        vim.notify = function() end
        local previous = f.manager
        local failing = api.new(nil, { backend_id = "codex-acp", selection = { configValues = { model = "model-c" } } })
        f.flush()
        local new = f.request("session/new")
        local other = api.open(control.agent(control.target_b))
        f.flush()
        local load = f.request("session/load")
        f.client:_handle_message({ id = load.id, result = { sessionId = load.params.sessionId, _meta = { agency = { version = 1,
            binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        f.client:_handle_message({ id = new.id, error = { code = -32000, message = "the provider did not start" } })
        f.flush()
        vim.cmd.stopinsert()
        vim.notify = original
        assert.is_true(failing._destroyed)
        assert.are.equal(other, Registry.current())
        assert.is_true(other.widget:is_open())
        assert.is_false(previous.widget:is_open())
    end)

    it("reports a roster request that times out as unavailable and drops its late reply", function()
        local notify, warnings, outcomes = vim.notify, {}, {}
        vim.notify = function(message) warnings[#warnings + 1] = message end
        local start = #f.frames
        require("sodium.agency.roster").request("agency/roster", vim.empty_dict(), function(err) outcomes[#outcomes + 1] = err end, { timeout_ms = 10 })
        assert.is_true(vim.wait(1000, function() return #outcomes > 0 end, 5))
        local id = f.frames[start + 1].id
        assert.are.equal("agency/roster", f.frames[start + 1].method)
        f.client:_handle_message({ id = id, result = { state = "agents", handlerGeneration = vim.NIL, agents = {} } })
        f.flush()
        vim.notify = notify
        assert.are.equal(1, #outcomes)
        assert.are.equal("UNAVAILABLE", outcomes[1].code)
        assert.is_nil(f.client.callbacks[id])
        assert.are.same({}, warnings)
    end)

    it("detaches native views without cancelling or stopping providers", function()
        f.state("shared-turn", "running")
        local id = f.manager.session_id
        api.detach()
        f.flush()
        assert.is_true(f.manager._destroyed)
        assert.is_nil(require("agentic.session_registry").get(f.manager.session_key))
        local detached = {}
        for _, frame in ipairs(f.frames) do
            assert.is_not.equal("session/cancel", frame.method)
            assert.is_not.equal("agency/stop", frame.method)
            if frame.method == "agency/detach" then detached[#detached + 1] = frame.params.sessionId end
        end
        assert.are.same({ id }, detached)
    end)
end)