import { routes } from '../../../core/define.js';
import { normalizeGithub } from '../lib/github.js';
import { privateWebhook } from '../lib/webhook.js';

export default routes(async (app, deps) => {
  privateWebhook(
    app,
    {
      source: 'github',
      signatureHeader: 'x-hub-signature-256',
      deliveryHeader: 'x-github-delivery',
      normalize: (payload, request) => {
        const event = request.headers['x-github-event'];
        if (typeof event !== 'string' || event === 'ping') return null;
        return normalizeGithub(event, payload);
      },
    },
    deps,
  );
});
