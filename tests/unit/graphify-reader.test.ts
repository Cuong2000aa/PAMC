/**
 * Unit tests for Graphify Reader (bounded summary + mission keyword slice)
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  formatGraphifyDigest,
  formatGraphifyMissionSlice,
  loadGraphifySummary
} from '../../src/memory/graphify-reader.js';

describe('Unit Test: Graphify Reader', () => {
  it('returns null/empty when graphify-out/GRAPH_REPORT.md is absent', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-no-graph-'));
    assert.equal(loadGraphifySummary(tmp), null);
    assert.equal(formatGraphifyDigest(tmp), null);
    assert.equal(formatGraphifyMissionSlice(tmp, 'address'), '');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('extracts bounded digest and mission-matched hubs/communities from GRAPH_REPORT.md', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-graph-'));
    const outDir = path.join(tmp, 'graphify-out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, 'GRAPH_REPORT.md'),
      [
        '# Graph Report - Delivery  (2026-08-25)',
        '',
        '## Corpus Check',
        '- 1728 files',
        '',
        '## Summary',
        '- 13823 nodes · 25985 edges',
        '',
        '## Community Hubs (Navigation)',
        '- CreateShipmentPage.tsx',
        '- ACFC.Logistics.Common.Models.Address',
        '- AuthController',
        '',
        '## God Nodes (most connected - your core abstractions)',
        '1. IntegrationService',
        '',
        '## Communities (2 total)',
        '### Address & Location Mapping',
        'Connects AddressDto, WardService, and CheckoutPage',
        '',
        '### Auth & Session',
        'Handles JWT login and RBAC'
      ].join('\n'),
      'utf8'
    );

    const digest = formatGraphifyDigest(tmp);
    assert.ok(digest);
    assert.match(digest, /built 2026-08-25/);
    assert.match(digest, /IntegrationService/);
    assert.match(digest, /CreateShipmentPage\.tsx/);

    const slice = formatGraphifyMissionSlice(tmp, 'Fix address ward mapping on checkout');
    assert.match(slice, /ACFC\.Logistics\.Common\.Models\.Address/);
    assert.match(slice, /Address & Location Mapping/);
    assert.ok(!slice.includes('Handles JWT login'));

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
