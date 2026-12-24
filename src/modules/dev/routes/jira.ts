import { routes } from '../../../core/define.js';
import { normalizeJira } from '../lib/jira.js';
import { privateWebhook } from '../lib/webhook.js';

export default routes(async (app, deps) => {
  privateWebhook(
    app,
    {
      source: 'jira',
      signatureHeader: 'x-hub-signature',
      deliveryHeader: 'x-atlassian-webhook-identifier',
      normalize: (payload) => normalizeJira(payload),
    },
    deps,
  );
});
