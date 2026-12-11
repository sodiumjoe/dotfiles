package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
dofile(vim.env.DOTFILES_TEST_ROOT .. "/home/.config/nvim/lua/sodium/plugins/agentic.lua").config()

describe("Agency chat trimming", function()
    local f, writer, bufnr, Trim, limits, native_trim, prompt
    local user_header = string.format("## %s User", require("agentic.config").chat_icons.user)
    local MARKER = "󰁝 Earlier conversation hidden · <CR> to read the transcript"
    local function open(opts)
        f = require("fixtures.agency_native").new(opts)
        writer = f.manager.message_writer
        bufnr = writer.bufnr
        prompt = nil
    end
    before_each(function()
        Trim = require("sodium.agency.trim")
        limits, native_trim = { Trim.LIMIT, Trim.TARGET, Trim.DELAY }, Trim.trim
        Trim.LIMIT, Trim.TARGET, Trim.DELAY = 60, 40, 20
        open()
    end)
    after_each(function()
        Trim.LIMIT, Trim.TARGET, Trim.DELAY = unpack(limits)
        Trim.trim = native_trim
        f.close()
    end)
    local function deliver(update, replay, session)
        f.client:_handle_message({
            method = "session/update",
            params = {
                sessionId = session or f.manager.session_id,
                update = update,
                _meta = replay and { agency = { replay = true } } or nil,
            },
        })
    end
    local function chunk(text, kind)
        return { sessionUpdate = kind or "agent_message_chunk", content = { type = "text", text = text } }
    end
    local function lines(buf)
        return vim.api.nvim_buf_get_lines(buf or bufnr, 0, -1, false)
    end
    local function user(text)
        local count = vim.api.nvim_buf_line_count(bufnr)
        writer:write_message({ sessionUpdate = "user_message_chunk", content = { type = "text", text = text } })
        if not prompt then
            prompt = vim.list_slice(lines(), count + 2, vim.api.nvim_buf_line_count(bufnr))
        end
    end
    local function agent(text, kind)
        deliver(chunk(text, kind))
        f.flush()
    end
    local function answer(i, size)
        local text = {}
        for j = 1, size do
            text[j] = string.format("answer %d.%d", i, j)
        end
        return table.concat(text, "\n")
    end
    local function turns(from, to, size)
        for i = from, to do
            user("question " .. i)
            agent(answer(i, size or 2))
        end
    end
    local function body(id, size)
        local text = {}
        for j = 1, size do
            text[j] = string.format("%s line %d", id, j)
        end
        return text
    end
    local function tool(id, size, status)
        writer:write_tool_call_block({
            tool_call_id = id,
            kind = "other",
            argument = id,
            status = status or "completed",
            body = body(id, size or 8),
        })
    end
    local function tool_header(id)
        return string.format(" other(%s) ", id)
    end
    local function settle()
        vim.wait(Trim.DELAY * 4)
        f.flush()
    end
    local function is_header(line)
        return line == user_header or line:sub(1, #user_header + 3) == user_header .. " - "
    end
    local function headers(text, quoted)
        local rows = {}
        for index, line in ipairs(text) do
            if is_header(line) and line ~= quoted then
                rows[#rows + 1] = index - 1
            end
        end
        return rows
    end
    local function find(text, value)
        for index, line in ipairs(text) do
            if line == value then
                return index
            end
        end
    end
    local function markers(text)
        local count = 0
        for _, line in ipairs(text) do
            if line == MARKER then
                count = count + 1
            end
        end
        return count
    end
    local function assert_trimmed(before, after, pinned, quoted)
        pinned = pinned or prompt or {}
        local row = Trim.marker_row(bufnr)
        assert.are.equal(#pinned, row)
        assert.are.same(pinned, vim.list_slice(after, 1, row))
        assert.are.equal(MARKER, after[row + 1])
        assert.are.equal(1, markers(after))
        local kept = #after - row - 1
        local cut = #before - kept
        assert.are.same(vim.list_slice(before, cut + 1, #before), vim.list_slice(after, row + 2, #after))
        local above, previous = 0, nil
        local real = headers(before, quoted)
        for index, header in ipairs(real) do
            if header < cut and (#pinned == 0 or index > 1) then
                above, previous = above + 1, header
            end
        end
        if previous then
            assert.is_true(row + 1 + #before - previous >= Trim.TARGET)
        end
        return above, cut
    end

    it("trims whole oldest turns to under the target once the session goes idle", function()
        turns(1, 8, 2)
        local before = lines()
        assert.is_true(#before > Trim.LIMIT)
        f.state("t8", "idle")
        local after = lines()
        assert.is_true(#after < Trim.TARGET)
        local removed = assert_trimmed(before, after)
        assert.is_true(removed > 0)
        assert.is_true(is_header(after[Trim.marker_row(bufnr) + 2]))
        assert.is_true(vim.b[bufnr].agency_marker)
    end)

    it("keeps a single marker below the pinned prompt on a later trim", function()
        turns(1, 8, 2)
        f.state("t8", "idle")
        turns(9, 16, 2)
        local before = lines()
        f.state("t16", "idle")
        local after = lines()
        assert.is_true(#after < Trim.TARGET)
        assert.is_true(assert_trimmed(before, after) > 0)
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        assert.are.same({ 0, Trim.marker_row(bufnr) + 1 }, vim.list_slice(headers(after), 1, 2))
    end)

    it("does not cut at a header quoted inside an agent's code block", function()
        local quoted = user_header .. " - 2026-01-01 00:00:00"
        turns(1, 4, 2)
        user("question 5")
        agent(table.concat({ "```markdown", answer(5, 14), quoted, "quoted question", "```" }, "\n"))
        turns(6, 8, 2)
        local before = lines()
        local row = find(before, quoted) - 1
        local real = headers(before, quoted)
        local keep = #prompt + 1
        assert.is_true(keep + #before - row < Trim.TARGET)
        assert.is_true(keep + #before - real[5] >= Trim.TARGET)
        f.state("t8", "idle")
        local after = lines()
        local removed, cut = assert_trimmed(before, after, nil, quoted)
        assert.are.equal(4, removed)
        assert.are.equal(real[6], cut)
        assert.is_nil(find(after, quoted))
        assert.is_nil(find(after, "question 5"))
        assert.are.equal("question 6", after[Trim.marker_row(bufnr) + 4])
    end)

    it("keeps trimming after a tool body with an unbalanced fence", function()
        turns(1, 2, 2)
        deliver({
            sessionUpdate = "tool_call",
            toolCallId = "fence",
            title = "Fence",
            kind = "other",
            status = "completed",
            content = { { type = "content", content = { type = "text", text = "```\nunclosed" } } },
        })
        f.flush()
        settle()
        turns(3, 8, 2)
        f.state("t8", "idle")
        assert.is_true(vim.b[bufnr].agency_marker)
        turns(9, 16, 2)
        local before = lines()
        f.state("t16", "idle")
        assert.is_true(assert_trimmed(before, lines()) > 0)
    end)

    it("drops the writer's state for trimmed tool blocks", function()
        user("question 1")
        deliver({
            sessionUpdate = "tool_call",
            toolCallId = "old",
            title = "Old tool",
            kind = "other",
            status = "completed",
            content = { { type = "content", content = { type = "text", text = "old body" } } },
        })
        f.flush()
        settle()
        assert.is_truthy(writer.tool_call_blocks.old)
        turns(2, 9, 2)
        f.state("t9", "idle")
        local row = Trim.marker_row(bufnr)
        assert.are.equal(#prompt, row)
        local blocks = require("agentic.ui.tool_call_blocks").NS_TOOL_BLOCKS
        assert.are.same({}, vim.api.nvim_buf_get_extmarks(bufnr, blocks, { 0, 0 }, { row + 1, -1 }, {}))
        assert.is_nil(writer.tool_call_blocks.old)
        local top = vim.list_slice(lines(), 1, row + 2)
        deliver({ sessionUpdate = "tool_call_update", toolCallId = "old", title = "Late title", status = "failed" })
        f.flush()
        assert.are.same(top, vim.list_slice(lines(), 1, row + 2))
    end)

    it("does nothing when no whole turn can be removed", function()
        writer:write_structural_message(chunk(answer(0, 30)))
        user("question 1")
        agent(answer(1, 40))
        local before = lines()
        local real = headers(before)
        assert.are.equal(1, #real)
        assert.is_true(#before > Trim.LIMIT)
        assert.is_true(#before - real[1] <= Trim.LIMIT and 1 + #before - real[1] >= Trim.TARGET)
        f.state("t1", "idle")
        assert.are.same(before, lines())
        assert.is_nil(Trim.marker_row(bufnr))
        assert.is_nil(vim.b[bufnr].agency_marker)
    end)

    it("cuts inside a run at the start of a finished tool block", function()
        user("question 1")
        for i = 1, 8 do
            tool("t" .. i)
        end
        local before = lines()
        assert.is_true(#before > Trim.LIMIT)
        assert.are.equal(1, #headers(before))
        settle()
        local after = lines()
        assert.is_true(#after < Trim.TARGET)
        assert_trimmed(before, after)
        local row = Trim.marker_row(bufnr)
        local first = after[row + 2]:match("^ other%((t%d)%) $")
        assert.is_truthy(first)
        local kept = 0
        for i = 1, 8 do
            local id = "t" .. i
            local at = find(after, tool_header(id))
            if at then
                kept = kept + 1
                assert.is_truthy(writer.tool_call_blocks[id])
                assert.are.equal(at - 1, writer:_get_block_start_row(id))
            else
                assert.is_nil(writer.tool_call_blocks[id])
            end
        end
        assert.is_true(kept > 0 and kept < 8)
    end)

    it("pins the session's first prompt above the marker", function()
        local intro = lines()
        turns(1, 8, 2)
        f.state("t8", "idle")
        local after = lines()
        assert.are.equal(4, #prompt)
        assert.is_true(is_header(prompt[1]))
        assert.are.same({ "", "question 1", "" }, vim.list_slice(prompt, 2, 4))
        assert.are.same(prompt, vim.list_slice(after, 1, 4))
        assert.are.equal(MARKER, after[5])
        assert.are.equal(4, Trim.marker_row(bufnr))
        assert.is_true(#intro > 2)
        assert.is_nil(find(after, intro[1]))
        assert.is_nil(find(after, intro[2]))
    end)

    it("keeps the pinned prompt across later trims", function()
        for round = 0, 2 do
            turns(round * 8 + 1, round * 8 + 8, 2)
            local before = lines()
            f.state("t" .. round, "idle")
            local after = lines()
            assert_trimmed(before, after)
            assert.are.same(prompt, vim.list_slice(after, 1, #prompt))
            assert.is_nil(find(after, string.format("answer %d.1", round * 8 + 1)))
        end
    end)

    it("pins a multi-line first prompt whole", function()
        user("first line\nsecond line\n\nfourth line")
        agent(answer(1, 2))
        turns(2, 9, 2)
        f.state("t9", "idle")
        local after = lines()
        assert.are.same({ "", "first line", "second line", "", "fourth line", "" }, vim.list_slice(prompt, 2, 7))
        assert.are.same(prompt, vim.list_slice(after, 1, #prompt))
        assert.are.equal(MARKER, after[#prompt + 1])
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
    end)

    it("puts the marker on line 1 when the buffer has no prompt", function()
        for i = 1, 8 do
            deliver({
                sessionUpdate = "tool_call",
                toolCallId = "r" .. i,
                title = "r" .. i,
                kind = "other",
                status = "completed",
                content = {
                    { type = "content", content = { type = "text", text = table.concat(body("r" .. i, 8), "\n") } },
                },
            }, true)
        end
        f.flush()
        settle()
        local after = lines()
        assert.are.equal(0, Trim.marker_row(bufnr))
        assert.are.equal(MARKER, after[1])
        assert.are.equal(1, markers(after))
        assert.is_truthy(after[2]:match("^ other%(r%d%) $"))
        assert.is_true(#after < Trim.TARGET)
    end)

    it("never pins a prompt written after an unpinned trim", function()
        for i = 1, 8 do
            tool("t" .. i)
        end
        settle()
        assert.are.equal(0, Trim.marker_row(bufnr))
        turns(1, 8, 2)
        f.state("t8", "idle")
        local after = lines()
        assert.are.equal(0, Trim.marker_row(bufnr))
        assert.are.equal(MARKER, after[1])
        assert.are.equal(1, markers(after))
        assert.is_nil(find(after, "question 1"))
        local chat = f.manager.widget.win_nrs.chat
        vim.api.nvim_set_current_win(chat)
        vim.api.nvim_win_set_cursor(chat, { 1, 0 })
        vim.fn.maparg("<CR>", "n", false, true).callback()
        assert.is_true(vim.wait(1000, function()
            return pcall(f.request, "agency/transcript")
        end))
    end)

    it("pins nothing after a reattach with truncated history", function()
        local control = require("fixtures.agency_control")
        local start = #f.frames
        local manager = require("sodium.agency").open(control.agent(control.target_b))
        f.flush()
        local frame
        for i = start + 1, #f.frames do
            if f.frames[i].method == "session/load" then
                frame = f.frames[i]
            end
        end
        local id = frame.params.sessionId
        for i = 1, 8 do
            deliver(chunk("question " .. i, "user_message_chunk"), true, id)
            deliver(chunk(answer(i, 2)), true, id)
        end
        f.client:_handle_message({
            id = frame.id,
            result = {
                sessionId = id,
                _meta = {
                    agency = {
                        version = 1,
                        binding = control.target_b,
                        backendId = "codex-acp",
                        historyTruncated = true,
                        configuration = { configOptions = {}, availableCommands = {} },
                    },
                },
            },
        })
        f.flush()
        local buf = manager.message_writer.bufnr
        local after = lines(buf)
        assert.is_true(manager._agency_history_truncated)
        assert.are.equal(0, Trim.marker_row(buf))
        assert.is_false(vim.b[buf].agency_pinned)
        assert.are.equal(MARKER, after[1])
        assert.is_nil(find(after, "question 1"))
        assert.is_true(#after < Trim.TARGET)
    end)

    it("writes only the tail of a long reattach replay below the pinned first prompt, before later live output", function()
        local control = require("fixtures.agency_control")
        local start = #f.frames
        local manager = require("sodium.agency").open(control.agent(control.target_b))
        f.flush()
        local frame
        for i = start + 1, #f.frames do
            if f.frames[i].method == "session/load" then
                frame = f.frames[i]
            end
        end
        local id = frame.params.sessionId
        for i = 1, 30 do
            deliver(chunk("question " .. i, "user_message_chunk"), true, id)
            deliver(chunk(answer(i, 2)), true, id)
        end
        local buf = manager.message_writer.bufnr
        local most = vim.api.nvim_buf_line_count(buf)
        vim.api.nvim_buf_attach(buf, false, {
            on_lines = function(_, changed)
                most = math.max(most, vim.api.nvim_buf_line_count(changed))
            end,
        })
        f.client:_handle_message({
            id = frame.id,
            result = {
                sessionId = id,
                _meta = {
                    agency = {
                        version = 1,
                        binding = control.target_b,
                        backendId = "codex-acp",
                        configuration = { configOptions = {}, availableCommands = {} },
                    },
                },
            },
        })
        deliver(chunk("live after reply"), false, id)
        f.flush()
        local after = lines(buf)
        local row = Trim.marker_row(buf)
        assert.is_true(vim.b[buf].agency_pinned)
        assert.are.equal(MARKER, after[row + 1])
        assert.is_true(find(after, "question 1") <= row)
        assert.is_nil(find(after, "question 2"))
        assert.is_true(find(after, "question 30") > row + 1)
        local live
        for index, line in ipairs(after) do
            if line:find("live after reply", 1, true) then
                live = index
            end
        end
        assert.is_true(live > find(after, "question 30"))
        assert.is_true(find(after, "answer 30.1") > find(after, "question 30"))
        assert.is_true(is_header(after[row + 2]))
        local first = tonumber(after[row + 4]:match("^question (%d+)$"))
        assert.is_true(first > 1)
        assert.is_true(find(after, "answer " .. first .. ".1") > row + 4)
        assert.are.equal(1, markers(after))
        assert.is_true(most < Trim.TARGET)
    end)

    it("pins nothing when an idle state arrives before a reattach reports truncated history", function()
        local control = require("fixtures.agency_control")
        local start = #f.frames
        local manager = require("sodium.agency").open(control.agent(control.target_b))
        f.flush()
        local frame
        for i = start + 1, #f.frames do
            if f.frames[i].method == "session/load" then
                frame = f.frames[i]
            end
        end
        local id = frame.params.sessionId
        for i = 1, 8 do
            deliver(chunk("question " .. i, "user_message_chunk"), true, id)
            deliver(chunk(answer(i, 2)), true, id)
        end
        f.flush()
        local buf = manager.message_writer.bufnr
        assert.is_nil(find(lines(buf), "question 1"))
        f.client:_handle_message({
            method = "agency/session_state",
            params = { sessionId = id, binding = control.target_b, turnId = "t8", state = "idle" },
        })
        f.flush()
        assert.is_nil(Trim.marker_row(buf))
        assert.is_nil(vim.b[buf].agency_pinned)
        f.client:_handle_message({
            id = frame.id,
            result = {
                sessionId = id,
                _meta = {
                    agency = {
                        version = 1,
                        binding = control.target_b,
                        backendId = "codex-acp",
                        historyTruncated = true,
                        configuration = { configOptions = {}, availableCommands = {} },
                    },
                },
            },
        })
        f.flush()
        local after = lines(buf)
        assert.are.equal(0, Trim.marker_row(buf))
        assert.is_false(vim.b[buf].agency_pinned)
        assert.are.equal(MARKER, after[1])
        assert.is_nil(find(after, "question 1"))
    end)

    it("trims on idle in a session attached before the adoption flag existed", function()
        f.manager._agency_adopting = nil
        assert.is_nil(f.manager._agency_first_prompt_pending)
        assert.is_nil(f.manager._agency_first_prompt_known)
        assert.is_nil(f.manager._agency_first_prompt_failed)
        turns(1, 8, 2)
        local before = lines()
        f.state("t8", "idle")
        local after = lines()
        assert.is_true(#after < Trim.TARGET)
        assert.is_true(assert_trimmed(before, after) > 0)
    end)

    it("moves only cursors in the removed range to the marker", function()
        turns(1, 8, 2)
        local chat = f.manager.widget.win_nrs.chat
        local other = vim.api.nvim_open_win(bufnr, false, { split = "below", win = chat })
        f.flush()
        vim.api.nvim_win_set_cursor(chat, { find(lines(), "question 1"), 0 })
        vim.api.nvim_win_set_cursor(other, { find(lines(), "answer 2.1"), 0 })
        assert.are.equal(0, Trim.trim(f.manager, { idle = true }))
        assert.is_truthy(find(lines(), "answer 2.1"))
        f.flush()
        assert.is_true(f.manager._agency_first_prompt_failed)
        assert.is_true(vim.b[bufnr].agency_marker)
        assert.is_nil(find(lines(), "answer 2.1"))
        assert.are.equal(
            "question 1",
            vim.api.nvim_buf_get_lines(
                bufnr,
                vim.api.nvim_win_get_cursor(chat)[1] - 1,
                vim.api.nvim_win_get_cursor(chat)[1],
                false
            )[1]
        )
        assert.are.equal(Trim.marker_row(bufnr) + 1, vim.api.nvim_win_get_cursor(other)[1])
        vim.api.nvim_win_close(other, true)
    end)

    it("trims below a tool block left unfinished by an earlier turn", function()
        user("question 1")
        tool("stale", 2, "in_progress")
        agent(answer(1, 2))
        turns(2, 9, 2)
        tool("done", 2)
        settle()
        local after = lines()
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        assert.is_nil(find(after, tool_header("stale")))
        assert.is_nil(find(after, "question 2"))
        user("question 10")
        tool("stale2", 2, "in_progress")
        agent(answer(10, 2))
        turns(11, 18, 2)
        f.state("t18", "idle")
        after = lines()
        assert.is_nil(find(after, tool_header("stale2")))
        assert.is_nil(find(after, "question 10"))
        assert.is_true(#after < Trim.TARGET)
    end)

    it("cuts only above an unfinished tool block in the current run", function()
        user("question 1")
        for i = 1, 4 do
            tool("a" .. i)
        end
        tool("wait", 2, "pending")
        for i = 1, 6 do
            tool("b" .. i)
        end
        local before = lines()
        local wait = find(before, tool_header("wait"))
        assert.is_true(#before - wait > Trim.LIMIT)
        settle()
        local after = lines()
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        assert.are.equal(tool_header("a4"), after[#prompt + 2])
        assert.are.same(vim.list_slice(before, wait, #before), vim.list_slice(after, #after - (#before - wait), #after))
        assert.is_truthy(writer.tool_call_blocks.wait)
        assert.is_true(#after > Trim.LIMIT)
    end)

    it("trims after a tool call that arrives already finished", function()
        turns(1, 8, 2)
        assert.is_true(#lines() > Trim.LIMIT)
        settle()
        assert.is_nil(Trim.marker_row(bufnr))
        deliver({
            sessionUpdate = "tool_call",
            toolCallId = "final",
            title = "Final",
            kind = "other",
            status = "completed",
            content = { { type = "content", content = { type = "text", text = "done" } } },
        })
        f.flush()
        settle()
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        assert.is_true(#lines() < Trim.TARGET)
    end)

    it("runs one trim for a burst of completions and none for a destroyed session", function()
        local calls = 0
        Trim.trim = function(...)
            calls = calls + 1
            return native_trim(...)
        end
        user("question 1")
        for i = 1, 20 do
            tool("t" .. i, 2)
        end
        settle()
        local requests = 0
        for _, frame in ipairs(f.frames) do
            if frame.method == "agency/first-prompt" then
                requests = requests + 1
            end
        end
        assert.are.equal(1, requests)
        assert.are.equal(2, calls)
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        tool("last", 2)
        require("agentic.session_registry").destroy(f.manager.session_key)
        settle()
        assert.are.equal(2, calls)
    end)

    it("trims a replayed single-turn chat at tool blocks on the replay flush", function()
        Trim.DELAY = 60000
        for i = 1, 8 do
            deliver({
                sessionUpdate = "tool_call",
                toolCallId = "r" .. i,
                title = "r" .. i,
                kind = "other",
                status = "completed",
                content = {
                    { type = "content", content = { type = "text", text = table.concat(body("r" .. i, 8), "\n") } },
                },
            }, true)
        end
        f.flush()
        local after = lines()
        assert.are.equal(0, Trim.marker_row(bufnr))
        assert.is_true(#after < Trim.TARGET)
        assert.is_nil(find(after, " other(r1) "))
    end)

    it("keeps streaming into an active thinking block after a cut above it", function()
        user("question 1")
        for i = 1, 8 do
            tool("t" .. i)
        end
        writer:write_message_chunk(chunk("thought one", "agent_thought_chunk"))
        settle()
        assert.are.equal(#prompt, Trim.marker_row(bufnr))
        writer:write_message_chunk(chunk("\nthought two", "agent_thought_chunk"))
        local text = lines()
        local first = find(text, require("agentic.config").message_icons.thinking .. " thought one")
        assert.is_truthy(first)
        assert.are.equal("thought two", text[first + 1])
        local thinking = vim.api.nvim_get_namespaces().agentic_thinking
        local mark =
            vim.api.nvim_buf_get_extmark_by_id(bufnr, thinking, writer._thinking_extmark_id, { details = true })
        assert.are.equal(first - 1, mark[1])
        assert.are.equal(first, mark[3].end_row)
    end)

    it("keeps the reader's view on the same text when lines above are removed", function()
        turns(1, 8, 2)
        local win = f.manager.widget.win_nrs.chat
        local before = lines()
        local cursor = find(before, "answer 7.1")
        local top, line
        vim.api.nvim_win_call(win, function()
            vim.api.nvim_win_set_cursor(win, { cursor, 0 })
            vim.fn.winrestview({ topline = cursor - 2 })
            top = vim.fn.getline(vim.fn.line("w0"))
        end)
        f.state("t8", "idle")
        assert.is_true(vim.b[bufnr].agency_marker)
        vim.api.nvim_win_call(win, function()
            assert.are.equal(top, vim.fn.getline(vim.fn.line("w0")))
            line = vim.fn.getline(".")
        end)
        assert.are.equal("answer 7.1", line)
    end)

    it("keeps a thinking fold in a kept turn closed over the same text", function()
        turns(1, 7, 2)
        user("question 8")
        agent("kept first\nkept second", "agent_thought_chunk")
        agent("kept answer")
        f.state("t8", "idle")
        assert.is_true(vim.b[bufnr].agency_marker)
        local first = find(lines(), require("agentic.config").message_icons.thinking .. " kept first")
        vim.api.nvim_win_call(f.manager.widget.win_nrs.chat, function()
            assert.are.equal(first, vim.fn.foldclosed(first))
            assert.are.equal(first + 1, vim.fn.foldclosedend(first))
        end)
    end)

    it("trims after a replay batch is flushed", function()
        for i = 1, 8 do
            deliver(chunk("question " .. i, "user_message_chunk"), true)
            deliver(chunk(answer(i, 2)), true)
        end
        f.flush()
        local after = lines()
        assert.is_true(#after < Trim.TARGET)
        assert.are.same({ user_header, "", "question 1", "" }, vim.list_slice(after, 1, 4))
        assert.are.equal(4, Trim.marker_row(bufnr))
        assert.are.equal(MARKER, after[5])
        assert.is_true(is_header(after[6]))
    end)

    describe("with the Handler's first prompt", function()
        local control = require("fixtures.agency_control")
        before_each(function()
            f.close()
            open({ first_prompt = "manual" })
        end)
        local function reply(body, frame)
            frame = frame or f.request("agency/first-prompt")
            f.client:_handle_message(vim.tbl_extend("force", { id = frame.id }, body))
            f.flush()
        end
        local function first(text, agent)
            return { result = { state = "first-prompt", agentId = agent or control.target_a.agentId, text = text } }
        end
        local function replay(opening)
            for i = 1, 8 do
                deliver(chunk(i == 1 and opening or "question " .. i, "user_message_chunk"), true)
                deliver(chunk(answer(i, 2)), true)
            end
            f.flush()
        end
        local function held()
            assert.is_true(#lines() > Trim.LIMIT)
            assert.is_nil(Trim.marker_row(bufnr))
            assert.is_nil(vim.b[bufnr].agency_marker)
            assert.is_truthy(f.manager._agency_first_prompt_pending)
        end
        local function requests()
            local count = 0
            for _, frame in ipairs(f.frames) do
                if frame.method == "agency/first-prompt" then
                    count = count + 1
                end
            end
            return count
        end
        local function reattach()
            local moved = vim.deepcopy(control.target_a)
            moved.handlerGeneration, moved.providerGeneration = control.id(20), control.id(21)
            local row = control.agent(moved)
            row.record.definition.cwd = vim.fn.getcwd()
            local target = require("sodium.agency.rebind").reattach(f.manager, row)
            f.flush()
            f.client:_handle_message({
                id = f.request("session/load").id,
                result = {
                    sessionId = "agency:" .. moved.agentId,
                    _meta = {
                        agency = {
                            version = 1,
                            binding = moved,
                            backendId = "codex-acp",
                            configuration = { configOptions = {}, availableCommands = {} },
                        },
                    },
                },
            })
            f.flush()
            return target
        end

        it("pins the Handler's first prompt over a replay that begins at a later prompt", function()
            replay("ok what's next")
            held()
            assert.are.same({ agentId = control.target_a.agentId }, f.request("agency/first-prompt").params)
            reply(first("why does this happen"))
            local after = lines()
            assert.are.same({ user_header, "", "why does this happen", "" }, vim.list_slice(after, 1, 4))
            assert.are.equal(MARKER, after[5])
            assert.are.equal(4, Trim.marker_row(bufnr))
            assert.is_true(vim.b[bufnr].agency_pinned)
            assert.is_nil(f.manager._agency_first_prompt_pending)
            assert.is_nil(find(after, "ok what's next"))
            assert.is_true(is_header(after[6]))
            assert.is_true(#after < Trim.TARGET)
        end)

        it("keeps the Handler's pin across later trims without asking again", function()
            replay("ok what's next")
            reply(first("why does this happen"))
            local pinned = { user_header, "", "why does this happen", "" }
            turns(9, 16, 2)
            local before = lines()
            f.state("t16", "idle")
            local after = lines()
            assert.is_true(assert_trimmed(before, after, pinned) > 0)
            assert.are.same(pinned, vim.list_slice(after, 1, 4))
            assert.are.equal(1, requests())
        end)

        it("falls back to the prompt in the buffer when the Handler does not serve the first prompt", function()
            replay("ok what's next")
            held()
            reply({ error = { code = -32601, message = "Method not found" } })
            local after = lines()
            assert.is_true(f.manager._agency_first_prompt_failed)
            assert.is_nil(f.manager._agency_first_prompt_known)
            assert.are.same({ user_header, "", "ok what's next", "" }, vim.list_slice(after, 1, 4))
            assert.are.equal(MARKER, after[5])
            assert.are.equal(4, Trim.marker_row(bufnr))
        end)

        it("falls back to the prompt in the buffer when the first prompt request times out", function()
            replay("ok what's next")
            held()
            reply({ error = { code = f.client.ERROR_CODES.TIMEOUT_ERROR, message = "agency/first-prompt timed out" } })
            local after = lines()
            assert.is_true(f.manager._agency_first_prompt_failed)
            assert.are.same({ user_header, "", "ok what's next", "" }, vim.list_slice(after, 1, 4))
            assert.are.equal(MARKER, after[5])
        end)

        it("pins nothing when the Handler has no first prompt", function()
            replay("ok what's next")
            reply(first(nil))
            local after = lines()
            assert.is_true(f.manager._agency_first_prompt_known)
            assert.is_nil(f.manager._agency_first_prompt)
            assert.are.equal(0, Trim.marker_row(bufnr))
            assert.is_false(vim.b[bufnr].agency_pinned)
            assert.are.equal(MARKER, after[1])
            assert.is_nil(find(after, "ok what's next"))
        end)

        it("pins nothing when the Handler's first prompt is too long to pin", function()
            replay("ok what's next")
            local long = {}
            for i = 1, Trim.TARGET do
                long[i] = "long line " .. i
            end
            reply(first(table.concat(long, "\n")))
            local after = lines()
            assert.are.equal(0, Trim.marker_row(bufnr))
            assert.is_false(vim.b[bufnr].agency_pinned)
            assert.are.equal(MARKER, after[1])
            assert.is_nil(find(after, "long line 1"))
            assert.is_true(#after < Trim.TARGET)
        end)

        it("pins a multi-line first prompt with a fenced code block whole", function()
            replay("ok what's next")
            reply(first("look at this\n```lua\nlocal x = 1\n\nreturn x\n```\nwhy does it fail"))
            local after = lines()
            assert.are.same({
                user_header,
                "",
                "look at this",
                "```lua",
                "local x = 1",
                "",
                "return x",
                "```",
                "why does it fail",
                "",
            }, vim.list_slice(after, 1, 10))
            assert.are.equal(MARKER, after[11])
            assert.are.equal(10, Trim.marker_row(bufnr))
        end)

        it("closes an unclosed code fence in the pinned first prompt", function()
            replay("ok what's next")
            reply(first("run this\n~~~sh\nmake test"))
            local after = lines()
            assert.are.same(
                { user_header, "", "run this", "~~~sh", "make test", "~~~", "" },
                vim.list_slice(after, 1, 7)
            )
            assert.are.equal(MARKER, after[8])
            assert.are.equal(7, Trim.marker_row(bufnr))
        end)

        it("pins the first prompt of a new session once it is trimmed", function()
            require("sodium.agency").new(nil, { backend_id = "codex-acp" })
            f.flush()
            local target = control.target_b
            f.client:_handle_message({
                id = f.request("session/new").id,
                result = {
                    sessionId = "agency:" .. target.agentId,
                    _meta = {
                        agency = {
                            version = 1,
                            binding = target,
                            backendId = "codex-acp",
                            configuration = { configOptions = {}, availableCommands = {} },
                        },
                    },
                },
            })
            f.flush()
            local manager = require("agentic.session_registry").current()
            assert.are.same(target, manager._agency_binding)
            f.manager, writer, bufnr = manager, manager.message_writer, manager.message_writer.bufnr
            assert.are.equal(0, requests())
            turns(1, 8, 2)
            assert.are.equal(0, Trim.trim(manager, { idle = true }))
            f.flush()
            held()
            local frame = f.request("agency/first-prompt")
            assert.are.same({ agentId = target.agentId }, frame.params)
            reply(first("question 1", target.agentId), frame)
            local after = lines()
            assert.are.same({ user_header, "", "question 1", "" }, vim.list_slice(after, 1, 4))
            assert.are.equal(MARKER, after[5])
            assert.are.equal(4, Trim.marker_row(bufnr))
            assert.is_true(#after < Trim.TARGET)
        end)

        it("cuts past an unfinished tool block of the run when the idle trim sent the request", function()
            user("question 1")
            for i = 1, 4 do
                tool("a" .. i)
            end
            tool("wait", 2, "pending")
            for i = 1, 6 do
                tool("b" .. i)
            end
            assert.are.equal(0, Trim.trim(f.manager, { idle = true }))
            f.flush()
            held()
            reply(first("why does this happen"))
            local after = lines()
            assert.are.equal(4, Trim.marker_row(bufnr))
            assert.is_nil(find(after, tool_header("wait")))
            assert.is_true(#after < Trim.TARGET)
        end)

        it("leaves a buffer unchanged when the pin would be longer than the cut", function()
            user("question 1")
            agent(answer(1, 1))
            user("question 2")
            agent(answer(2, 100))
            f.state("t2", "idle")
            held()
            local before = lines()
            reply(first(table.concat(body("prompt", 20), "\n")))
            assert.are.same(before, lines())
            assert.is_nil(Trim.marker_row(bufnr))
        end)

        it("keeps the reader's view when the pin is inserted above the kept content", function()
            turns(1, 8, 2)
            local win = f.manager.widget.win_nrs.chat
            local cursor = find(lines(), "answer 7.1")
            local top
            vim.api.nvim_win_call(win, function()
                vim.api.nvim_win_set_cursor(win, { cursor, 0 })
                vim.fn.winrestview({ topline = cursor - 2 })
                top = vim.fn.getline(vim.fn.line("w0"))
            end)
            f.state("t8", "idle")
            held()
            reply(first("first line\nsecond line\nthird line"))
            assert.are.equal(6, Trim.marker_row(bufnr))
            assert.is_nil(find(lines(), "answer 1.1"))
            vim.api.nvim_win_call(win, function()
                assert.are.equal(top, vim.fn.getline(vim.fn.line("w0")))
                assert.are.equal("answer 7.1", vim.fn.getline("."))
            end)
        end)

        it("writes nothing when the first prompt arrives after the session was destroyed", function()
            turns(1, 8, 2)
            f.state("t8", "idle")
            held()
            local manager, frame = f.manager, f.request("agency/first-prompt")
            require("agentic.session_registry").destroy(manager.session_key)
            f.flush()
            vim.v.errmsg = ""
            reply(first("question 1"), frame)
            assert.are.equal("", vim.v.errmsg)
            assert.is_true(manager._destroyed)
            assert.is_nil(manager._agency_first_prompt_known)
            assert.is_nil(manager._agency_first_prompt)
            assert.is_truthy(manager._agency_first_prompt_pending)
        end)

        it("ignores a stale first prompt reply after the session is adopted again", function()
            turns(1, 8, 2)
            f.state("t8", "idle")
            held()
            local source, stale = f.manager, f.request("agency/first-prompt")
            local target = reattach()
            assert.is_not.equal(source, target)
            assert.is_true(source._destroyed)
            f.manager, writer, bufnr = target, target.message_writer, target.message_writer.bufnr
            turns(1, 8, 2)
            assert.are.equal(0, Trim.trim(target, { idle = true }))
            f.flush()
            held()
            local fresh = f.request("agency/first-prompt")
            assert.is_not.equal(stale.id, fresh.id)
            local before = lines()
            vim.v.errmsg = ""
            reply(first("stale prompt"), stale)
            assert.are.equal("", vim.v.errmsg)
            assert.are.same(before, lines())
            assert.is_nil(target._agency_first_prompt_known)
            assert.is_nil(Trim.marker_row(bufnr))
            reply(first("why does this happen"), fresh)
            local after = lines()
            assert.are.same({ user_header, "", "why does this happen", "" }, vim.list_slice(after, 1, 4))
            assert.are.equal(4, Trim.marker_row(bufnr))
            assert.is_nil(find(after, "stale prompt"))
        end)
    end)
end)