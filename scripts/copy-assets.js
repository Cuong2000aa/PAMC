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

// Copy all web assets (index.html, *.js, *.css, etc.)
if (fs.existsSync('src/web')) {
  const entries = fs.readdirSync('src/web');
  for (const name of entries) {
    const srcFile = path.resolve('src/web', name);
    if (!fs.statSync(srcFile).isFile()) continue;
    fs.copyFileSync(srcFile, path.resolve('dist', 'web', name));
    fs.copyFileSync(srcFile, path.resolve('dist', 'src', 'web', name));
    console.log(`✓ Copied src/web/${name} -> dist/web & dist/src/web`);
  }
}
