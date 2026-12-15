local M = {}
function M.key(ref)
    assert(type(ref) == "table" and type(ref.hostId) == "string" and #ref.hostId == 64 and ref.hostId:match("^[a-f0-9]+$"))
    local target = ref.target
    assert(type(target) == "table" and type(ref.revision) == "number" and ref.revision > 0 and ref.revision % 1 == 0)
    local values = { ref.hostId, target.agentId, target.handlerGeneration, target.providerGeneration, ref.permissionId, tostring(ref.revision) }
    for _, value in ipairs(values) do assert(type(value) == "string" and value ~= "") end
    assert(#values == 6)
    return table.concat(values, ":")
end
local key = M.key
function M.new(deps)
    deps = deps or {}
    local request = deps.request or require("sodium.agency.roster").request
    local select = deps.select or function(items, options, callback)
        if not Snacks or not Snacks.picker then
            options.prompt = options.prompt .. "\n" .. (options.preview and options.preview(items[1]) or "")
            return vim.ui.select(items, options, callback)
        end
        local rows = {}
        for _, value in ipairs(items) do rows[#rows + 1] = { text = options.format_item(value), value = value,
            preview = vim.split(options.preview(value), "\n", { plain = true }) } end
        return Snacks.picker({ title = options.prompt, items = rows, format = "text", layout = { preset = "default" },
            preview = function(ctx) ctx.preview:reset(); if ctx.item then ctx.preview:set_lines(ctx.item.preview) end end,
            confirm = function(picker, item) picker:close(); vim.schedule(function() callback(item and item.value) end) end })
    end
    local notify = deps.notify or function(message) vim.notify("Agency: " .. message) end
    local api, requests, closed, available, epoch, unavailable = {}, {}, false, false, 0, {}
    function api.update(snapshot)
        if closed then return end
        local next = {}
        for _, offer in ipairs(snapshot.pending or {}) do
            local identity = key(offer.ref)
            assert(not next[identity] and type(offer.options) == "table" and #offer.options > 0)
            next[identity] = vim.deepcopy(offer)
        end
        unavailable = {}
        for _, host in ipairs(snapshot.hosts or {}) do if host.state == "unavailable" then unavailable[#unavailable + 1] = host end end
        requests, available = next, true
    end
    function api.unavailable()
        if closed then return end
        available, epoch, requests = false, epoch + 1, {}
    end
    function api.pending()
        local values = {}
        for _, offer in pairs(requests) do values[#values + 1] = vim.deepcopy(offer) end
        table.sort(values, function(a, b) return key(a.ref) < key(b.ref) end)
        return values
    end
    function api.preview(offer)
        return table.concat({ "Host: " .. offer.ref.hostId, "Agent: " .. offer.ref.target.agentId,
            "Handler: " .. offer.ref.target.handlerGeneration, "Provider: " .. offer.ref.target.providerGeneration,
            "Origin directory: " .. offer.originCwd, "Request: " .. offer.ref.permissionId .. "/" .. offer.ref.revision,
            "Subject: " .. vim.json.encode(offer.subject), "Options: " .. vim.json.encode(offer.options) }, "\n")
    end
    function api.refresh(callback)
        if closed then return end
        request("agency/approvals", vim.empty_dict(), function(err, envelope)
            if closed then return end
            if err then api.unavailable(); if callback then callback(err) end; return end
            api.update(envelope.result)
            if callback then callback(nil, api.pending()) end
        end, { timeout_ms = 10000 })
    end
    function api.choose(ref)
        if closed or not available then return end
        local identity, offer, token = key(ref), requests[key(ref)], epoch
        if not offer then return end
        select(require("agentic.ui.permission_manager")._sort_permission_options(vim.deepcopy(offer.options)), { prompt = offer.title .. " · " .. ref.hostId:sub(1, 12) .. ":" .. offer.originCwd,
            format_item = function(option) return option.name end, preview = function() return api.preview(offer) end }, function(option)
            if closed or token ~= epoch or not available or not option or not requests[identity] or not vim.deep_equal(requests[identity], offer) then return end
            local advertised = false
            for _, value in ipairs(offer.options) do if vim.deep_equal(value, option) then advertised = true end end
            if not advertised then return end
            available = false
            request("agency/decide", { ref = offer.ref, optionId = option.optionId }, function(err, envelope)
                    if closed then return end
                    if err then
                        local outcome = vim.tbl_contains({ "UNAVAILABLE", "INVALID_PROTOCOL" }, err.code) and "Outcome unknown: " or ""
                        notify(outcome .. (err.message or err.code) .. "; reopen :AgencyPermissions to see whether it was applied")
                        return
                    end
                    local state = envelope.result.receipt.state
                    requests[identity] = nil
                    notify("Approval " .. state .. " on " .. offer.ref.hostId:sub(1, 12))
                    api.refresh()
                end, { timeout_ms = 15000 })
        end)
    end
    function api.open()
        api.refresh(function(err, pending)
            if err then notify(err.message or err.code); return end
            if #pending == 0 then notify(#unavailable > 0 and "Approval origins unavailable: " .. #unavailable or "No routed approvals pending"); return end
            select(pending, { prompt = "Agency routed approvals", format_item = function(offer)
                return offer.title .. " · " .. offer.ref.hostId:sub(1, 12) .. ":" .. offer.originCwd
            end, preview = api.preview }, function(offer) if offer then api.choose(offer.ref) end end)
        end)
    end
    function api.close() closed, available, requests, epoch = true, false, {}, epoch + 1 end
    return api
end
return M