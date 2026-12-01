package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
describe("Agency review start", function()
    local f, api, notify
    before_each(function()
        f = require("fixtures.agency_native").new()
        package.loaded["sodium.agency"] = nil
        api = require("sodium.agency").setup()
        notify = vim.notify
    end)
    after_each(function() vim.notify = notify; f.close() end)
    local function count(method)
        local n = 0
        for _, frame in ipairs(f.frames) do if frame.method == method then n = n + 1 end end
        return n
    end
    local function texts(frame)
        local out = {}
        for _, item in ipairs(frame.params.prompt) do out[#out + 1] = item.text end
        return out
    end

    it("starts a review in the current Agency session", function()
        require("sodium.review_ui").start_review(42)
        f.flush()
        local prompt = f.request("session/prompt")
        assert.are.equal(f.manager.session_id, prompt.params.sessionId)
        assert.is_true(vim.tbl_contains(texts(prompt), "/neovim-review 42"))
        assert.are.equal(0, count("session/new"))
    end)

    it("starts a review in a new Agency session when none is current", function()
        local Registry, control = require("agentic.session_registry"), require("fixtures.agency_control")
        Registry.destroy(f.manager.session_key)
        f.flush()
        local new = api.new
        api.new = function(callback) return new(callback, { backend_id = "codex-acp" }) end
        require("sodium.review_ui").start_review(42)
        f.flush()
        local frame = f.request("session/new")
        f.client:_handle_message({ id = frame.id, result = { sessionId = "agency:" .. control.target_b.agentId, _meta = { agency = { version = 1,
            binding = control.target_b, backendId = "codex-acp", configuration = { configOptions = {}, availableCommands = {} } } } } })
        f.flush()
        local prompt = f.request("session/prompt")
        assert.are.equal("agency:" .. control.target_b.agentId, prompt.params.sessionId)
        assert.is_true(vim.tbl_contains(texts(prompt), "/neovim-review 42"))
    end)

    it("reports a failed session creation", function()
        local Registry, logged = require("agentic.session_registry"), {}
        Registry.destroy(f.manager.session_key)
        f.flush()
        vim.notify = function(message) logged[#logged + 1] = message end
        api.new = function(callback) callback({ code = "FAILED", message = "boom" }) end
        require("sodium.review_ui").start_review(42)
        f.flush()
        assert.are.same({ "Agency: boom" }, logged)
        assert.are.equal(0, count("session/prompt"))
    end)
end)