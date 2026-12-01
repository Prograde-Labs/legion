import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServerConfig, JSONSchema } from '@legion-collective/types';
import { ConfigError } from '../errors/LegionError.js';
import type { Tool, ToolContext } from './Tool.js';
import type { ToolResult } from '@legion-collective/types';
import type { ToolSource } from './ToolSource.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Expand `${VAR}` placeholders from `process.env`. Unresolved vars become `''`. */
function expandEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    result[key] = value.replace(/\$\{([^}]+)\}/g, (_, name: string) => process.env[name] ?? '');
  }
  return result;
}

/** Human-readable message for anything thrown. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface MCPTextContent {
  type: 'text';
  text: string;
}

interface MCPCallToolResult {
  content: MCPTextContent[];
  isError?: boolean;
}

type MCPToolDescriptor = Awaited<ReturnType<Client['listTools']>>['tools'][number];

// ---------------------------------------------------------------------------
// MCPToolSource
// ---------------------------------------------------------------------------

/**
 * Connects to an MCP server (stdio or HTTP), lists its tools, and registers
 * them in the ToolRegistry under the `mcp__<serverName>__<toolName>` namespace.
 *
 * URL-based servers use the Streamable HTTP transport, falling back to the
 * legacy SSE transport if the server does not speak Streamable HTTP. The client
 * connection is held open for the lifetime of the process so that individual
 * tool `execute()` calls can relay requests to the server.
 *
 * Spec §9.
 */
export class MCPToolSource implements ToolSource {
  private client: Client | null = null;

  constructor(private readonly config: MCPServerConfig) {
    if (!config.command && !config.url) {
      throw new ConfigError(
        `MCPServerConfig "${config.name}": at least one of "command" or "url" must be provided`,
      );
    }
  }

  async load(): Promise<Tool[]> {
    if (this.client) return [];

    const serverName = this.config.name;
    let client: Client;
    let mcpTools: MCPToolDescriptor[];

    // Prefer HTTP when a URL is present (even if command is also set).
    if (this.config.url) {
      ({ client, tools: mcpTools } = await this.connectHttp());
    } else {
      client = this.createClient();
      await client.connect(this.createStdioTransport());
      ({ tools: mcpTools } = await client.listTools());
    }

    this.client = client;

    return mcpTools.map((mcpTool) => {
      const namespacedName = `mcp__${serverName}__${mcpTool.name}`;
      const originalName = mcpTool.name;

      const tool: Tool = {
        name: namespacedName,
        description: mcpTool.description ?? namespacedName,
        parameters:
          mcpTool.inputSchema ??
          ({
            type: 'object',
          } as JSONSchema),
        async execute(args: unknown, _context: ToolContext): Promise<ToolResult> {
          try {
            const response = (await client.callTool({
              name: originalName,
              arguments: args as Record<string, unknown>,
            })) as MCPCallToolResult;

            if (response.isError) {
              const errorText =
                response.content.find((c) => c.type === 'text')?.text ?? 'MCP tool error';
              return { status: 'error', error: errorText };
            }

            return { status: 'success', data: response.content };
          } catch (err) {
            return {
              status: 'error',
              error: errorMessage(err),
            };
          }
        },
      };

      return tool;
    });
  }

  async unload(): Promise<void> {
    if (!this.client) return;
    await this.client.close();
    this.client = null;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private createClient(): Client {
    return new Client({ name: 'legion', version: '2.0.0' }, { capabilities: {} });
  }

  private httpRequestInit(): { requestInit?: RequestInit } {
    return this.config.headers ? { requestInit: { headers: this.config.headers } } : {};
  }

  /**
   * Connect over Streamable HTTP, falling back to legacy SSE if the server
   * rejects the Streamable HTTP handshake or tool listing. Each attempt uses a
   * fresh `Client` because the SDK client cannot reconnect after `close()`.
   */
  private async connectHttp(): Promise<{ client: Client; tools: MCPToolDescriptor[] }> {
    const url = new URL(this.config.url!);
    const opts = this.httpRequestInit();

    let client: Client | null = null;
    let streamableError: unknown;
    try {
      client = this.createClient();
      await client.connect(new StreamableHTTPClientTransport(url, opts));
      const { tools } = await client.listTools();
      return { client, tools };
    } catch (err) {
      streamableError = err;
    }

    // Release the half-open Streamable HTTP connection before falling back.
    if (client) await client.close().catch(() => {});

    try {
      const sseClient = this.createClient();
      await sseClient.connect(new SSEClientTransport(url, opts));
      const { tools } = await sseClient.listTools();
      return { client: sseClient, tools };
    } catch (sseError) {
      throw new Error(
        `MCP server "${this.config.name}": Streamable HTTP connection failed ` +
          `(${errorMessage(streamableError)}); SSE fallback failed (${errorMessage(sseError)})`,
        { cause: sseError },
      );
    }
  }

  private createStdioTransport(): StdioClientTransport {
    // config.command is guaranteed non-null here (constructor guard).
    const stdioEnv = this.config.env
      ? ({
          ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)),
          ...expandEnv(this.config.env),
        } as Record<string, string>)
      : undefined;
    return new StdioClientTransport({
      command: this.config.command!,
      args: this.config.args,
      env: stdioEnv,
    });
  }
}
