import { getContext } from '../../../extensions.js';

const PLUGIN_ID = 'mcp-prompt';
const BASE_URL = `/api/plugins/${PLUGIN_ID}`;

function buildErrorMessage(status, fallbackText) {
    if (status === 404) {
        return '未找到 MCP Prompt Server 服务端插件。请确认：1) 已把 st-mcp-prompt-server 放入你实际运行实例的 plugins 目录；2) 在 config.yaml 中设置 enableServerPlugins: true；3) 已重启 SillyTavern。';
    }
    return fallbackText;
}

async function request(path, { method = 'GET', body } = {}) {
    const context = getContext();
    const headers = {
        ...context.getRequestHeaders(),
    };

    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    const data = text ? (() => {
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    })() : null;

    if (!response.ok) {
        const fallback = data?.error || `请求失败：${method} ${path}（${response.status}）`;
        throw new Error(buildErrorMessage(response.status, fallback));
    }

    return data;
}

export const mcpApi = {
    async getServers() {
        const data = await request('/servers');
        return Array.isArray(data) ? data : [];
    },

    async addServer(name, config) {
        return request('/servers', {
            method: 'POST',
            body: { name, config },
        });
    },

    async deleteServer(name) {
        return request(`/servers/${encodeURIComponent(name)}`, {
            method: 'DELETE',
        });
    },

    async startServer(name, config) {
        return request(`/servers/${encodeURIComponent(name)}/start`, {
            method: 'POST',
            body: config,
        });
    },

    async stopServer(name) {
        return request(`/servers/${encodeURIComponent(name)}/stop`, {
            method: 'POST',
        });
    },

    async getServerTools(name) {
        const data = await request(`/servers/${encodeURIComponent(name)}/tools`);
        return Array.isArray(data) ? data : [];
    },

    async callTool(serverName, toolName, args) {
        const data = await request(`/servers/${encodeURIComponent(serverName)}/call-tool`, {
            method: 'POST',
            body: {
                toolName,
                arguments: args ?? {},
            },
        });
        return data?.result;
    },
};

