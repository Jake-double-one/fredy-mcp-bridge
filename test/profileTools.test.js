import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROFILE_TOOLS } from '../src/profileTools.js';

const tool = (name) => PROFILE_TOOLS.find((t) => t.name === name);
const body = (result) => JSON.parse(result.content[0].text);

/** Minimaler Fredy: merkt sich Einstellungen und protokolliert Aufrufe. */
function fakeFredy(settings = {}) {
  const calls = [];
  return {
    calls,
    settings,
    async asUser(username, method, path, payload) {
      calls.push({ method, path, payload });
      if (method === 'GET' && path === '/api/user/settings') return { status: 200, data: structuredClone(settings) };
      if (path === '/api/user/settings/application-templates') {
        settings.application_templates = payload.application_templates;
        return { status: 200, data: { success: true } };
      }
      return { status: 404, data: null };
    },
  };
}

test('set_application_template saves per language/deal type and resets with null', async () => {
  const fredy = fakeFredy({ application_templates: { en: { rent: 'old' } } });
  await tool('set_application_template').run(fredy, 'bob', { language: 'de', dealType: 'buy', template: 'Hallo {{contact.salutation}}' });
  assert.deepEqual(fredy.settings.application_templates, { en: { rent: 'old' }, de: { buy: 'Hallo {{contact.salutation}}' } });
  await tool('set_application_template').run(fredy, 'bob', { language: 'en', dealType: 'rent', template: null });
  await tool('set_application_template').run(fredy, 'bob', { language: 'de', dealType: 'buy', template: null });
  assert.equal(fredy.settings.application_templates, null);
});

test('the bridge only keeps tools Fredy 32 does not have itself', async () => {
  const { BRIDGE_TOOLS } = await import('../src/tools.js');
  const { PERMISSION_KEYS } = await import('../src/permissions.js');
  // Fredys eigene MCP-Tools (Fredy 32.0.0). Überschneidet sich ein Name, gewinnt Fredy – hier soll es gar nicht erst dazu kommen.
  const fredy32 = 'list_jobs get_job list_listings get_listing get_listing_document get_application_letter get_photo_for_listing calculate_financing get_current_date_time add_listing_note set_listing_notes watch_listing unwatch_listing start_job_draft update_job_draft create_job_from_draft discard_job_draft list_channels list_adapters get_user_settings run_job run_all_jobs set_job_enabled update_job delete_job create_channel update_channel delete_channel test_channel set_listing_status add_listing_by_url delete_listing update_user_settings'.split(' ');
  assert.deepEqual(BRIDGE_TOOLS.map((t) => t.name).filter((name) => fredy32.includes(name)), []);
  assert.deepEqual(
    BRIDGE_TOOLS.map((t) => t.name).sort(),
    ['get_price_history', 'get_travel_times', 'list_hidden_listings', 'preview_application_template', 'refresh_listing_details', 'restore_listings', 'set_application_template', 'set_listing_scam'],
  );
  for (const t of BRIDGE_TOOLS) assert.ok(PERMISSION_KEYS.includes(t.permission), `${t.name} uses a known permission`);
  for (const key of PERMISSION_KEYS.filter((k) => !k.startsWith('fredy.'))) {
    assert.ok(BRIDGE_TOOLS.some((t) => t.permission === key), `${key} still guards a tool`);
  }
});
