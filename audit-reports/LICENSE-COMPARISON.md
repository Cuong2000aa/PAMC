# Master License and Open-Source Compliance Comparison

## 1. Comparative License Matrix

| Compliance Dimension | Repository A: Kandev | Repository B: AgentBase | Repository C: Mission Control |
|---|---|---|---|
| **Root License** | GNU AGPLv3 (`AGPL-3.0-only`) | MIT License | MIT License |
| **License Model** | Strong Copyleft (Network Affero) | Permissive (with open-core commercial notice) | Permissive Open Source |
| **SPDX Identifier** | `AGPL-3.0-only` | `MIT` | `MIT` |
| **Patents & Trademarks** | Standard AGPL patent retaliation clause | Standard MIT disclaimer | Standard MIT disclaimer |
| **Third-Party Dependencies** | 674 packages (539 MIT, 52 Apache, 3 MPL) | Standard MIT/Apache/BSD | Standard MIT/Apache/BSD |
| **Stage 1: Personal Local (macOS)** | **PASS** | **PASS** | **PASS** |
| **Stage 2: Team Network Deployment** | **FAIL / LEGAL REVIEW REQUIRED** | **PASS** | **PASS** |
| **Proprietary / Private Source (Q18)**| **CRITICAL CONFLICT** | **COMPLIANT** | **COMPLIANT** |
| **Source Disclosure Risk** | High (Network interaction triggers Section 13) | None | None |

## 2. In-Depth Legal & Risk Analysis

### 2.1 The AGPLv3 Network Trigger (Repository A)
The Free Software Foundation designed the Affero General Public License specifically to prevent proprietary SaaS and cloud operators from taking open-source software, modifying it, and running it as an internal or network service without releasing modifications back to the community.

**Section 13 of AGPLv3 mandates:**
> "If you modify the Program, your modified version must prominently offer all users interacting with it remotely through a computer network... an opportunity to receive the Corresponding Source of your modified version..."

#### The Legal Tension for PAMC:
- **PAMC Decision Q18** is unequivocal: **Private source**.
- **PAMC Stage 2** requires: **Team usage, multi-user access, and network deployment**.
- If PAMC is deployed to team members over a company network or cloud VPN, network users are interacting with the software remotely. If any user is a non-employee contractor, subsidiary partner, or external collaborator, AGPL Section 13 applies without question.
- Even for internal employees, corporate legal departments frequently bar AGPL-licensed code due to the risk of unintentional license contamination.
- **Conclusion**: Repository A cannot be forked as a private-source codebase unless leadership explicitly agrees to comply with AGPLv3 by releasing PAMC's source code, or legal counsel formally signs off on an internal-only boundary.

### 2.2 The Open-Core Commercial Reservation (Repository B)
Repository B's root `LICENSE` file outlines an open-core licensing model, declaring that code located in `/ee/` requires a commercial subscription.
- **Physical Verification**: Our code inspection confirmed that **zero** `ee/` directories exist in the public repository. All shipped source code is governed by the MIT License.
- **Risk Assessment**: Low. As long as PAMC does not incorporate upstream proprietary enterprise bundles in the future, the cloned code is 100% permissively licensed.

### 2.3 The Permissive MIT Model (Repository C)
Repository C is licensed purely under the standard MIT License by Builderz Labs.
- **Risk Assessment**: Zero. PAMC can freely modify, fork, re-architect, keep private, and deploy Repository C across local and team networks with no source disclosure obligations.
