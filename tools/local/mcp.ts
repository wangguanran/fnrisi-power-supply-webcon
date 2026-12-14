import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { callTool, tools, type PowerSource } from '../../src/power/tools';

const empty: PowerSource = { source: '', points: [], live: false, updatedAt: 0 };

function createServer(source: () => PowerSource) {
  // Use the SDK's low-level server to expose the same JSON schemas as the browser.
  const server = new Server({ name: 'dps150-local', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    if (!tools.some(t => t.name === params.name)) throw new McpError(ErrorCode.InvalidParams, '未知工具');
    try {
      const data = params.name === 'analyze_samples' ? empty : source();
      const result = callTool(params.name, params.arguments ?? {}, data);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : '读取采样数据失败';
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  });
  return server;
}

export async function serveMcp(req: IncomingMessage, res: ServerResponse, source: () => PowerSource): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  const server = createServer(source);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 512 * 1024,
  });
  res.setHeader('Cache-Control', 'no-store');
  res.once('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export async function stdioMcp(source: () => PowerSource): Promise<void> {
  await createServer(source).connect(new StdioServerTransport());
}
