import { copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Creates .env from .env.example if it is missing.
 *
 * Next.js loads .env — it has no idea .env.example exists. Relying on an
 * in-process fallback is not enough, because any code that reads
 * process.env before the fallback runs sees nothing: that is exactly how the
 * webhook receiver ended up answering 500 to every delivery on a fresh clone.
 *
 * Runs before both `dev` and `db:reset`, so there is no ordering to get wrong.
 */
const root = process.cwd();
const target = resolve(root, '.env');
const source = resolve(root, '.env.example');

if (existsSync(target)) {
  process.exit(0);
}

if (!existsSync(source)) {
  console.error('Neither .env nor .env.example is present. Cannot start.');
  process.exit(1);
}

copyFileSync(source, target);
console.log('Created .env from .env.example (development values).');
