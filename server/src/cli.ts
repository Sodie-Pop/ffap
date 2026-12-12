/**
 * Operator commands, run on the server:
 *
 *   npm run cli -- migrate
 *   npm run cli -- issue-code --kind terminal --avatar <uuid>
 *   npm run cli -- revoke --key-id <id>
 *   npm run cli -- set-admin-password        (prompts; or pipe the password on stdin)
 *   npm run cli -- integrity
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { OBJECT_KINDS, type ObjectKind } from './auth/objects.ts';
import { loadConfig } from './config.ts';
import { migrate, openDb } from './db/db.ts';
import { createDeps } from './deps.ts';
import { parseUuid } from './util/ids.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: 'string' },
    avatar: { type: 'string' },
    'key-id': { type: 'string' },
  },
});

const config = loadConfig();
const db = openDb(config.dbPath);
const applied = migrate(db);
const deps = createDeps(config, db);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Reads a secret without echoing it, or from stdin when input is piped. */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  process.stdout.write(prompt);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: true });
  const answer = await reader.question('');
  reader.close();
  process.stdout.write('\n');
  return answer;
}

switch (positionals[0]) {
  case 'migrate':
    console.log(applied.length > 0 ? `applied: ${applied.join(', ')}` : 'database is up to date');
    break;

  case 'issue-code': {
    const kind = values.kind as ObjectKind | undefined;
    if (!kind || !OBJECT_KINDS.includes(kind)) fail(`--kind must be one of ${OBJECT_KINDS.join(', ')}`);
    const avatar = parseUuid(values.avatar) ?? fail('--avatar must be the UUID of the avatar who owns the object');
    const issued = deps.objects.issueCode(kind, avatar, 'cli');
    console.log(`Enrollment code for a ${kind} owned by ${avatar}:`);
    console.log(`  ${issued.code}`);
    console.log(`Valid until ${new Date(issued.expiresAt * 1000).toISOString()}, one use.`);
    break;
  }

  case 'revoke': {
    const keyId = values['key-id'] ?? fail('--key-id is required');
    console.log(deps.objects.revoke(keyId, 'cli') ? `revoked ${keyId}` : `no object with key id ${keyId}`);
    break;
  }

  case 'set-admin-password': {
    const password = await readSecret('New admin password: ');
    try {
      deps.adminAuth.setPassword(password);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    console.log('Admin password set.');
    if (config.adminAvatars.size === 0) {
      console.log('Note: FFAP_ADMIN_AVATARS is empty, so nobody can reach the admin panel yet.');
    }
    break;
  }

  case 'integrity': {
    const problems = deps.ledger.integrityProblems();
    if (problems.length === 0) {
      console.log('ledger and balances agree');
    } else {
      for (const problem of problems) console.error(problem);
      process.exitCode = 1;
    }
    break;
  }

  default:
    fail('usage: cli <migrate | issue-code | revoke | set-admin-password | integrity> [options]');
}

db.close();
