local M = {}
local Stream = require("sodium.agency.stream")
local PREFIX, MORE = "agency-child:", "agency-child-more:"
local WITHDRAWN, UNKNOWN = "answered elsewhere or withdrawn", "outcome unknown: check :AgencyPermissions"

local function holding(manager)
    return manager._agency_binding == nil or manager._agency_replay_hold ~= nil or manager._agency_adopting
end

local function finished(block)
    return block.status == "completed" or block.status == "failed"
end

local function list(value)
    return type(value) == "table" and value or {}
end

local function outcome(err, envelope, name)
    if not err then
        local result = envelope.result.outcome
        if result == "applied" then
            return "completed", name
        end
        if result == "elsewhere" then
            return "failed", WITHDRAWN
        end
        return "failed", UNKNOWN, true
    end
    if err.code == "INVALID" then
        return "failed", WITHDRAWN
    end
    if err.code == "NOT_FOUND" then
        return "failed", "not your child"
    end
    if err.code == "UNAVAILABLE" and type(err.message) == "string" and err.message:find("not connected to the laptop", 1, true) then
        return "failed", "not connected to the laptop", true
    end
    return "failed", UNKNOWN, true
end

local function option_name(offer, option_id)
    for _, option in ipairs(offer.options) do
        if option.optionId == option_id then
            return option.name
        end
    end
    return option_id
end

local function decide(manager, id, key, offer)
    return function(option_id)
        if option_id == nil or manager._destroyed then
            return
        end
        local marks = manager._agency_child_answered
        marks[key] = true
        local writer = manager.message_writer
        local answered = writer.tool_call_blocks[id]
        require("sodium.agency.roster").request("agency/child_decide", { sessionId = manager.session_id, ref = offer.ref, optionId = option_id },
            function(err, envelope)
                if manager._destroyed or manager.message_writer ~= writer or writer.tool_call_blocks[id] ~= answered
                    or not vim.api.nvim_buf_is_valid(writer.bufnr) then
                    return
                end
                local status, line, retry = outcome(err, envelope, option_name(offer, option_id))
                writer:update_tool_call_block({ tool_call_id = id, status = status, body = { line } })
                if retry then
                    marks[key] = nil
                    M.render(manager)
                end
            end, { timeout_ms = 15000 })
    end
end

local function offer_request(manager, id, key, offer)
    local request = { sessionId = manager.session_id, toolCall = { toolCallId = id }, options = offer.options }
    return request, decide(manager, id, key, offer)
end

local function draw(manager, id, key, offer)
    Stream.flush(manager)
    manager.message_writer:write_tool_call_block({ tool_call_id = id, kind = "other",
        argument = "child " .. (type(offer.childName) == "string" and offer.childName .. " (" .. offer.childId:sub(1, 8) .. ")" or offer.childId:sub(1, 8)) .. " · " .. offer.box .. " · " .. offer.title, status = "pending",
        body = offer.summary ~= "" and vim.split(offer.summary, "\n", { plain = true }) or nil })
    local request, callback = offer_request(manager, id, key, offer)
    require("agentic.utils.hooks").invoke("on_request_permission", { request = request, session_id = manager.session_id,
        session_key = manager.session_key, tab_page_id = manager.widget:get_visible_tab_id() })
    manager.permission_manager:add_request(request, callback)
end

local function valid(offer)
    if type(offer) ~= "table" or type(offer.childId) ~= "string" or type(offer.box) ~= "string" or type(offer.title) ~= "string"
        or type(offer.summary) ~= "string" or type(offer.options) ~= "table" or #offer.options == 0 then
        return nil
    end
    local ok, key = pcall(require("sodium.agency.permissions").key, offer.ref)
    return ok and key or nil
end

local function render_offers(manager, set)
    local writer, permissions = manager.message_writer, manager.permission_manager
    local live, answered = manager._agency_child_live, manager._agency_child_answered
    local current, ordered = {}, {}
    for _, offer in ipairs(list(set.offers)) do
        local key = valid(offer)
        if key and not current[key] then
            current[key], ordered[#ordered + 1] = offer, key
        end
    end
    local reason = type(set.reason) == "string" and set.reason or WITHDRAWN
    for key in pairs(live) do
        if not current[key] then
            local id = PREFIX .. key
            live[key] = nil
            permissions:remove_request_by_tool_call_id(id)
            if answered[key] then
                answered[key] = nil
            elseif writer.tool_call_blocks[id] and not finished(writer.tool_call_blocks[id]) then
                writer:update_tool_call_block({ tool_call_id = id, status = "failed", body = { reason } })
            end
        end
    end
    for _, key in ipairs(ordered) do
        if not answered[key] then
            local id, offer = PREFIX .. key, current[key]
            local block = writer.tool_call_blocks[id]
            live[key] = true
            if not block or finished(block) then
                draw(manager, id, key, offer)
            elseif not permissions.pending[id] then
                permissions:add_request(offer_request(manager, id, key, offer))
            end
        end
    end
end

local function render_more(manager, set)
    local writer, shown = manager.message_writer, {}
    for _, entry in ipairs(list(set.more)) do
        if type(entry) == "table" and type(entry.childId) == "string" and type(entry.box) == "string" and type(entry.count) == "number" then
            local id, line = MORE .. entry.childId, entry.count .. " more prompts for this child: use :AgencyPermissions"
            local block = writer.tool_call_blocks[id]
            shown[id] = true
            if not block or finished(block) then
                Stream.flush(manager)
                writer:write_tool_call_block({ tool_call_id = id, kind = "other", argument = "child " .. entry.childId:sub(1, 8) .. " · " .. entry.box,
                    status = "pending", body = { line } })
            elseif not vim.deep_equal(block.body, { line }) then
                block.body = nil
                writer:update_tool_call_block({ tool_call_id = id, body = { line } })
            end
        end
    end
    for id in pairs(manager._agency_child_more) do
        local block = writer.tool_call_blocks[id]
        if not shown[id] and block and not finished(block) then
            writer:update_tool_call_block({ tool_call_id = id, status = "completed" })
        end
    end
    manager._agency_child_more = shown
end

function M.render(manager)
    local set = manager._agency_child_set
    if not set or manager._destroyed or holding(manager) or not vim.deep_equal(set.binding, manager._agency_binding)
        or not vim.api.nvim_buf_is_valid(manager.message_writer.bufnr) then
        return
    end
    manager._agency_child_live = manager._agency_child_live or {}
    manager._agency_child_answered = manager._agency_child_answered or {}
    manager._agency_child_more = manager._agency_child_more or {}
    render_offers(manager, set)
    render_more(manager, set)
end

function M.apply(manager, params)
    manager._agency_child_set = params
    M.render(manager)
end

return M