local M = {}

local metadata_keys = {
    ["Project root"] = "project_root",
    ["Current branch"] = "branch",
    Platform = "platform",
    Editor = "editor",
    Shell = "shell",
}

local function file_uri_to_path(uri)
    local ok, path = pcall(vim.uri.to_fname, uri)
    return ok and path or uri:gsub("^file://", "")
end

function M.parse_title(raw_title, allow_incomplete_environment)
    local raw = type(raw_title) == "string" and raw_title or ""
    local metadata = {}
    local environment = raw:match("<environment_info>%s*(.-)%s*</environment_info>")
        or allow_incomplete_environment and raw:match("<environment_info>%s*(.*)$")

    if environment then
        environment = environment:gsub("%s+%- ", "\n- ")
        for line in environment:gmatch("[^\r\n]+") do
            local key, value = line:match("^%- ([^:]+):%s*(.*)$")
            local normalized_key = key and metadata_keys[key]
            if normalized_key and value ~= "" then
                metadata[normalized_key] = value
            end
        end
    end

    for label, uri in raw:gmatch("%[@([^%]]+)%]%((file://[^%)]+)%)") do
        local path = file_uri_to_path(uri)
        if not metadata.plan and (label:match("%.md$") or path:find("/stripe/work/projects/", 1, true)) then
            metadata.plan = path
        end
    end

    local title = raw
        :gsub("<environment_info>.-</environment_info>", " ")
        :gsub("%[@[^%]]+%]%((file://[^%)]+)%)", " ")
        :gsub("%s+", " ")
    if allow_incomplete_environment then
        title = title:gsub("<environment_info>.*$", " ")
    end
    title = vim.trim(title)

    return title, metadata
end

return M