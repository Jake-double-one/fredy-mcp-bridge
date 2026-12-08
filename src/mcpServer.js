/*
 * Der MCP-Endpunkt der Bridge (/mcp). Zustandslos: pro HTTP-Anfrage ein frischer Server, damit
 * ein Neustart der Bridge keine Verbindung kaputt macht.
 *
 * Die Tool-Liste wird bei jeder Anfrage neu aus den aktuellen Rechten gebaut, und jeder Aufruf
 * wird noch einmal geprüft – Clients halten Tool-Listen gern eine Weile zwischengespeichert.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { effectivePermissions, permissionForFredyTool } from './permissions.js';
import { translator } from './i18n.js';
import { BRIDGE_TOOLS } from './tools.js';
import { now } from './db.js';
import { log } from './log.js';
import { VERSION } from './version.js';

// Meldungen an das Sprachmodell bleiben Englisch.
const en = translator('en');

function denied(config, permission, toolName) {
  return {
    content: [
      {
        type: 'text',
        text:
          `This connection is not allowed to use "${toolName}" (permission "${en.t(`perm.${permission}.label`)}" is off). ` +
          `The user can enable it at ${config.publicUrl}.`,
      },
    ],
    isError: true,
  };
}

const MCP_OFF_MESSAGE =
  'MCP access is switched off for this Fredy account. It can be turned back on in Fredy under Settings → MCP server.';

const BRIDGE_INSTRUCTIONS =
  'This server is Fredy (a real-estate search tool) behind fredy-mcp-bridge. It offers Fredy\'s own tools plus a few extra bridge tools, ' +
  'depending on what the user allowed for this connection. ' +
  'Bridge extras: list_hidden_listings and restore_listings find and bring back listings hidden with delete_listing; ' +
  'set_listing_scam overrides the scam verdict; get_price_history shows price changes; get_travel_times gives the exact journey for one listing; ' +
  'preview_application_template and set_application_template manage the user\'s own letter templates. ' +
  'refresh_listing_details contacts the portal: use it for single listings whose description is cut off, never in bulk. ' +
  'If a tool is missing or refused, the user can enable it on the bridge page.';

/** Hinweise der Bridge plus Fredys eigene Anleitung, damit Clients beide Tool-Sätze richtig nutzen. */
export function buildInstructions(upstreamInstructions) {
  return upstreamInstructions
    ? `${BRIDGE_INSTRUCTIONS}\n\nFredy's own guidance for its tools:\n${upstreamInstructions}`
    : BRIDGE_INSTRUCTIONS;
}

export function createMcpHandler({ db, fredy, upstream, config }) {
  const touch = db.prepare('UPDATE grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)');

  return async function handleMcp(req, res) {
    const grant = db.prepare('SELECT * FROM grants WHERE id = ?').get(req.auth?.extra?.grantId);
    if (!grant) {
      res.status(401).json({ error: 'invalid_token', error_description: 'Connection was revoked.' });
      return;
    }
    const t = now();
    touch.run(t, grant.id, t - 60);

    // Die Identität wird erst geholt, wenn ein Tool sie braucht – „initialize“ klappt so auch,
    // wenn Fredy gerade neu startet.
    let context;
    const resolve = async () => {
      if (context) return context;
      let identity;
      try {
        identity = await fredy.whoIs(grant.username);
      } catch (error) {
        log.error(`Fredy not reachable: ${error.message}`);
        throw new McpError(ErrorCode.InternalError, `Fredy is not reachable right now (${error.message}).`);
      }
      if (!identity) {
        throw new McpError(
          ErrorCode.InternalError,
          'Fredy did not confirm this user via the reverse-proxy sign-in. Either the user no longer exists in Fredy, ' +
            'or the reverse-proxy sign-in in Fredy is not set up for the bridge.',
        );
      }
      if (identity.userId !== grant.user_id) {
        throw new McpError(ErrorCode.InvalidRequest, 'The Fredy account behind this connection has changed. Please reconnect.');
      }
      // Fredys Schalter „MCP-Server“: aus heißt aus – auch für die Zusatz-Tools der Bridge.
      let mcpOff = false;
      try {
        mcpOff = !(await fredy.mcpEnabled(identity.username));
      } catch (error) {
        log.warn(`Could not read Fredy's MCP switch for ${identity.username}: ${error.message}`);
      }
      if (mcpOff) {
        context = { identity, mcpOff: true, permissions: new Set(), blocked: new Set(), upstreamTools: [], upstreamError: null };
        return context;
      }
      const fresh = db.prepare('SELECT * FROM grants WHERE id = ?').get(grant.id);
      const permissions = effectivePermissions(db, fresh, identity);
      const blocked = new Set(JSON.parse(fresh.blocked_tools || '[]'));
      let upstreamTools = [];
      let upstreamError = null;
      try {
        upstreamTools = await upstream.listTools(identity);
      } catch (error) {
        upstreamError = error;
        log.error(`Could not list Fredy's MCP tools for ${identity.username}: ${error.message}`);
      }
      context = { identity, permissions, blocked, upstreamTools, upstreamError };
      return context;
    };

    // Beim Verbindungsaufbau Fredys Anleitung holen, falls die Bridge sie noch nicht kennt
    // (z. B. direkt nach einem Neustart). Scheitert das, startet die Verbindung trotzdem.
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    if (!upstream.instructions && messages.some((m) => m?.method === 'initialize')) {
      await resolve().catch(() => {});
    }

    const server = new Server(
      { name: 'fredy-mcp-bridge', version: VERSION.version },
      { capabilities: { tools: {} }, instructions: buildInstructions(upstream.instructions) },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const { permissions, blocked, upstreamTools } = await resolve();
      const upstreamNames = new Set(upstreamTools.map((t) => t.name));
      const tools = [
        ...upstreamTools.filter((t) => permissions.has(permissionForFredyTool(t)) && !blocked.has(t.name)),
        ...BRIDGE_TOOLS.filter((t) => permissions.has(t.permission) && !upstreamNames.has(t.name)).map((t) => ({
          name: t.name,
          ...t.definition,
        })),
      ];
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      const { identity, permissions, blocked, upstreamTools, upstreamError, mcpOff } = await resolve();
      if (mcpOff) return { content: [{ type: 'text', text: MCP_OFF_MESSAGE }], isError: true };
      const fromFredy = upstreamTools.find((t) => t.name === name);

      if (fromFredy) {
        const permission = permissionForFredyTool(fromFredy);
        if (!permissions.has(permission)) return denied(config, permission, name);
        if (blocked.has(name)) {
          return {
            content: [{ type: 'text', text: `The tool "${name}" is blocked for this connection. The user can unblock it at ${config.publicUrl}.` }],
            isError: true,
          };
        }
        log.info(`${identity.username} → Fredy tool ${name}`);
        return upstream.callTool(identity, name, args);
      }

      const own = BRIDGE_TOOLS.find((t) => t.name === name);
      if (own) {
        if (!permissions.has(own.permission)) return denied(config, own.permission, name);
        log.info(`${identity.username} → bridge tool ${name}`);
        try {
          return await own.run(fredy, identity.username, args ?? {});
        } catch (error) {
          return { content: [{ type: 'text', text: error.message }], isError: true };
        }
      }

      if (upstreamError) {
        return { content: [{ type: 'text', text: `Fredy's own tools are unavailable right now: ${upstreamError.message}` }], isError: true };
      }
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
