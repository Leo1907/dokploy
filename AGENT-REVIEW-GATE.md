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
