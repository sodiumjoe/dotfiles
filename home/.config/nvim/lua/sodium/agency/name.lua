local M = {}
local Control = require("sodium.agency.control")

local function notify(value, level) vim.notify("Agency: " .. tostring(value), level) end

function M.run(opts)
    if (opts.name ~= nil) == (opts.clear == true) then
        notify("use :AgencyName NAME, or :AgencyName! to clear the name", vim.log.levels.WARN)
        return
    end
    local manager = require("sodium.agency.screen").manager()
    if not manager then notify("No Agency session in this tab", vim.log.levels.WARN); return end
    local agent_id = Control.agent_id(manager.session_id)
    if not agent_id then notify("The Agency session has no agent yet", vim.log.levels.WARN); return end
    require("sodium.agency.roster").request("agency/name", { agentId = agent_id, name = opts.name or vim.NIL }, function(err, envelope)
        if err then notify(err.message or err.code, vim.log.levels.ERROR); return end
        local name = envelope.result.agent.name
        notify(type(name) == "string" and "agent named " .. name or "agent name cleared", vim.log.levels.INFO)
    end, { timeout_ms = 15000 })
end

return M