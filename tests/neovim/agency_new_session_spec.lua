package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path

describe("Agency new session", function()
    local NewSession = require("sodium.agency.new_session")
    local agent_id = "11111111-2222-4333-8444-555555555555"
    local notices, notify
    before_each(function()
        notices, notify = {}, vim.notify
        vim.notify = function(message, level)
            notices[#notices + 1] = { message = message, level = level }
        end
    end)
    after_each(function()
        vim.notify = notify
    end)

    local function projects()
        return {
            { text = "Zeta work", slug = "zeta", status = "active", file = "/projects/zeta/project.md" },
            { text = "alpha work", slug = "alpha", status = "active", file = "/projects/alpha/project.md" },
        }
    end
    local function deps(overrides)
        local seen = { picks = {}, inputs = {}, news = {}, names = {}, opened = {} }
        local answers = overrides.answers or {}
        local base = {
            list_projects = function(callback)
                callback(projects())
            end,
            pick = function(opts, done)
                seen.picks[#seen.picks + 1] = opts
                local labels = {}
                for _, item in ipairs(opts.items) do
                    labels[#labels + 1] = item.text
                end
                seen.labels = labels
                local choice = overrides.choice
                for _, item in ipairs(opts.items) do
                    if item.text == choice then
                        return done(item)
                    end
                end
                done(nil)
            end,
            input = function(opts, callback)
                seen.inputs[#seen.inputs + 1] = opts
                callback(table.remove(answers, 1))
            end,
            names = function(callback)
                callback(overrides.taken or {})
            end,
            create_project = function(callback, on_cancel)
                seen.created = true
                if overrides.created then
                    callback(overrides.created, "Created", "/projects/" .. overrides.created .. "/project.md")
                else
                    on_cancel()
                end
            end,
            open = function(file)
                seen.opened[#seen.opened + 1] = file
            end,
            new = function(callback, opts)
                seen.news[#seen.news + 1] = { opts = opts }
                callback(nil, { session_id = "agency:" .. agent_id })
            end,
            name = function(id, name, callback)
                seen.names[#seen.names + 1] = { id = id, name = name }
                callback(overrides.name_error)
            end,
        }
        for key, value in pairs(overrides.deps or {}) do
            base[key] = value
        end
        return base, seen
    end
    local function started(seen)
        assert.is_true(vim.wait(1000, function()
            return #seen.news > 0
        end))
    end

    describe("through the Handler", function()
        local f, select_ui
        before_each(function()
            f = require("fixtures.agency_native").new()
            package.loaded["sodium.agency"] = nil
            select_ui = vim.ui.select
            vim.ui.select = function(items, _, callback)
                callback(items[1])
            end
            require("sodium.agency").setup({ notify = function() end })
        end)
        after_each(function()
            vim.ui.select = select_ui
            f.close()
        end)
        local function backends()
            f.flush()
            f.client:_handle_message({
                id = f.request("agency/backends").id,
                result = {
                    defaultBackendId = "codex-acp",
                    backends = {
                        {
                            id = "codex-acp",
                            discovery = "fresh",
                            defaults = {},
                            models = {
                                { id = "model-c", name = "C", selection = { configValues = { model = "model-c" } } },
                            },
                        },
                    },
                },
            })
            f.flush()
            return f.request("session/new").params._meta.agency
        end

        it("Esc at both prompts starts a session with no project", function()
            local d, seen = deps({})
            d.new = nil
            NewSession.start(d)
            local meta = backends()
            assert.are.equal("Project for new session", seen.picks[1].title)
            assert.are.equal("Session name (optional): ", seen.inputs[1].prompt)
            assert.is_nil(meta.project)
            assert.is_false(vim.tbl_contains(vim.tbl_keys(meta), "project"))
        end)

        it("choosing a project passes its slug as the project", function()
            local d = deps({ choice = "alpha work" })
            d.new = nil
            NewSession.start(d)
            assert.are.equal("alpha", backends().project)
        end)
    end)

    it("offers No project and New project… before the projects sorted by title", function()
        local d, seen = deps({})
        NewSession.start(d)
        started(seen)
        assert.are.same({ "No project", "New project…", "alpha work", "Zeta work" }, seen.labels)
        assert.is_nil(seen.news[1].opts)
    end)

    it("New project… creates the project and passes its slug", function()
        local d, seen = deps({ choice = "New project…", created = "fresh-work" })
        NewSession.start(d)
        started(seen)
        assert.are.same({ project = "fresh-work" }, seen.news[1].opts)
        assert.are.same({ "/projects/fresh-work/project.md" }, seen.opened)
    end)

    it("a cancelled New project… continues with no project", function()
        local d, seen = deps({ choice = "New project…" })
        NewSession.start(d)
        started(seen)
        assert.is_true(seen.created)
        assert.is_nil(seen.news[1].opts)
        assert.are.equal(1, #seen.inputs)
    end)

    it("starting from New project… skips the picker", function()
        local d, seen = deps({ created = "fresh-work" })
        NewSession.start(d, { new_project = true })
        started(seen)
        assert.are.equal(0, #seen.picks)
        assert.are.same({ project = "fresh-work" }, seen.news[1].opts)
    end)

    it("starting from New project… stops when creation is cancelled", function()
        local d, seen = deps({ answers = { "hubble" } })
        NewSession.start(d, { new_project = true })
        vim.wait(100)
        assert.is_true(seen.created)
        assert.are.equal(0, #seen.inputs)
        assert.are.equal(0, #seen.news)
    end)

    it("a failing list_projects still offers No project and New project…", function()
        local d, seen = deps({ deps = {
            list_projects = function()
                error("ENOENT: no such file or directory")
            end,
        } })
        NewSession.start(d)
        started(seen)
        assert.are.same({ "No project", "New project…" }, seen.labels)
    end)

    it("a slug that can't be a label is reported and dropped", function()
        local d, seen = deps({ choice = "New project…", created = "Bad_Slug" })
        NewSession.start(d)
        started(seen)
        assert.is_nil(seen.news[1].opts)
        assert.are.same(
            {
                {
                    message = "Agency: Project slug Bad_Slug can't be used as a session label",
                    level = vim.log.levels.WARN,
                },
            },
            notices
        )
    end)

    it("an invalid name asks again with the rule message", function()
        local d, seen = deps({ answers = { "Bad Name", string.rep("a", 33), "good-name" } })
        NewSession.start(d)
        started(seen)
        assert.are.equal(3, #seen.inputs)
        assert.are.equal("Bad Name", seen.inputs[2].default)
        local rule = "Agency: use lowercase letters, digits, - and _, up to 32"
        assert.are.same(
            { { message = rule, level = vim.log.levels.WARN }, { message = rule, level = vim.log.levels.WARN } },
            notices
        )
        assert.are.same({ { id = agent_id, name = "good-name" } }, seen.names)
    end)

    it("a taken name asks again with name taken", function()
        local d, seen = deps({ answers = { "hubble", "" }, taken = { "hubble" } })
        NewSession.start(d)
        started(seen)
        assert.are.equal(2, #seen.inputs)
        assert.are.same({ { message = "Agency: name taken", level = vim.log.levels.WARN } }, notices)
        assert.are.same({}, seen.names)
    end)

    it("a name is applied after the session starts", function()
        local d, seen = deps({ answers = { "hubble" } })
        local applied
        d.new = function(callback, opts)
            seen.news[#seen.news + 1] = { opts = opts }
            assert.are.same({}, seen.names)
            callback(nil, { session_id = "agency:" .. agent_id })
            applied = vim.deepcopy(seen.names)
        end
        NewSession.start(d)
        started(seen)
        assert.are.same({ { id = agent_id, name = "hubble" } }, applied)
        assert.are.same({}, notices)
    end)

    it("a name rejected after start leaves the session and notifies with the verbatim message", function()
        local d, seen = deps({
            answers = { "hubble" },
            name_error = { code = "INVALID", message = "the name hubble is taken by agent 1a2b3c4d on devbox" },
        })
        NewSession.start(d)
        started(seen)
        assert.are.equal(1, #seen.news)
        assert.are.same(
            {
                {
                    message = "Agency: Session started unnamed: the name hubble is taken by agent 1a2b3c4d on devbox. Rename it with Tab in <leader>af",
                    level = vim.log.levels.WARN,
                },
            },
            notices
        )
    end)

    it("a failed start attempts no naming", function()
        local d, seen = deps({ answers = { "hubble" } })
        d.new = function(callback, opts)
            seen.news[#seen.news + 1] = { opts = opts }
            callback({ code = "FAILED", message = "the session could not be shown" })
        end
        NewSession.start(d)
        started(seen)
        assert.are.same({}, seen.names)
    end)

    it("pick_project reports No project as cleared and Esc as unchanged", function()
        local results = {}
        NewSession.pick_project(function(slug, cleared)
            results[#results + 1] = { slug, cleared }
        end, deps({ choice = "No project" }))
        NewSession.pick_project(function(slug, cleared)
            results[#results + 1] = { slug, cleared }
        end, deps({}))
        NewSession.pick_project(function(slug, cleared)
            results[#results + 1] = { slug, cleared }
        end, deps({ choice = "Zeta work" }))
        assert.is_true(vim.wait(1000, function()
            return #results == 3
        end))
        assert.are.same({ { nil, true }, { nil, false }, { "zeta", false } }, results)
    end)
end)