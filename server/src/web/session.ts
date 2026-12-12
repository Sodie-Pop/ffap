import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { Session } from '../auth/sessions.ts';
import type { Deps } from '../deps.ts';
import { safeEqual } from '../util/crypto.ts';

export type WebEnv = { Variables: { session: Session; sessionId: string } };

export const SESSION_COOKIE = 'ffap_session';

export interface SessionGuards {
  /** Sends visitors without a session to the signed-out page. */
  requireSession: MiddlewareHandler<WebEnv>;
  /** Rejects a POST whose form does not carry this session's token. Use after requireSession. */
  requireCsrf: MiddlewareHandler<WebEnv>;
}

export function sessionGuards(deps: Deps): SessionGuards {
  return {
    requireSession: async (c, next) => {
      const id = getCookie(c, SESSION_COOKIE);
      const session = deps.sessions.get(id);
      if (!id || !session) return c.redirect('/signed-out', 303);
      c.set('session', session);
      c.set('sessionId', id);
      c.header('Cache-Control', 'no-store');
      await next();
    },
    requireCsrf: async (c, next) => {
      const form = await c.req.parseBody();
      const sent = typeof form['_csrf'] === 'string' ? form['_csrf'] : '';
      if (!safeEqual(sent, c.get('session').csrf)) return c.text('Invalid form token', 403);
      await next();
    },
  };
}

/** A form field as a trimmed string; empty if absent or a file. */
export function field(form: Record<string, unknown>, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value.trim() : '';
}

/** "2026-12-11 20:55 UTC" */
export function formatTime(ts: number | null | undefined): string {
  if (!ts) return 'never';
  return new Date(ts * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
