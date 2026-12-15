import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import protocol from './protocol.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callDuet } from './connection.mjs';

const discovery = process.env.DUET_DISCOVERY || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.duet-data/agent-connection.json');
const {instructions, definitions} = protocol;
const server = new McpServer({ name: 'whatsapp-duet', version: '0.3.3' }, { instructions });
async function call(tool, args) {
  try {
    const result = await callDuet(discovery, process.env.DUET_APP, tool, args);
    if (tool === 'screenshot') return { content: [{ type: 'image', ...result }] };
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
}
function register(tool) {
  const { name, description, inputSchema, readOnlyHint, destructiveHint, idempotentHint } = tool;
  // Match parseTool at the bridge. Silently dropping a misspelled dryRun could turn a preview into a write.
  server.registerTool(name, { description, inputSchema: z.object(inputSchema).strict(), annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint: true } }, args => call(name, args));
}
for (const tool of definitions) register(tool);
await server.connect(new StdioServerTransport());
