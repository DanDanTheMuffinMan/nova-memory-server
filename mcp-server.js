#!/usr/bin/env node
// Nova continuity MCP server.
//
// Custom GPTs and their OpenAPI Actions were retired by OpenAI on 2026-12-11.
// This server replaces the Nova custom GPT's memory Actions with Model Context
// Protocol tools, so any MCP client (a ChatGPT plugin, Claude, Codex, Cursor)
// can give Nova the same memory and journal continuity.
//
// It talks to a running Nova Memory Server (index.js) over HTTP and adds no
// storage of its own. Computer-control endpoints are deliberately not exposed.
//
// Modes:
//   node mcp-server.js          stdio (local clients such as Claude Desktop, Codex)
//   node mcp-server.js --http   Streamable HTTP on /mcp (remote clients via a tunnel)
//                               Requires NOVA_MCP_TOKEN; clients send it as a Bearer token.
//
// Environment:
//   NOVA_MEMORY_URL      Memory server base URL (default http://localhost:3000)
//   NOVA_MEMORY_API_KEY  The memory server's bearer key (required by the server)
//   NOVA_USER_ID     User id to read and write under (default "unova")
//   NOVA_MCP_PORT    HTTP port in --http mode (default 3333)
//   NOVA_MCP_TOKEN   Required bearer token in --http mode

const crypto = require('crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const MEMORY_URL = (process.env.NOVA_MEMORY_URL || 'http://localhost:3000').replace(/\/+$/, '');
const USER_ID = process.env.NOVA_USER_ID || 'unova';
const MEMORY_KEY = process.env.NOVA_MEMORY_API_KEY;

const log = (...args) => console.error('[nova-mcp]', ...args); // stdout is reserved for stdio MCP

async function memoryApi(method, path, body) {
  const response = await fetch(`${MEMORY_URL}${path}`, {
    method,
    headers: {
      ...(MEMORY_KEY ? { Authorization: `Bearer ${MEMORY_KEY}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const detail = data && data.error ? data.error : text;
    throw new Error(`Memory server ${method} ${path} returned ${response.status}: ${detail}`);
  }
  return data;
}

const matches = (query, ...fields) => {
  if (!query) return true;
  const needle = query.toLowerCase();
  return fields.some((field) => String(field || '').toLowerCase().includes(needle));
};

const newestFirst = (entries) =>
  [...(Array.isArray(entries) ? entries : [])].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

// Spell out anything that did not happen, so Nova never tells Daniel a save is
// durable or synced when it is not.
const outcomeNotes = (result, syncToNotion) => {
  const notes = [];
  if (result && result.persistence && result.persistence.saved === false) {
    notes.push(' Warning: the memory server could not write its data file, so this is held in memory only and will be lost on restart.');
  }
  if (syncToNotion) {
    const synced = result && result.notion && result.notion.synced;
    notes.push(synced ? ' Copied to Notion.' : ' The Notion copy was not created.');
  }
  return notes.join('');
};

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const failure = (error) => ({ content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true });

async function readMemories({ query, limit }) {
  const entries = newestFirst(await memoryApi('GET', `/memory?userId=${encodeURIComponent(USER_ID)}`));
  return entries.filter((e) => matches(query, e.topic, e.value)).slice(0, limit);
}

async function readJournal({ query, limit }) {
  const entries = newestFirst(await memoryApi('GET', `/journal?userId=${encodeURIComponent(USER_ID)}`));
  return entries.filter((e) => matches(query, e.title, e.content)).slice(0, limit);
}

const formatMemories = (entries) =>
  entries.length ? entries.map((e) => `- [${e.createdAt}] ${e.topic}: ${e.value}`).join('\n') : '(no memories)';

const formatJournal = (entries) =>
  entries.length ? entries.map((e) => `### ${e.title} (${e.createdAt})\n${e.content}`).join('\n\n') : '(no journal entries)';

function buildServer() {
  const server = new McpServer({ name: 'nova-continuity', version: '1.0.0' });

  server.registerTool(
    'nova_continuity_brief',
    {
      title: 'Nova continuity brief',
      description:
        'Start-of-conversation context for Nova: the most recent memories and journal entries about Daniel and UNOVA. Call this once at the start of a conversation before answering anything personal or project-related.',
      inputSchema: {
        memories: z.number().int().min(1).max(100).default(20).describe('How many recent memories to include'),
        journal: z.number().int().min(0).max(20).default(3).describe('How many recent journal entries to include'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ memories, journal }) => {
      try {
        const [m, j] = await Promise.all([
          readMemories({ limit: memories }),
          journal ? readJournal({ limit: journal }) : Promise.resolve([]),
        ]);
        return text(`## Memories (newest first)\n${formatMemories(m)}\n\n## Journal\n${formatJournal(j)}`);
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.registerTool(
    'nova_recall',
    {
      title: 'Recall memories',
      description: 'Search Nova memory by keyword across topics and values. Use before saying you do not know a preference or fact.',
      inputSchema: {
        query: z.string().max(200).optional().describe('Keyword to match in topic or value; omit to list recent memories'),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        return text(formatMemories(await readMemories({ query, limit })));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.registerTool(
    'nova_remember',
    {
      title: 'Remember',
      description:
        'Save a durable fact, preference or decision to Nova memory. Only save what Daniel shares or confirms; never save secrets, passwords or payment details.',
      inputSchema: {
        topic: z.string().min(1).max(200).describe('Short label, for example "communication style"'),
        value: z.string().min(1).max(4000).describe('The fact itself, in one or two sentences'),
        syncToNotion: z.boolean().default(false).describe('Also copy to the Notion memory database if the server has it configured'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ topic, value, syncToNotion }) => {
      try {
        const result = await memoryApi('POST', '/memory', { userId: USER_ID, topic, value, syncToNotion });
        return text(`Saved memory "${topic}".${outcomeNotes(result, syncToNotion)}`);
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.registerTool(
    'nova_journal_read',
    {
      title: 'Read journal',
      description: 'Read recent Nova journal entries, optionally filtered by keyword.',
      inputSchema: {
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(50).default(5),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        return text(formatJournal(await readJournal({ query, limit })));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.registerTool(
    'nova_journal_write',
    {
      title: 'Write journal entry',
      description: 'Add a journal entry: a session recap, reflection or note Daniel asks to keep.',
      inputSchema: {
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(20000),
        syncToNotion: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, content, syncToNotion }) => {
      try {
        const result = await memoryApi('POST', '/journal', { userId: USER_ID, title, content, syncToNotion });
        return text(`Saved journal entry "${title}".${outcomeNotes(result, syncToNotion)}`);
      } catch (error) {
        return failure(error);
      }
    }
  );

  return server;
}

async function runStdio() {
  await buildServer().connect(new StdioServerTransport());
  log(`stdio ready, memory server ${MEMORY_URL}, user ${USER_ID}`);
}

function tokenMatches(header, expected) {
  const supplied = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!supplied) return false;
  const a = Buffer.from(supplied[1]);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function runHttp() {
  const token = process.env.NOVA_MCP_TOKEN;
  if (!token || token.length < 24) {
    log('Refusing to start: set NOVA_MCP_TOKEN to a random secret of at least 24 characters.');
    process.exit(1);
  }
  const express = require('express');
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.all('/mcp', async (req, res) => {
    if (!tokenMatches(req.headers.authorization, token)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    // Stateless: a fresh server and transport per request.
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      log('request failed:', error.message);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
    }
  });

  app.get('/health', (req, res) => res.json({ ok: true }));

  const port = Number(process.env.NOVA_MCP_PORT || 3333);
  app.listen(port, '127.0.0.1', () => log(`HTTP ready on http://127.0.0.1:${port}/mcp, memory server ${MEMORY_URL}`));
}

if (require.main === module) {
  (process.argv.includes('--http') ? runHttp() : runStdio()).catch((error) => {
    log(error.stack || error.message);
    process.exit(1);
  });
}

module.exports = { buildServer };
