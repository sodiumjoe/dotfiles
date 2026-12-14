package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
dofile(vim.env.DOTFILES_TEST_ROOT .. "/home/.config/nvim/lua/sodium/plugins/agentic.lua").config()

describe("Agency child permission prompts", function()
    local f, writer, timeouts
    local control = require("fixtures.agency_control")
    local CHILD, BOX = "1a2b3c4d-0000-4000-8000-000000000009", "climate-agency-0a1f"
    local RECEIVER, MESSAGE = "5e6f7a8b-0000-4000-8000-000000000011", "7f3e9a1c-0000-4000-8000-000000000010"
    local WITHDRAWN, UNKNOWN = "answered elsewhere or withdrawn", "outcome unknown: check :AgencyPermissions"
    before_each(function()
        f = require("fixtures.agency_native").new()
        writer, timeouts = f.manager.message_writer, {}
        local native = f.client.request_with_timeout
        f.client.request_with_timeout = function(self, method, params, timeout, callback)
            timeouts[#timeouts + 1] = { method = method, timeout = timeout }
            return native(self, method, params, timeout, callback)
        end
    end)
    after_each(function()
        f.close()
    end)
    local function ref(n, agent)
        return { hostId = string.rep("c", 64), target = { agentId = agent or CHILD, handlerGeneration = control.id(7), providerGeneration = control.id(8) },
            permissionId = "permission-" .. n, revision = 1 }
    end
    local function offer(n, fields)
        return vim.tbl_extend("force", { ref = ref(n), title = "Run tests " .. n, summary = "pay test //fees/...\nsecond line",
            options = { { optionId = "reject", name = "Reject once", kind = "reject_once" }, { optionId = "allow", name = "Allow once", kind = "allow_once" } },
            originCwd = "/work/child", toolCallId = "child-tool-" .. n, kind = vim.NIL, childId = CHILD, box = BOX }, fields or {})
    end
    local function id(n, agent)
        return "agency-child:" .. require("sodium.agency.permissions").key(ref(n, agent))
    end
    local function message(n)
        return offer(n, { ref = ref(n, RECEIVER), title = "Run query", childId = RECEIVER, childName = "hubble", box = "laptop", messageId = MESSAGE })
    end
    local function declare(messages)
        f.client.capabilities = { _meta = { agency = { childPermissions = true, messagePermissions = messages or nil } } }
    end
    local function push(offers, fields, manager)
        manager = manager or f.manager
        f.client:_handle_message({ method = "agency/child_permissions", params = vim.tbl_extend("force", { sessionId = manager.session_id,
            binding = vim.deepcopy(manager._agency_binding or control.target_a), offers = offers, more = {}, reason = vim.NIL }, fields or {}) })
        f.flush()
    end
    local function decisions()
        local found = {}
        for _, frame in ipairs(f.frames) do
            if frame.method == "agency/child_decide" then found[#found + 1] = frame end
        end
        return found
    end
    local function lines(buffer)
        return vim.api.nvim_buf_get_lines(buffer or writer.bufnr, 0, -1, false)
    end
    local function find(needle, buffer)
        for index, line in ipairs(lines(buffer)) do
            if line:find(needle, 1, true) then return index end
        end
    end
    local function count(needle)
        local n = 0
        for _, line in ipairs(lines()) do
            if line:find(needle, 1, true) then n = n + 1 end
        end
        return n
    end
    local function press(digit, buffer)
        for _, map in ipairs(vim.api.nvim_buf_get_keymap(buffer or writer.bufnr, "n")) do
            if map.lhs == digit and map.callback then
                map.callback()
                f.flush()
                return
            end
        end
        error("no mapping for " .. digit)
    end
    local function block(n, manager)
        return (manager or f.manager).message_writer.tool_call_blocks[id(n)]
    end
    local function has(n, line)
        return vim.tbl_contains(block(n).body or {}, line) and find(line) ~= nil
    end

    it("labels a named child's prompt with its name and short ID", function()
        push({ offer(1, { childName = "scout" }) })
        assert.is_not_nil(find("child scout (1a2b3c4d) · climate-agency-0a1f · Run tests 1"))
        assert.is_nil(find("child 1a2b3c4d · climate-agency-0a1f"))
    end)

    it("renders an offer as a pending block whose digit key sends the decision", function()
        push({ offer(1) })
        local header = find("child 1a2b3c4d · climate-agency-0a1f · Run tests 1")
        assert.is_not_nil(header)
        assert.are.equal("pending", block(1).status)
        assert.is_not_nil(find("pay test //fees/..."))
        assert.is_not_nil(f.manager.permission_manager.pending[id(1)])
        assert.are.equal(id(1), f.manager.permission_manager.focused_id)
        assert.is_nil(f.manager.chat_history.messages[1])
        press("1")
        local sent = decisions()
        assert.are.equal(1, #sent)
        assert.are.same({ sessionId = f.manager.session_id, ref = ref(1), optionId = "allow" }, sent[1].params)
        assert.are.same({ method = "agency/child_decide", timeout = 15000 }, timeouts[#timeouts])
    end)

    it("draws a child prompt beside a focused parent prompt and reaches it with the cycle key", function()
        f.client:_handle_message({ method = "session/update", params = { sessionId = f.manager.session_id,
            update = { sessionUpdate = "tool_call", toolCallId = "parent-tool", title = "Parent tool", kind = "other", status = "pending" } } })
        f.client:_handle_message({ id = "parent", method = "session/request_permission", params = {
            sessionId = f.manager.session_id, toolCall = { toolCallId = "parent-tool", title = "Parent tool", kind = "other", status = "pending" },
            options = { { optionId = "allow", name = "Allow", kind = "allow_once" } },
            _meta = { agency = { version = 1, binding = vim.deepcopy(f.manager._agency_binding), requestId = "parent" } } } })
        f.flush()
        local permissions = f.manager.permission_manager
        assert.are.equal("parent-tool", permissions.focused_id)
        push({ offer(1) })
        assert.is_not_nil(writer.tool_call_blocks["parent-tool"])
        assert.is_not_nil(block(1))
        assert.is_not_nil(permissions.pending[id(1)])
        assert.are.equal("parent-tool", permissions.focused_id)
        permissions:_cycle_focus(1)
        assert.are.equal(id(1), permissions.focused_id)
    end)

    it("withdraws an offer that left the set without sending a decision", function()
        push({ offer(1) })
        push({})
        assert.are.equal("failed", block(1).status)
        assert.is_true(has(1, WITHDRAWN))
        assert.is_nil(f.manager.permission_manager.pending[id(1)])
        assert.are.same({}, decisions())
    end)

    it("shows the set's reason when its offers are withdrawn", function()
        push({ offer(1) })
        push({}, { reason = "withdrawn: lost connection to the laptop" })
        assert.are.equal("failed", block(1).status)
        assert.is_true(has(1, "withdrawn: lost connection to the laptop"))
        assert.are.same({}, decisions())
    end)

    it("draws a set that arrived during a held replay below the replayed history", function()
        local manager = require("sodium.agency").open(control.agent(control.target_b))
        f.flush()
        local frame = f.request("session/load")
        local session = frame.params.sessionId
        for i = 1, 3 do
            f.client:_handle_message({ method = "session/update", params = { sessionId = session, _meta = { agency = { replay = true } },
                update = { sessionUpdate = "agent_message_chunk", content = { type = "text", text = "replayed answer " .. i } } } })
        end
        f.client:_handle_message({ method = "agency/child_permissions", params = { sessionId = session, binding = vim.deepcopy(control.target_b),
            offers = { offer(1) }, more = {}, reason = vim.NIL } })
        f.flush()
        assert.is_nil(block(1, manager))
        f.client:_handle_message({ id = frame.id, result = { sessionId = session, _meta = { agency = { version = 1, binding = control.target_b,
            backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        local buffer = manager.message_writer.bufnr
        local header = find("child 1a2b3c4d · climate-agency-0a1f · Run tests 1", buffer)
        assert.is_not_nil(header)
        assert.is_true(header > find("replayed answer 3", buffer))
        assert.is_not_nil(manager.permission_manager.pending[id(1)])
    end)

    it("sends nothing when the prompts are cleared and makes the prompt answerable on the next set", function()
        push({ offer(1) })
        f.manager.permission_manager:clear()
        f.flush()
        assert.is_nil(f.manager.permission_manager.pending[id(1)])
        assert.are.same({}, decisions())
        push({ offer(1) })
        assert.is_not_nil(f.manager.permission_manager.pending[id(1)])
        assert.are.equal(1, count("Run tests 1"))
        press("1")
        assert.are.equal(1, #decisions())
    end)

    it("keeps a pending child block and its buttons through an idle trim", function()
        local Trim = require("sodium.agency.trim")
        local limits = { Trim.LIMIT, Trim.TARGET, Trim.DELAY }
        Trim.LIMIT, Trim.TARGET, Trim.DELAY = 60, 40, 20
        local ok, err = pcall(function()
            local function turn(i)
                writer:write_message({ sessionUpdate = "user_message_chunk", content = { type = "text", text = "question " .. i } })
                f.client:_handle_message({ method = "session/update", params = { sessionId = f.manager.session_id,
                    update = { sessionUpdate = "agent_message_chunk", content = { type = "text", text = "answer " .. i .. ".1\nanswer " .. i .. ".2" } } } })
                f.flush()
            end
            for i = 1, 5 do turn(i) end
            push({ offer(1) })
            for i = 6, 16 do turn(i) end
            assert.is_true(vim.api.nvim_buf_line_count(writer.bufnr) > Trim.LIMIT)
            f.state("t16", "idle")
            assert.is_nil(find("question 2"))
            assert.is_not_nil(block(1))
            assert.is_not_nil(find("child 1a2b3c4d · climate-agency-0a1f · Run tests 1"))
            assert.is_not_nil(f.manager.permission_manager.pending[id(1)])
            assert.is_not_nil(writer:get_button_row(id(1), 1))
        end)
        Trim.LIMIT, Trim.TARGET, Trim.DELAY = unpack(limits)
        if not ok then error(err, 0) end
    end)

    it("renders a set that arrived before the load reply once the binding is adopted", function()
        local manager = require("sodium.agency").open(control.agent(control.target_b))
        f.flush()
        local frame = f.request("session/load")
        f.client:_handle_message({ method = "agency/child_permissions", params = { sessionId = frame.params.sessionId,
            binding = vim.deepcopy(control.target_b), offers = { offer(1) }, more = {}, reason = vim.NIL } })
        f.flush()
        assert.is_nil(block(1, manager))
        f.client:_handle_message({ id = frame.id, result = { sessionId = frame.params.sessionId, _meta = { agency = { version = 1,
            binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        assert.is_not_nil(block(1, manager))
        assert.is_not_nil(manager.permission_manager.pending[id(1)])
    end)

    it("renders a set held without a binding once session state names it", function()
        f.manager._agency_binding = nil
        push({ offer(1) })
        assert.is_nil(block(1))
        f.state("t1", "idle")
        assert.is_not_nil(block(1))
        assert.is_not_nil(f.manager.permission_manager.pending[id(1)])
    end)

    it("shows each decision outcome in the block", function()
        local rows = {
            { result = { state = "decided", outcome = "applied", optionId = "allow" }, status = "completed", line = "Allow once" },
            { result = { state = "decided", outcome = "elsewhere", optionId = "allow" }, status = "failed", line = WITHDRAWN },
            { error = { code = -32000, message = WITHDRAWN, data = { agency = { code = "INVALID", message = WITHDRAWN } } }, status = "failed", line = WITHDRAWN },
            { error = { code = -32000, message = "not your child", data = { agency = { code = "NOT_FOUND", message = "not your child" } } }, status = "failed", line = "not your child" },
            { error = { code = -32000, message = "this devbox is not connected to the laptop", data = { agency = { code = "UNAVAILABLE" } } }, status = "failed", line = "not connected to the laptop", retry = true },
            { result = { state = "decided", outcome = "unknown", optionId = "allow" }, status = "failed", line = UNKNOWN, retry = true },
            { error = { code = -32000, message = "box exploded", data = { agency = { code = "BOX_FAILED", message = "box exploded" } } }, status = "failed", line = UNKNOWN, retry = true },
            { error = { code = -32000, message = "child permissions are unavailable", data = { agency = { code = "UNAVAILABLE" } } }, status = "failed", line = UNKNOWN, retry = true },
            { error = { code = -32002, message = "agency/child_decide timed out" }, status = "failed", line = UNKNOWN, retry = true },
        }
        for n, row in ipairs(rows) do
            push({ offer(n) })
            press("1")
            local sent, shown = decisions(), count(row.line)
            assert.are.equal(n, #sent)
            f.client:_handle_message({ id = sent[n].id, result = row.result, error = row.error })
            f.flush()
            if row.retry then
                assert.are.equal(shown + 1, count(row.line), row.line)
                assert.are.equal("pending", block(n).status, row.line)
                assert.is_not_nil(f.manager.permission_manager.pending[id(n)], row.line)
            else
                assert.are.equal(row.status, block(n).status, row.line)
                assert.is_true(vim.tbl_contains(block(n).body, row.line), row.line)
                assert.is_nil(f.manager.permission_manager.pending[id(n)], row.line)
            end
        end
        push({})
        for n, row in ipairs(rows) do
            if not row.retry then
                assert.are.equal(row.status, block(n).status)
                assert.is_false(vim.tbl_contains(block(n).body, WITHDRAWN) and row.line ~= WITHDRAWN)
            end
        end
    end)

    it("makes a prompt whose decision had an unknown outcome answerable again at once", function()
        push({ offer(1) })
        press("1")
        f.client:_handle_message({ id = decisions()[1].id, result = { state = "decided", outcome = "unknown", optionId = "allow" } })
        f.flush()
        assert.is_not_nil(find(UNKNOWN))
        assert.are.equal("pending", block(1).status)
        assert.is_not_nil(f.manager.permission_manager.pending[id(1)])
        assert.are.equal(2, count("Run tests 1"))
        local last
        for index, line in ipairs(lines()) do
            if line:find("Run tests 1", 1, true) then last = index end
        end
        assert.is_true(find(UNKNOWN) < last)
        press("1")
        assert.are.equal(2, #decisions())
        f.client:_handle_message({ id = decisions()[2].id, result = { state = "decided", outcome = "applied", optionId = "allow" } })
        f.flush()
        assert.are.equal("completed", block(1).status)
        assert.is_nil(f.manager.permission_manager.pending[id(1)])
    end)

    it("renders a line for prompts beyond the pushed set", function()
        push({ offer(1) }, { more = { { childId = CHILD, box = BOX, count = 3 } } })
        local more = writer.tool_call_blocks["agency-child-more:" .. CHILD]
        assert.are.equal("pending", more.status)
        assert.is_not_nil(find("3 more prompts for this child: use :AgencyPermissions"))
        push({ offer(1) })
        assert.are.equal("completed", writer.tool_call_blocks["agency-child-more:" .. CHILD].status)
    end)

    it("does not draw a message offer for an editor that declared only child permissions", function()
        declare(false)
        push({ offer(1), message(2) }, { more = { { childId = RECEIVER, box = "laptop", count = 2, messageId = MESSAGE } } })
        assert.is_not_nil(find("child 1a2b3c4d · climate-agency-0a1f · Run tests 1"))
        assert.is_nil(find("message "))
        assert.are.equal(1, vim.tbl_count(f.manager.permission_manager.pending))
        assert.is_nil(writer.tool_call_blocks["agency-child-more:message:" .. MESSAGE])
    end)

    it("draws a message offer with its label and sends the decision", function()
        declare(true)
        push({ message(1) })
        assert.is_not_nil(find("message 7f3e9a1c · hubble · laptop · Run query"))
        assert.is_not_nil(f.manager.permission_manager.pending[id(1, RECEIVER)])
        press("1")
        local sent = decisions()
        assert.are.equal(1, #sent)
        assert.are.same({ sessionId = f.manager.session_id, ref = ref(1, RECEIVER), optionId = "allow" }, sent[1].params)
        f.client:_handle_message({ id = sent[1].id, error = { code = -32000, message = "not your child", data = { agency = { code = "NOT_FOUND", message = "not your child" } } } })
        f.flush()
        local drawn = writer.tool_call_blocks[id(1, RECEIVER)]
        assert.are.equal("failed", drawn.status)
        assert.is_true(vim.tbl_contains(drawn.body, "not your message"))
    end)

    it("reads the message capability from the session's own client without looking up the shared instance", function()
        declare(true)
        local Instances = require("agentic.acp.agent_instance")
        local native, lookups = Instances.get_instance, 0
        Instances.get_instance = function(...)
            lookups = lookups + 1
            return native(...)
        end
        local ok, err = pcall(push, { message(1) })
        Instances.get_instance = native
        assert(ok, err)
        assert.is_not_nil(find("message 7f3e9a1c · hubble · laptop · Run query"))
        assert.are.equal(0, lookups)
    end)

    it("keeps a message's overflow line apart from a child's", function()
        declare(true)
        push({}, { more = { { childId = CHILD, box = BOX, count = 2 }, { childId = CHILD, box = "laptop", count = 3, messageId = MESSAGE } } })
        assert.are.equal("pending", writer.tool_call_blocks["agency-child-more:" .. CHILD].status)
        assert.are.equal("pending", writer.tool_call_blocks["agency-child-more:message:" .. MESSAGE].status)
        assert.is_not_nil(find("2 more prompts for this child: use :AgencyPermissions"))
        assert.is_not_nil(find("3 more prompts for this message: use :AgencyPermissions"))
        push({}, { more = { { childId = CHILD, box = BOX, count = 2 } } })
        assert.are.equal("pending", writer.tool_call_blocks["agency-child-more:" .. CHILD].status)
        assert.are.equal("completed", writer.tool_call_blocks["agency-child-more:message:" .. MESSAGE].status)
    end)

    it("declares the child permission capability in initialize", function()
        local Transport, sent = require("agentic.acp.acp_transport"), {}
        local create = Transport.create_stdio_transport
        Transport.create_stdio_transport = function(_, callbacks)
            return { start = function() callbacks.on_state_change("connected") end,
                send = function(_, data) sent[#sent + 1] = vim.json.decode(data) end, stop = function() end }
        end
        local ok, err = pcall(function()
            require("sodium.agency.client").class:new({ name = "Agency", command = "true", args = {} }, function() end)
        end)
        Transport.create_stdio_transport = create
        assert.is_true(ok, err)
        assert.are.equal("initialize", sent[1].method)
        assert.is_true(sent[1].params.clientCapabilities._meta.agency.childPermissions)
    end)

    it("declares the message permission capability in initialize", function()
        local Transport, sent = require("agentic.acp.acp_transport"), {}
        local create = Transport.create_stdio_transport
        Transport.create_stdio_transport = function(_, callbacks)
            return { start = function() callbacks.on_state_change("connected") end,
                send = function(_, data) sent[#sent + 1] = vim.json.decode(data) end, stop = function() end }
        end
        local ok, err = pcall(function()
            require("sodium.agency.client").class:new({ name = "Agency", command = "true", args = {} }, function() end)
        end)
        Transport.create_stdio_transport = create
        assert.is_true(ok, err)
        assert.are.equal("initialize", sent[1].method)
        assert.is_true(sent[1].params.clientCapabilities._meta.agency.messagePermissions)
    end)
end)