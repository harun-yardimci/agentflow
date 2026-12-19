import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getDb } from '../server/db/connection.js';
import { createTables } from '../server/db/schema.js';
import { seedDatabase } from '../server/db/seed.js';
import { createMcpServer } from './server.js';

async function main() {
  const db = getDb();
  createTables(db);
  seedDatabase(db);

  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[AgentFlow MCP] Server running on stdio');
}

main().catch((err) => {
  console.error('MCP server error:', err);
  process.exit(1);
});
