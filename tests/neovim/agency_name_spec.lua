package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
dofile(vim.env.DOTFILES_TEST_ROOT .. "/home/.config/nvim/lua/sodium/plugins/agentic.lua").config()

describe("Agency name", function()
    local Name = require("sodium.agency.name")
    local f, notices, notify, answered
    before_each(function()
        answered, notices, notify = {}, {}, vim.notify
        vim.notify = function(message, level)
            notices[#notices + 1] = { message = message, level = level }
        end
        f = require("fixtures.agency_native").new()
    end)
    after_each(function()
        vim.notify = notify
        f.close()
    end)
    local function agent_id() return f.row.record.definition.agentId end
    local function reply(body)
        local frame
        assert.is_true(vim.wait(1000, function()
            local ok, found = pcall(f.request, "agency/name")
            frame = ok and not answered[found.id] and found or nil
            return frame ~= nil
        end))
        answered[frame.id] = true
        f.client:_handle_message(vim.tbl_extend("force", { id = frame.id }, body))
        f.flush()
        assert.is_true(vim.wait(1000, function() return #notices > 0 end))
        return frame
    end
    local function named(name)
        return { result = { state = "named", agent = { agentId = agent_id(), hostId = string.rep("a", 64), host = "laptop", name = name } } }
    end

    it("names the session's agent and reports the name", function()
        Name.run({ name = "hubble" })
        local frame = reply(named("hubble"))
        assert.are.same({ agentId = agent_id(), name = "hubble" }, frame.params)
        assert.are.same({ { message = "Agency: agent named hubble", level = vim.log.levels.INFO } }, notices)
    end)

    it("clears the name with a bang", function()
        Name.run({ clear = true })
        local frame = reply(named(vim.NIL))
        assert.are.equal(vim.NIL, frame.params.name)
        assert.are.equal(agent_id(), frame.params.agentId)
        assert.are.same({ { message = "Agency: agent name cleared", level = vim.log.levels.INFO } }, notices)
    end)

    it("accepts a cleared name that the transport decoded as nil", function()
        Name.run({ clear = true })
        reply(named(nil))
        assert.are.same({ { message = "Agency: agent name cleared", level = vim.log.levels.INFO } }, notices)
    end)

    it("shows usage without a name or a bang, and sends nothing", function()
        Name.run({ clear = false })
        Name.run({ name = "hubble", clear = true })
        f.flush()
        assert.is_false(pcall(f.request, "agency/name"))
        assert.are.equal(2, #notices)
        for _, notice in ipairs(notices) do
            assert.are.equal("Agency: use :AgencyName NAME, or :AgencyName! to clear the name", notice.message)
        end
    end)

    it("shows the Handler's refusal", function()
        Name.run({ name = "hubble" })
        reply({ error = { code = -32000, message = "the name hubble is taken by agent 1a2b3c4d on laptop",
            data = { agency = { code = "INVALID", message = "the name hubble is taken by agent 1a2b3c4d on laptop" } } } })
        assert.are.same({ { message = "Agency: the name hubble is taken by agent 1a2b3c4d on laptop", level = vim.log.levels.ERROR } }, notices)
    end)

    it("tells the user to reload when the Handler predates names", function()
        Name.run({ name = "hubble" })
        reply({ error = { code = -32601, message = "Method not found" } })
        assert.are.same({ { message = "Agency: the running Agency Handler does not serve agency/name; run :AgencyReload to update it", level = vim.log.levels.ERROR } }, notices)
    end)

    it("waits 15 seconds for the Handler", function()
        local Roster = require("sodium.agency.roster")
        local request, seen = Roster.request, nil
        Roster.request = function(method, params, _, opts) seen = { method = method, params = params, opts = opts } end
        local ok, err = pcall(Name.run, { name = "hubble" })
        Roster.request = request
        assert.is_true(ok, err)
        assert.are.equal("agency/name", seen.method)
        assert.are.equal(15000, seen.opts.timeout_ms)
    end)

    it("registers the command with a bang and an optional name", function()
        local command = vim.api.nvim_get_commands({}).AgencyName
        assert.is_true(command.bang)
        assert.are.equal("?", command.nargs)
    end)
end)