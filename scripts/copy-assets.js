/**
 * Copies non-TypeScript assets (schema.sql, index.html) to the dist/ build output directory
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const dirsToEnsure = [
  path.resolve('dist', 'db'),
  path.resolve('dist', 'web'),
  path.resolve('dist', 'src', 'db'),
  path.resolve('dist', 'src', 'web')
];

for (const dir of dirsToEnsure) {
  fs.mkdirSync(dir, { recursive: true });
}

// Copy schema.sql
if (fs.existsSync('src/db/schema.sql')) {
  fs.copyFileSync('src/db/schema.sql', path.resolve('dist', 'db', 'schema.sql'));
  fs.copyFileSync('src/db/schema.sql', path.resolve('dist', 'src', 'db', 'schema.sql'));
  console.log('✓ Copied src/db/schema.sql -> dist/db & dist/src/db');
}

// Copy web assets
if (fs.existsSync('src/web/index.html')) {
  fs.copyFileSync('src/web/index.html', path.resolve('dist', 'web', 'index.html'));
  fs.copyFileSync('src/web/index.html', path.resolve('dist', 'src', 'web', 'index.html'));
  console.log('✓ Copied src/web/index.html -> dist/web & dist/src/web');
}
