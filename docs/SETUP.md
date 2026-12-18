# PAMC — Setup Guide (máy mới / clone mới)

Hướng dẫn để clone PAMC trên máy khác và chạy được Control Plane + IDE MCP trong vài bước.  
Windows chi tiết: [`SETUP_WINDOWS.md`](./SETUP_WINDOWS.md).

---

## Checklist nhanh (macOS / Linux)

```bash
# Prerequisites
node -v    # >= 22.0.0 (khuyến nghị 22.12+)
git --version

git clone https://github.com/Cuong2000aa/PAMC.git
cd PAMC

cp .env.example .env          # không commit .env
npm install
npm run lint
npm run build

# Chạy foreground
npm start
# hoặc nền:
# npm run start:bg && npm run status

# Health
curl -s http://127.0.0.1:3000/api/health
# Dashboard: http://127.0.0.1:3000
# Login mặc định: admin / admin  (đổi qua .env nếu cần)
```

**Không copy** từ máy cũ: `node_modules/`, `dist/`, `.worktrees/`, `.env`.  
Muốn giữ mission/telemetry: mang `data/pamc.db` (hoặc `npm run backup` / `npm run restore`) — rồi **re-add Projects** vì `repo_path` là absolute path theo máy.

---

## 1. Vai trò agent (branding vs id kỹ thuật)

| Hiển thị | Vai trò | Provider / agent id (giữ nguyên) |
| :--- | :--- | :--- |
| **Grok Build (Brain)** | Plan, Review, Memory, Push+MR | `cursor` / `agent-cursor` |
| **Codex (Hands)** | Code, QA | `codex` / `agent-codex` |
| Antigravity / Claude | Tùy chọn / thường OFFLINE | `antigravity`, `claude_code` |

CLI vẫn là Cursor CLI path khi adapter `cursor` chạy — chỉ đổi **tên hiển thị** sang Grok Build.

---

## 2. Biến môi trường (`.env`)

```bash
cp .env.example .env
```

Tối thiểu thường chỉ cần:

```env
PAMC_PORT=3000
PAMC_HOST=127.0.0.1
```

Tùy chọn hữu ích:

| Biến | Mục đích |
| :--- | :--- |
| `PAMC_URL` / `PAMC_TOKEN` hoặc `PAMC_USERNAME`+`PAMC_PASSWORD` | MCP `pamc_task_approve` gọi API |
| `CURSOR_API_KEY` hoặc `CURSOR_API_KEY_A` + `_B` | CLI Grok Build / Duo seats |
| `PAMC_PREFERRED_PROVIDER=codex` + `PAMC_PREFERRED_PROVIDER_UNTIL` | Soft-bias Codex (Hands) có hạn |
| `PAMC_S3_*` | Upload evidence lên R2/S3 (không bắt buộc) |
| `PAMC_CF_AI_TOKEN` + `PAMC_CF_ACCOUNT_ID` (hoặc suy từ `PAMC_S3_ENDPOINT`) | Workers AI sidecar: tóm tắt handoff, polish Mission Learn, triage QA FAIL — **không** thay Grok/Codex |
| `PAMC_CF_AI_MODEL` | Model mặc định `@cf/meta/llama-3.2-3b-instruct` |
| `PAMC_CF_AI_TIMEOUT_MS` | Timeout REST inference (ms); mặc định `12000` — fail-open |
| `PAMC_REQUIRE_HUMAN_HIGH_RISK=true` | Project **mới** bật Duyệt tay khi task HIGH/CRITICAL (mặc định **tắt** — ít dừng board hơn). Project hiện có được soft-migrate `requireHumanSignoffOnHighRisk=false` lúc start trừ khi env này = true. |

**Cloudflare Workers AI (tuỳ chọn):** R2 chỉ lưu artifact; inference cần API Token riêng (Workers AI Read/Edit) trên [Workers AI → Use REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/). Thiếu token → sidecar tắt, mission vẫn chạy bình thường (fail-open).

**Duyệt tay:** mặc định ít hơn. Bật lại per-project qua `qualityPolicy.requireHumanSignoffOnHighRisk` (Settings/DB) khi làm prod nhạy. Gate grounding / SPEC_INVENTORY / REQUIREMENTS_STALE / delivery-blocked / quota vẫn giữ. Merge Bitbucket nhánh deploy vẫn do người.

**Staffing:** lần đầu mở Pipeline (mission chưa chạy) → modal Auto theo PAMC hoặc chọn Grok/Codex từng phase → Xác nhận & Chạy (`phaseAgents` + `staffingConfirmedAt`). Không chỉnh lại trên card pipeline. Mission `COMPLETED` harvest brief → Project Memory.

`.env` đã nằm trong `.gitignore` — **không** push secret lên git.

---

## 3. Chạy & dừng server

| Lệnh | Ý nghĩa |
| :--- | :--- |
| `npm start` | Foreground (`dist/src/index.js`) |
| `npm run start:bg` | Nền qua `scripts/pamc-ctl.sh` |
| `npm run status` / `npm run stop` | Trạng thái / tắt |
| `npm run lint` / `npm run build` | Typecheck / build + copy web assets |

Sau start:

- UI: `http://127.0.0.1:3000`
- Health: `GET /api/health` → JSON `status` healthy
- Agents tab: phải thấy **Grok Build (Brain)** + **Codex (Hands)** (Codex cần `codex login` nếu chưa)

---

## 4. Grok Build IDE + MCP (`pamc-database`)

PAMC expose MCP stdio để IDE gọi DB / mission tools.

```bash
# Sau khi build
npm run cursor:connect
```

Hoặc trong UI: **Bot & IDE / Database** → Connect Grok Build MCP (ghi `~/.cursor/mcp.json`, server name `pamc-database`).

Rồi **reload MCP** trong IDE. Tools hữu ích:

- `pamc_mission_create` / `pamc_mission_status`
- `pamc_project_memory_get` / `warm` / `put`
- `pamc_task_list_waiting` / `pamc_task_approve`

Skill IDE dispatch: `.agents/skills/pamc-ide-dispatch/SKILL.md`  
(có thể copy sang `~/.cursor/skills/pamc-ide-dispatch/` nếu muốn skill user-global).

Ghi chú agent ngắn: [`AGENTS.md`](../AGENTS.md).

---

## 5. Codex (Hands)

1. Cài Codex CLI (xem comment trong `.env.example`).
2. `codex login` (ChatGPT Plus/Pro).
3. Restart PAMC — agent `Codex (Hands)` chuyển IDLE khi adapter discover được.

Soft-bias tháng free (không ép cứng PAGBR):

```env
PAMC_PREFERRED_PROVIDER=codex
PAMC_PREFERRED_PROVIDER_UNTIL=2027-01-02
```

---

## 6. Thêm project & mission trên máy mới

1. **Projects** → thêm (hoặc Scan) repo với **absolute path trên máy này**.
2. (Khuyến nghị) Warm Project Memory trước mission lớn.
3. Tạo Mission từ UI hoặc từ IDE: MCP `pamc_mission_create` (`autoRun: true` khi “làm đi”).
4. Theo dõi DAG / Duyệt trên UI; IDE chat vẫn là nơi trao đổi chính.

Push+MR (Phase 4 / `REVIEW_DELIVER`) mặc định route **Grok Build** (`agent-cursor`).

---

## 7. Test nhanh sau setup

```bash
npm run build
npm run test:unit
# hoặc core:
NODE_ENV=test node --test \
  dist/tests/e2e-api.test.js \
  dist/tests/mission-engine.test.js \
  dist/tests/unit/pagbr-routing.test.js
```

---

## 8. Chuyển máy (migrate)

1. Máy cũ: `npm run backup` hoặc copy `data/pamc.db`.
2. Máy mới: `npm install && npm run build`, đặt DB vào `data/pamc.db` (hoặc `npm run restore`).
3. Cập nhật / re-register **Projects** (path cũ `/Users/...` không còn đúng).
4. `cp .env.example .env` và điền lại key/login — không reuse `.env` có secret nếu không tin kênh copy.
5. `npm run cursor:connect` lại trên máy mới (MCP path + `dist` script path khác nhau).

---

## 9. Troubleshooting

| Triệu chứng | Việc thử |
| :--- | :--- |
| Port 3000 bận | Đổi `PAMC_PORT` hoặc `npm run stop` |
| Agents không thấy Grok Build | `npm run build` + restart; kiểm tra upsert fleet trong log start |
| Codex OFF | `codex login`, PATH có `codex`, restart PAMC |
| MCP tools thiếu / staffing cũ | `npm run build`, `cursor:connect`, reload MCP IDE |
| Unauthorized API | Login UI lấy token, hoặc set `PAMC_TOKEN` / admin user trong `.env` |
| Mission path sai | Project `repo_path` phải tồn tại trên máy này |

Tài liệu ops cũ (path máy cá nhân): [`operations/INSTALLATION.md`](./operations/INSTALLATION.md) — **ưu tiên guide này**.
