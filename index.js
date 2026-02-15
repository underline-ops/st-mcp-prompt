import { extension_settings, getContext } from '../../../extensions.js';
import {
    saveSettingsDebounced,
    eventSource,
    event_types,
    updateMessageBlock,
} from '../../../../script.js';
import { regexFromString } from '../../../utils.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';
import { mcpApi } from './mcp-api.js';

const extensionName = 'st-mcp-prompt';
const extensionFolderPath = `/scripts/extensions/third-party/${extensionName}`;
const menuItemId = 'mcp_prompt_menu_item';
const settingsContainerId = 'mcp_prompt_container';

const FEEDBACK_MODE = {
    APPEND: 'append',
    INJECT: 'inject',
    BOTH: 'both',
};

const DEFAULT_TOOL_CALL_REGEX = '/<tool_call\\s+server="([^"]+)"\\s+tool="([^"]+)">\\s*([\\s\\S]*?)\\s*<\\/tool_call>/g';
const CACHE_TTL_MS = 30000;
const RESULT_PREVIEW_LIMIT = 6000;
const RESULT_PROMPT_LIMIT = 2500;
const SCHEMA_TEXT_LIMIT = 1200;

const defaultSettings = {
    enabled: true,
    promptInjection: {
        enabled: true,
        template: `<mcp_tools>
你可以使用外部工具。需要调用工具时，请在回复中插入如下标记：
<tool_call server="server_name" tool="tool_name">
{"param1": "value1"}
</tool_call>

你可以在一次回复中包含多个工具调用。

可用工具：
{{mcp_tools_list}}
</mcp_tools>`,
        regex: DEFAULT_TOOL_CALL_REGEX,
        position: 'deep_system',
        depth: 0,
        stripToolTags: false,
    },
    resultFeedback: {
        mode: FEEDBACK_MODE.APPEND,
        resultInjectionDepth: 0,
    },
    retryWithEmptyArgsOnJsonError: true,
    debug: false,
};

const toolsCacheMap = new Map();
let serversCache = [];
let lastCacheRefreshAt = 0;
let pendingToolResults = [];
let apiUnavailableNotified = false;

function mergeMissing(target, defaults) {
    for (const [key, defaultValue] of Object.entries(defaults)) {
        const targetValue = target[key];
        const defaultIsObject =
            defaultValue &&
            typeof defaultValue === 'object' &&
            !Array.isArray(defaultValue);

        if (defaultIsObject) {
            if (!targetValue || typeof targetValue !== 'object' || Array.isArray(targetValue)) {
                target[key] = {};
            }
            mergeMissing(target[key], defaultValue);
            continue;
        }

        if (targetValue === undefined) {
            if (Array.isArray(defaultValue)) {
                target[key] = [...defaultValue];
            } else {
                target[key] = defaultValue;
            }
        }
    }
}

function getSettings() {
    if (!extension_settings[extensionName]) {
        extension_settings[extensionName] = {};
    }
    mergeMissing(extension_settings[extensionName], defaultSettings);
    return extension_settings[extensionName];
}

function notifyInfo(message) {
    if (typeof toastr !== 'undefined') {
        toastr.info(message);
    }
}

function notifySuccess(message) {
    if (typeof toastr !== 'undefined') {
        toastr.success(message);
    }
}

function notifyWarning(message) {
    if (typeof toastr !== 'undefined') {
        toastr.warning(message);
    }
}

function notifyError(message) {
    if (typeof toastr !== 'undefined') {
        toastr.error(message);
    }
}

function logDebug(...args) {
    const settings = getSettings();
    if (!settings.debug) {
        return;
    }
    console.debug(`[${extensionName}]`, ...args);
}

function logInfo(...args) {
    console.log(`[${extensionName}]`, ...args);
}

function logError(...args) {
    console.error(`[${extensionName}]`, ...args);
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJson(value, fallback = '{}') {
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return fallback;
    }
}

function truncateText(text, maxLength) {
    const input = String(text ?? '');
    if (input.length <= maxLength) {
        return input;
    }
    return `${input.slice(0, maxLength)}\n...[truncated]`;
}

function normalizeDepth(value, fallback = 0) {
    const numeric = Number.parseInt(String(value), 10);
    if (!Number.isFinite(numeric) || numeric < 0) {
        return fallback;
    }
    return numeric;
}

function getPromptRole(position) {
    switch (position) {
        case 'deep_user':
            return 'user';
        case 'deep_assistant':
            return 'assistant';
        case 'deep_system':
        default:
            return 'system';
    }
}

function injectPrompt(eventData, role, content, depthInput) {
    if (!eventData || !Array.isArray(eventData.chat) || !content) {
        return;
    }

    const depth = normalizeDepth(depthInput, 0);
    const item = { role, content };

    if (depth <= 0) {
        eventData.chat.push(item);
        return;
    }

    eventData.chat.splice(-depth, 0, item);
}

async function refreshToolsCache(force = false) {
    const now = Date.now();
    if (!force && now - lastCacheRefreshAt < CACHE_TTL_MS && serversCache.length > 0) {
        return;
    }

    const servers = await mcpApi.getServers();
    serversCache = Array.isArray(servers) ? servers : [];

    const connectedServerNames = serversCache
        .filter(server => server?.connected)
        .map(server => server.name);

    const nextMap = new Map();
    for (const serverName of connectedServerNames) {
        try {
            const tools = await mcpApi.getServerTools(serverName);
            nextMap.set(serverName, Array.isArray(tools) ? tools : []);
        } catch (error) {
            nextMap.set(serverName, []);
            logError(`获取服务器 "${serverName}" 工具失败`, error);
        }
    }

    toolsCacheMap.clear();
    for (const [key, value] of nextMap.entries()) {
        toolsCacheMap.set(key, value);
    }

    lastCacheRefreshAt = now;
    apiUnavailableNotified = false;
}

async function refreshToolsCacheSafe(force = false) {
    try {
        await refreshToolsCache(force);
        return true;
    } catch (error) {
        const message = error?.message ?? String(error);
        logError('刷新 MCP 工具缓存失败', error);
        if (!apiUnavailableNotified) {
            notifyWarning(message);
            apiUnavailableNotified = true;
        }
        return false;
    }
}

function formatInputSchema(schema) {
    if (!schema || typeof schema !== 'object') {
        return '{}';
    }
    return truncateText(safeJson(schema), SCHEMA_TEXT_LIMIT);
}

function buildToolsListForPrompt() {
    const activeServers = serversCache
        .filter(server => server?.connected)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    if (activeServers.length === 0) {
        return '-（没有已连接的 MCP 服务器）';
    }

    /** @type {string[]} */
    const lines = [];

    for (const server of activeServers) {
        lines.push(`[server: ${server.name}]`);
        const tools = toolsCacheMap.get(server.name) || [];
        if (tools.length === 0) {
            lines.push('-（未加载工具）');
            lines.push('');
            continue;
        }

        for (const tool of tools) {
            lines.push(`- ${tool.name}: ${tool.description || '无描述'}`);
            lines.push(`  参数：${formatInputSchema(tool.inputSchema)}`);
        }
        lines.push('');
    }

    return lines.join('\n').trim();
}

function buildToolInjectionPrompt() {
    const settings = getSettings();
    const toolsList = buildToolsListForPrompt();
    let template = settings.promptInjection.template || defaultSettings.promptInjection.template;

    if (template.includes('{{mcp_tools_list}}')) {
        template = template.replaceAll('{{mcp_tools_list}}', toolsList);
    } else {
        template = `${template}\n\n可用工具：\n${toolsList}`;
    }

    return template;
}

function normalizeResultText(rawResult) {
    if (typeof rawResult === 'string') {
        return rawResult;
    }

    if (Array.isArray(rawResult)) {
        return safeJson(rawResult, '[]');
    }

    if (rawResult && typeof rawResult === 'object') {
        if (Array.isArray(rawResult.content)) {
            const parts = rawResult.content.map(block => {
                if (!block || typeof block !== 'object') {
                    return String(block);
                }
                if (typeof block.text === 'string') {
                    return block.text;
                }
                if (typeof block.type === 'string') {
                    return `[${block.type}] ${safeJson(block, '')}`;
                }
                return safeJson(block, '{}');
            });
            const joined = parts.filter(Boolean).join('\n');
            if (joined.trim()) {
                return joined;
            }
        }

        if (typeof rawResult.result === 'string') {
            return rawResult.result;
        }

        return safeJson(rawResult, '{}');
    }

    return String(rawResult ?? '');
}

function buildResultsDetailsHtml(results) {
    const content = results.map(item => {
        const title = `${item.serverName} / ${item.toolName}`;
        const state = item.ok ? 'ok' : 'error';
        const text = truncateText(item.text, RESULT_PREVIEW_LIMIT);
        return `
<div class="mcp-tool-result-item">
  <strong>${escapeHtml(title)}</strong> <em>[${state}]</em>
  <pre>${escapeHtml(text)}</pre>
</div>`;
    }).join('\n');

    return `<details class="mcp-tool-results">
<summary>MCP 工具结果（${results.length}）</summary>
${content}
</details>`;
}

function buildPendingResultsPrompt(results) {
    /** @type {string[]} */
    const lines = [
        '<mcp_tool_results>',
        '以下为你上一条回复中的 MCP 工具调用结果：',
    ];

    for (const item of results) {
        lines.push(`[tool: ${item.serverName}/${item.toolName}]`);
        lines.push(`Result: ${truncateText(item.text, RESULT_PROMPT_LIMIT)}`);
    }

    lines.push('</mcp_tool_results>');
    return lines.join('\n');
}

function getToolCallRegex() {
    const settings = getSettings();
    const configuredRegex = regexFromString(settings.promptInjection.regex || DEFAULT_TOOL_CALL_REGEX);
    const fallbackRegex = regexFromString(DEFAULT_TOOL_CALL_REGEX);
    const regex = configuredRegex instanceof RegExp ? configuredRegex : fallbackRegex;
    if (!(regex instanceof RegExp)) {
        return null;
    }

    if (regex.global) {
        return regex;
    }

    return new RegExp(regex.source, `${regex.flags}g`);
}

function stripToolCallTags(messageText, matches) {
    let output = messageText;
    for (const match of matches) {
        if (typeof match?.[0] === 'string' && match[0]) {
            output = output.replace(match[0], '');
        }
    }

    return output.replace(/\n{3,}/g, '\n\n').trimEnd();
}

function parseToolArguments(argsRaw) {
    if (!argsRaw || !argsRaw.trim()) {
        return {};
    }

    const parsed = JSON.parse(argsRaw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
    }
    return parsed;
}

async function processIncomingMessage(messageIdInput) {
    const messageId = Number(messageIdInput);
    if (!Number.isInteger(messageId) || messageId < 0) {
        return;
    }

    const settings = getSettings();
    if (!settings.enabled) {
        return;
    }

    const context = getContext();
    const message = context.chat?.[messageId];
    if (!message || message.is_user || typeof message.mes !== 'string') {
        return;
    }

    message.extra = message.extra || {};
    if (message.extra.mcp_processed) {
        return;
    }

    const toolCallRegex = getToolCallRegex();
    if (!toolCallRegex) {
        return;
    }

    const matches = [...message.mes.matchAll(toolCallRegex)];
    if (matches.length === 0) {
        return;
    }

    message.extra.mcp_processed = true;
    message.extra.mcp_processed_at = Date.now();

    const calls = matches
        .map(match => ({
            raw: match[0],
            serverName: typeof match[1] === 'string' ? match[1].trim() : '',
            toolName: typeof match[2] === 'string' ? match[2].trim() : '',
            argsRaw: typeof match[3] === 'string' ? match[3].trim() : '',
        }))
        .filter(call => call.serverName && call.toolName);

    if (calls.length === 0) {
        await context.saveChat();
        return;
    }

    logInfo(`在消息 #${messageId} 中检测到 ${calls.length} 个 MCP 工具调用`);

    /** @type {{serverName: string, toolName: string, ok: boolean, text: string, raw: any}[]} */
    const results = [];

    for (const call of calls) {
        let args = {};
        let parseError = null;

        if (call.argsRaw) {
            try {
                args = parseToolArguments(call.argsRaw);
            } catch (error) {
                parseError = error;
                if (!settings.retryWithEmptyArgsOnJsonError) {
                    results.push({
                        serverName: call.serverName,
                        toolName: call.toolName,
                        ok: false,
                        text: `工具参数 JSON 解析失败：${error?.message ?? String(error)}`,
                        raw: null,
                    });
                    continue;
                }
                args = {};
            }
        }

        try {
            const rawResult = await mcpApi.callTool(call.serverName, call.toolName, args);
            const normalizedText = normalizeResultText(rawResult);
            const parseWarning = parseError ? '\n[警告] 参数 JSON 解析失败，已使用空参数重试。' : '';

            results.push({
                serverName: call.serverName,
                toolName: call.toolName,
                ok: true,
                text: `${normalizedText}${parseWarning}`,
                raw: rawResult,
            });
        } catch (error) {
            results.push({
                serverName: call.serverName,
                toolName: call.toolName,
                ok: false,
                text: error?.message ?? String(error),
                raw: null,
            });
        }
    }

    message.extra.mcp_tool_results = results;
    const mode = settings.resultFeedback.mode;
    let messageChanged = false;

    if (settings.promptInjection.stripToolTags) {
        message.mes = stripToolCallTags(message.mes, matches);
        messageChanged = true;
    }

    if (mode === FEEDBACK_MODE.APPEND || mode === FEEDBACK_MODE.BOTH) {
        const detailsBlock = buildResultsDetailsHtml(results);
        message.mes = `${message.mes}\n\n${detailsBlock}`.trim();
        messageChanged = true;
    }

    if (mode === FEEDBACK_MODE.INJECT || mode === FEEDBACK_MODE.BOTH) {
        pendingToolResults.push(...results);
    }

    if (messageChanged) {
        updateMessageBlock(messageId, message);
        await eventSource.emit(event_types.MESSAGE_UPDATED, messageId);
    }

    await context.saveChat();
}

function handleMessageReceived(messageId) {
    setTimeout(() => {
        processIncomingMessage(messageId).catch(error => {
            logError('处理 MCP 提示词消息失败', error);
            notifyError(`MCP 提示词处理失败：${error?.message ?? String(error)}`);
        });
    }, 0);
}

async function onPromptReady(eventData) {
    const settings = getSettings();
    if (!settings.enabled) {
        return;
    }

    await refreshToolsCacheSafe(false);

    const shouldInjectResults =
        pendingToolResults.length > 0 &&
        (settings.resultFeedback.mode === FEEDBACK_MODE.INJECT ||
            settings.resultFeedback.mode === FEEDBACK_MODE.BOTH);

    if (shouldInjectResults) {
        const resultsPrompt = buildPendingResultsPrompt(pendingToolResults);
        injectPrompt(
            eventData,
            'system',
            resultsPrompt,
            settings.resultFeedback.resultInjectionDepth,
        );
        pendingToolResults = [];
    }

    if (settings.promptInjection.enabled) {
        const role = getPromptRole(settings.promptInjection.position);
        const prompt = buildToolInjectionPrompt();
        injectPrompt(eventData, role, prompt, settings.promptInjection.depth);
        logDebug(`已注入 MCP 工具提示词，role=${role}, depth=${settings.promptInjection.depth}`);
    }
}

function sanitizeServerName(input) {
    const cleaned = String(input ?? '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');

    if (cleaned) {
        return cleaned;
    }

    return `mcp-server-${Date.now()}`;
}

function splitCommandLine(input) {
    const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
    /** @type {string[]} */
    const parts = [];

    let match;
    while ((match = regex.exec(input)) !== null) {
        parts.push(match[1] ?? match[2] ?? match[3] ?? '');
    }

    return parts;
}

function inferServerNameFromParts(parts) {
    const candidate = [...parts]
        .reverse()
        .find(part => part && !part.startsWith('-')) || parts[parts.length - 1] || 'mcp-server';

    const normalized = String(candidate).split('/').pop() || 'mcp-server';
    return sanitizeServerName(normalized);
}

function normalizeConfigForApi(config) {
    const output = { ...config };
    const type = typeof output.type === 'string' ? output.type : '';

    if (!type) {
        if (typeof output.command === 'string' && output.command.trim()) {
            output.type = 'stdio';
        } else if (typeof output.url === 'string' && output.url.trim()) {
            output.type = 'sse';
        } else {
            output.type = 'stdio';
        }
    }

    if (String(output.type).toLowerCase() === 'streamablehttp') {
        output.type = 'streamableHttp';
    }

    return output;
}

function parseServerConfigInput(rawConfigInput, optionalServerName) {
    const input = String(rawConfigInput ?? '').trim();
    const manualName = String(optionalServerName ?? '').trim();
    if (!input) {
        throw new Error('服务器配置输入为空。');
    }

    if (input.startsWith('{')) {
        const parsed = JSON.parse(input);

        if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
            const entries = Object.entries(parsed.mcpServers);
            if (entries.length === 0) {
                throw new Error('mcpServers 为空。');
            }

            let selectedName = manualName;
            let selectedConfig = null;

            if (selectedName && parsed.mcpServers[selectedName]) {
                selectedConfig = parsed.mcpServers[selectedName];
            } else {
                const [entryName, entryConfig] = entries[0];
                selectedName = selectedName || entryName;
                selectedConfig = entryConfig;
            }

            return {
                name: sanitizeServerName(selectedName),
                config: normalizeConfigForApi(selectedConfig),
            };
        }

        if (parsed?.name && parsed?.config) {
            return {
                name: sanitizeServerName(manualName || parsed.name),
                config: normalizeConfigForApi(parsed.config),
            };
        }

        if (parsed?.command || parsed?.url) {
            const inferredName = manualName || sanitizeServerName(parsed.name || 'mcp-server');
            return {
                name: inferredName,
                config: normalizeConfigForApi(parsed),
            };
        }

        throw new Error('不支持的 JSON 格式。请使用 mcpServers 或 {name, config}。');
    }

    const parts = splitCommandLine(input);
    if (parts.length === 0) {
        throw new Error('命令输入无效。');
    }

    const command = parts[0];
    const args = parts.slice(1);

    return {
        name: sanitizeServerName(manualName || inferServerNameFromParts(args.length ? args : parts)),
        config: normalizeConfigForApi({
            type: 'stdio',
            command,
            args,
            env: {},
        }),
    };
}

async function renderServersListInPopup(popupElement, forceToolsRefresh = false) {
    const listElement = popupElement.querySelector('#mcp_prompt_servers_list');
    if (!listElement) {
        return;
    }

    listElement.innerHTML = '<div>加载中...</div>';

    let servers = [];
    try {
        servers = await mcpApi.getServers();
    } catch (error) {
        listElement.innerHTML = `<div>${escapeHtml(error?.message ?? String(error))}</div>`;
        throw error;
    }

    serversCache = Array.isArray(servers) ? servers : [];

    if (serversCache.length === 0) {
        listElement.innerHTML = '<div>尚未配置 MCP 服务器。</div>';
        return;
    }

    listElement.innerHTML = '';

    for (const server of serversCache.sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
        let tools = [];
        let toolsError = '';

        if (server.connected) {
            try {
                if (forceToolsRefresh || !toolsCacheMap.has(server.name)) {
                    tools = await mcpApi.getServerTools(server.name);
                    toolsCacheMap.set(server.name, tools);
                } else {
                    tools = toolsCacheMap.get(server.name) || [];
                }
            } catch (error) {
                toolsError = error?.message ?? String(error);
                tools = [];
            }
        }

        const item = document.createElement('div');
        item.className = 'mcp_prompt_server_item';
        item.innerHTML = `
<div class="mcp_prompt_server_top">
  <div>
    <strong>${escapeHtml(server.name)}</strong>
    <div class="mcp_prompt_server_status ${server.connected ? 'connected' : 'disconnected'}">
      ${server.connected ? '已连接' : '未连接'}
    </div>
  </div>
</div>
<div class="mcp_prompt_server_controls">
  <button class="menu_button mcp_prompt_toggle_server_btn">${server.connected ? '停止' : '启动'}</button>
  <button class="menu_button mcp_prompt_reload_server_btn" ${server.connected ? '' : 'disabled'}>刷新工具</button>
  <button class="menu_button mcp_prompt_delete_server_btn">删除</button>
</div>
<details ${server.connected ? 'open' : ''}>
  <summary>工具（${tools.length}）</summary>
  ${toolsError ? `<div class="mcp_prompt_server_status disconnected">${escapeHtml(toolsError)}</div>` : ''}
  <div class="mcp_prompt_tools_list">
    ${tools.length > 0
        ? tools.map(tool => `
<div class="mcp_prompt_tool_item">
  <div><strong>${escapeHtml(tool.name)}</strong></div>
  <div>${escapeHtml(tool.description || '无描述')}</div>
  <div class="mcp_prompt_tool_schema">${escapeHtml(formatInputSchema(tool.inputSchema))}</div>
</div>`).join('')
        : '<div>暂无可用工具。</div>'}
  </div>
</details>
<details>
  <summary>配置</summary>
  <pre class="mcp_prompt_tool_schema">${escapeHtml(safeJson(server.config))}</pre>
</details>`;

        const toggleButton = item.querySelector('.mcp_prompt_toggle_server_btn');
        const reloadButton = item.querySelector('.mcp_prompt_reload_server_btn');
        const deleteButton = item.querySelector('.mcp_prompt_delete_server_btn');

        toggleButton?.addEventListener('click', async () => {
            toggleButton.disabled = true;
            try {
                if (server.connected) {
                    await mcpApi.stopServer(server.name);
                    toolsCacheMap.delete(server.name);
                    notifySuccess(`已停止 ${server.name}`);
                } else {
                    await mcpApi.startServer(server.name);
                    notifySuccess(`已启动 ${server.name}`);
                }
                await refreshToolsCacheSafe(true);
                await renderServersListInPopup(popupElement, true);
            } catch (error) {
                notifyError(error?.message ?? String(error));
            } finally {
                toggleButton.disabled = false;
            }
        });

        reloadButton?.addEventListener('click', async () => {
            reloadButton.disabled = true;
            try {
                const latestTools = await mcpApi.getServerTools(server.name);
                toolsCacheMap.set(server.name, latestTools);
                notifySuccess(`已刷新 ${server.name} 的工具`);
                await renderServersListInPopup(popupElement, false);
            } catch (error) {
                notifyError(error?.message ?? String(error));
            } finally {
                reloadButton.disabled = false;
            }
        });

        deleteButton?.addEventListener('click', async () => {
            const confirmed = await getContext().Popup.show.confirm(
                '删除 MCP 服务器？',
                escapeHtml(server.name),
            );
            if (!confirmed) {
                return;
            }

            deleteButton.disabled = true;
            try {
                await mcpApi.deleteServer(server.name);
                toolsCacheMap.delete(server.name);
                notifySuccess(`已删除 ${server.name}`);
                await refreshToolsCacheSafe(true);
                await renderServersListInPopup(popupElement, true);
            } catch (error) {
                notifyError(error?.message ?? String(error));
            } finally {
                deleteButton.disabled = false;
            }
        });

        listElement.appendChild(item);
    }
}

async function openToolsManagerPopup() {
    let popupHtml = '';
    try {
        popupHtml = await $.get(`${extensionFolderPath}/tools.html`);
    } catch (error) {
        notifyError(`加载工具弹窗失败：${error?.message ?? String(error)}`);
        return;
    }

    const wrapper = document.createElement('div');
    wrapper.innerHTML = popupHtml;
    const popupElement = wrapper.firstElementChild;
    if (!popupElement) {
        notifyError('工具弹窗模板无效。');
        return;
    }

    callGenericPopup($(popupElement), POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        allowVerticalScrolling: true,
    });

    const refreshButton = popupElement.querySelector('#mcp_prompt_refresh_tools_btn');
    const addButton = popupElement.querySelector('#mcp_prompt_add_server_btn');
    const serverNameInput = popupElement.querySelector('#mcp_prompt_server_name_input');
    const serverConfigInput = popupElement.querySelector('#mcp_prompt_server_config_input');
    const autoStartInput = popupElement.querySelector('#mcp_prompt_auto_start_input');

    refreshButton?.addEventListener('click', async () => {
        refreshButton.disabled = true;
        try {
            await refreshToolsCacheSafe(true);
            await renderServersListInPopup(popupElement, true);
            notifySuccess('工具列表已刷新');
        } finally {
            refreshButton.disabled = false;
        }
    });

    addButton?.addEventListener('click', async () => {
        const nameText = serverNameInput?.value ?? '';
        const configText = serverConfigInput?.value ?? '';
        const autoStart = !!autoStartInput?.checked;

        addButton.disabled = true;
        try {
            const parsed = parseServerConfigInput(configText, nameText);
            await mcpApi.addServer(parsed.name, parsed.config);

            if (autoStart) {
                await mcpApi.startServer(parsed.name);
            }

            notifySuccess(`已添加服务器“${parsed.name}”`);
            if (serverNameInput) {
                serverNameInput.value = '';
            }
            if (serverConfigInput) {
                serverConfigInput.value = '';
            }

            await refreshToolsCacheSafe(true);
            await renderServersListInPopup(popupElement, true);
        } catch (error) {
            notifyError(error?.message ?? String(error));
        } finally {
            addButton.disabled = false;
        }
    });

    try {
        await renderServersListInPopup(popupElement, true);
    } catch (error) {
        notifyError(error?.message ?? String(error));
    }
}

function updateSettingsUI() {
    const settings = getSettings();
    if (!$(`#${settingsContainerId}`).length) {
        return;
    }

    $('#mcp_prompt_enabled').prop('checked', !!settings.enabled);
    $('#mcp_prompt_injection_enabled').prop('checked', !!settings.promptInjection.enabled);
    $('#mcp_prompt_template').val(settings.promptInjection.template);
    $('#mcp_prompt_regex').val(settings.promptInjection.regex);
    $('#mcp_prompt_position').val(settings.promptInjection.position);
    $('#mcp_prompt_depth').val(normalizeDepth(settings.promptInjection.depth, 0));
    $('#mcp_prompt_feedback_mode').val(settings.resultFeedback.mode);
    $('#mcp_prompt_result_depth').val(normalizeDepth(settings.resultFeedback.resultInjectionDepth, 0));
    $('#mcp_prompt_strip_tags').prop('checked', !!settings.promptInjection.stripToolTags);

    $(`#${menuItemId}`).toggleClass('selected', !!settings.enabled);
}

function bindSettingsEvents() {
    const settings = getSettings();

    $('#mcp_prompt_enabled').off('.stMcpPrompt').on('change.stMcpPrompt', function () {
        settings.enabled = $(this).prop('checked');
        updateSettingsUI();
        saveSettingsDebounced();
    });

    $('#mcp_prompt_injection_enabled').off('.stMcpPrompt').on('change.stMcpPrompt', function () {
        settings.promptInjection.enabled = $(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#mcp_prompt_template').off('.stMcpPrompt').on('input.stMcpPrompt', function () {
        settings.promptInjection.template = String($(this).val() ?? '');
        saveSettingsDebounced();
    });

    $('#mcp_prompt_regex').off('.stMcpPrompt').on('input.stMcpPrompt', function () {
        settings.promptInjection.regex = String($(this).val() ?? '');
        saveSettingsDebounced();
    });

    $('#mcp_prompt_position').off('.stMcpPrompt').on('change.stMcpPrompt', function () {
        settings.promptInjection.position = String($(this).val() ?? 'deep_system');
        saveSettingsDebounced();
    });

    $('#mcp_prompt_depth').off('.stMcpPrompt').on('input.stMcpPrompt', function () {
        settings.promptInjection.depth = normalizeDepth($(this).val(), 0);
        saveSettingsDebounced();
    });

    $('#mcp_prompt_feedback_mode').off('.stMcpPrompt').on('change.stMcpPrompt', function () {
        const value = String($(this).val() ?? FEEDBACK_MODE.APPEND);
        settings.resultFeedback.mode =
            value === FEEDBACK_MODE.INJECT || value === FEEDBACK_MODE.BOTH
                ? value
                : FEEDBACK_MODE.APPEND;
        saveSettingsDebounced();
    });

    $('#mcp_prompt_result_depth').off('.stMcpPrompt').on('input.stMcpPrompt', function () {
        settings.resultFeedback.resultInjectionDepth = normalizeDepth($(this).val(), 0);
        saveSettingsDebounced();
    });

    $('#mcp_prompt_strip_tags').off('.stMcpPrompt').on('change.stMcpPrompt', function () {
        settings.promptInjection.stripToolTags = $(this).prop('checked');
        saveSettingsDebounced();
    });

    $('#mcp_prompt_manage_servers_btn').off('.stMcpPrompt').on('click.stMcpPrompt', async () => {
        await openToolsManagerPopup();
    });

    $('#mcp_prompt_refresh_cache_btn').off('.stMcpPrompt').on('click.stMcpPrompt', async () => {
        const ok = await refreshToolsCacheSafe(true);
        if (ok) {
            notifySuccess('MCP 工具缓存已刷新');
        }
    });
}

async function createSettingsPanel() {
    if (!$(`#${settingsContainerId}`).length) {
        $('#extensions_settings2').append(`<div id="${settingsContainerId}" class="extension_container"></div>`);
    }

    const settingsHtml = await $.get(`${extensionFolderPath}/settings.html`);
    $(`#${settingsContainerId}`).empty().append(settingsHtml);
    bindSettingsEvents();
    updateSettingsUI();
}

function openSettingsPanel() {
    const toggle = $('#extensions-settings-button .drawer-toggle');

    if ($('#rm_extensions_block').hasClass('closedDrawer')) {
        toggle.trigger('click');
    }

    setTimeout(() => {
        const container = $(`#${settingsContainerId}`);
        if (!container.length) {
            return;
        }

        $('#rm_extensions_block').animate(
            {
                scrollTop:
                    container.offset().top -
                    $('#rm_extensions_block').offset().top +
                    $('#rm_extensions_block').scrollTop(),
            },
            400,
        );

        const drawerContent = container.find('.inline-drawer-content');
        const drawerHeader = container.find('.inline-drawer-header');
        if (drawerContent.is(':hidden') && drawerHeader.length) {
            drawerHeader.trigger('click');
        }
    }, 300);
}

function installMenuButton() {
    if (!$(`#${menuItemId}`).length) {
        $('#extensionsMenu').append(`
<div id="${menuItemId}" class="list-group-item flex-container flexGap5">
  <div class="fa-solid fa-plug"></div>
  <span>MCP 提示词客户端</span>
</div>`);
    }

    $(`#${menuItemId}`).off('click').on('click', openSettingsPanel);
}

function registerEvents() {
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    eventSource.on(event_types.MESSAGE_RECEIVED, handleMessageReceived);
}

$(function () {
    (async () => {
        getSettings();
        installMenuButton();
        await createSettingsPanel();
        await refreshToolsCacheSafe(true);
        registerEvents();
        updateSettingsUI();
        notifyInfo('MCP 提示词客户端已加载');
    })().catch(error => {
        logError('扩展初始化失败', error);
        notifyError(`MCP 提示词客户端初始化失败：${error?.message ?? String(error)}`);
    });
});



