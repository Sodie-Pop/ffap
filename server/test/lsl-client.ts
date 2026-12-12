import { randomUUID } from 'node:crypto';
import { enrollProofString, signingString, type ObjectKind } from '../src/auth/objects.ts';
import { decodeField } from '../src/protocol/wire.ts';
import { hmacBase64 } from '../src/util/crypto.ts';
import { BUILD_ID, BUILD_SECRET, type TestWorld } from './helpers.ts';

export interface Reply {
  status: number;
  raw: string;
  ok: boolean;
  /** Fields after OK, or [code, message] after ERR. */
  fields: string[];
}

export interface PostOptions {
  ts?: number;
  nonce?: string;
  /** Replace the signature with this value. */
  signature?: string;
  /** Sign with this secret instead of the object's own. */
  signWith?: string;
  /** Override or remove (undefined) individual headers. */
  headers?: Record<string, string | undefined>;
}

function parseReply(status: number, raw: string): Reply {
  const parts = raw.split('|');
  return { status, raw, ok: parts[0] === 'OK', fields: parts.slice(1).map(decodeField) };
}

function encodeBody(fields: Record<string, string | number>): string {
  return Object.entries(fields)
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`)
    .join('&');
}

/**
 * Stands in for an LSL script in tests. It builds requests the way lsl/lib/core.lsl
 * does: same signing string, same header, same body encoding, same simulator headers.
 */
export class FakeObject {
  keyId = '';
  secret = '';
  objectKey: string = randomUUID();
  readonly kind: ObjectKind;
  readonly ownerKey: string;
  private readonly world: TestWorld;

  constructor(world: TestWorld, kind: ObjectKind, ownerKey: string) {
    this.world = world;
    this.kind = kind;
    this.ownerKey = ownerKey;
  }

  private simulatorHeaders(): Record<string, string> {
    return {
      'X-SecondLife-Shard': 'Production',
      'X-SecondLife-Object-Key': this.objectKey,
      'X-SecondLife-Owner-Key': this.ownerKey,
      'X-SecondLife-Object-Name': `Test ${this.kind}`,
      'X-SecondLife-Region': 'Testland (256000, 256000)',
    };
  }

  private async send(path: string, body: string, extra: Record<string, string | undefined>): Promise<Reply> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...this.simulatorHeaders(),
    };
    for (const [name, value] of Object.entries(extra)) {
      if (value === undefined) delete headers[name];
      else headers[name] = value;
    }
    const response = await this.world.app.request(path, { method: 'POST', headers, body });
    return parseReply(response.status, await response.text());
  }

  /** Enrolls with a one-time code. On success the object remembers its key. */
  async enroll(
    code: string,
    options: { buildId?: string; buildSecret?: string; ts?: number; headers?: Record<string, string | undefined> } = {},
  ): Promise<Reply> {
    const ts = String(options.ts ?? this.world.time());
    const proof = hmacBase64(
      options.buildSecret ?? BUILD_SECRET,
      enrollProofString(code, this.kind, this.objectKey, this.ownerKey, ts),
    );
    const reply = await this.send(
      '/v1/enroll',
      encodeBody({
        code,
        kind: this.kind,
        build: options.buildId ?? BUILD_ID,
        object_key: this.objectKey,
        owner_key: this.ownerKey,
        ts,
        proof,
      }),
      options.headers ?? {},
    );
    if (reply.ok) {
      this.keyId = reply.fields[0]!;
      this.secret = reply.fields[1]!;
    }
    return reply;
  }

  /** Sends a signed request. */
  async post(path: string, fields: Record<string, string | number> = {}, options: PostOptions = {}): Promise<Reply> {
    const body = encodeBody(fields);
    const ts = String(options.ts ?? this.world.time());
    const nonce = options.nonce ?? randomUUID();
    const signature =
      options.signature ?? hmacBase64(options.signWith ?? this.secret, signingString('POST', path, ts, nonce, body));
    return this.send(path, body, {
      'X-FFAP-Auth': `v1 ${this.keyId} ${ts} ${nonce} ${signature}`,
      ...options.headers,
    });
  }
}

/** Creates an object and enrolls it with a code issued the way an operator would. */
export async function enrolledObject(world: TestWorld, kind: ObjectKind, ownerKey: string): Promise<FakeObject> {
  const object = new FakeObject(world, kind, ownerKey);
  const { code } = world.deps.objects.issueCode(kind, ownerKey, 'test');
  const reply = await object.enroll(code);
  if (!reply.ok) throw new Error(`enrollment failed: ${reply.raw}`);
  return object;
}
