# License and Legal Compliance Audit: Repository B – AgentBase

## 1. Audit Summary
- **Repository**: AgentBase (`https://github.com/AgentOrchestrator/AgentBase`)
- **Commit SHA**: `5c26fc2935d4db34b801267af5994a14170f4f3f`
- **Primary License**: MIT License (Core) / Open-Core Commercial Reservation (Enterprise)
- **SPDX-License-Identifier**: `MIT` (in `apps/desktop/package.json`)
- **Audit Classification**: Verified Implementation

## 2. License Inventory & Scope

### 2.1 Root License Analysis
The root [LICENSE](file:///Users/it/.gemini/antigravity/scratch/pamc-audit/audit-repos/repo-b-agentbase/LICENSE#L1-L67) file establishes an **Open Core Model**:
- **Core - MIT License**: Covers the main web application, daemon, CLI tools, shared packages, and "Everything outside the `ee/` directories".
- **Enterprise Edition - Commercial License**: Reserves code in `/ee/`, `/web/src/ee/`, `/agent-orchestrator-daemon/src/ee/`, and `/cli/src/ee/` under proprietary terms prohibiting commercial production use without a paid subscription.

### 2.2 Deep Directory Verification
An exhaustive filesystem scan of the cloned repository confirmed:
- **Total `ee/` directories found**: **0**.
- **Total commercial enterprise files found**: **0**.
- Every single source file in the repository resides outside `ee/` and is therefore legally licensed under the permissive terms of the MIT License.

### 2.3 Nested and Third-Party Assets
- `assets/macos-traffic-light-buttons-as-SVG-master/LICENSE`: CC0 1.0 Universal (Public Domain Dedication).
- Direct dependencies: Standard permissive open-source packages (`@xyflow/react`, `zustand`, `node-pty`, `sqlite3`, `keytar`, `ai`).

## 3. Evaluation Against PAMC Decisions

### Stage 1: Personal Local Deployment on macOS (Decision Q18)
- **Status**: **PASS (100% Compliant)**
- The MIT License explicitly permits private, commercial, and modified usage without restriction or source disclosure obligations.

### Stage 2: Team Usage, Multi-User Network Deployment, Private Source (Decision Q18)
- **Status**: **PASS (100% Compliant)**
- Unlike AGPLv3, the MIT License contains no network copyleft provisions (no Section 13 equivalent). PAMC may maintain a proprietary, private-source fork indefinitely and deploy it across team networks without disclosing source code.
- Requirement: Retain the original copyright notice in source files.

## 4. Specific Findings

| Finding ID | Severity | File Path | Line | Symbol / Detail | Impact on PAMC | Recommendation |
|---|---|---|---|---|---|---|
| B-LIC-001 | Low | `LICENSE` | L34-L67 | Enterprise Edition Commercial Reservation | No current impact as 0 `ee/` files exist in repo; legal clarity needed for long-term fork. | Purge commercial reservation clause from internal fork documentation. |
| B-LIC-002 | Informational | `assets/.../LICENSE` | L1-L70 | CC0 1.0 Universal | Public domain dedication for UI assets. | Safe for unrestricted commercial reuse. |

## 5. Compliance Determination
**PASS**. Repository B fully satisfies PAMC Decision Q18 (Private Source) for both personal local deployment and future team network deployment.
