/**
 * Copies non-TypeScript assets (schema.sql, web UI) to the dist/ build output directory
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

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyWebTree(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);
    const st = fs.statSync(srcPath);
    if (st.isDirectory()) {
      copyWebTree(srcPath, destPath);
    } else if (st.isFile()) {
      copyFile(srcPath, destPath);
      console.log(`✓ Copied ${path.relative(process.cwd(), srcPath)} -> ${path.relative(process.cwd(), destPath)}`);
    }
  }
}

// Copy schema.sql
if (fs.existsSync('src/db/schema.sql')) {
  copyFile('src/db/schema.sql', path.resolve('dist', 'db', 'schema.sql'));
  copyFile('src/db/schema.sql', path.resolve('dist', 'src', 'db', 'schema.sql'));
  console.log('✓ Copied src/db/schema.sql -> dist/db & dist/src/db');
}

// Copy all web assets recursively (html, js, icons/, …)
if (fs.existsSync('src/web')) {
  copyWebTree(path.resolve('src/web'), path.resolve('dist', 'web'));
  copyWebTree(path.resolve('src/web'), path.resolve('dist', 'src', 'web'));
}
