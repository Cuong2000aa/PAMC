/**
 * PAMC Database Backup and Restore Utility
 * Implements atomic VACUUM INTO snapshots and integrity-verified restoration
 * Fulfills PAMC Official Decision Q13 & Section 10 of Architecture Specification
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { IDatabase } from './database.js';

export interface BackupMetadata {
  backupPath: string;
  sourceDbPath?: string;
  timestamp: number;
  sizeBytes: number;
  sha256: string;
  integrityPassed: boolean;
}

export class DatabaseBackupManager {
  /**
   * Executes an atomic online backup using SQLite's VACUUM INTO statement.
   * This is safe to run while other read/write operations are active in WAL mode.
   */
  public static async backup(
    db: IDatabase,
    targetBackupPath: string,
    sourceDbPath?: string
  ): Promise<BackupMetadata> {
    const backupDir = path.dirname(targetBackupPath);
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    // If destination file already exists, remove it first as VACUUM INTO fails if file exists
    if (fs.existsSync(targetBackupPath)) {
      fs.unlinkSync(targetBackupPath);
    }

    // Execute atomic VACUUM INTO
    // Parameterized binding is not supported by VACUUM INTO in standard SQLite syntax,
    // so sanitize and escape the path string safely.
    const sanitizedPath = targetBackupPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${sanitizedPath}';`);

    if (!fs.existsSync(targetBackupPath)) {
      throw new Error(`Backup failed: destination file ${targetBackupPath} was not created`);
    }

    // Calculate file stats and SHA-256 hash
    const stats = fs.statSync(targetBackupPath);
    const fileBuffer = fs.readFileSync(targetBackupPath);
    const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    // Verify integrity of the newly created backup
    const integrityPassed = this.verifyIntegrity(targetBackupPath);
    if (!integrityPassed) {
      throw new Error(`Backup integrity check failed for ${targetBackupPath}`);
    }

    // Write companion metadata file
    const metaPath = `${targetBackupPath}.meta.json`;
    const metadata: BackupMetadata = {
      backupPath: targetBackupPath,
      sourceDbPath,
      timestamp: Date.now(),
      sizeBytes: stats.size,
      sha256,
      integrityPassed
    };
    fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf-8');

    return metadata;
  }

  /**
   * Verifies SQLite file integrity using PRAGMA integrity_check.
   */
  public static verifyIntegrity(backupFilePath: string): boolean {
    if (!fs.existsSync(backupFilePath)) {
      return false;
    }

    try {
      const tempDb = new DatabaseSync(backupFilePath);
      const stmt = tempDb.prepare('PRAGMA integrity_check;');
      const result = stmt.get() as { integrity_check?: string } | undefined;
      tempDb.close();

      return result?.integrity_check === 'ok';
    } catch {
      return false;
    }
  }

  /**
   * Restores a database file from an atomic backup.
   * Enforces integrity verification before replacing the live target database.
   * Automatically creates a rollback snapshot of the target database if it exists.
   */
  public static async restore(
    backupFilePath: string,
    targetDbPath: string
  ): Promise<{ restored: boolean; safetyRollbackPath?: string }> {
    if (!fs.existsSync(backupFilePath)) {
      throw new Error(`Restore failed: backup file ${backupFilePath} does not exist`);
    }

    // 1. Verify integrity of the backup before touching the live database
    const isValid = this.verifyIntegrity(backupFilePath);
    if (!isValid) {
      throw new Error(`Restore rejected: backup file ${backupFilePath} failed PRAGMA integrity_check`);
    }

    const targetDir = path.dirname(targetDbPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    let safetyRollbackPath: string | undefined;

    // 2. If target DB exists, create safety snapshot
    if (fs.existsSync(targetDbPath)) {
      safetyRollbackPath = `${targetDbPath}.pre-restore.${Date.now()}.bak`;
      fs.copyFileSync(targetDbPath, safetyRollbackPath);

      // Clean up existing WAL and SHM files to prevent WAL inconsistency
      const walFile = `${targetDbPath}-wal`;
      const shmFile = `${targetDbPath}-shm`;
      if (fs.existsSync(walFile)) fs.unlinkSync(walFile);
      if (fs.existsSync(shmFile)) fs.unlinkSync(shmFile);
    }

    // 3. Copy backup file to target DB
    fs.copyFileSync(backupFilePath, targetDbPath);

    // 4. Verify restored database integrity
    const restoredValid = this.verifyIntegrity(targetDbPath);
    if (!restoredValid) {
      // Revert if corrupt
      if (safetyRollbackPath && fs.existsSync(safetyRollbackPath)) {
        fs.copyFileSync(safetyRollbackPath, targetDbPath);
      }
      throw new Error(`Restore failed: target database at ${targetDbPath} corrupted after restore. Reverted.`);
    }

    return { restored: true, safetyRollbackPath };
  }
}
