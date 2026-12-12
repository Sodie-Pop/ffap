/**
 * Operator commands, run on the server:
 *
 *   npm run cli -- migrate
 *   npm run cli -- issue-code --kind terminal --avatar <uuid>
 *   npm run cli -- revoke --key-id <id>
 *   npm run cli -- set-admin-password        (prompts; or pipe the password on stdin)
 *   npm run cli -- integrity
 *   npm run cli -- import-balances --file users.csv [--dry-run]   (CSV with uuid and balance columns)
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
    file: { type: 'string' },
    'dry-run': { type: 'boolean' },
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

  case 'import-balances': {
    const file = values.file ?? fail('--file is required');
    const [header = '', ...lines] = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '');
    const columns = header.split(',').map((name) => name.trim().toLowerCase());
    const uuidAt = columns.indexOf('uuid');
    const balanceAt = columns.indexOf('balance');
    if (uuidAt === -1 || balanceAt === -1) fail('The CSV needs a header row with uuid and balance columns');
    const rows = lines.map((line) => {
      const cells = line.split(',');
      return { avatarKey: (cells[uuidAt] ?? '').trim(), balance: Number((cells[balanceAt] ?? '').trim()) };
    });
    const valid = rows.filter((row) => parseUuid(row.avatarKey) && Number.isSafeInteger(row.balance) && row.balance > 0);
    if (values['dry-run']) {
      const total = valid.reduce((sum, row) => sum + row.balance, 0);
      console.log(`${rows.length} row(s) read, ${valid.length} would be imported, ${total} F$ in total. Nothing was changed.`);
      break;
    }
    const result = deps.extras.importBalances(rows);
    console.log(
      `imported ${result.imported} account(s), ${result.total} F$ in total; skipped ${result.skipped} (blank, zero or already imported)`,
    );
    const problems = deps.ledger.integrityProblems();
    console.log(problems.length === 0 ? 'ledger and balances agree' : problems.join('\n'));
    break;
  }

  default:
    fail('usage: cli <migrate | issue-code | revoke | set-admin-password | integrity | import-balances> [options]');
}

db.close();
