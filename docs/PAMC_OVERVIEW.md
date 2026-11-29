# PAMC — Personal AI Mission Control: Tài liệu Tổng quan Dự án

> **PAMC (Personal AI Mission Control)** là hệ thống Control Plane điều phối đa AI Agent chạy trực tiếp trên máy cục bộ (Local Workspace Control), kết nối các IDE/CLI agent thực tế (**Antigravity**, **Cursor**, **Claude Code**) để lập kế hoạch, viết code, kiểm thử, review và tạo PR/MR có kiểm soát chất lượng.

---

## 1. Đầu mục dự án & Cấu trúc hệ thống

PAMC được tổ chức thành các phân hệ chính trong `src/`:

| Phân hệ | Đường dẫn chính | Nhiệm vụ |
| :--- | :--- | :--- |
| **API Gateway & Web UI** | [server.ts](file:///Users/it/Documents/PAMC/src/api/server.ts), [index.html](file:///Users/it/Documents/PAMC/src/web/index.html), [pipeline.js](file:///Users/it/Documents/PAMC/src/web/pipeline.js) | HTTP REST API, WebSocket real-time stream, Tactile Paper UI dạng module (`index.html` + `pipeline.js`, zero-bundler). |
| **Database & Persistence** | [database.ts](file:///Users/it/Documents/PAMC/src/db/database.ts), [schema.sql](file:///Users/it/Documents/PAMC/src/db/schema.sql), [repositories.ts](file:///Users/it/Documents/PAMC/src/db/repositories.ts) | SQLite (WAL mode, migration `v1`–`v9`), lưu Projects, Missions, Tasks, Agents, Workspace Locks, Quality Checks, Chat, Telemetry, `agent_quota_cooldowns`. |
| **Planning & Brain** | [planner.ts](file:///Users/it/Documents/PAMC/src/planning/planner.ts), [anti-brain.ts](file:///Users/it/Documents/PAMC/src/brain/anti-brain.ts), [mission-brief.ts](file:///Users/it/Documents/PAMC/src/missions/mission-brief.ts) | Phân tích repo stack, sinh Smart Plan chi tiết (target files, guardrails, lệnh verify), phân rã DAG (`Plan → Code → QA → Review → Push + MR → Complete`). |
| **IT Department Skills** | [role-packs.ts](file:///Users/it/Documents/PAMC/src/roles/role-packs.ts), [data/role-packs/](file:///Users/it/Documents/PAMC/data/role-packs) | Bộ 7 Role-Pack Skills (`ba`, `dev`, `qc`, `techlead`, `db`, `security`, `brain`) không gán cứng agent, tự động nạp theo phase và từ khóa bảo mật/DB. |
| **Control Plane & Dispatch** | [dispatcher.ts](file:///Users/it/Documents/PAMC/src/controlplane/dispatcher.ts), [role-matrix.ts](file:///Users/it/Documents/PAMC/src/controlplane/role-matrix.ts), [agent-registry.ts](file:///Users/it/Documents/PAMC/src/controlplane/agent-registry.ts) | Điều phối Push/Pull kèm lease nguyên tử (hỗ trợ `bypassRoleCheck` khi PAGBR định tuyến), theo dõi heartbeat. |
| **Adaptive Routing (PAGBR)** | [router.ts](file:///Users/it/Documents/PAMC/src/routing/router.ts), [hierarchical-scorer.ts](file:///Users/it/Documents/PAMC/src/routing/hierarchical-scorer.ts), [team-selector.ts](file:///Users/it/Documents/PAMC/src/routing/team-selector.ts), [telemetry-repo.ts](file:///Users/it/Documents/PAMC/src/routing/telemetry-repo.ts) | Bộ định tuyến thích nghi V2 (`pagbr-policy-v2`, mode `ACTIVE` mặc định): Hard Gates, Hierarchical UCB1, `non-self-review`, persistent quota cooldown, cost tie-breaker. |
| **Execution & Adapters** | [mission-runner.ts](file:///Users/it/Documents/PAMC/src/missions/mission-runner.ts), [antigravity.adapter.ts](file:///Users/it/Documents/PAMC/src/adapters/antigravity.adapter.ts), [quota-guard.ts](file:///Users/it/Documents/PAMC/src/adapters/quota-guard.ts) | Chạy DAG tự động, giữ conversation thread liên tục trên IDE, phát hiện hết quota/rate-limit, theo dõi execution pulse. |
| **Quality, Review & Git Safety** | [verification-engine.ts](file:///Users/it/Documents/PAMC/src/quality/verification-engine.ts), [review-engine.ts](file:///Users/it/Documents/PAMC/src/review/review-engine.ts), [git-manager.ts](file:///Users/it/Documents/PAMC/src/git/git-manager.ts) | Chạy gate deterministic (`lint`, `typecheck`, `test`), đánh giá rủi ro/scope (`APPROVED`/`WAITING_FOR_HUMAN`/`REJECTED`), chặn push nhánh bảo vệ & lộ secret. |
| **Security & Auth** | [auth.ts](file:///Users/it/Documents/PAMC/src/security/auth.ts), [db-policy.ts](file:///Users/it/Documents/PAMC/src/security/db-policy.ts), [secret-manager.ts](file:///Users/it/Documents/PAMC/src/security/secret-manager.ts) | Hash mật khẩu `scrypt`, session token, RBAC phân quyền (`system:read`, `system:admin`, `mission:run`, ...), khóa brute-force. |

---

## 2. Mục đích sinh ra PAMC

1. **Điều phối nhiều AI Agent trên cùng một codebase cục bộ:** Thay vì copy-paste thủ công qua lại giữa Antigravity (lập kế hoạch/kiến trúc/review) và Cursor (code/DB/test), PAMC đóng vai trò "phòng điều hành" chung, chia sẻ ngữ cảnh qua Project Memory & Mission Packet (`docs/missions/<slug>/`).
2. **Biến việc AI sửa code thành quy trình có kiểm soát:** Ép buộc đi qua DAG rõ ràng (`Plan → Code → Verify → Delivery`), kiểm tra `STRICT_ALLOWLIST` phạm vi file được sửa, giữ mutual exclusion file lock tránh 2 agent đè code nhau.
3. **Không tin mù quáng vào lời LLM ("UNKNOWN ≠ PASS"):** Mọi thay đổi đều phải qua `VerificationEngine` (chạy lệnh thật) và `ReviewEngine` (tính `riskScore`, phát hiện đường dẫn nhạy cảm như `auth/`, `db/schema`, `.env` để dừng lại xin human sign-off `WAITING_FOR_HUMAN`).
4. **Giữ mạch ngữ cảnh dài hạn & tối ưu hạn mức:** Tái sử dụng đúng conversation thread theo workspace/sub-project, cảnh báo khi hết quota (`QuotaGuard`), và tiến tới tự học năng lực từng agent theo dữ liệu thực tế (PAGBR).

---

## 3. Điểm mạnh & Điểm yếu hiện tại

### Điểm mạnh
- **Nhẹ, không phụ thuộc nặng (Zero-bloat runtime):** Core server chạy bằng Node.js + TypeScript thuần; chỉ có duy nhất 1 runtime dependency ngoài là `ws` (`^8.18.0`), SQLite dùng sẵn `node:sqlite` tích hợp của Node 22.
- **Tương tác IDE/CLI thật trên máy local:** Không chỉ gọi API LLM rời rạc mà điều khiển trực tiếp Antigravity (`agentapi` + on-disk conversation DB/transcript), Cursor CLI/MCP, và Git cục bộ.
- **Cơ chế an toàn & kiểm toán chặt:**
  - Atomic task lease (`claimTaskAtomic`) + `WorkspaceLockRepository` chống sửa trùng file.
  - `prePushSafetyCheck` chặn push thẳng lên `main`/`master`/`production`/`release`, quét conflict markers và API keys/private keys cả trong diff lẫn file untracked.
  - Chính sách `UNKNOWN` không bao giờ được tính là `PASS`; task rủi ro cao tự động dừng ở `WAITING_FOR_HUMAN`.
- **Adaptive Routing (PAGBR V2 — `ACTIVE` mặc định):** Tách bạch Hard Gate vs Soft Prior, lưu `agent_quota_cooldowns` bền vững qua restart, tự failover sang agent khác khi hết quota hoặc crash/timeout, ưu tiên `non-self-review` (người code ≠ người QA/Review), và dự kiến phân công trước khi chạy (`projectedAssignments`).
- **Scoped Git Delivery & Auto-Sync:** `POST /api/missions/:id/deliver` chỉ stage đúng các file thuộc phạm vi mission (`createScopedCommit`, từ chối push full working tree khi lẫn task khác); `Sync` / `GET /api/missions/:id` tự bắt commit đã push từ mọi nguồn ngoài (`detectAndRecordExternalPush`).
- **Độ phủ kiểm thử tốt:** `npm test` hiện đạt **130/130 tests PASS** qua 29 suites (unit, database, security/RBAC, git workflow, execution, e2e API, e2e workflow).

### Điểm yếu & Giới hạn
- **Chạy đơn máy (Single-host local control plane):** SQLite cục bộ và adapter gắn với binary/app trên máy macOS/local; chưa thiết kế để scale phân tán nhiều server worker từ xa.
- **Phụ thuộc cấu trúc nội bộ của từng IDE host:** Ví dụ adapter Antigravity đọc `conversations/<id>.db` và `brain/<id>/transcript.jsonl` — nếu IDE thay đổi schema nội bộ thì adapter phải cập nhật theo.
- **Chạy đa nền tảng (macOS / Linux / Windows):** Tự động nhận diện đường dẫn IDE/CLI theo hệ điều hành (`darwin`, `linux`, `win32`), hỗ trợ `npm start` chuẩn trên mọi máy; riêng `git worktree` cô lập tự dùng `junction` cho `.dart_tool` trên Windows.
- **Tách nhánh song song cô lập bằng `git worktree`:** Khi `TechnicalPlanner` tách được các nhánh file rời nhau (`Phase 2a/2b/2c`) và `PagbrRouter.evaluateTeam` chọn `PARALLEL_INDEPENDENT`, mỗi agent chạy trên một worktree riêng (`.worktrees/pamc-<id>`) rồi chỉ đồng bộ đúng `filesAffected` về repo chính.
- **Chưa đồng bộ hai chiều Native IDE Skills:** Bộ skill `data/role-packs/*/SKILL.md` được nhúng vào prompt lúc chạy qua PAMC; chưa tự động đồng bộ ra `.cursor/rules` / `.agent/skills` trên từng workspace ngoài.
- **Giới hạn Single-host Local:** Thiết kế cho 1 máy trạm điều phối IDE cục bộ (SQLite local), chưa thiết kế làm cluster worker phân tán trên cloud.

---

## 4. Công nghệ đang sử dụng

| Lớp | Công nghệ / Thư viện | Chi tiết |
| :--- | :--- | :--- |
| **Ngôn ngữ & Runtime** | **TypeScript `5.7.3`**, **Node.js `v22+`** (ESM `"type": "module"`) | Build qua `tsc && node scripts/copy-assets.js`, test bằng `node --test` tích hợp sẵn. |
| **Cơ sở dữ liệu** | **SQLite (`node:sqlite` `DatabaseSync`)** | Bật `PRAGMA journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`; có cơ chế backup/restore & migration `v1..v9`. |
| **Giao tiếp & Real-time** | **Node `node:http` + `ws` (`^8.18.0`) + `EventBus`** | REST API + WebSocket stream live agent logs/events (`ws://127.0.0.1:3000/ws`). |
| **Tích hợp Agent** | **ACP / JSON-RPC, MCP Server/Client, CLI `child_process`** | Kết nối Antigravity (`agentapi`), Cursor CLI/MCP, Claude Code CLI (tùy môi trường host). |
| **Bảo mật** | **`node:crypto` (`scrypt`, `timingSafeEqual`, `sha256`), RBAC** | Session token, khóa brute-force, kiểm tra quyền theo route. |
| **Frontend UI** | **HTML5, Vanilla JS, Tailwind CSS (CDN), CSS Animations** | Phong cách Tactile Paper UI, dark mode, Execution Pipeline ngang có progress bar & luồng sáng chạy dọc, Smart Plan Card, sidebar thu gọn, Inspector liền mạch. |

---

## 5. Thuật toán đang sử dụng

1. **Lập kế hoạch & Phân rã DAG (`TechnicalPlanner` — [planner.ts](file:///Users/it/Documents/PAMC/src/planning/planner.ts)):**
   - **Rule-based Stack Profiling:** Quét cấu trúc thư mục và manifest (`package.json`, `pubspec.yaml`, `.csproj`, `go.mod`, ...) để suy ra `TechnicalSpecialization` và `FunctionalRole`.
   - **Deterministic DAG Decomposition:** Chia `STANDARD` thành DAG 4–5 nút (`Phase 1 Architecture` → optional `Phase 1b Database` → `Phase 2 Implementation` → `Phase 3 Verification` → `Phase 4 Delivery`); `SIMPLE` (`[Solo Anti]`) cũng tạo DAG 4 bước nối tiếp chạy trên cùng provider.
2. **Điều phối & Khóa tài nguyên (`TaskDispatcher` & `WorkspaceLockRepository`):**
   - **Hybrid Push/Pull với Atomic Lease:** `claimTaskAtomic` kèm TTL (`lease_expires_at`), `Pull` sắp xếp theo `CRITICAL > HIGH > MEDIUM > LOW` và FIFO (`createdAt`).
   - **Mutual Exclusion File Lock:** Khóa file ở mức SQLite transaction, chỉ thu hồi lock nếu hết hạn hoặc holder `OFFLINE`/`ERROR`/đã chuyển task.
3. **Định tuyến thông minh PAGBR V2 ([hierarchical-scorer.ts](file:///Users/it/Documents/PAMC/src/routing/hierarchical-scorer.ts), [team-selector.ts](file:///Users/it/Documents/PAMC/src/routing/team-selector.ts)):**
   - **Hard Gate Filtering (6 cổng cứng):** Chỉ lọc theo health, quota cooldown, verified capability, permission policy, workspace access/lease, và capacity — **không chặn cứng theo role**.
   - **Hierarchical Empirical Bayes Shrinkage (3 tầng):** Co cụm điểm Beta $(\alpha, \beta)$ từ `L1_PROVIDER_GLOBAL` → `L2_STACK_TASK` → `L3_EXACT` kết hợp **Soft Role Prior** ($\alpha_0, \beta_0$) để xử lý thưa dữ liệu và cold-start cho agent mới.
   - **Contextual UCB1 & Chính sách `pagbr-policy-v2`:** Tính utility $U = 0.78\hat{Q} + 0.08\text{Prior} + \text{UCB1} - 0.18\text{Latency} - 0.05\text{Cost} - 0.22\text{Busy}$ (trọng số ưu tiên: **1. Nhanh & Chính xác → 2. Phân bổ linh hoạt → 3. Tiết kiệm token/chi phí**; với `HIGH`/`CRITICAL` risk thì `Cost` giảm còn `0.01`).
   - **Reward Classifier 4 trục ([reward-classifier.ts](file:///Users/it/Documents/PAMC/src/routing/reward-classifier.ts)):** Tách `Quality`, `Risk`, `PolicyCompliance`, `InfraFailure`; cập nhật EWMA ($\lambda = 0.96$) **idempotent** bằng `idempotency_key` và loại trừ `UNKNOWN`, `BLOCKED`, `CANCELLED`, `WAITING_FOR_HUMAN`, lỗi hạ tầng (`QUOTA_EXHAUSTED`, `TIMEOUT_ZOMBIE`, `ADAPTER_CRASH`).
   - **Multi-Agent Team Selection & Cross-Review:** Hỗ trợ `PARALLEL_INDEPENDENT`, ép `non-self-review` (người code Phase 2 khác người QA/Review Phase 3/4 khi có ≥ 2 agent khả dụng), và `HIGH_RISK_CONSENSUS`.
4. **Đánh giá rủi ro & Chống trùng lặp (`ReviewEngine`, `GitManager`, `QuotaGuard`):**
   - **Path-based Risk Escalation:** Tự động nâng `riskLevel` khi diff chạm vào pattern nhạy cảm (`auth`, `security`, `db/schema`, `secret`, `.env`).
   - **Normalized Diff Hashing (`SHA-256`):** Băm nội dung diff sau khi bỏ metadata `index`/`diff --git` để kiểm chứng tính toàn vẹn giữa bước verify và delivery.
   - **Regex Pattern Matching (`QuotaGuard`):** Phát hiện lỗi hạn mức (`429`, `quota`, `rate limit`, `resource exhausted`, ...) để tự động cooldown bền vững + failover sang agent khác.

---

## 6. Hệ thống Role-Pack Skills (Phòng ban IT thu nhỏ)

Các skill nằm tại [data/role-packs/](file:///Users/it/Documents/PAMC/data/role-packs) (nạp qua [role-packs.ts](file:///Users/it/Documents/PAMC/src/roles/role-packs.ts), không gán cứng tên agent):

| Skill Pack | Đường dẫn | Vai trò & Quy tắc cốt lõi |
| :--- | :--- | :--- |
| **`ba`** | [ba/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/ba/SKILL.md) | Phân tích yêu cầu, chốt `In-Scope` / `Out-of-Scope`, contracts và Acceptance Criteria; không bịa API/schema. |
| **`dev`** | [dev/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/dev/SKILL.md) | Triển khai code đúng `Strict Scope` (tránh sửa nhầm `pubspec.yaml` / file task khác), tái sử dụng helper, tự check compile. |
| **`qc`** | [qc/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/qc/SKILL.md) | Kiểm định độc lập bằng lệnh thật (`lint`, `test`), kiểm tra edge-case & sạch diff (`UNKNOWN` ≠ `PASS`). |
| **`techlead`** | [techlead/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/techlead/SKILL.md) | Review theo diff & HARD rules, bảo vệ scoped Git delivery (cấm `git add -A` khi chung working tree). |
| **`db`** | [db/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/db/SKILL.md) | Kiểm tra schema/index/FK thực tế trước khi viết query/migration, cấm `DROP`/`TRUNCATE` không duyệt. |
| **`security`** | [security/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/security/SKILL.md) | Tự động nạp cho task chạm `auth`/`otp`/`token`/`rbac`/`payment`; kiểm tra rò rỉ secret, bypass quyền, test-only gates. |
| **`brain`** | [brain/SKILL.md](file:///Users/it/Documents/PAMC/data/role-packs/brain/SKILL.md) | Điều phối tổng thể qua PAMC + PAGBR, đảm bảo minh bạch trạng thái và bằng chứng hoàn thành. |
