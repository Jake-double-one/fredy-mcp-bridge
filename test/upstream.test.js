import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isConnectionError } from '../src/fredy.js';

const httpError = (code, message) => Object.assign(new Error(message), { code });

test('a lost Fredy session leads to a reconnect (the call was not executed)', () => {
  // Fredy neu gestartet oder Sitzung nach 30 Minuten Leerlauf geschlossen
  assert.equal(isConnectionError(httpError(400, 'Streamable HTTP error: {"message":"Bad Request: Server not initialized"}')), true);
  assert.equal(isConnectionError(httpError(404, 'Session not found.')), true);
  assert.equal(isConnectionError(httpError(401, 'Unauthorized')), true);
  assert.equal(isConnectionError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), true);
});

test('other errors are not retried, so a write tool never runs twice', () => {
  assert.equal(isConnectionError(httpError(400, 'Invalid arguments for tool add_listing_note')), false);
  assert.equal(isConnectionError(httpError(403, 'The MCP server is turned off for this Fredy account.')), false);
  assert.equal(isConnectionError(httpError(500, 'Internal error')), false);
  assert.equal(isConnectionError(Object.assign(new Error('socket hang up'), { cause: { code: 'ECONNRESET' } })), false);
});
