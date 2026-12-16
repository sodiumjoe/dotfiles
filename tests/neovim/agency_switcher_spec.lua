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
            nvim = opts.nvim or "/tmp/nvim.sock", focused = opts.focused or false }
    end

    local function agent(n, title, live)
        local row = { agentId = id(n), backendId = "codex-acp", cwd = "/work/a", createdAt = "2026-12-16T00:00:00.000Z",
            title = title, lastActivityAt = vim.NIL, name = vim.NIL, live = vim.NIL }
        if live then
            row.live = { activity = live.activity or "idle", handlerGeneration = id(2), providerGeneration = id(100 + n), model = "gpt-5",
                mode = vim.NIL, pendingApprovals = live.approvals or 0, editors = 1, promptEditors = 1, focusedEditors = 0, views = live.views }
        end
        return row
    end

    local function by_agent(rows, n)
        for _, row in ipairs(rows) do if row.agentId == id(n) then return row end end
    end

    local function open(controller, deps)
        local picker = require("sodium.agency.switcher").open(controller, deps or { switch = function() end })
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
             "views":[{"tmux":{"socket":"/private/tmp/tmux-501/default","pane":"%12","session":"main","window":4},"nvim":"/tmp/nvim.12.sock","focused":true}]}}]}]])
        local remotes = vim.json.decode([[{"hosts":[{"hostId":"]] .. host_a .. [[","hostname":"qa-mydev--obs.northwest.stripe.io","name":"obs","state":"online",
            "since":null,"handlerGeneration":"00000000-0000-4000-8000-000000000003","error":null,"agents":[
            {"agentId":"00000000-0000-4000-8000-000000000012","backendId":"claude-agent-acp","cwd":"/pay/src","createdAt":"2026-12-16T00:00:00.000Z",
             "title":"Investigate jest","lastActivityAt":null,"live":{"activity":"working","handlerGeneration":"00000000-0000-4000-8000-000000000003",
             "providerGeneration":"00000000-0000-4000-8000-000000000112","model":null,"mode":null,"pendingApprovals":1,"editors":1,"promptEditors":1,"focusedEditors":0,
             "views":[{"tmux":{"socket":"/tmp/tmux-1000/default","pane":"%3","session":"󰌗 ","window":2},"nvim":"/tmp/nvim.3.sock","focused":false}]}}]}]}]])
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

    it("states and order", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(5, "E entry", { approvals = 1, views = { { tmux = { socket = "/tmp/agency/entry-tmux.sock", pane = "%1", session = "a", window = 1 }, nvim = "/n", focused = true } } }),
            agent(4, "D hidden", { activity = "working", views = {} }),
            agent(3, "C working", { activity = "working", views = { view("%3") } }),
            agent(2, "B waiting", { views = { view("%2") } }),
            agent(1, "A approval", { approvals = 1, views = { view("%1") } }),
        }, {}, here)
        local seen = {}
        for _, row in ipairs(rows) do seen[#seen + 1] = { row.title, row.state, row.selectable } end
        assert.are.same({
            { "A approval", "needs approval", true },
            { "B waiting", "waiting for input", true },
            { "C working", "working", true },
            { "E entry", "needs approval", false },
            { "D hidden", "working", false },
        }, seen)
    end)

    it("a session with no switchable view is not selectable and keeps its state", function()
        local nview = function(tmux) return { { tmux = tmux, nvim = "/n", focused = true } } end
        local cases = {
            { activity = "working" },
            { activity = "working", views = {} },
            { activity = "working", views = nview(vim.NIL) },
            { activity = "working", views = nview({ socket = "/tmp/tmux-501/work", pane = "%4", session = "a", window = 1 }) },
            { activity = "working", views = nview({ socket = "/tmp/tmux-501/default", pane = "12", session = "a", window = 1 }) },
        }
        local raw = {}
        for index, live in ipairs(cases) do raw[index] = agent(index, "case " .. index, live) end
        local rows = require("sodium.agency.switcher").rows(raw, {}, here)
        assert.are.equal(#cases, #rows)
        for _, row in ipairs(rows) do
            assert.is_false(row.selectable)
            assert.is_nil(row.view)
            assert.are.equal("working", row.state)
        end
    end)

    it("prefers a focused switchable view", function()
        local rows = require("sodium.agency.switcher").rows({
            agent(1, "A", { views = { { tmux = vim.NIL, nvim = "/n", focused = true }, view("%7"), view("%8", { focused = true }) } }),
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
        local remote = agent(1, "Remote", { views = { { tmux = { socket = "/tmp/tmux-1000/default", pane = "%3", session = "󰌗 ", window = 2 }, nvim = "/n", focused = true } } })
        local picker = open(controller({}, { { hostId = host_a, hostname = "obs.example", name = "obs", state = "online", agents = { remote } } }))
        settle(picker, 1)
        assert.is_truthy(table.concat(find(picker, 1).preview, "\n"):find("obs pane %3 (󰌗 :2)", 1, true))
    end)

    it("selecting a selectable row closes the popup and switches to it", function()
        local switched = {}
        local picker = open(controller({ agent(1, "Shown", { views = { view("%1") } }) }), { switch = function(row) switched[#switched + 1] = row end })
        settle(picker, 1)
        picker:action("confirm")
        assert.is_true(vim.wait(1000, function() return #switched == 1 end))
        assert.are.equal(id(1), switched[1].agentId)
        assert.are.equal("%1", switched[1].view.tmux.pane)
        assert.is_true(picker.closed == true)
    end)

    it("selecting an unselectable row does nothing", function()
        local switched = 0
        local picker = open(controller({ agent(1, "Hidden", { views = {} }) },
            { { hostId = host_a, hostname = "gone.example", state = "offline", agents = {} } }), { switch = function() switched = switched + 1 end })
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
    local hostname = "qa-mydev--obs.northwest.stripe.io"
    local list_format = "#{pane_id}\t#{@remote_host}\t#{@remote_control_path}\t#{window_activity}\t#{pane_title}"
    local forbidden = { "prefix", "key-table", "nest", "unnest", "send-keys" }

    local function local_row(opts)
        opts = opts or {}
        return { label = "local", agentId = id(1), title = "A", state = "waiting for input", approvals = 0, here = opts.here or false, selectable = true,
            view = { tmux = { socket = "/private/tmp/tmux-501/default", pane = "%12", session = "main", window = 4 }, nvim = opts.nvim or "/tmp/nvim.12.sock", focused = true } }
    end

    local function devbox_row(opts)
        opts = opts or {}
        return { hostId = string.rep("a", 64), label = "obs", hostname = hostname, agentId = id(2), title = "B", state = "working", approvals = 0, here = false, selectable = true,
            view = { tmux = { socket = "/tmp/tmux-1000/default", pane = "%3", session = "󰌗 ", window = 2 }, nvim = opts.nvim or "/tmp/nvim.3.sock", focused = false } }
    end

    local function panes(lines) return table.concat(lines, "\n") .. "\n" end
    local default_panes = panes({
        "%20\t" .. hostname .. "\t/Users/me/.ssh/cm-obs\t100\t󰌗 work",
        "%21\t" .. hostname .. "\t/Users/me/.ssh/cm-obs\t200\t󰌗 work",
        "%22\t" .. hostname .. "\t/Users/me/.ssh/cm-obs\t300\tzsh",
        "%23\tother.example\t/Users/me/.ssh/cm-other\t400\t󰌗 work",
        "%24\t" .. hostname .. "\t/Users/me/.ssh/cm-%r@%h\t500\t󰌗 work",
        "%25\t\t\t600\t󰌗 work",
        "%1\t\t\t700\tnvim",
    })

    local function expression(agent_id) return "luaeval('require(\"sodium.agency\").show_agent(_A)', '" .. agent_id .. "')" end
    local function ssh(remote)
        return { "ssh", "-n", "-S", "/Users/me/.ssh/cm-obs", "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes", hostname, remote }
    end

    local function harness(respond)
        local h = { argvs = {}, messages = {}, shown = {} }
        h.switch = require("sodium.agency.switch").new({
            run = function(argv, callback)
                h.argvs[#h.argvs + 1] = vim.deepcopy(argv)
                local code, stdout = 0, ""
                local answer, output
                if respond then answer, output = respond(argv) end
                if answer ~= nil then code, stdout = answer, output or "" end
                if argv[1] == "tmux" and argv[2] == "list-panes" and stdout == "" and code == 0 then stdout = default_panes end
                if (argv[1] == "nvim" or argv[1] == "ssh" and argv[#argv]:find("bin/nvim", 1, true)) and stdout == "" and code == 0 then stdout = "true\n" end
                callback(code, stdout)
            end,
            notify = function(message) h.messages[#h.messages + 1] = message end,
            show_here = function(agent_id) h.shown[#h.shown + 1] = agent_id; return true end,
        }).switch
        return h
    end

    local function tmux(pane)
        return { { "tmux", "switch-client", "-t", pane }, { "tmux", "select-window", "-t", pane }, { "tmux", "select-pane", "-t", pane } }
    end

    local scenarios = {
        ["local"] = function() local h = harness(); h.switch(local_row()); return h end,
        here_nvim = function() local h = harness(); h.switch(local_row({ nvim = vim.v.servername })); return h end,
        devbox = function() local h = harness(); h.switch(devbox_row()); return h end,
        no_window = function()
            local h = harness(function(argv) if argv[2] == "list-panes" then return 0, panes({ "%22\t" .. hostname .. "\t/Users/me/.ssh/cm-obs\t300\tzsh" }) end end)
            h.switch(devbox_row()); return h
        end,
        failed_tmux = function()
            local h = harness(function(argv) if argv[2] == "select-window" then return 1, "" end end)
            h.switch(local_row()); return h
        end,
        false_show = function()
            local h = harness(function(argv) if argv[1] == "nvim" then return 0, "false\n" end end)
            h.switch(local_row()); return h
        end,
        false_devbox_show = function()
            local h = harness(function(argv) if argv[1] == "ssh" and argv[#argv]:find("bin/nvim", 1, true) then return 0, "v:null\n" end end)
            h.switch(devbox_row()); return h
        end,
        here_row = function() local h = harness(); h.switch(local_row({ here = true })); return h end,
    }

    it("switching to a local row selects its pane and shows the session", function()
        local h = scenarios["local"]()
        local expected = tmux("%12")
        expected[4] = { "nvim", "--server", "/tmp/nvim.12.sock", "--remote-expr", expression(id(1)) }
        assert.are.same(expected, h.argvs)
        assert.are.equal("luaeval(", h.argvs[4][5]:sub(1, 8))
        assert.are.same({}, h.messages)
        assert.are.same({}, h.shown)
    end)

    it("a view in this Neovim is shown directly", function()
        local h = scenarios.here_nvim()
        assert.are.same(tmux("%12"), h.argvs)
        assert.are.same({ id(1) }, h.shown)
        assert.are.same({}, h.messages)
    end)

    it("switching to a devbox row goes through the laptop pane and the control connection", function()
        local h = scenarios.devbox()
        local expected = { { "tmux", "list-panes", "-a", "-F", list_format } }
        vim.list_extend(expected, tmux("%21"))
        expected[#expected + 1] = ssh([["$HOME"/bin/tmux -S '/tmp/tmux-1000/default' select-window -t '%3' \; select-pane -t '%3']])
        expected[#expected + 1] = ssh([["$HOME"/bin/nvim --server '/tmp/nvim.3.sock' --remote-expr ]] .. "'" .. expression(id(2)):gsub("'", "'\\''") .. "'")
        assert.are.same(expected, h.argvs)
        assert.are.same({}, h.messages)
        assert.are.same({}, h.shown)
    end)

    it("panes not showing the devbox are skipped", function()
        local h = scenarios.devbox()
        for _, argv in ipairs(h.argvs) do
            for _, value in ipairs(argv) do
                for _, skipped in ipairs({ "%20", "%22", "%23", "%24", "%25", "%1" }) do assert.are_not.equal(skipped, value) end
            end
        end
    end)

    it("the ssh command can't open a new connection", function()
        local count = 0
        for _, name in ipairs({ "devbox", "false_devbox_show" }) do
            for _, argv in ipairs(scenarios[name]().argvs) do
                if argv[1] == "ssh" then
                    count = count + 1
                    assert.are.same({ "ssh", "-n", "-S", "/Users/me/.ssh/cm-obs", "-o", "ControlMaster=no", "-o", "ProxyCommand=false", "-o", "BatchMode=yes" },
                        vim.list_slice(argv, 1, 10))
                    assert.are.equal(12, #argv)
                end
            end
        end
        assert.are.equal(4, count)
    end)

    it("the remote command string is quoted for the remote shell", function()
        local h = scenarios.devbox()
        local remote_tmux, remote_nvim = h.argvs[5][12], h.argvs[6][12]
        assert.are.equal([["$HOME"/bin/tmux -S '/tmp/tmux-1000/default' select-window -t '%3' \; select-pane -t '%3']], remote_tmux)
        local odd = harness()
        odd.switch(devbox_row({ nvim = "/tmp/it's here/nvim.sock" }))
        local dir = vim.fn.tempname()
        vim.fn.mkdir(dir .. "/bin", "p")
        for _, name in ipairs({ "nvim", "tmux" }) do
            vim.fn.writefile({ "#!/bin/sh", "printf '%s\\n' \"$(basename \"$0\")\"", "for arg in \"$@\"; do printf '%s\\n' \"$arg\"; done" }, dir .. "/bin/" .. name)
            vim.fn.setfperm(dir .. "/bin/" .. name, "rwx------")
        end
        local function shell(remote)
            local result = vim.system({ "sh", "-c", remote }, { text = true, env = { HOME = dir, PATH = dir .. "/bin:" .. vim.env.PATH } }):wait()
            assert.are.equal(0, result.code)
            return vim.split(vim.trim(result.stdout), "\n", { plain = true })
        end
        local ok, err = pcall(function()
            assert.are.same({ "tmux", "-S", "/tmp/tmux-1000/default", "select-window", "-t", "%3", ";", "select-pane", "-t", "%3" }, shell(remote_tmux))
            assert.are.same({ "nvim", "--server", "/tmp/nvim.3.sock", "--remote-expr", expression(id(2)) }, shell(remote_nvim))
            assert.are.same({ "nvim", "--server", "/tmp/it's here/nvim.sock", "--remote-expr", expression(id(2)) }, shell(odd.argvs[6][12]))
        end)
        vim.fn.delete(dir, "rf")
        assert(ok, err)
    end)

    it("no laptop window for the box notifies and stops", function()
        local h = scenarios.no_window()
        assert.are.same({ { "tmux", "list-panes", "-a", "-F", list_format } }, h.argvs)
        assert.are.same({ "No open window for obs" }, h.messages)
    end)

    it("a failed tmux command notifies and stops", function()
        local h = scenarios.failed_tmux()
        assert.are.same(vim.list_slice(tmux("%12"), 1, 2), h.argvs)
        assert.are.same({ "Could not switch: tmux select-window" }, h.messages)
    end)

    it("a false show result notifies but keeps the switch", function()
        local h = scenarios.false_show()
        assert.are.equal(4, #h.argvs)
        assert.are.same({ "Switched, but could not show the session" }, h.messages)
        local remote = scenarios.false_devbox_show()
        assert.are.equal(6, #remote.argvs)
        assert.are.same({ "Switched, but could not show the session" }, remote.messages)
        local direct = require("sodium.agency.switch").new({ run = function(_, callback) callback(0, "") end, notify = function(message) h.messages[#h.messages + 1] = message end,
            show_here = function() return false end })
        h.messages = {}
        direct.switch(local_row({ nvim = vim.v.servername }))
        assert.are.same({ "Switched, but could not show the session" }, h.messages)
    end)

    it("picking the here row runs nothing", function()
        local h = scenarios.here_row()
        assert.are.same({}, h.argvs)
        assert.are.same({}, h.messages)
        assert.are.same({}, h.shown)
    end)

    it("an invalid location runs nothing", function()
        local bad = {
            function(row) row.view.tmux.pane = "%3; rm" end,
            function(row) row.agentId = "not-a-uuid" end,
            function(row) row.view.nvim = "relative.sock" end,
            function(row) row.view.tmux.socket = "/tmp/a\nb" end,
            function(row) row.hostname = "-oProxyCommand=x" end,
        }
        for _, mutate in ipairs(bad) do
            local row = devbox_row()
            mutate(row)
            local h = harness()
            h.switch(row)
            assert.are.same({}, h.argvs)
            assert.are.same({ "Could not switch: invalid session location" }, h.messages)
        end
    end)

    it("no command changes nesting", function()
        local total = 0
        for _, scenario in pairs(scenarios) do
            for _, argv in ipairs(scenario().argvs) do
                total = total + 1
                for _, value in ipairs(argv) do
                    for _, word in ipairs(forbidden) do
                        assert.is_nil(value:find("%f[%w%-]" .. vim.pesc(word) .. "%f[^%w%-]"), word .. " in " .. vim.inspect(argv))
                    end
                end
            end
        end
        assert.is_true(total > 0)
    end)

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