package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
dofile(vim.env.DOTFILES_TEST_ROOT .. "/home/.config/nvim/lua/sodium/plugins/agentic.lua").config()

describe("Agency session start and release", function()
    local f, control, Registry, adapter
    before_each(function()
        f = require("fixtures.agency_native").new()
        control, Registry, adapter =
            require("fixtures.agency_control"), require("agentic.session_registry"), require("sodium.agency")
    end)
    after_each(function()
        f.close()
    end)
    local function since(start, method)
        local found = {}
        for i = start + 1, #f.frames do
            if f.frames[i].method == method then
                found[#found + 1] = f.frames[i]
            end
        end
        return found
    end
    local function reply(frame, id, target, extra)
        f.client:_handle_message({
            id = frame.id,
            result = vim.tbl_extend(
                "force",
                {
                    sessionId = id,
                    configOptions = {},
                    availableCommands = {},
                    _meta = {
                        agency = {
                            version = 1,
                            binding = target,
                            backendId = "claude-agent-acp",
                            configuration = { configOptions = {}, availableCommands = {} },
                        },
                    },
                },
                extra or {}
            ),
        })
        f.flush()
    end

    it("detaches a created session whose manager was destroyed before the reply", function()
        local start = #f.frames
        local manager = adapter.new(nil, {
            cwd = vim.fn.getcwd(),
            backend_id = "claude-agent-acp",
            selection = { modeId = "default" },
        })
        f.flush()
        local frame = since(start, "session/new")[1]
        assert.are.equal("claude-agent-acp", frame.params._meta.agency.backendId)
        assert.are.same({ modeId = "default" }, frame.params._meta.agency.selection)
        assert.are.equal(vim.v.servername, frame.params._meta.agency.environment.NVIM)
        Registry.destroy(manager.session_key)
        f.flush()
        local id = "agency:" .. control.target_b.agentId
        reply(frame, id, control.target_b)
        assert.are.same(
            { { jsonrpc = "2.0", method = "agency/detach", params = { sessionId = id } } },
            since(start, "agency/detach")
        )
        assert.are.same({}, since(start, "session/cancel"))
        assert.is_nil(f.client.subscribers[id])
    end)

    it("detaches a session destroyed during its load and renders nothing from the late reply", function()
        local start = #f.frames
        local manager = adapter.open(control.agent(control.target_b))
        f.flush()
        local frame = since(start, "session/load")[1]
        assert.are.same({ version = 1, editor = vim.v.servername }, frame.params._meta.agency)
        local writes, write = 0, manager.message_writer.write_message
        manager.message_writer.write_message = function(...)
            writes = writes + 1
            return write(...)
        end
        Registry.destroy(manager.session_key)
        f.flush()
        assert.are.same(
            { { jsonrpc = "2.0", method = "agency/detach", params = { sessionId = frame.params.sessionId } } },
            since(start, "agency/detach")
        )
        f.client:_handle_message({
            method = "session/update",
            params = {
                sessionId = frame.params.sessionId,
                update = { sessionUpdate = "agent_message_chunk", content = { type = "text", text = "late" } },
            },
        })
        reply(
            frame,
            frame.params.sessionId,
            control.target_b,
            {
                _meta = {
                    agency = {
                        version = 1,
                        binding = control.target_b,
                        backendId = "claude-agent-acp",
                        historyTruncated = true,
                        configuration = { configOptions = {}, availableCommands = {} },
                    },
                },
            }
        )
        assert.are.equal(0, writes)
        assert.is_nil(manager._agency_binding)
        assert.are.equal(1, #since(start, "agency/detach"))
    end)

    it("applies slash commands, legacy models and the backend name from the attachment", function()
        local start = #f.frames
        local manager = adapter.open(control.agent(control.target_b))
        f.flush()
        local frame = since(start, "session/load")[1]
        local configuration = {
            configOptions = {},
            availableCommands = { { name = "review", description = "Review changes" } },
            models = {
                currentModelId = "opus",
                availableModels = { { modelId = "opus", name = "Opus", description = "" } },
            },
        }
        reply(
            frame,
            frame.params.sessionId,
            control.target_b,
            vim.tbl_extend("force", vim.deepcopy(configuration), {
                _meta = {
                    agency = {
                        version = 1,
                        binding = control.target_b,
                        backendId = "claude-agent-acp",
                        turnId = "turn-1",
                        configuration = configuration,
                    },
                },
            })
        )
        f.flush()
        assert.are.same(control.target_b, manager._agency_binding)
        assert.are.equal("turn-1", manager._agency_turn_id)
        local words = {}
        local commands = vim.api.nvim_buf_call(manager.widget.buf_nrs.input, require("agentic.states").getSlashCommands)
        for _, item in ipairs(commands) do
            words[#words + 1] = item.word
        end
        assert.are.same({ "review", "new" }, words)
        assert.are.equal("Opus", manager.config_options.legacy_agent_models:get_model("opus").name)
        assert.are.equal("claude-agent-acp", manager.session_state:get_provider_name())
        assert.are.equal("claude-agent-acp", manager.message_writer._provider_name)
    end)

    it("leaves a released manager collectable", function()
        local start = #f.frames
        local held = setmetatable({ adapter.open(control.agent(control.target_b)) }, { __mode = "v" })
        f.flush()
        local frame = since(start, "session/load")[1]
        reply(frame, frame.params.sessionId, control.target_b)
        f.flush()
        assert.are.same(control.target_b, held[1]._agency_binding)
        Registry.destroy(held[1].session_key)
        assert.is_true(vim.wait(1000, function()
            collectgarbage()
            collectgarbage()
            return held[1] == nil
        end, 10))
    end)

    it("inherits the predecessor's backend only when no backend is chosen", function()
        local start = #f.frames
        Registry.create("agency", { kind = "new", source_session_id = f.manager.session_id }, f.client)
        Registry.create("agency", { kind = "new", source_session_id = f.manager.session_id, meta = { backend_id = "codex-acp" } }, f.client)
        f.flush()
        local frames = since(start, "session/new")
        assert.are.equal(f.manager.session_id, frames[1].params._meta.agency.inheritSessionId)
        assert.is_nil(frames[2].params._meta.agency.inheritSessionId)
        assert.are.equal("codex-acp", frames[2].params._meta.agency.backendId)
    end)

    it("sends a new session's environment as text even when the Handler accepts embedded context", function()
        local client, start = f.client, #f.frames
        client.state, client.agent_capabilities, client._on_ready = "disconnected", nil, function() end
        client.transport.start = function()
            client.state = "connected"
        end
        client:_connect()
        client:_handle_message({
            id = since(start, "initialize")[1].id,
            result = {
                protocolVersion = 1,
                authMethods = {},
                agentCapabilities = { loadSession = true, promptCapabilities = { embeddedContext = true } },
            },
        })
        f.flush()
        assert.are.equal("ready", client.state)
        local manager = adapter.new(nil, { cwd = vim.fn.getcwd(), backend_id = "codex-acp" })
        f.flush()
        local id = "agency:" .. control.id(6)
        reply(
            since(start, "session/new")[1],
            id,
            { agentId = control.id(6), handlerGeneration = control.id(2), providerGeneration = control.id(7) }
        )
        vim.api.nvim_buf_set_lines(manager.widget.buf_nrs.input, 0, -1, false, { "Reply with exactly: ok" })
        manager.widget:_submit_input()
        local prompt = f.request("session/prompt").params.prompt
        assert.are.same({ type = "text", text = "Reply with exactly: ok" }, prompt[1])
        assert.are.equal("text", prompt[2].type)
        for _, block in ipairs(prompt) do
            assert.are_not.equal("resource", block.type)
        end
    end)

    it("announces one mode change when the backend reports modes both ways", function()
        local start = #f.frames
        local manager = adapter.open(control.agent(control.target_b))
        f.flush()
        local frame = since(start, "session/load")[1]
        local modes = { { id = "default", name = "Default" }, { id = "plan", name = "Plan" } }
        local configuration = {
            configOptions = { { id = "mode", name = "Mode", category = "mode", type = "select", currentValue = "plan",
                options = { { value = "default", name = "Default" }, { value = "plan", name = "Plan" } } } },
            modes = { currentModeId = "plan", availableModes = modes },
            availableCommands = {},
        }
        reply(frame, frame.params.sessionId, control.target_b, { _meta = { agency = { version = 1, binding = control.target_b,
            backendId = "claude-agent-acp", configuration = configuration } } })
        local notify, announced = vim.notify, {}
        vim.notify = function(message)
            if tostring(message):find("Mode changed to", 1, true) then announced[#announced + 1] = message end
        end
        local ok, failure = pcall(function()
            manager.config_options:handle_change("mode", "default")
            f.client:_handle_message({ id = since(start, "session/set_config_option")[1].id, result = {} })
            f.client:_handle_message({ method = "session/update", params = { sessionId = frame.params.sessionId,
                update = { sessionUpdate = "current_mode_update", currentModeId = "default" } } })
            f.flush()
        end)
        vim.notify = notify
        assert.is_true(ok, failure)
        assert.are.equal(1, #announced)
    end)
end)

describe("Agency focus reports", function()
    local f, focus, saved
    before_each(function()
        saved = { tmux = vim.env.TMUX, pane = vim.env.TMUX_PANE, system = vim.system }
        vim.env.TMUX, vim.env.TMUX_PANE = nil, nil
        _G.AgencyFocusState.session, _G.AgencyFocusState.window = nil, nil
        f = require("fixtures.agency_native").new()
        f.client.agent_capabilities._meta = { agency = { focus = true } }
        focus = require("sodium.agency.focus")
    end)
    after_each(function()
        f.close()
        vim.env.TMUX, vim.env.TMUX_PANE, vim.system = saved.tmux, saved.pane, saved.system
    end)
    local function reports()
        local found = {}
        for _, frame in ipairs(f.frames) do
            if frame.method == "agency/focus" then found[#found + 1] = frame.params end
        end
        return found
    end
    local function last() return reports()[#reports()] end
    local format = "#{session_attached}\t#{window_index}\t#{session_name}"
    local function stub_tmux(stdout, socket, pane)
        local called = false
        pane = pane or "%1"
        vim.env.TMUX, vim.env.TMUX_PANE = (socket or "/tmp/tmux-test/default") .. ",1,0", pane
        vim.system = function(cmd, _, on_exit)
            if vim.deep_equal(cmd, { "tmux", "display", "-p", "-t", pane, format }) then
                called = true
                vim.schedule(function() on_exit({ code = 0, stdout = stdout, stderr = "" }) end)
            end
            return {}
        end
        return function() return called end
    end
    it("a shown session is reported focused after FocusGained and unfocused after FocusLost", function()
        vim.api.nvim_exec_autocmds("FocusGained", {})
        assert.are.same({ f.manager.session_id }, last().sessionIds)
        vim.api.nvim_exec_autocmds("FocusLost", {})
        vim.wait(400)
        assert.are.same({}, last().sessionIds)
    end)
    it("a quick FocusLost then FocusGained sends no unfocused report", function()
        vim.api.nvim_exec_autocmds("FocusGained", {})
        local first = #reports()
        assert.are.same({ f.manager.session_id }, reports()[first].sessionIds)
        vim.api.nvim_exec_autocmds("FocusLost", {})
        vim.wait(50)
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(400)
        for i = first + 1, #reports() do
            assert.are_not.same({}, reports()[i].sessionIds)
        end
    end)
    it("an editor in an attached tmux session reports its shown session as soon as it gains focus", function()
        local called = stub_tmux("1\t1\tmain\n")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        assert.is_true(called())
        assert.are.same({ f.manager.session_id }, last().sessionIds)
    end)
    it("an editor in a detached tmux session reports no focused session", function()
        local called = stub_tmux("0\t1\tmain\n")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        focus.report()
        assert.is_true(called())
        for _, params in ipairs(reports()) do
            assert.are.same({}, params.sessionIds)
        end
    end)
    it("a second setup replaces the first timer", function()
        focus.setup()
        local first = _G.AgencyFocusTimer
        focus.setup()
        assert.is_true(first:is_closing())
        assert.are_not.equal(first, _G.AgencyFocusTimer)
        assert.is_true(_G.AgencyFocusTimer:is_active())
    end)
    it("a focused editor stays focused across an Agency reload", function()
        vim.api.nvim_exec_autocmds("FocusGained", {})
        local first = #reports()
        assert.are.same({ f.manager.session_id }, reports()[first].sessionIds)
        assert.is_true(require("sodium.agency.reload").reload_modules())
        focus = require("sodium.agency.focus")
        vim.wait(50)
        focus.report()
        for i = first + 1, #reports() do
            assert.are_not.same({}, reports()[i].sessionIds)
        end
        assert.are.same({ f.manager.session_id }, last().sessionIds)
    end)
    it("an editor that has not gained focus reports no focused session", function()
        focus.report()
        assert.are.same({}, last().sessionIds)
    end)
    it("a Handler without the focus capability gets no focus frames", function()
        f.client.agent_capabilities._meta = nil
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(50)
        assert.are.same({}, reports())
    end)
    it("the focus report carries the tmux location", function()
        stub_tmux("1\t3\tmain\n", "/tmp/tmux-501/default", "%7")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        assert.are.same({ tmux = { socket = "/tmp/tmux-501/default", pane = "%7", session = "main", window = 3 },
            nvim = vim.v.servername }, last().location)
    end)
    it("a session name ending in a space is kept whole", function()
        stub_tmux("1\t3\t\u{f019b} \n", "/tmp/tmux-501/default", "%7")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        assert.are.equal("\u{f019b} ", last().location.tmux.session)
    end)
    it("the location is reported without focus", function()
        stub_tmux("1\t3\tmain\n", "/tmp/tmux-501/default", "%7")
        focus.setup()
        vim.wait(200)
        assert.are.same({}, last().sessionIds)
        assert.are.equal("%7", last().location.tmux.pane)
        assert.are.equal(3, last().location.tmux.window)
    end)
    it("outside tmux the location has no tmux part", function()
        vim.api.nvim_exec_autocmds("FocusGained", {})
        assert.are.equal(vim.NIL, last().location.tmux)
        assert.are.equal(vim.v.servername, last().location.nvim)
    end)
    it("moving the pane to another window resends the report", function()
        stub_tmux("1\t3\tmain\n", "/tmp/tmux-501/default", "%7")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        assert.are.equal(3, last().location.tmux.window)
        local count = #reports()
        stub_tmux("1\t5\tmain\n", "/tmp/tmux-501/default", "%7")
        vim.api.nvim_exec_autocmds("FocusGained", {})
        vim.wait(200)
        assert.is_true(#reports() > count)
        assert.are.equal(5, last().location.tmux.window)
    end)
end)