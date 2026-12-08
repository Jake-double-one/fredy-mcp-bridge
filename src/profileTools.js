/*
 * Weitere Bridge-Tools rund um Inseratsdaten und Anschreiben: Preisverlauf, exakte Fahrzeiten
 * (mit Umstiegen) und eigene Anschreiben-Vorlagen. Orte, Finanz- und Bewerberprofil pflegt
 * Fredy seit Version 32 selbst (get_user_settings / update_user_settings).
 *
 * Wie überall: Jeder Aufruf geht an denselben REST-Endpunkt wie Fredys Oberfläche, im Namen des
 * verbundenen Benutzers. Fredy prüft Zugriff und Demo-Modus.
 */

import { createLimiter, failure, fredyFailure, readUserSettings, requireString, text } from './toolHelpers.js';

// Exakte Fahrzeiten fragen Routing-Dienste an. Fredy rechnet das für „eine Person, ein Inserat“;
// ein Sprachmodell soll daraus keine Massenabfrage machen.
const travelLimiter = createLimiter(Math.max(1, Number(process.env.TRAVEL_TIMES_PER_HOUR) || 30));

const TEMPLATE_LANGUAGES = ['de', 'en', 'it'];
const DEAL_TYPES = ['rent', 'buy'];

const listingIdSchema = { type: 'object', properties: { listingId: { type: 'string', minLength: 1 } }, required: ['listingId'], additionalProperties: false };

/** Entfernt Routen-Geometrie (nur für Fredys Karte gedacht) aus beliebig verschachtelten Daten. */
function withoutGeometry(value) {
  if (Array.isArray(value)) return value.map(withoutGeometry);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !/geometry/i.test(k)).map(([k, v]) => [k, withoutGeometry(v)]));
  }
  return value;
}

const PLACEHOLDER_HELP =
  'Placeholders: {{listing.title}}, {{listing.address}}, {{listing.price}}, {{listing.size}}, {{listing.rooms}}, {{listing.pricePerSqm}}, ' +
  '{{listing.link}}, {{listing.provider}}, {{listing.publishedAt}}, {{applicant.fullName}}, {{applicant.firstName}}, {{applicant.lastName}}, ' +
  '{{applicant.address}}, {{applicant.street}}, {{applicant.zip}}, {{applicant.city}}, {{applicant.phone}}, {{applicant.email}}, ' +
  '{{applicant.household}}, {{applicant.pets}}, {{applicant.smoker}}, {{applicant.occupation}}, {{applicant.employer}}, ' +
  '{{applicant.employmentType}}, {{applicant.netIncome}}, {{applicant.moveInDate}}, {{applicant.schufa}}, {{applicant.wbs}}, ' +
  '{{applicant.guarantor}}, {{applicant.extra}}, {{contact.name}}, {{contact.company}}, {{contact.salutation}}, {{today}}. ' +
  'Rules: {{key|fallback}} uses the fallback text when the value is empty; a line whose placeholders are ALL empty is dropped ' +
  'completely, so put one fact per line. Unknown placeholders stay visible and are reported by the preview.';

export const PROFILE_TOOLS = [
  // ---- Preisverlauf ----------------------------------------------------------------------------
  {
    name: 'get_price_history',
    permission: 'listings.price_history',
    definition: {
      title: 'Get price history',
      description:
        'Price changes Fredy has observed for one listing, oldest first (price in EUR, observed_at in unix milliseconds). ' +
        'Use it to answer whether a listing got cheaper or more expensive and since when.',
      inputSchema: listingIdSchema,
      annotations: { title: 'Get price history', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async run(fredy, username, args) {
      const listingId = requireString(args, 'listingId');
      const res = await fredy.asUser(username, 'GET', `/api/listings/${encodeURIComponent(listingId)}/priceHistory`);
      if (res.status !== 200) return fredyFailure(res.status, res.data, 'Could not read the price history.');
      const history = Array.isArray(res.data) ? res.data : [];
      if (history.length === 0) return text('Fredy has no price changes recorded for this listing (the price has not changed since it was found).');
      const first = history[0].price;
      const last = history[history.length - 1].price;
      return text({
        entries: history,
        summary:
          first != null && last != null
            ? { first, last, change: last - first, changePct: first ? Math.round(((last - first) / first) * 1000) / 10 : null }
            : null,
      });
    },
  },

  // ---- Fahrzeiten --------------------------------------------------------------------------------
  {
    name: 'get_travel_times',
    permission: 'listings.travel_times',
    definition: {
      title: 'Get exact travel times',
      description:
        "Exact journeys from one listing to each of the user's places, for public transport (with transfers), car, bike and walking – " +
        'the same as opening the listing in Fredy. get_listing already shows the minutes per mode; use this when the user wants the journey itself ' +
        '(lines, transfers, walking parts) or asks right after a place was added, before Fredy has recalculated. ' +
        `Contacts routing services, so use it for single listings only (limited to ${travelLimiter.perHour} per hour).`,
      inputSchema: listingIdSchema,
      annotations: { title: 'Get exact travel times', readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async run(fredy, username, args) {
      const listingId = requireString(args, 'listingId');
      const slot = travelLimiter.acquire(username);
      if (slot.error) return failure(slot.error);
      try {
        const res = await fredy.asUser(username, 'GET', `/api/transit/travel-times?listingId=${encodeURIComponent(listingId)}`);
        if (res.status !== 200) {
          if (res.status === 403 || res.status === 404 || res.status === 400) slot.release();
          return fredyFailure(res.status, res.data, 'Could not get the travel times.');
        }
        const travelTimes = withoutGeometry(res.data?.travelTimes ?? []);
        if (travelTimes.length === 0) {
          slot.release();
          return text('No travel times: either the user has no places saved (see get_user_settings) or the listing has no known location.');
        }
        return text({ travelTimes });
      } finally {
        slot.done();
      }
    },
  },

  // ---- Anschreiben-Vorlagen ----------------------------------------------------------------------
  {
    name: 'preview_application_template',
    permission: 'templates.read',
    definition: {
      title: 'Preview application template',
      description:
        "Render an application letter template with the user's applicant profile and a sample listing. Without template, shows the " +
        "template currently in use (the user's own or Fredy's default) – use this to read it before changing it. With template, previews a draft " +
        `without saving. ${PLACEHOLDER_HELP}`,
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: TEMPLATE_LANGUAGES, description: 'Letters are written in the language of the portal.' },
          dealType: { type: 'string', enum: DEAL_TYPES },
          template: { type: 'string', maxLength: 20000, description: 'Draft to preview. Omit to see the template in use.' },
        },
        required: ['language', 'dealType'],
        additionalProperties: false,
      },
      annotations: { title: 'Preview application template', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async run(fredy, username, args) {
      if (!TEMPLATE_LANGUAGES.includes(args?.language)) return failure(`language must be one of ${TEMPLATE_LANGUAGES.join(', ')}.`);
      if (!DEAL_TYPES.includes(args?.dealType)) return failure('dealType must be rent or buy.');
      let template = typeof args.template === 'string' ? args.template : null;
      let source = template === null ? 'fredy-default' : 'draft';
      if (template === null) {
        const { settings, error } = await readUserSettings(fredy, username);
        if (error) return error;
        const own = settings.application_templates?.[args.language]?.[args.dealType];
        if (typeof own === 'string') {
          template = own;
          source = 'customised';
        }
      }
      const res = await fredy.asUser(username, 'POST', '/api/user/settings/application-preview', {
        template,
        language: args.language,
        dealType: args.dealType,
      });
      if (res.status !== 200) return fredyFailure(res.status, res.data, 'Could not render the preview.');
      return text({ source, ...res.data });
    },
  },
  {
    name: 'set_application_template',
    permission: 'templates.write',
    definition: {
      title: 'Set application template',
      description:
        'Save the user\'s own application letter template for one language and deal type, replacing Fredy\'s default for it. ' +
        'Pass template=null to go back to Fredy\'s default. Always preview_application_template a draft first and show it to the user. ' +
        PLACEHOLDER_HELP,
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: TEMPLATE_LANGUAGES },
          dealType: { type: 'string', enum: DEAL_TYPES },
          template: { type: ['string', 'null'], maxLength: 20000 },
        },
        required: ['language', 'dealType', 'template'],
        additionalProperties: false,
      },
      annotations: { title: 'Set application template', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async run(fredy, username, args) {
      if (!TEMPLATE_LANGUAGES.includes(args?.language)) return failure(`language must be one of ${TEMPLATE_LANGUAGES.join(', ')}.`);
      if (!DEAL_TYPES.includes(args?.dealType)) return failure('dealType must be rent or buy.');
      if (args.template !== null && typeof args.template !== 'string') return failure('template must be text or null.');
      const { settings, error } = await readUserSettings(fredy, username);
      if (error) return error;
      const templates = structuredClone(settings.application_templates || {});
      if (args.template === null || args.template.trim() === '') {
        if (templates[args.language]) delete templates[args.language][args.dealType];
        if (templates[args.language] && Object.keys(templates[args.language]).length === 0) delete templates[args.language];
      } else {
        templates[args.language] = { ...(templates[args.language] || {}), [args.dealType]: args.template };
      }
      const payload = Object.keys(templates).length ? templates : null;
      const res = await fredy.asUser(username, 'POST', '/api/user/settings/application-templates', { application_templates: payload });
      if (res.status !== 200) return fredyFailure(res.status, res.data, 'Could not save the template.');
      return text(
        args.template === null || args.template.trim() === ''
          ? `The ${args.language}/${args.dealType} letter uses Fredy's default template again.`
          : `Saved your ${args.language}/${args.dealType} template. get_application_letter uses it from now on.`,
      );
    },
  },
];
