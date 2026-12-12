/**
 * Wire format between LSL objects and the server.
 *
 * Requests:  application/x-www-form-urlencoded bodies.
 * Responses: one line, fields separated by "|".
 *              OK|field|field...
 *              ERR|CODE|human readable message
 * A field never contains a raw "|", "%", CR or LF: those are percent-encoded,
 * so LSL can split on "|" and llUnescapeURL each field.
 */

import { parseUuid } from '../util/ids.ts';

export function encodeField(value: string | number): string {
  return String(value).replace(
    /[%|\r\n]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'),
  );
}

export function decodeField(value: string): string {
  return decodeURIComponent(value);
}

export function okLine(...fields: Array<string | number>): string {
  return ['OK', ...fields.map(encodeField)].join('|');
}

export function errLine(code: string, message = ''): string {
  return ['ERR', code, encodeField(message)].join('|');
}

export type HttpStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

/** An error that is reported to the caller as ERR|code|message. */
export class ApiError extends Error {
  readonly status: HttpStatus;
  readonly code: string;

  constructor(status: HttpStatus, code: string, message = '') {
    super(message || code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** Typed access to a form-encoded request body. Every reader throws ApiError on bad input. */
export class Form {
  private readonly params: URLSearchParams;

  constructor(rawBody: string) {
    this.params = new URLSearchParams(rawBody);
  }

  optional(name: string, maxLength = 255): string | undefined {
    const value = this.params.get(name);
    if (value === null || value === '') return undefined;
    if (value.length > maxLength) throw new ApiError(400, 'BAD_REQUEST', `${name} is too long`);
    return value;
  }

  string(name: string, maxLength = 255): string {
    const value = this.optional(name, maxLength);
    if (value === undefined) throw new ApiError(400, 'BAD_REQUEST', `${name} is required`);
    return value;
  }

  uuid(name: string): string {
    const parsed = parseUuid(this.string(name, 36));
    if (!parsed) throw new ApiError(400, 'BAD_REQUEST', `${name} is not a valid key`);
    return parsed;
  }

  integer(name: string, min: number, max: number): number {
    const raw = this.string(name, 16);
    if (!/^-?\d+$/.test(raw)) throw new ApiError(400, 'BAD_REQUEST', `${name} is not an integer`);
    const value = Number(raw);
    if (value < min || value > max) throw new ApiError(400, 'BAD_REQUEST', `${name} is out of range`);
    return value;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[]): T {
    const value = this.string(name, 32);
    if (!(allowed as readonly string[]).includes(value)) {
      throw new ApiError(400, 'BAD_REQUEST', `${name} is not one of ${allowed.join(', ')}`);
    }
    return value as T;
  }
}
