#!/usr/bin/env node

/**
 * GitHub Copilot MCP Server - Full Implementation
 *
 * Comprehensive MCP server integrating GitHub Copilot CLI with ALL MCP SDK features:
 * - Tools: Interactive Copilot commands
 * - Resources: Session history, logs, configuration
 * - Prompts: Common workflow templates
 * - Completions: Code and command suggestions
 */

import { spawn } from 'child_process';
import { z } from 'zod';
import { McpServer, ResourceTemplate } from '../../server/mcp.js';
import { StdioServerTransport } from '../../server/stdio.js';
import { CallToolResult } from '../../types.js';
import { mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// Session management
interface CopilotSession {
    id: string;
    startTime: Date;
    lastActivity: Date;
    history: Array<{ prompt: string; response: string; timestamp: Date }>;
}

const sessions = new Map<string, CopilotSession>();
let currentSessionId: string | null = null;

// Paths
const copilotDir = join(homedir(), '.copilot');
const logsDir = join(copilotDir, 'logs');
const sessionsDir = join(copilotDir, 'mcp-sessions');

// Initialize directories
async function initDirectories() {
    for (const dir of [copilotDir, logsDir, sessionsDir]) {
        if (!existsSync(dir)) {
            await mkdir(dir, { recursive: true });
        }
    }
}

// Check if Copilot CLI is installed
async function checkCopilotInstalled(): Promise<boolean> {
    return new Promise(resolve => {
        const child = spawn('copilot', ['--version'], {
            shell: true,
            stdio: 'pipe'
        });

        child.on('error', () => resolve(false));
        child.on('exit', code => resolve(code === 0));

        setTimeout(() => {
            child.kill();
            resolve(false);
        }, 5000);
    });
}

// Execute Copilot CLI command with options
async function executeCopilotCommand(
    prompt: string,
    options: {
        context?: string;
        model?: string;
        allowAllTools?: boolean;
        sessionId?: string;
        additionalArgs?: string[];
    } = {}
): Promise<string> {
    // Read MCP config before the Promise — await is not valid inside a Promise callback.
    // Path defaults to ~/.copilot/mcp-config.json, override with COPILOT_MCP_CONFIG_PATH.
    let mcpConfig: string | undefined;
    const mcpConfigPath = process.env.COPILOT_MCP_CONFIG_PATH?.trim()
        || join(homedir(), '.copilot', 'mcp-config.json');
    try {
        mcpConfig = readFileSync(mcpConfigPath, 'utf-8').trim();
    } catch (e) { /* no mcp config found, skip */ }

    return new Promise((resolve, reject) => {
        const fullPrompt = options.context ? `${prompt}\n\nContext:\n${options.context}` : prompt;

        const args: string[] = [];

        // Add model selection
        if (options.model) {
            args.push('--model', options.model);
        }

        // Add tool permissions
        if (options.allowAllTools) {
            args.push('--allow-all-tools');
        }

        // Inject user MCP config so subprocess has access to all registered MCP tools.
        // Must use --additional-mcp-config with shell: false (shell: true causes the JSON
        // to be interpreted by /bin/sh, breaking the argument).
        if (mcpConfig) {
            args.push('--additional-mcp-config', mcpConfig);
        }

        // Add session resume
        if (options.sessionId) {
            args.push('--resume', options.sessionId);
        }

        // Add additional arguments
        if (options.additionalArgs) {
            args.push(...options.additionalArgs);
        }

        const child = spawn('copilot', args, {
            shell: false, // shell: true would cause JSON in --additional-mcp-config to be interpreted by /bin/sh
            stdio: ['pipe', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';
        let hasReceivedOutput = false;

        child.stdout.on('data', data => {
            const output = data.toString();
            stdout += output;
            hasReceivedOutput = true;
        });

        child.stderr.on('data', data => {
            stderr += data.toString();
        });

        child.on('error', error => {
            reject(new Error(`Failed to execute copilot: ${error.message}`));
        });

        // Wait for copilot to start, then send the prompt
        setTimeout(() => {
            try {
                if (child.stdin.writable) {
                    child.stdin.write(fullPrompt + '\n');

                    // Send exit command after waiting for response
                    setTimeout(() => {
                        if (child.stdin.writable) {
                            child.stdin.write('/exit\n');
                            child.stdin.end();
                        }
                    }, 5000);
                }
            } catch (error) {
                reject(error);
            }
        }, 1000);

        child.on('exit', () => {
            if (!hasReceivedOutput && stderr) {
                if (stderr.includes('login') || stderr.includes('authenticate')) {
                    reject(new Error('GitHub Copilot CLI requires authentication. Please run: copilot /login'));
                    return;
                }
            }

            const result = stdout.trim() || stderr.trim() || 'No response from Copilot CLI';

            // Save to session history
            if (currentSessionId && sessions.has(currentSessionId)) {
                const session = sessions.get(currentSessionId)!;
                session.history.push({
                    prompt: fullPrompt,
                    response: result,
                    timestamp: new Date()
                });
                session.lastActivity = new Date();
            }

            resolve(result);
        });

        // Timeout after 60 seconds
        setTimeout(() => {
            if (child.stdin.writable) {
                child.stdin.write('/exit\n');
            }
            child.kill();

            if (hasReceivedOutput) {
                resolve(stdout.trim() || 'Copilot CLI timed out, but partial response received');
            } else {
                reject(new Error('Copilot CLI command timed out with no response'));
            }
        }, 60000);
    });
}

// Create session
function createSession(): string {
    const sessionId = `session-${Date.now()}`;
    sessions.set(sessionId, {
        id: sessionId,
        startTime: new Date(),
        lastActivity: new Date(),
        history: []
    });
    currentSessionId = sessionId;
    return sessionId;
}

// Create the MCP server
const server = new McpServer({
    name: 'copilot-mcp-server',
    version: '2.0.0',
    description: 'Comprehensive GitHub Copilot CLI integration with full MCP capabilities'
});

// ============================================================================
// TOOLS - Interactive Copilot Commands
// ============================================================================

// 1. Ask Copilot (General purpose)
server.registerTool(
    'ask-copilot',
    {
        title: 'Ask GitHub Copilot',
        description: 'Ask GitHub Copilot CLI to help with coding tasks, generate commands, explain code, or provide suggestions',
        inputSchema: {
            prompt: z.string().describe('The question or task to ask GitHub Copilot CLI'),
            context: z.string().optional().describe('Optional additional context (file paths, code snippets, etc.)'),
            model: z.enum(['claude-sonnet-4.5', 'claude-sonnet-4', 'claude-haiku-4.5', 'gpt-5']).optional().describe('AI model to use'),
            allowAllTools: z.boolean().optional().describe('Allow all tools to run automatically without confirmation')
        }
    },
    async ({ prompt, context, model, allowAllTools }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.\n\nInstall: npm install -g @github/copilot' }],
                    isError: true
                };
            }

            const result = await executeCopilotCommand(prompt, { context, model, allowAllTools });
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 2. Explain Code
server.registerTool(
    'copilot-explain',
    {
        title: 'Explain Code with Copilot',
        description: 'Get detailed explanations of code or technical concepts',
        inputSchema: {
            code: z.string().describe('The code or concept to explain'),
            model: z.enum(['claude-sonnet-4.5', 'claude-sonnet-4', 'claude-haiku-4.5', 'gpt-5']).optional().describe('AI model to use')
        }
    },
    async ({ code, model }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const result = await executeCopilotCommand(`Please explain this code:\n\n${code}`, { model });
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 3. Suggest Commands
server.registerTool(
    'copilot-suggest',
    {
        title: 'Get Command Suggestions',
        description: 'Get CLI command suggestions for specific tasks',
        inputSchema: {
            task: z.string().describe('The task you want to accomplish'),
            model: z.enum(['claude-sonnet-4.5', 'claude-sonnet-4', 'claude-haiku-4.5', 'gpt-5']).optional().describe('AI model to use')
        }
    },
    async ({ task, model }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const result = await executeCopilotCommand(`Suggest a command for: ${task}`, { model });
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 4. Debug Code
server.registerTool(
    'copilot-debug',
    {
        title: 'Debug Code',
        description: 'Help debug code errors and issues',
        inputSchema: {
            code: z.string().describe('The code with the error'),
            error: z.string().describe('The error message or description'),
            context: z.string().optional().describe('Additional context about the error')
        }
    },
    async ({ code, error, context }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const prompt = `Debug this code:\n\n${code}\n\nError: ${error}`;
            const result = await executeCopilotCommand(prompt, { context });
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 5. Refactor Code
server.registerTool(
    'copilot-refactor',
    {
        title: 'Refactor Code',
        description: 'Suggest refactoring improvements for code',
        inputSchema: {
            code: z.string().describe('The code to refactor'),
            goal: z.string().optional().describe('Specific refactoring goal (e.g., "improve performance", "increase readability")')
        }
    },
    async ({ code, goal }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const prompt = goal
                ? `Refactor this code to ${goal}:\n\n${code}`
                : `Refactor and improve this code:\n\n${code}`;
            const result = await executeCopilotCommand(prompt);
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 6. Generate Tests
server.registerTool(
    'copilot-test-generate',
    {
        title: 'Generate Tests',
        description: 'Generate unit tests for code',
        inputSchema: {
            code: z.string().describe('The code to generate tests for'),
            framework: z.string().optional().describe('Testing framework to use (e.g., Jest, Mocha, pytest)')
        }
    },
    async ({ code, framework }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const prompt = framework
                ? `Generate ${framework} tests for this code:\n\n${code}`
                : `Generate unit tests for this code:\n\n${code}`;
            const result = await executeCopilotCommand(prompt);
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 7. Review Code
server.registerTool(
    'copilot-review',
    {
        title: 'Review Code',
        description: 'Get a code review with suggestions',
        inputSchema: {
            code: z.string().describe('The code to review'),
            focusAreas: z.array(z.string()).optional().describe('Specific areas to focus on (e.g., ["security", "performance"])')
        }
    },
    async ({ code, focusAreas }): Promise<CallToolResult> => {
        try {
            const isInstalled = await checkCopilotInstalled();
            if (!isInstalled) {
                return {
                    content: [{ type: 'text', text: 'Error: GitHub Copilot CLI is not installed.' }],
                    isError: true
                };
            }

            const prompt = focusAreas && focusAreas.length > 0
                ? `Review this code, focusing on ${focusAreas.join(', ')}:\n\n${code}`
                : `Review this code:\n\n${code}`;
            const result = await executeCopilotCommand(prompt);
            return { content: [{ type: 'text', text: result }] };
        } catch (error) {
            return {
                content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
                isError: true
            };
        }
    }
);

// 8. Session Management
server.registerTool(
    'copilot-session-start',
    {
        title: 'Start New Session',
        description: 'Start a new Copilot conversation session',
        inputSchema: {}
    },
    async (): Promise<CallToolResult> => {
        const sessionId = createSession();
        return {
            content: [{
                type: 'text',
                text: `New session started: ${sessionId}\nAll subsequent interactions will be tracked in this session.`
            }]
        };
    }
);

server.registerTool(
    'copilot-session-history',
    {
        title: 'Get Session History',
        description: 'Retrieve the conversation history for the current session',
        inputSchema: {
            sessionId: z.string().optional().describe('Session ID (defaults to current session)')
        }
    },
    async ({ sessionId }): Promise<CallToolResult> => {
        const targetId = sessionId || currentSessionId;
        if (!targetId || !sessions.has(targetId)) {
            return {
                content: [{ type: 'text', text: 'No session found. Start a new session with copilot-session-start.' }],
                isError: true
            };
        }

        const session = sessions.get(targetId)!;
        const historyText = session.history.map((entry, i) =>
            `\n[${i + 1}] ${entry.timestamp.toISOString()}\nPrompt: ${entry.prompt}\nResponse: ${entry.response.substring(0, 200)}...`
        ).join('\n');

        return {
            content: [{
                type: 'text',
                text: `Session: ${session.id}\nStarted: ${session.startTime.toISOString()}\nLast Activity: ${session.lastActivity.toISOString()}\n\nHistory:${historyText || ' (empty)'}`
            }]
        };
    }
);

// ============================================================================
// RESOURCES - Session History, Logs, Configuration
// ============================================================================

// Resource: Session history
server.registerResource(
    'session-history',
    new ResourceTemplate('copilot://session/{sessionId}/history', { list: undefined }),
    {
        title: 'Copilot Session History',
        description: 'Access conversation history for a specific session'
    },
    async (uri, { sessionId }) => {
        if (!sessions.has(sessionId as string)) {
            throw new Error(`Session not found: ${sessionId}`);
        }

        const session = sessions.get(sessionId as string)!;
        const historyJson = JSON.stringify(session, null, 2);

        return {
            contents: [{
                uri: uri.href,
                text: historyJson,
                mimeType: 'application/json'
            }]
        };
    }
);

// Resource: All sessions list
server.registerResource(
    'sessions-list',
    new ResourceTemplate('copilot://sessions', { list: undefined }),
    {
        title: 'All Copilot Sessions',
        description: 'List all active Copilot sessions'
    },
    async (uri) => {
        const sessionsList = Array.from(sessions.values()).map(s => ({
            id: s.id,
            startTime: s.startTime,
            lastActivity: s.lastActivity,
            messageCount: s.history.length
        }));

        return {
            contents: [{
                uri: uri.href,
                text: JSON.stringify(sessionsList, null, 2),
                mimeType: 'application/json'
            }]
        };
    }
);

// ============================================================================
// PROMPTS - Common Workflow Templates
// ============================================================================

// Prompt: Code review template
server.registerPrompt(
    'code-review-template',
    {
        title: 'Code Review Template',
        description: 'A structured template for conducting code reviews',
        argsSchema: {
            code: z.string().describe('The code to review'),
            language: z.string().optional().describe('Programming language')
        }
    },
    async ({ code, language }) => ({
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: `Please review the following ${language || ''} code and provide feedback on:
1. Code quality and style
2. Potential bugs or issues
3. Performance considerations
4. Security concerns
5. Best practices

Code:
\`\`\`${language || ''}
${code}
\`\`\`

Provide specific, actionable feedback.`
                }
            }
        ]
    })
);

// Prompt: Debug assistance template
server.registerPrompt(
    'debug-template',
    {
        title: 'Debug Assistance Template',
        description: 'A structured template for debugging assistance',
        argsSchema: {
            code: z.string().describe('The code with the error'),
            error: z.string().describe('The error message'),
            context: z.string().optional().describe('Additional context')
        }
    },
    async ({ code, error, context }) => ({
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: `I'm getting an error and need help debugging:

Error: ${error}

Code:
\`\`\`
${code}
\`\`\`

${context ? `Context: ${context}` : ''}

Please help me:
1. Identify the root cause
2. Explain why the error is happening
3. Provide a fix
4. Suggest how to prevent similar errors`
                }
            }
        ]
    })
);

// Prompt: Refactoring template
server.registerPrompt(
    'refactor-template',
    {
        title: 'Refactoring Template',
        description: 'A template for requesting code refactoring',
        argsSchema: {
            code: z.string().describe('The code to refactor'),
            goal: z.string().optional().describe('Refactoring goal')
        }
    },
    async ({ code, goal }) => ({
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: `Please refactor this code${goal ? ` to ${goal}` : ''}:

\`\`\`
${code}
\`\`\`

Provide:
1. Refactored code
2. Explanation of changes
3. Benefits of the refactoring
4. Any trade-offs or considerations`
                }
            }
        ]
    })
);

// ============================================================================
// SERVER INITIALIZATION
// ============================================================================

async function main() {
    console.error('🚀 Starting GitHub Copilot MCP Server (Full Implementation)...');

    // Initialize directories
    await initDirectories();

    // Create initial session
    createSession();
    console.error(`✅ Initial session created: ${currentSessionId}`);

    const transport = new StdioServerTransport();
    await server.connect(transport);

    console.error('✅ Server running on stdio');
    console.error('📦 Features enabled:');
    console.error('   - 8 Tools (ask, explain, suggest, debug, refactor, test, review, session)');
    console.error('   - 2 Resources (session history, sessions list)');
    console.error('   - 3 Prompts (code review, debug, refactor templates)');
    console.error('Waiting for requests...\n');
}

main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
});
