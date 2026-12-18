package.path = vim.env.DOTFILES_TEST_ROOT .. "/tests/neovim/?.lua;" .. package.path
require("snacks").setup({ picker = { enabled = true } })
local control = require("fixtures.agency_control")
local Roster = require("sodium.agency.roster")

describe("Agency session switcher", function()
    local pickers, uname
    local id = control.id
    local host_a, host_b = string.rep("a", 64), string.rep("b", 64)
    local here = { servername = "/tmp/other.sock", agentId = nil }

    local function view(pane, opts)
        opts = opts or {}
        return { tmux = { socket = opts.socket or "/private/tmp/tmux-501/default", pane = pane, session = "main", window = 4 },
            nvim = opts.nvim or "/tmp/nvim.sock", focused = opts.focused or false, jumpable = opts.jumpable ~= false }
    end

    local function agent(n, title, live)
        local row = { agentId = id(n), backendId = "codex-acp", cwd = "/work/a", createdAt = "2026-12-16T00:00:00.000Z",
            title = title, lastActivityAt = vim.NIL, name = vim.NIL, live = vim.NIL }
        if live then
            row.live = { activity = live.activity or "idle", handlerGeneration = id(2), providerGeneration = id(100 + n), model = "gpt-5",
                mode = vim.NIL, pendingApprovals = live.approvals or 0, editors = 1, promptEditors = 1, focusedEditors = 0, views = live.views,
                lastFocusedAt = live.lastFocusedAt or vim.NIL }
        end
        return row
    end

    local function by_agent(rows, n)
        for _, row in ipairs(rows) do if row.agentId == id(n) then return row end end
    end

    local function open(controller, deps)
        local picker = require("sodium.agency.switcher").open(controller, deps or { system = function() end })
        if picker then pickers[#pickers + 1] = picker end
        return picker
    end

    local function controller(local_rows, hosts, extra)
        return vim.tbl_extend("force", {
            sessions = function(callback) callback(nil, { local_rows = local_rows, hosts = hosts or {} }) end,
            notify = function() end,
        }, extra or {})
    end

    local function settle(picker, count)
        assert.is_true(vim.wait(1000, function()
            return picker.list:count() == count and not picker:is_active()
                and picker.list.win.win ~= nil and vim.api.nvim_win_is_valid(picker.list.win.win)
        end))
    end

    local function find(picker, n)
        for index = 1, picker.list:count() do
            local item = picker.list:get(index)
            if item.row and item.row.agentId == id(n) then return item, index end
        end
    end

    before_each(function()
        pickers, uname = {}, vim.uv.os_uname
        vim.uv.os_uname = function() return vim.tbl_extend("force", uname(), { sysname = "Darwin" }) end
    end)
    after_each(function()
        vim.uv.os_uname = uname
        for _, picker in ipairs(pickers) do picker:close() end
    end)

    it("rows from the raw replies keep views and approvals", function()
        local roster = vim.json.decode([[{"state":"agents","handlerGeneration":"00000000-0000-4000-8000-000000000002","agents":[
            {"agentId":"00000000-0000-4000-8000-000000000011","backendId":"codex-acp","cwd":"/work/a","createdAt":"2026-12-16T00:00:00.000Z",
             "title":"Fix fee rounding","lastActivityAt":null,"name":null,"live":{"activity":"idle","handlerGeneration":"00000000-0000-4000-8000-000000000002",
             "providerGeneration":"00000000-0000-4000-8000-000000000111","model":"gpt-5","mode":null,"pendingApprovals":2,"editors":1,"promptEditors":1,"focusedEditors":1,
             "views":[{"tmux":{"socket":"/private/tmp/tmux-501/default","pane":"%12","session":"main","window":4},"nvim":"/tmp/nvim.12.sock","focused":true,"jumpable":true}]}}]}]])
        local remotes = vim.json.decode([[{"hosts":[{"hostId":"]] .. host_a .. [[","hostname":"qa-mydev--obs.northwest.stripe.io","name":"obs","state":"online",
            "since":null,"handlerGeneration":"00000000-0000-4000-8000-000000000003","error":null,"agents":[
            {"agentId":"00000000-0000-4000-8000-000000000012","backendId":"claude-agent-acp","cwd":"/pay/src","createdAt":"2026-12-16T00:00:00.000Z",
             "title":"Investigate jest","lastActivityAt":null,"live":{"activity":"working","handlerGeneration":"00000000-0000-4000-8000-000000000003",
             "providerGeneration":"00000000-0000-4000-8000-000000000112","model":null,"mode":null,"pendingApprovals":1,"editors":1,"promptEditors":1,"focusedEditors":0,
             "views":[{"tmux":{"socket":"/tmp/tmux-1000/default","pane":"%3","session":"󰌗 ","window":2},"nvim":"/tmp/nvim.3.sock","focused":false,"jumpable":true}]}}]}]}]])
        Roster.validators["agency/roster"](vim.deepcopy(roster))
        Roster.validators["agency/remotes"](vim.deepcopy(remotes))
        package.loaded["sodium.agency"] = nil
        local calls = {}
        local api = require("sodium.agency").setup({ notify = function() end, request = function(method, params, callback)
            calls[#calls + 1] = { method = method, params = params }
            callback(nil, { result = vim.deepcopy(method == "agency/roster" and roster or remotes) })
            return function() end
        end })
        local got
        api.sessions(function(err, result) assert.is_nil(err); got = result end)
        assert.is_true(vim.wait(1000, function() return got ~= nil end))
        package.loaded["sodium.agency"] = nil
        assert.are.same({ "agency/remotes", "agency/roster" }, vim.fn.sort({ calls[1].method, calls[2].method }))
        for _, call in ipairs(calls) do
            if call.method == "agency/roster" then assert.are.same({ active = true }, call.params) end
        end
        assert.are.same(roster.agents, got.local_rows)
        assert.are.same(remotes.hosts, got.hosts)
        local rows = require("sodium.agency.switcher").rows(got.local_rows, got.hosts, here)
        local laptop, devbox = by_agent(rows, 11), by_agent(rows, 12)
        assert.are.same(roster.agents[1].live.views[1], laptop.view)
        assert.are.equal("needs approval", laptop.state)
        assert.are.equal(2, laptop.approvals)
        assert.are.equal("local", laptop.label)
        assert.is_true(laptop.selectable)
        assert.are.same(remotes.hosts[1].agents[1].live.views[1], devbox.view)
        assert.are.equal("needs approval", devbox.state)
        assert.are.equal("obs", devbox.label)
        assert.are.equal(host_a, devbox.hostId)
        assert.are.equal("qa-mydev--obs.northwest.stripe.io", devbox.hostname)
        assert.is_true(devbox.selectable)
    end)

    it("rows are ordered by lastFocusedAt with never-focused rows last", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(1, "never old", { views = { view("%1") } }),
            agent(2, "older", { views = { view("%2") }, lastFocusedAt = "2026-12-16T01:00:00.000Z" }),
            agent(3, "newer", { views = { view("%3") }, lastFocusedAt = "2026-12-16T02:00:00Z" }),
            agent(4, "focused now", { views = { view("%4", { focused = true }) }, lastFocusedAt = "2020-01-01T00:00:00.000Z" }),
            agent(5, "hidden", { activity = "working", views = {}, lastFocusedAt = "2026-12-16T05:00:00.000Z" }),
            agent(6, "never newer", { views = { view("%6") } }),
        }, {}, here)
        rows[#rows].created = nil
        local titles = {}
        for _, row in ipairs(rows) do titles[#titles + 1] = row.title end
        assert.are.same({ "focused now", "newer", "older", "never newer", "never old", "hidden" }, titles)
    end)

    it("never-focused rows are ordered by createdAt descending", function()
        local old, new = agent(1, "A old", { views = { view("%1") } }), agent(2, "B new", { views = { view("%2") } })
        old.createdAt, new.createdAt = "2026-12-15T00:00:00.000Z", "2026-12-16T00:00:00.000Z"
        local rows = require("sodium.agency.switcher").rows({ old, new }, {}, here)
        assert.are.same({ "B new", "A old" }, { rows[1].title, rows[2].title })
    end)

    it("a view without jumpable is not selectable", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(1, "A", { views = { view("%1", { jumpable = false }) } }),
            agent(2, "B", { views = { { tmux = { socket = "/private/tmp/tmux-501/default", pane = "%2", session = "a", window = 1 }, nvim = "/n", focused = true } } }),
            agent(3, "C", { activity = "working", views = {} }),
            agent(4, "D", { activity = "working" }),
        }, {}, here)
        assert.are.equal(4, #rows)
        for _, row in ipairs(rows) do
            assert.is_false(row.selectable)
            assert.is_nil(row.view)
        end
        assert.are.equal("working", by_agent(rows, 3).state)
    end)

    it("prefers a focused jumpable view", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(1, "A", { views = { { tmux = vim.NIL, nvim = "/n", focused = true }, view("%7"), view("%9", { focused = true, jumpable = false }), view("%8", { focused = true }) } }),
        }, {}, here)
        assert.are.equal("%8", rows[1].view.tmux.pane)
    end)

    it("here is marked", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(1, "A", { views = { view("%1", { nvim = "/tmp/me.sock" }) } }),
            agent(2, "B", { views = { view("%2", { nvim = "/tmp/me.sock" }) } }),
        }, {}, { servername = "/tmp/me.sock", agentId = id(1) })
        assert.is_true(by_agent(rows, 1).here)
        assert.is_false(by_agent(rows, 2).here)
    end)

    it("an unavailable host becomes a note", function()
        local _, notes = require("sodium.agency.switcher").rows({}, {
            { hostId = host_a, hostname = "qa-mydev--obs.northwest.stripe.io", name = vim.NIL, state = "offline", since = vim.NIL, agents = {} },
            { hostId = host_b, hostname = "climate.example", name = "climate", state = "online", agents = { agent(1, "A", { views = { view("%1") } }) } },
        }, here)
        assert.are.same({ "qa-mydev--obs: unavailable" }, notes)
    end)

    it("unselectable rows are dimmed", function()
        local picker = open(controller({
            agent(1, "Shown", { views = { view("%1") } }),
            agent(2, "Hidden", { activity = "working", views = {} }),
        }, { { hostId = host_a, hostname = "gone.example", name = "gone", state = "offline", agents = {} } }))
        settle(picker, 3)
        local shown, hidden = find(picker, 1), find(picker, 2)
        assert.are.equal("[local]  waiting for input  Shown", shown.text)
        assert.are.equal("[local]  working  Hidden", hidden.text)
        local function highlights(item)
            local groups = {}
            for _, chunk in ipairs(picker.format(item, picker)) do groups[#groups + 1] = chunk[2] or "" end
            return groups
        end
        for _, group in ipairs(highlights(hidden)) do assert.are.equal("AgencySwitcherDim", group) end
        assert.is_false(vim.tbl_contains(highlights(shown), "AgencySwitcherDim"))
        assert.are.equal("gone: unavailable", picker.list:get(3).text)
        assert.are.same({ link = "Comment", default = true }, vim.api.nvim_get_hl(0, { name = "AgencySwitcherDim" }))
        assert.is_truthy(table.concat(shown.preview, "\n"):find("laptop pane %1 (main:4)", 1, true))
    end)

    it("shows a devbox location in the preview", function()
        local remote = agent(1, "Remote", { views = { { tmux = { socket = "/tmp/tmux-1000/default", pane = "%3", session = "󰌗 ", window = 2 }, nvim = "/n", focused = true, jumpable = true } } })
        local picker = open(controller({}, { { hostId = host_a, hostname = "obs.example", name = "obs", state = "online", agents = { remote } } }))
        settle(picker, 1)
        assert.is_truthy(table.concat(find(picker, 1).preview, "\n"):find("obs pane %3 (󰌗 :2)", 1, true))
    end)

    it("the switcher preview lists the project", function()
        local remote = agent(1, "Remote", { views = { view("%1") } })
        remote.project = "agency-session-labels"
        local picker = open(controller({ remote }))
        settle(picker, 1)
        local item = find(picker, 1)
        assert.is_true(vim.tbl_contains(item.preview, string.format("%-14s%s", "Project:", "agency-session-labels")))
        assert.is_truthy(item.text:find("agency-session-labels", 1, true))
    end)

    it("the formatted row shows the project only when set", function()
        local with, without = agent(1, "With", { views = { view("%1") } }), agent(2, "Without", { views = { view("%2") } })
        with.project = "agency-session-labels"
        local picker = open(controller({ with, without }))
        settle(picker, 2)
        local function rendered(id)
            local parts = {}
            for _, chunk in ipairs(picker.format(find(picker, id), picker)) do parts[#parts + 1] = chunk[1] end
            return table.concat(parts)
        end
        assert.is_truthy(rendered(1):find("With · agency-session-labels", 1, true))
        assert.is_nil(rendered(2):find("·", 1, true))
    end)

    local function switching(row, respond, at)
        local argvs, messages = {}, {}
        local picker = open(controller({ row }), {
            notify = function(message) messages[#messages + 1] = message end,
            here = at or here,
            system = function(argv, _, callback)
                argvs[#argvs + 1] = argv
                local result = respond or { code = 0, stdout = "" }
                vim.schedule(function() callback(result) end)
                return {}
            end,
        })
        settle(picker, 1)
        picker:action("confirm")
        vim.wait(100, function() return #messages > 0 end)
        return argvs, messages, picker
    end

    local function envelope(body) return vim.json.encode(vim.tbl_extend("force", { protocol = "agency-request/1" }, body)) .. "\n" end

    it("selecting a row runs agy switch with its agent id", function()
        local argvs, messages, picker = switching(agent(1, "Shown", { views = { view("%1") } }),
            { code = 0, stdout = envelope({ ok = true, result = { state = "switch", agentId = id(1), outcome = "switched" } }) })
        assert.are.same({ { "agy", "switch", id(1), "--json" } }, argvs)
        assert.are.same({}, messages)
        assert.is_true(picker.closed == true)
    end)

    it("an error envelope is notified verbatim", function()
        local _, messages = switching(agent(1, "Shown", { views = { view("%1") } }),
            { code = 1, stdout = envelope({ ok = false, error = { code = "no_window", message = "No open window for obs" } }) })
        assert.are.same({ "No open window for obs" }, messages)
    end)

    it("switched_not_shown notifies Switched, but could not show the session", function()
        local _, messages = switching(agent(1, "Shown", { views = { view("%1") } }),
            { code = 0, stdout = envelope({ ok = true, result = { state = "switch", agentId = id(1), outcome = "switched_not_shown" } }) })
        assert.are.same({ "Switched, but could not show the session" }, messages)
    end)

    it("unparseable output notifies Update Agency (agy switch failed)", function()
        for _, result in ipairs({
            { code = 1, stdout = "not json" },
            { code = 1, stdout = "" },
            { code = 1, stdout = vim.json.encode({ protocol = "agency-control/2", ok = false }) },
        }) do
            local _, messages = switching(agent(1, "Shown", { views = { view("%1") } }), result)
            assert.are.same({ "Update Agency (agy switch failed)" }, messages)
        end
        local _, messages = switching(agent(1, "Shown", { views = { view("%1") } }), { code = 2, stdout = "", stderr = "usage: agy\nmore\n" })
        assert.are.same({ "Update Agency (agy switch failed)\nusage: agy" }, messages)
    end)

    it("picking the here row runs nothing", function()
        local argvs, messages, picker = switching(agent(1, "Here", { views = { view("%1", { nvim = here.servername }) } }), nil,
            { servername = here.servername, agentId = id(1) })
        assert.are.same({}, argvs)
        assert.are.same({}, messages)
        assert.is_true(picker.closed == true)
    end)

    it("selecting an unselectable row does nothing", function()
        local switched = 0
        local picker = open(controller({ agent(1, "Hidden", { views = {} }) },
            { { hostId = host_a, hostname = "gone.example", state = "offline", agents = {} } }), { system = function() switched = switched + 1 end })
        settle(picker, 2)
        for index = 1, 2 do
            picker.list:view(index)
            picker:action("confirm")
        end
        local done = false
        vim.defer_fn(function() done = true end, 50)
        assert.is_true(vim.wait(1000, function() return done end))
        assert.are.equal(0, switched)
        assert.is_false(picker.closed == true)
    end)

    it("on a devbox the switcher only notifies", function()
        vim.uv.os_uname = function() return vim.tbl_extend("force", uname(), { sysname = "Linux" }) end
        local messages, requested = {}, 0
        local before = #Snacks.picker.get()
        local picker = open(controller({}, {}, {
            sessions = function() requested = requested + 1 end,
            notify = function(message) messages[#messages + 1] = message end,
        }))
        assert.is_nil(picker)
        assert.are.same({ "The session switcher works from the laptop" }, messages)
        assert.are.equal(0, requested)
        assert.are.equal(before, #Snacks.picker.get())
    end)
end)

describe("Agency session switch", function()
    local id = control.id

    describe("show_agent", function()
        local f
        before_each(function() f = require("fixtures.agency_native").new() end)
        after_each(function() f.close() end)

        it("shows a live session by agent id", function()
            f.manager.widget:hide()
            assert.is_false(f.manager.widget:is_open())
            assert.is_true(require("sodium.agency").show_agent(control.target_a.agentId))
            assert.is_true(f.manager.widget:is_open())
            assert.is_false(require("sodium.agency").show_agent(id(999)))
            assert.is_false(require("sodium.agency").show_agent("not-a-uuid"))
        end)
    end)
end)