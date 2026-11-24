# License and Legal Compliance Audit: Repository A – Kandev

## 1. Audit Summary
- **Repository**: Kandev (`https://github.com/kdlbs/kandev`)
- **Commit SHA**: `4b7c8fb6c509794e3bf3afe1e3659456e5efe6b5`
- **Primary License**: GNU Affero General Public License v3.0 (`AGPL-3.0-only`)
- **SPDX-License-Identifier**: `AGPL-3.0-only` (declared in `apps/cli/package.json` and `apps/desktop/src-tauri/Cargo.toml`)
- **Audit Classification**: Verified Implementation / Critical Legal Assessment

## 2. License Inventory & Scope
### 2.1 Root License
The root [LICENSE](file:///Users/it/.gemini/antigravity/scratch/pamc-audit/audit-repos/repo-a-kandev/LICENSE#L1-L661) file contains the full, unmodified text of the GNU Affero General Public License Version 3 (2007 Free Software Foundation, Inc.).

### 2.2 Component & Manifest Declarations
- `apps/cli/package.json`: `"license": "AGPL-3.0-only"`
- `apps/packages/plugin-sdk/package.json`: `"license": "AGPL-3.0-only"`
- `pluginsdk/LICENSE`: Full AGPLv3 license text
- `apps/desktop/src-tauri/Cargo.toml`: `license = "AGPL-3.0-only"`
- Individual Go source files: Do not contain individual license headers (0 out of 12,036 Go files have headers), meaning all source files are covered by the umbrella root AGPLv3 license.

### 2.3 Nested and Third-Party Assets
- `.agents/skills/diagram-design/LICENSE`: MIT License (Copyright 2025 Cathryn Lavery).
- Frontend dependencies tracked in `apps/web/generated/licenses.json`:
  - 674 total third-party packages.
  - Distribution: MIT (539), Apache-2.0 (52), ISC (36), BSD-3-Clause (29), BSD-2-Clause (6), MPL-2.0 (3), AGPL-3.0-only (1), Unlicense (1), 0BSD (1), Unknown (2).
  - All direct dependencies are compatible with AGPLv3, but transitive MPL-2.0 packages require file-level source preservation if modified.

## 3. Evaluation Against PAMC Decisions

### Stage 1: Personal Local Deployment on macOS (Private Environment)
- **Status**: **PASS (Legally Compliant)**
- **Analysis**: Running Kandev locally on a personal macOS machine without network access or distribution does not trigger AGPLv3 copyleft. Copyright law permits private modifications for personal use.

### Stage 2: Team Usage, Multi-User Network Deployment, Private Source (Decision Q18)
- **Status**: **FAIL / CRITICAL CONFLICT (LEGAL REVIEW REQUIRED)**
- **Analysis**:
  - Section 13 of the AGPLv3 states:
    > "Notwithstanding any other provision of this License, if you modify the Program, your modified version must prominently offer all users interacting with it remotely through a computer network (if your version supports such interaction) an opportunity to receive the Corresponding Source of your modified version by providing access to the Corresponding Source from a network server at no charge..."
  - PAMC Decision Q18 requires **Private Source**.
  - PAMC Future stage requires **Team usage, multi-user access, project-level permissions, and potential network access**.
  - If PAMC is hosted on a team server, corporate intranet, or cloud network accessed by contractors, remote employees, or clients, AGPLv3 Section 13 mandates providing the entire corresponding source code (including all proprietary PAMC modifications) to every network user.
  - While some legal teams argue that internal use within a strictly defined corporate boundary does not constitute network interaction by "the public", any access by contractors, subsidiary entities, or future commercial users will directly violate AGPLv3 unless source is disclosed.

## 4. Specific Findings

| Finding ID | Severity | File Path | Line | Symbol / Detail | Impact on PAMC | Recommendation |
|---|---|---|---|---|---|---|
| A-LIC-001 | Critical | `LICENSE` | L1-L661 | AGPL-3.0-only Root License | Incompatible with PAMC Decision Q18 (Private Source) during Stage 2 network team deployment. | LEGAL REVIEW REQUIRED. Do not fork unless license exception or open-source decision is approved. |
| A-LIC-002 | Low | `apps/web/generated/licenses.json` | L1-L674 | 3 MPL-2.0 dependencies | File-level copyleft on modified frontend dependencies. | Retain unmodified upstream build dependencies. |
| A-LIC-003 | Medium | `apps/packages/plugin-sdk/package.json` | L5 | `"license": "AGPL-3.0-only"` | Custom plugins built against SDK may inherit AGPL obligations if dynamically linked or co-distributed. | Isolate plugin interfaces via JSON-RPC / IPC. |

## 5. Compliance Determination
**LEGAL REVIEW REQUIRED**. Unless PAMC leadership amends Decision Q18 to permit AGPLv3 source disclosure or legal counsel provides a binding opinion confirming that internal team usage will strictly avoid Section 13 triggers, Repository A cannot be approved for a private-source product.
