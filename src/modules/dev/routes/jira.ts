import { routes } from '../../../core/define.js';
import { acceptRawJson } from '../../../core/http.js';
import { normalizeJira } from '../lib/jira.js';
import { sharedWebhook } from '../lib/webhook.js';

export default routes(async (app, { env, log }) => {
  acceptRawJson(app);
  app.post(
    '/webhooks/jira',
    sharedWebhook(
      {
        source: 'jira',
        signatureHeader: 'x-hub-signature',
        deliveryHeader: 'x-atlassian-webhook-identifier',
        normalize: (payload) => normalizeJira(payload),
      },
      env.jiraWebhookSecret,
      log,
    ),
  );
});
