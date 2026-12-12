import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiRoutes } from './api/routes.ts';
import type { Deps } from './deps.ts';
import { setOfficeUrl } from './web/layout.ts';
import { webRoutes } from './web/routes.ts';

/** Builds the whole HTTP application. Tests call app.request() on the result. */
export function createApp(deps: Deps): Hono {
  const app = new Hono();
  setOfficeUrl(deps.config.officeUrl);

  // LSL request bodies are small; nothing legitimate comes close to this.
  app.use(bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.text('ERR|TOO_LARGE|', 400) }));

  app.route('/v1', apiRoutes(deps));
  app.route('/', webRoutes(deps));
  return app;
}
