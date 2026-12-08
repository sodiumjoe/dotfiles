require("hs.ipc")

local windowRules = require("window_rules")

hs.window.animationDuration = 0.01
local log = hs.logger.new("window_focus", 5)
-- log.log("logging enabled")
local calendarFilter = hs.window.filter.new(false):setAppFilter("Google Calendar", { visible = true })
local chatFilter = hs.window.filter.new(false):setAppFilter("Google Chat", { visible = true })
local ghosttyFilter = hs.window.filter.new(false):setAppFilter("Ghostty")
local zoomFilter = hs.window.filter.new(false)
zoomFilter:setAppFilter("Zoom", { visible = true })
zoomFilter:setAppFilter("zoom.us", { visible = true })
local slackFilter = hs.window.filter.new(false):setAppFilter("Slack", { visible = true })

-- hs.window.highlight.ui.overlay=true
hs.window.highlight.ui.overlayColor = { 0, 0, 0, 0.001 }
hs.window.highlight.ui.frameWidth = 10
hs.window.highlight.ui.frameColor = { 0, 0, 0, 0.25 }
hs.window.highlight.start()

local gap = 22

local positions = {
    left = { x = 0, y = 0, w = 12, h = 24 },
    right = { x = 12, y = 0, w = 12, h = 24 },
    top = { x = 0, y = 0, w = 24, h = 8 },
    topLeft = { x = 0, y = 0, w = 12, h = 8 },
    topRight = { x = 12, y = 0, w = 12, h = 8 },
    bottom = { x = 0, y = 8, w = 24, h = 16 },
    bottomLeft = { x = 0, y = 12, w = 12, h = 12 },
    bottomRight = { x = 12, y = 12, w = 12, h = 12 },
    maximized = { x = 0, y = 0, w = 24, h = 24 },
    topZoom = { x = 1, y = 8, w = 22, h = 8 },
    bottomZoom = { x = 1, y = 16, w = 22, h = 8 },
}

local function resetGrid()
    hs.grid.setMargins({ gap, gap })
    for _, screen in pairs(hs.screen.allScreens()) do
        hs.grid.setGrid("24x24", screen)
    end
end

resetGrid()

local function isLaptopScreen(win)
    return win:screen() == hs.screen.primaryScreen()
end

local function isWorkstation()
    return #hs.screen.allScreens() > 1
end

local function moveToSlot(slot, win)
    win = win or hs.window.frontmostWindow()
    local screens = hs.screen.allScreens()
    if slot == 1 then
        local screen = screens[1]
        return hs.grid.set(win, positions.left, screen)
    elseif slot == 2 then
        local screen = screens[1]
        return hs.grid.set(win, positions.right, screen)
    elseif #screens < 2 then
        return
    elseif slot == 3 then
        local screen = screens[2]
        return hs.grid.set(win, positions.left, screen)
    elseif slot == 4 then
        local screen = screens[2]
        return hs.grid.set(win, positions.right, screen)
    end
end

local function focusCandidates()
    local currentSpaceIds = {}
    for _, win in ipairs(hs.window.filter.defaultCurrentSpace:getWindows()) do
        currentSpaceIds[win:id()] = true
    end

    local windows = {}
    for _, win in ipairs(hs.window.orderedWindows()) do
        local app = win:application()
        local frame = win:frame()
        local isZoomBackground = app
            and (app:name() == "Zoom" or app:name() == "zoom.us")
            and win:title() == "Zoom Workplace"
        if currentSpaceIds[win:id()] and win:isStandard() and frame.w > 0 and frame.h > 0 and not isZoomBackground then
            table.insert(windows, win)
        end
    end
    return windows
end

local function focusLeft()
    local focusedWindow = hs.window.frontmostWindow()
    focusedWindow:focusWindowWest(focusCandidates(), true, true)
end

local function focusRight()
    local focusedWindow = hs.window.frontmostWindow()
    focusedWindow:focusWindowEast(focusCandidates(), true, true)
end

local function focusUp()
    local focusedWindow = hs.window.frontmostWindow()
    focusedWindow:focusWindowNorth(focusCandidates(), true)
end

local function focusDown()
    local focusedWindow = hs.window.frontmostWindow()
    focusedWindow:focusWindowSouth(focusCandidates(), true)
end

local function pushLeft()
    local win = hs.window.frontmostWindow()
    local screen = win:screen()

    if hs.grid.get(win) ~= positions.left and not isWorkstation() then
        return hs.grid.set(win, positions.left)
    end

    local screenToWest = screen:toWest()

    local position = (isWorkstation() and positions.bottom) or positions.right
    if screenToWest then
        hs.grid.set(win, position, screenToWest)
        if isWorkstation() and isLaptopScreen(win) then
            win:maximize()
        end
        return
    end
end

local function pushRight()
    local win = hs.window.frontmostWindow()
    local screen = win:screen()

    if hs.grid.get(win) ~= positions.right and not isWorkstation() then
        return hs.grid.set(win, positions.right)
    end

    local screenToEast = screen:toEast()

    local position = isWorkstation() and positions.bottom or positions.left

    if screenToEast then
        return hs.grid.set(win, position, screenToEast)
    end
end

local function pushTop()
    local win = hs.window.frontmostWindow()
    hs.grid.set(win, positions.top)
end

local function pushBottom()
    local win = hs.window.frontmostWindow()
    hs.grid.set(win, positions.bottom)
end

local function pushTopLeft()
    local win = hs.window.frontmostWindow()
    hs.grid.set(win, positions.topLeft)
end

-- local function pushTopRight()
-- 	local win = hs.window.frontmostWindow()
-- 	hs.grid.set(win, positions.topRight)
-- end

local function pushBottomLeft()
    local win = hs.window.frontmostWindow()
    hs.grid.set(win, positions.bottomLeft)
end

-- local function pushBottomRight()
-- 	local win = hs.window.frontmostWindow()
-- 	hs.grid.set(win, positions.bottomRight)
-- end

local function maximize(win)
    win = win or hs.window.frontmostWindow()
    if isLaptopScreen(win) then
        win:maximize()
    else
        hs.grid.set(win, positions.maximized)
    end
end

local function layoutWin(win, screenIndex, position)
    for screen, screenPos in pairs(hs.screen.screenPositions()) do
        if screenPos.x == screenIndex then
            hs.grid.set(win, position, screen)
        end
    end
end

local function layoutApp(filter, screenIndex, position)
    for _, win in pairs(filter:getWindows()) do
        layoutWin(win, screenIndex, position)
    end
end

local function layoutChrome(screenIndex, position)
    local chrome = hs.application.find("Google Chrome")
    if not chrome or type(chrome) == "boolean" then
        return
    end

    windowRules.forEachUsableManagedWindow(chrome:allWindows() or {}, function(win)
        layoutWin(win, screenIndex, position)
    end)
end

local function currentZoomWindows()
    local zoom = hs.application.find("Zoom") or hs.application.find("zoom.us")
    if not zoom or type(zoom) == "boolean" then
        return { meetings = {} }
    end

    return windowRules.classifyZoomWindows(zoom:allWindows() or {})
end

local function waitFor(predicate, timeout, callback)
    local deadline = hs.timer.secondsSinceEpoch() + timeout
    local function poll()
        if predicate() then
            return callback(true)
        end
        if hs.timer.secondsSinceEpoch() > deadline then
            return callback(false)
        end
        hs.timer.doAfter(0.05, poll)
    end
    poll()
end

local function activeSpace()
    return hs.spaces.activeSpaceOnScreen(hs.screen.primaryScreen())
end

local function windowSpace(win)
    local spaces = hs.spaces.windowSpaces(win:id())
    return spaces and spaces[1]
end

local function switchToSpace(target, callback)
    local spaces = hs.spaces.spacesForScreen(hs.screen.primaryScreen()) or {}
    local function indexOf(id)
        for i, space in ipairs(spaces) do
            if space == id then
                return i
            end
        end
    end

    local function step()
        local from, to = indexOf(activeSpace()), indexOf(target)
        if not from or not to then
            return callback(false)
        end
        if from == to then
            return hs.timer.doAfter(0.2, function()
                callback(true)
            end)
        end
        local offset = to > from and 1 or -1
        local expected = spaces[from + offset]
        hs.eventtap.keyStroke({ "ctrl", "cmd" }, offset > 0 and "l" or "h", 0)
        waitFor(
            function()
                return activeSpace() == expected
            end,
            3,
            function(ok)
                if ok then
                    step()
                else
                    callback(false)
                end
            end
        )
    end

    step()
end

local function dragWindowToSpace(win, direction, target, callback)
    win:focus()
    hs.timer.doAfter(0.15, function()
        local zoomRect = win:zoomButtonRect()
        if not zoomRect then
            return callback(false)
        end
        local grabPoint = hs.geometry.point(zoomRect.x + zoomRect.w + 5, zoomRect.y + zoomRect.h / 2)
        local origCursor = hs.mouse.absolutePosition()

        hs.eventtap.event.newMouseEvent(hs.eventtap.event.types.leftMouseDown, grabPoint):post()
        hs.timer.doAfter(0.15, function()
            local key = direction == "right" and "l" or "h"
            hs.eventtap.keyStroke({ "ctrl", "cmd" }, key, 0)
            waitFor(
                function()
                    return windowSpace(win) == target
                end,
                3,
                function(moved)
                    hs.eventtap.event.newMouseEvent(hs.eventtap.event.types.leftMouseUp, grabPoint):post()
                    hs.mouse.absolutePosition(origCursor)
                    if not moved then
                        return callback(false)
                    end
                    waitFor(
                        function()
                            return activeSpace() == target
                        end,
                        3,
                        function(arrived)
                            hs.timer.doAfter(0.3, function()
                                callback(arrived)
                            end)
                        end
                    )
                end
            )
        end)
    end)
end

local function moveWindowsToDesktops(callback)
    local screenSpaces = hs.spaces.spacesForScreen(hs.screen.primaryScreen())
    local workSpace = screenSpaces[1]
    local personalSpace = screenSpaces[2]
    if not workSpace or not personalSpace then
        if callback then
            callback()
        end
        return
    end

    local originalSpace = activeSpace()

    -- Collect windows that need moving
    local toMove = {}

    -- Chrome windows: match by profile name in title
    local chrome = hs.application.find("Google Chrome")
    if chrome and type(chrome) ~= "boolean" then
        windowRules.forEachManagedWindow(chrome:allWindows() or {}, function(win)
            local title = win:title()
            local sp = hs.spaces.windowSpaces(win:id())
            local curSpace = sp and sp[1]
            if not curSpace then
                return
            end

            if title:find("Joe %(stripe%.com%)") and curSpace ~= workSpace then
                table.insert(toMove, { win = win, target = workSpace })
            elseif
                not title:find("stripe%.com")
                and title:find("Google Chrome %- Joe")
                and curSpace ~= personalSpace
            then
                table.insert(toMove, { win = win, target = personalSpace })
            end
        end)
    end

    -- PWAs that should be on the personal space
    local personalApps = { "Google Chat", "Messages" }
    for _, appName in ipairs(personalApps) do
        local app = hs.application.find(appName)
        if app and type(app) == "userdata" and app.allWindows then
            for _, win in ipairs(app:allWindows() or {}) do
                local sp = hs.spaces.windowSpaces(win:id())
                local curSpace = sp and sp[1]
                if curSpace and curSpace ~= personalSpace then
                    table.insert(toMove, { win = win, target = personalSpace })
                end
            end
        end
    end

    if #toMove == 0 then
        if callback then
            callback()
        end
        return
    end

    -- Move windows one at a time via chained callbacks
    local function finish()
        switchToSpace(originalSpace, function(ok)
            if not ok then
                log.e("could not return to space " .. tostring(originalSpace))
            end
            if callback then
                hs.timer.doAfter(0.3, callback)
            end
        end)
    end

    local function moveNext(i)
        if i > #toMove then
            return finish()
        end

        local entry = toMove[i]
        local winOnSpace = windowSpace(entry.win)
        if not winOnSpace or winOnSpace == entry.target then
            return moveNext(i + 1)
        end
        local direction = (winOnSpace == workSpace) and "right" or "left"

        -- Navigate to the window's space first so focus + drag works
        switchToSpace(winOnSpace, function(switched)
            if not switched then
                log.e("could not switch to space " .. tostring(winOnSpace))
                return finish()
            end
            dragWindowToSpace(entry.win, direction, entry.target, function(moved)
                if not moved then
                    log.e("could not move window to space " .. tostring(entry.target) .. ": " .. entry.win:title())
                end
                moveNext(i + 1)
            end)
        end)
    end

    moveNext(1)
end

local function layoutWindows()
    local screens = hs.screen.allScreens()

    if #screens == 1 then
        for _, win in pairs(chatFilter:getWindows()) do
            win:maximize()
        end
        local filter = hs.window.filter.new()
        windowRules.forEachManagedWindow(filter:getWindows(), maximize)
        return
    end

    resetGrid()

    layoutApp(chatFilter, 2, positions.bottom)
    layoutApp(ghosttyFilter, 2, positions.bottom)
    layoutApp(calendarFilter, 2, positions.top)

    local slack = slackFilter:getWindows()[1]
    if slack then
        layoutWin(slack, 0, positions.maximized)
        slack:maximize()
    end

    local zoomWindows = currentZoomWindows()
    local mainZoomWindow = zoomWindows.main
    local zoomMeetingTop, zoomMeetingBottom = windowRules.planZoomMeetingLayout(zoomWindows.meetings, function(win)
        return hs.grid.get(win) == positions.topZoom
    end)

    if mainZoomWindow then
        hs.grid.set(mainZoomWindow, positions.maximized, hs.screen.primaryScreen())
        mainZoomWindow:maximize()
        mainZoomWindow:sendToBack()
    end

    local speakers = hs.audiodevice.findOutputByName("CalDigit TS4 Audio - Rear")
        or hs.audiodevice.findOutputByName("MacBook Pro Speakers")

    if zoomMeetingTop then
        layoutChrome(2, positions.bottom)
        layoutApp(ghosttyFilter, 2, positions.bottom)
        layoutWin(zoomMeetingTop, 1, positions.topZoom)
        if zoomMeetingBottom then
            layoutWin(zoomMeetingBottom, 1, positions.bottomZoom)
        end
        (zoomWindows.meetings[2] or zoomMeetingTop):focus()
        if speakers then
            speakers:setInputVolume(90)
        end
    else
        layoutChrome(1, positions.bottom)
        if speakers then
            speakers:setInputVolume(25)
        end
    end
end

_G.windowLayoutWatcher = require("auto_layout").start(function()
    hs.brightness.set(100)
    layoutWindows()
end)

local function layout()
    local speakers = hs.audiodevice.findOutputByName("CalDigit TS4 Audio - Rear")
        or hs.audiodevice.findOutputByName("MacBook Pro Speakers")
    if speakers then
        speakers:setDefaultOutputDevice()
    end

    local mic = hs.audiodevice.findInputByName("Yeti Nano") or hs.audiodevice.findInputByName("MacBook Pro Microphone")
    if mic then
        mic:setDefaultInputDevice()
    end

    moveWindowsToDesktops(layoutWindows)
end

local function mute_zoom_or_global()
    local ok, err = pcall(function()
        local zoomWindows = zoomFilter:getWindows()
        if #zoomWindows > 1 then
            local app = zoomWindows[1]:application()
            if app then
                hs.eventtap.keyStroke({ "cmd", "shift" }, "a", nil, app)
            end
        else
            local ytApp = hs.application.find("YouTube Music", true)
            if ytApp then
                ytApp:unhide()
                ytApp:activate()
                hs.timer.doAfter(0.2, function()
                    hs.eventtap.keyStroke({}, ";")
                    hs.timer.doAfter(0.2, function()
                        ytApp:hide()
                    end)
                end)
            else
                hs.eventtap.event.newSystemKeyEvent("PLAY", true):post()
            end
        end
    end)
    if not ok then
        log.e("mute_zoom_or_global error: " .. tostring(err))
    end
end

local function reload()
    hs.reload()
end

hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "k", maximize)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "h", pushLeft)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "l", pushRight)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "u", pushTopLeft)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "o", pushTop)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "m", pushBottomLeft)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, ".", pushBottom)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "j", layout)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "1", function()
    moveToSlot(1)
end)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "2", function()
    moveToSlot(2)
end)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "3", function()
    moveToSlot(3)
end)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "4", function()
    moveToSlot(4)
end)
hs.hotkey.bind({ "cmd", "ctrl", "shift" }, "r", reload)
hs.hotkey.bind({ "ctrl", "shift" }, "h", focusLeft)
hs.hotkey.bind({ "ctrl", "shift" }, "l", focusRight)
hs.hotkey.bind({ "ctrl", "shift" }, "j", focusDown)
hs.hotkey.bind({ "ctrl", "shift" }, "k", focusUp)
hs.hotkey.bind({}, "f20", mute_zoom_or_global)
-- hs.hotkey.bind({"ctrl"}, 'o', focusUp)
-- hs.hotkey.bind({"ctrl"}, '.', focusDown)

-- URL routing: open links in the correct Chrome profile based on domain
local workDomains = {
    "stripe.com",
    "corp.stripe.com",
    "stripe.me",
}

local function domainMatches(host, pattern)
    return host == pattern or host:sub(-(#pattern + 1)) == "." .. pattern
end

local function profileForHost(host)
    if host then
        for _, domain in ipairs(workDomains) do
            if domainMatches(host, domain) then
                return "Default"
            end
        end
    end
    return nil
end

local chromeBin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

hs.urlevent.httpCallback = function(scheme, host, params, fullURL)
    local profile = profileForHost(host)
    if profile then
        hs.task.new(chromeBin, nil, { "--profile-directory=" .. profile, fullURL }):start()
    else
        hs.urlevent.openURLWithBundle(fullURL, "com.google.Chrome")
    end
end