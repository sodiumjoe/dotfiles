local M = { LIMIT = 10000, TARGET = 7500, DELAY = 1000 }
local NS = vim.api.nvim_create_namespace("agency_trim_headers")
local PROMPT = vim.api.nvim_create_namespace("agency_trim_prompt")
local THINKING = vim.api.nvim_create_namespace("agentic_thinking")
local START, END = 1, 2
local MARKER = "󰁝 Earlier conversation hidden · <CR> to read the transcript"

local function mark_row(bufnr, id)
    return vim.api.nvim_buf_get_extmark_by_id(bufnr, PROMPT, id, {})[1]
end

local function finished(status)
    return status == "completed" or status == "failed"
end

local function pin_lines(text)
    local lines = { string.format("## %s User", require("agentic.config").chat_icons.user), "" }
    vim.list_extend(lines, require("sodium.agency.transcript").body(text))
    lines[#lines + 1] = ""
    return lines
end

local function request_first_prompt(manager, idle)
    local token = {}
    manager._agency_first_prompt_pending = token
    require("sodium.agency.roster").request(
        "agency/first-prompt",
        { agentId = require("sodium.agency.control").agent_id(manager.session_id) },
        function(err, envelope)
            local writer = manager.message_writer
            if
                manager._destroyed
                or not writer
                or not vim.api.nvim_buf_is_valid(writer.bufnr)
                or manager._agency_first_prompt_pending ~= token
            then
                return
            end
            if err then
                manager._agency_first_prompt_failed = true
            else
                local text = envelope.result.text
                manager._agency_first_prompt_known = true
                manager._agency_first_prompt = type(text) == "string" and text ~= "" and text or nil
            end
            manager._agency_first_prompt_pending = nil
            require("sodium.agency.trim").trim(manager, { idle = idle and not manager.is_generating })
        end,
        { timeout_ms = 15000 }
    )
end

function M.marker_row(bufnr)
    if not vim.b[bufnr].agency_marker then
        return nil
    end
    local row = vim.b[bufnr].agency_pinned and mark_row(bufnr, END)
    return row and row + 1 or 0
end

local function schedule(manager, writer)
    if manager._agency_trim_pending then
        return
    end
    manager._agency_trim_pending = true
    vim.defer_fn(function()
        manager._agency_trim_pending = nil
        if manager._destroyed or manager.message_writer ~= writer or not vim.api.nvim_buf_is_valid(writer.bufnr) then
            return
        end
        local ok, err = pcall(require("sodium.agency.trim").trim, manager)
        if not ok then
            vim.schedule(function()
                error(err)
            end)
        end
    end, M.DELAY)
end

local function watch_tool(manager, writer, name)
    if rawget(writer, name) then
        return
    end
    local native = writer[name]
    writer[name] = function(self, block)
        local result = native(self, block)
        local stored = self.tool_call_blocks[block.tool_call_id]
        if stored and finished(stored.status) then
            schedule(manager, self)
        end
        return result
    end
end

function M.attach(manager)
    local writer = manager.message_writer
    if not rawget(writer, "_maybe_write_sender_header") then
        local native = writer._maybe_write_sender_header
        writer._maybe_write_sender_header = function(self, kind)
            local written = native(self, kind)
            local bufnr = self.bufnr
            if not written or not vim.api.nvim_buf_is_valid(bufnr) then
                return written
            end
            local n = vim.api.nvim_buf_line_count(bufnr)
            if self._last_sender == "user" then
                vim.api.nvim_buf_set_extmark(bufnr, NS, n - 2, 0, { right_gravity = false })
            end
            local start = mark_row(bufnr, START)
            if start and not mark_row(bufnr, END) and n - 4 > start then
                vim.api.nvim_buf_set_extmark(bufnr, PROMPT, n - 4, 0, { id = END, right_gravity = false })
            elseif
                self._last_sender == "user"
                and not vim.b[bufnr].agency_prompt_seen
                and not vim.b[bufnr].agency_marker
            then
                vim.api.nvim_buf_set_extmark(bufnr, PROMPT, n - 2, 0, { id = START, right_gravity = false })
                vim.b[bufnr].agency_prompt_seen = true
            end
            return written
        end
    end
    watch_tool(manager, writer, "write_tool_call_block")
    watch_tool(manager, writer, "update_tool_call_block")
end

local function drop_state(writer, from, to)
    for id in pairs(writer.tool_call_blocks) do
        local row = writer:_get_block_start_row(id)
        if row and row >= from and row < to then
            writer.tool_call_blocks[id] = nil
        end
    end
    vim.api.nvim_buf_clear_namespace(writer.bufnr, -1, from, to)
end

local function bound(writer, bufnr)
    local run, limit = -1, math.huge
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(bufnr, NS, 0, -1, {})) do
        run = math.max(run, mark[2])
    end
    for id, block in pairs(writer.tool_call_blocks) do
        local row = not finished(block.status) and writer:_get_block_start_row(id)
        if row and row > run then
            limit = math.min(limit, row)
        end
    end
    if writer._thinking_extmark_id then
        local row = vim.api.nvim_buf_get_extmark_by_id(bufnr, THINKING, writer._thinking_extmark_id, {})[1]
        if row then
            limit = math.min(limit, row)
        end
    end
    return limit
end

local CONTENT = { user_message_chunk = true, agent_message_chunk = true, agent_thought_chunk = true, tool_call = true, tool_call_update = true, plan = true }

local function kind(entry)
    return entry.params.update.sessionUpdate
end

local function weight(entry)
    local text = entry.fragments and table.concat(entry.fragments) or vim.json.encode(entry.params.update)
    local _, lines = text:gsub("\n", "")
    local _, escaped = text:gsub("\\n", "")
    return lines + escaped + math.ceil(#text / 80) + 4
end

function M.replay_tail(entries, pin)
    local starts, suffix, total = {}, {}, 0
    for i = #entries, 1, -1 do
        if CONTENT[kind(entries[i])] then
            total = total + weight(entries[i])
        end
        suffix[i] = total
    end
    for i, entry in ipairs(entries) do
        if kind(entry) == "user_message_chunk" and (i == 1 or kind(entries[i - 1]) ~= "user_message_chunk") then
            starts[#starts + 1] = i
        end
    end
    if total <= M.LIMIT or #starts < 2 then
        return entries, nil
    end
    local first, last = starts[1], starts[1]
    while entries[last + 1] and kind(entries[last + 1]) == "user_message_chunk" do
        last = last + 1
    end
    local pinned = pin and suffix[first] - (suffix[last + 1] or 0) or 0
    if pinned >= M.TARGET / 2 then
        pin, pinned = false, 0
    end
    local cut = starts[#starts]
    for index = 2, #starts do
        if pinned + 1 + suffix[starts[index]] < M.TARGET then
            cut = starts[index]
            break
        end
    end
    local kept, pin_end = {}, nil
    for i, entry in ipairs(entries) do
        if i >= cut or not CONTENT[kind(entry)] or pin and i >= first and i <= last then
            kept[#kept + 1] = entry
            if pin and i == last then
                pin_end = #kept
            end
        end
    end
    return kept, { pinned = pin and true or false, pin_end = pin_end }
end

function M.mark_replay(manager, cut)
    local writer = manager.message_writer
    local bufnr = writer and writer.bufnr
    if not cut or not bufnr or not vim.api.nvim_buf_is_valid(bufnr) then
        return
    end
    local start, finish = mark_row(bufnr, START), cut.pinned and mark_row(bufnr, END) or nil
    if cut.pinned and not (start and finish) then
        return
    end
    local top, header = finish and finish + 1 or 0, nil
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(bufnr, NS, 0, -1, {})) do
        if mark[2] >= top and (not header or mark[2] < header) then
            header = mark[2]
        end
    end
    if not header then
        return
    end
    local edited = require("agentic.utils.buf_helpers").with_modifiable(bufnr, function()
        local levels = vim.bo[bufnr].undolevels
        vim.bo[bufnr].undolevels = -1
        vim.api.nvim_buf_set_lines(bufnr, top, header, false, { MARKER })
        if cut.pinned and start > 0 then
            vim.api.nvim_buf_set_lines(bufnr, 0, start, false, {})
        end
        vim.bo[bufnr].undolevels = levels
        return true
    end)
    if edited then
        vim.b[bufnr].agency_marker = true
        vim.b[bufnr].agency_pinned = cut.pinned
    end
end

function M.trim(manager, opts)
    local idle = opts and opts.idle
    local writer = manager.message_writer
    local bufnr = writer and writer.bufnr
    if not bufnr or not vim.api.nvim_buf_is_valid(bufnr) or manager._agency_adopting then
        return 0
    end
    local n = vim.api.nvim_buf_line_count(bufnr)
    if n <= M.LIMIT or manager._agency_first_prompt_pending then
        return 0
    end
    local pinned, pin = vim.b[bufnr].agency_pinned, nil
    if pinned == nil and not manager._agency_first_prompt_known and not manager._agency_first_prompt_failed then
        request_first_prompt(manager, idle)
        return 0
    end
    local start, finish = mark_row(bufnr, START), mark_row(bufnr, END)
    if pinned == nil and manager._agency_first_prompt then
        pin = pin_lines(manager._agency_first_prompt)
        pin = #pin < M.TARGET and pin or nil
        pinned = false
    elseif pinned == nil and manager._agency_first_prompt_known then
        pinned = false
    elseif pinned == nil then
        pinned = start ~= nil
            and finish ~= nil
            and finish - start + 1 < M.TARGET
            and not manager._agency_history_truncated
    end
    pinned = pinned and start ~= nil and finish ~= nil
    local floor = pinned and finish or 0
    local seen, points = {}, {}
    local function add(row)
        if row and row > floor and not seen[row] then
            seen[row], points[#points + 1] = true, row
        end
    end
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(bufnr, NS, 0, -1, {})) do
        add(mark[2])
    end
    for id, block in pairs(writer.tool_call_blocks) do
        if finished(block.status) then
            add(writer:_get_block_start_row(id))
        end
    end
    table.sort(points)
    local limit = idle and math.huge or bound(writer, bufnr)
    for id, block in pairs(writer.tool_call_blocks) do
        local row = type(id) == "string" and vim.startswith(id, "agency-child") and not finished(block.status) and writer:_get_block_start_row(id)
        if row then
            limit = math.min(limit, row)
        end
    end
    local usable = {}
    for _, row in ipairs(points) do
        if row > 1 and row < limit and vim.api.nvim_buf_get_lines(bufnr, row - 1, row, false)[1] == "" then
            usable[#usable + 1] = row
        end
    end
    if #usable == 0 then
        return 0
    end
    local keep = pinned and finish - start + 2 or pin and #pin + 1 or 1
    local cut = usable[#usable]
    for _, row in ipairs(usable) do
        if keep + n - row < M.TARGET then
            cut = row
            break
        end
    end
    if points[1] >= cut or (pin and cut - 1 <= #pin) then
        return 0
    end
    local top = pinned and finish + 1 or 0
    local last = manager._agency_last_message
    local current = last and last.tick == vim.api.nvim_buf_get_changedtick(bufnr)
    local windows = {}
    for _, win in ipairs(vim.fn.win_findbuf(bufnr)) do
        local row = vim.api.nvim_win_get_cursor(win)[1] - 1
        if row >= top and row < cut then
            windows[#windows + 1] = win
        end
    end
    drop_state(writer, top, cut)
    if pinned and start > 0 then
        drop_state(writer, 0, start)
    end
    local edited = require("agentic.utils.buf_helpers").with_modifiable(bufnr, function()
        local levels = vim.bo[bufnr].undolevels
        vim.bo[bufnr].undolevels = -1
        vim.api.nvim_buf_set_lines(bufnr, top, cut - 1, false, {})
        vim.api.nvim_buf_set_text(
            bufnr,
            top,
            0,
            top,
            #vim.api.nvim_buf_get_lines(bufnr, top, top + 1, false)[1],
            { MARKER }
        )
        if pinned and start > 0 then
            vim.api.nvim_buf_set_lines(bufnr, 0, start, false, {})
        end
        if pin then
            vim.api.nvim_buf_set_lines(bufnr, 0, 0, false, pin)
        end
        vim.bo[bufnr].undolevels = levels
        return true
    end)
    if not edited then
        return 0
    end
    if pin then
        vim.api.nvim_buf_clear_namespace(bufnr, PROMPT, 0, -1)
        vim.api.nvim_buf_set_extmark(bufnr, PROMPT, 0, 0, { id = START, right_gravity = false })
        vim.api.nvim_buf_set_extmark(bufnr, PROMPT, #pin - 1, 0, { id = END, right_gravity = false })
    end
    vim.b[bufnr].agency_marker = true
    vim.b[bufnr].agency_pinned = pinned or pin ~= nil
    local row = M.marker_row(bufnr)
    for _, win in ipairs(windows) do
        vim.api.nvim_win_set_cursor(win, { row + 1, 0 })
    end
    if current then
        last.tick = vim.api.nvim_buf_get_changedtick(bufnr)
    end
    return n - vim.api.nvim_buf_line_count(bufnr)
end

return M