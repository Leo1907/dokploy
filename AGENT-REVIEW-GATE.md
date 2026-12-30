# Agent Review Gate — thiết kế chặn deploy trước khi build

> Mục tiêu: user nộp zip (vibe-code) → agent review code tự động → chỉ deploy khi pass.
> Repo gốc: dokploy v0.32.1. Đây là copy không có .git — nên fork trước khi sửa.

## Luồng deploy hiện tại (đã xác minh trong code)

```
UI SaveDragNDrop (save-drag-n-drop.tsx)
  → tRPC application.dropDeployment (application.ts:1124)
      → unzipDrop() giải nén vào <APPLICATIONS_PATH>/<appName>/code/  (drop.ts:15)
      → myQueue.add("deployments", job)                                (application.ts:1167)
  → queue worker processDeploymentJob (deployments-queue.ts:18)
      → deployApplication (services/application.ts:203)
          getCloneCommand() = "" cho drop (không clone git)
          getBuildCommand() = nixpacks/railpack/... chạy tại code/<dropBuildPath>
          mechanizeDockerContainer() → Docker Swarm service
```

## v1 — Review đồng bộ trong dropDeployment (khuyến nghị làm trước)

**Sửa 1 file + thêm 1 service:**

1. Service mới `packages/server/src/services/agent-review.ts`:
   - Input: `application` (appName, applicationId) — đọc source từ
     `paths(!!serverId).APPLICATIONS_PATH/<appName>/code/` (đã giải nén xong tại thời điểm gọi).
   - Gọi review API ngoài qua env `AGENT_REVIEW_URL` + bearer `AGENT_REVIEW_TOKEN`.
   - Payload: app meta + danh sách file (tên + nội dung, cắt theo giới hạn byte) — KHÔNG gửi
     `.env`, secret mounts, thư mục `node_modules` trong zip.
   - Kỳ vọng response: `{ verdict: "approve" | "reject", summary, findings: [{file, severity, reason}] }`.
   - Unset `AGENT_REVIEW_URL` → no-op (không ảnh hưởng bản gốc).

2. Trong `dropDeployment` mutation (`application.ts`, sau dòng `await unzipDrop(...)`),
   trước `updateApplication`/queue:
   ```ts
   const review = await runAgentReview(app);   // no-op khi chưa cấu hình
   if (review && review.verdict === "reject") {
     throw new TRPCError({
       code: "PRECONDITION_FAILED",
       message: `Agent review rejected: ${review.summary}`,
     });
   }
   ```
   - Reject → UI hiện toast lỗi, **không** queue deploy. Build log không bị rác.

3. Env mới (tài liệu trong `.env` dev): `AGENT_REVIEW_URL`, `AGENT_REVIEW_TOKEN`,
   `AGENT_REVIEW_TIMEOUT_MS` (mặc định 120000), `AGENT_REVIEW_FAIL_MODE=open|closed`
   (reviewer sập → cho deploy tiếp hay chặn; mặc định `open`).

**Nhược điểm:** đồng bộ — request upload chờ tới khi agent trả verdict (vài chục giây
là chấp nhận được với LLM review 1 lần).

## v2 — Review bất đồng bộ (khi cần review "nặng")

- Thêm cột `reviewStatus` (`none|pending|approved|rejected`) vào bảng `deployment`
  (drizzle migration mới, pattern theo `apps/dokploy/drizzle/00xx_*.sql`).
- `dropDeployment` vẫn queue deploy ngay, nhưng `processDeploymentJob` ở
  `deployments-queue.ts` kiểm tra `reviewStatus` trước khi gọi `deployApplication`;
  chưa approved thì giữ job ở trạng thái chờ (delay/retry) hoặc hủy với log rõ ràng.
- Endpoint mới cho agent (tRPC + export REST qua `@dokploy/trpc-openapi`, auth
  `x-api-key` của API key — xem `lib/auth.ts:1270`):
  - `agentReview.list` — job đang chờ review
  - `agentReview.decide` — approve/reject kèm findings
- UI: badge "Awaiting review" trong tab Deployments + nút approve/reject thủ công.

## Chọn v1 hay v2?

- v1 đủ cho review nhanh (< 2 phút), ít thay đổi, không đụng schema.
- v2 khi review là agent pipeline nhiều bước hoặc cần human-in-the-loop.
- Có thể làm v1 trước, giữ interface `runAgentReview()` để nâng lên v2 không phá code.

## Điều kiện chạy thử nghiệm thực tế (máy này)

- WSL2 + Ubuntu 24.04 + Docker Engine trong WSL (đang setup).
- `pnpm dokploy:setup` khởi tạo Swarm/Traefik/Postgres; `pnpm dokploy:dev` → localhost:3000.
- Test suite trong Linux: kỳ vọng gần xanh hoàn toàn (các fail trên Windows là
  POSIX-shell/symlink, không phải bug sản phẩm).

## Trạng thái triển khai (2026-12-30) — hai tầng + agent Azure ngoài

Đã triển khai đúng tinh thần "v1 trước, giữ `runAgentReview()`": review giờ
chạy **hai tầng** để tiết kiệm token:

1. **Tầng 1 — scanner heuristic nội bộ** (free, không LLM): secrets, Dockerfile
   nguy hiểm, binary, install script tải từ mạng. Có `critical` → reject ngay,
   **không gọi LLM**.
2. **Tầng 2 — agent Azure OpenAI ngoài** (`apps/review-agent/`, service độc lập):
   chỉ chạy khi tầng 1 pass. Panel POST `{appName, codePath}` → agent trả `202`
   ngay và review bằng LLM trong nền; panel **poll** `GET /api/reviews/:id` cho
   tới verdict (trong background job đã có sẵn — không block HTTP request).
   Findings của agent (blocker/should_fix/nit, có `file:line`, cap 10) được map
   về shape `AgentReviewFinding` hiện có (blocker→critical, should_fix→warning,
   nit→info).

- Không cấu hình `AGENT_REVIEW_URL` → chỉ chạy tầng 1, y như trước. Env names
  giữ nguyên: `AGENT_REVIEW_URL`, `AGENT_REVIEW_TOKEN`,
  `AGENT_REVIEW_TIMEOUT_MS` (nên đặt 300000 với repo lớn — LLM cần thời gian),
  `AGENT_REVIEW_FAIL_MODE` (`open` mặc định: agent chết → cho deploy; `closed`:
  chặn). `AGENT_REVIEW_TOKEN` dùng chung hai phía (Bearer khi submit).
- Review kẹt `running` (panel restart giữa chừng) được **reap theo tuổi** trong
  `getOrCreatePendingReview` → áp verdict fail-mode và review lại, không chặn
  deploy của code đó vĩnh viễn.
- Agent: zero-dependency Node 22.6+, đọc folder code (mount read-only), không
  bao giờ gửi `.env*`/key/pem đi, redact secret pattern trước khi gửi LLM,
  structured output JSON schema qua Azure OpenAI v1 Responses API
  (`{endpoint}/openai/v1/responses`, không cần `api-version`). Chi tiết:
  `apps/review-agent/README.md`.
- Schema/UI/queue không đổi — kết quả vẫn ghi vào bảng `code_review`
  (`engine: "external"`), hash-skip code không đổi vẫn hoạt động.

## Cài & upgrade prod (một lệnh cho cả panel + agent)

```sh
# Image: dokploy/dokploy:<TAG> (workflow release) + dokploy/review-agent:<TAG>
# (workflow .github/workflows/review-agent.yml build khi apps/review-agent đổi)
AGENT_TOKEN="<secret>" \
AZURE_OPENAI_ENDPOINT="https://<resource>.openai.azure.com" \
AZURE_OPENAI_API_KEY="<key>" \
AZURE_OPENAI_DEPLOYMENT="gpt-4.1-mini" \
PANEL_IMAGE="dokploy/dokploy:<TAG>" \
AGENT_IMAGE="dokploy/review-agent:<TAG>" \
./review-gate.sh            # hoặc: ./review-gate.sh panel | agent
```

`review-gate.sh` idempotent (lần đầu `docker service create`, sau đó
`docker service update`); agent là service Swarm riêng trên `dokploy-network`,
mount read-only `/etc/dokploy/applications`; panel nhận env qua
`--env-add`. Rollback: `docker service update --rollback dokploy` /
`docker service rm dokploy-review-agent` (agent chết → panel fail-open).

## Sync với upstream (Dokploy/dokploy)

Toàn bộ code mới nằm trong file riêng (`apps/review-agent/**`,
`review-gate.sh`, workflow); các file gốc chỉ bị chạm ít dòng
(`pnpm-workspace.yaml` +1, `Dockerfile` +1 COPY, `agent-review.ts` đổi
`runAgentReview`, `application.ts` +reap, lockfile importer) — rebase lên
upstream tag mới sẽ ít conflict; feature tự tắt khi thiếu env nên merge
dở dang không làm chết prod.
