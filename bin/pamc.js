#!/usr/bin/env node

/**
 * PAMC CLI Executable
 * Command-line runner for starting the server and managing database backup/restore operations
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { bootstrapServer } from '../dist/src/index.js';
import { DatabaseBackupManager } from '../dist/src/db/backup.js';
import { SQLiteDatabase } from '../dist/src/db/database.js';

const args = process.argv.slice(2);
const command = args[0] || 'start';

function printHelp() {
  console.log(`
PAMC (Personal AI Mission Control) — CLI Interface

Usage:
  pamc [command] [options]

Commands:
  start               Start PAMC Control Plane server (default)
                      Options: --port <num>, --host <addr>, --db <path>
  backup [target]     Create an atomic VACUUM INTO backup snapshot
  restore <file>      Restore database from an integrity-checked backup
                      Options: --db <targetDbPath>
  verify <file>       Verify SQLite integrity of a backup file
  status              Check PAMC system and database status
  help                Display this assistance message
  `);
}

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function main() {
  const dbPath = getArgValue('--db') || process.env.PAMC_DB_PATH || path.join(process.cwd(), 'data', 'pamc.db');

  switch (command) {
    case 'start': {
      const port = parseInt(getArgValue('--port') || process.env.PAMC_PORT || '3000', 10);
      const host = getArgValue('--host') || process.env.PAMC_HOST || '127.0.0.1';
      process.env.PAMC_PORT = String(port);
      process.env.PAMC_HOST = host;
      process.env.PAMC_DB_PATH = dbPath;

      const { server, db } = await bootstrapServer(dbPath, port);
      await server.start();

      console.log(`PAMC Mission Control running at http://${host}:${port}`);
      console.log(`Database: ${dbPath}`);

      const shutdown = async () => {
        console.log('\nShutting down PAMC...');
        await server.stop();
        db.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      break;
    }

    case 'backup': {
      const backupDir = path.join(process.cwd(), 'backups');
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const targetPath = args[1] && !args[1].startsWith('--')
        ? path.resolve(args[1])
        : path.join(backupDir, `pamc-backup-${timestamp}.sqlite`);

      console.log(`Performing atomic backup from ${dbPath} to ${targetPath}...`);
      if (!fs.existsSync(dbPath)) {
        console.error(`Error: Source database file ${dbPath} not found.`);
        process.exit(1);
      }

      const db = new SQLiteDatabase(dbPath);
      try {
        const meta = await DatabaseBackupManager.backup(db, targetPath, dbPath);
        console.log('✓ Backup completed successfully!');
        console.log(`  Path:      ${meta.backupPath}`);
        console.log(`  Size:      ${(meta.sizeBytes / 1024).toFixed(2)} KB`);
        console.log(`  SHA-256:   ${meta.sha256}`);
        console.log(`  Integrity: ${meta.integrityPassed ? 'PASS (PRAGMA integrity_check = ok)' : 'FAIL'}`);
      } finally {
        db.close();
      }
      break;
    }

    case 'restore': {
      const backupFile = args[1] && !args[1].startsWith('--') ? path.resolve(args[1]) : undefined;
      if (!backupFile) {
        console.error('Error: Please provide the path to the backup file to restore.');
        console.error('Usage: pamc restore <backup-file> [--db <targetDbPath>]');
        process.exit(1);
      }

      console.log(`Verifying and restoring ${backupFile} into ${dbPath}...`);
      const result = await DatabaseBackupManager.restore(backupFile, dbPath);
      console.log('✓ Restore completed successfully!');
      if (result.safetyRollbackPath) {
        console.log(`  Safety backup saved at: ${result.safetyRollbackPath}`);
      }
      console.log(`  Target active database: ${dbPath}`);
      break;
    }

    case 'verify': {
      const backupFile = args[1] && !args[1].startsWith('--') ? path.resolve(args[1]) : undefined;
      if (!backupFile) {
        console.error('Error: Please provide the path to the SQLite file to verify.');
        process.exit(1);
      }

      console.log(`Verifying SQLite integrity for ${backupFile}...`);
      const valid = DatabaseBackupManager.verifyIntegrity(backupFile);
      if (valid) {
        console.log('✓ Integrity verification PASSED (PRAGMA integrity_check = ok)');
      } else {
        console.error('✗ Integrity verification FAILED (File corrupt or not a valid SQLite database)');
        process.exit(1);
      }
      break;
    }

    case 'status': {
      console.log('PAMC System Status:');
      console.log(`  Database path: ${dbPath}`);
      console.log(`  Database exists: ${fs.existsSync(dbPath)}`);
      if (fs.existsSync(dbPath)) {
        const stats = fs.statSync(dbPath);
        console.log(`  Database size: ${(stats.size / 1024).toFixed(2)} KB`);
        const isValid = DatabaseBackupManager.verifyIntegrity(dbPath);
        console.log(`  Integrity check: ${isValid ? 'PASS' : 'FAIL'}`);
      }
      break;
    }

    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error('CLI Execution Error:', err);
  process.exit(1);
});
