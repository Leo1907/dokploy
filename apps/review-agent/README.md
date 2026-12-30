# Dokploy Review Agent

An async code-review gate for Dokploy. Dokploy submits a code folder path when a
drop deployment starts; the agent reviews the source in the background with an
Azure OpenAI deployment and posts the verdict back. Dokploy only builds and
deploys when the verdict is `approve`.

Zero runtime dependencies: Node's standard library plus the platform `fetch`.
Runs on Node 22.6+ (native TypeScript stripping) — no build step.

## Flow

```
Dokploy panel                          review-agent
────────────────────────────           ────────────────────────────────────
POST /api/reviews {codePath}  ──202──► queue → walk folder → Azure OpenAI
(no deploy job queued yet)              (map per batch, reduce, cap 10)
deployment row shows "Review"           POST <dokploy>/api/agent-review/decide
approve → panel queues the build  ◄──── with HMAC-SHA256 signed body
reject  → deployment marked error, findings written to the deploy log
```

If the agent does not answer within `AGENT_REVIEW_TIMEOUT_MS`, the panel applies
its fail-mode: `open` deploys anyway (with a log line), `closed` fails the
deployment. The same sweep runs once on panel startup for reviews left pending
by a restart.

## API

| Route | Auth | Description |
|---|---|---|
| `POST /api/reviews` | `Authorization: Bearer <AGENT_TOKEN>` | Body: `{ "appName", "codePath", "deploymentId?", "callback?": { "url", "headers?" } }`. Validates the path and returns `202 { reviewId, status: "queued" }`. |
| `GET /api/reviews/:id` | none | `{ status: queued\|running\|completed\|failed, stats, result, error }`. |
| `GET /healthz` | none | Liveness. |

`codePath` must resolve inside `AGENT_ALLOWED_ROOT` (403 otherwise) and must be
a readable directory (400 otherwise).

When a `callback.url` is given, the finished verdict is POSTed there with the
raw body signed as `x-agent-review-signature: sha256=<hmac>`. Callback delivery
is best-effort; the result stays queryable over `GET /api/reviews/:id`.

## Review output

```json
{
  "verdict": "reject",
  "summary": "…",
  "findings": [
    {
      "file": "src/app.js",
      "line": 12,
      "severity": "blocker",
      "category": "security",
      "message": "…",
      "smallestFix": "…"
    }
  ],
  "checkedClean": ["package.json"]
}
```

Severity is `blocker` (rejects: hardcoded secrets, injection, deploy-breaking
issues), `should_fix` (reported, not blocking) or `nit` (never reported). The
rubric is embedded in `src/rubric.ts`; the verdict is forced to `reject`
whenever any blocker exists, regardless of what the model claims.

## Collection rules

- Ignored: `node_modules`, `.git`, build output dirs, lockfiles, binaries,
  `.DS_Store`.
- Never sent to the model and never logged: `.env*`, `*.pem|key|p12|pfx|jks`.
  Each one produces a `blocker` finding on its own.
- High-signal secret patterns (`AKIA…`, `sk-…`, `ghp_…`, private key blocks,
  …) are redacted to `[REDACTED]` before the content leaves the agent, and the
  file gets a `blocker` finding.
- Symlinks are never followed; every resolved path must stay inside the
  reviewed folder.
- Budgets (configurable): 400 files, 24k chars per file, 240k chars total.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `AGENT_PORT` | no | `8080` | Listen port. |
| `AGENT_TOKEN` | yes | | Shared bearer token with the panel; also the HMAC key for callbacks. |
| `AGENT_ALLOWED_ROOT` | yes | | Only folders under this path can be reviewed. |
| `AZURE_OPENAI_ENDPOINT` | yes | | e.g. `https://<resource>.openai.azure.com`. |
| `AZURE_OPENAI_API_KEY` | yes | | Azure OpenAI API key. |
| `AZURE_OPENAI_DEPLOYMENT` | yes | | Deployment name used as `model`. |
| `AGENT_MAX_CONCURRENCY` | no | `2` | Parallel reviews. |
| `AGENT_TIMEOUT_MS` | no | `180000` | Hard deadline per review. |
| `AGENT_MAX_FILES` | no | `400` | Max files collected. |
| `AGENT_MAX_FILE_CHARS` | no | `24000` | Max chars per file. |
| `AGENT_MAX_TOTAL_CHARS` | no | `240000` | Max chars total. |
| `AGENT_BATCH_CHARS` | no | `30000` | Chars per model call. |
| `AGENT_MAX_FINDINGS` | no | `10` | Findings cap enforced on the model. |
| `AGENT_RETRY_ATTEMPTS` | no | `4` | Retries on 429/5xx with exponential backoff. |

Panel-side variables (set on the Dokploy panel, not here):

| Variable | Description |
|---|---|
| `AGENT_REVIEW_URL` | Base URL of this agent, e.g. `http://review-agent:8080`. Unset = feature off. |
| `AGENT_REVIEW_TOKEN` | Same shared token as above. |
| `AGENT_REVIEW_TIMEOUT_MS` | Default `120000`; also drives the fail-mode timer. |
| `AGENT_REVIEW_FAIL_MODE` | `open` (default) deploys when the agent is unreachable; `closed` blocks. |
| `AGENT_REVIEW_CALLBACK_URL` | Optional override for the decide callback URL (defaults to `<dokploy url>/api/agent-review/decide`). |

Both processes must run on the same host (or share the applications volume),
because the agent reads the code folder directly. Drop deployments that build
on a remote server are skipped by design (the panel logs a warning).

## Running

```shell
# native
node src/server.ts

# container (build from apps/review-agent, or pass the context)
docker build -t dokploy/review-agent apps/review-agent
docker run -d --name review-agent \
  -v /etc/dokploy/applications:/etc/dokploy/applications:ro \
  -e AGENT_TOKEN=... \
  -e AGENT_ALLOWED_ROOT=/etc/dokploy/applications \
  -e AZURE_OPENAI_ENDPOINT=... \
  -e AZURE_OPENAI_API_KEY=... \
  -e AZURE_OPENAI_DEPLOYMENT=gpt-4.1-mini \
  -p 8080:8080 \
  dokploy/review-agent
```

The volume is mounted read-only on purpose: the agent only ever reads code.

## Tests

```shell
pnpm --filter @dokploy/review-agent run test   # or: node --test test/
```

The E2E test stubs `fetch` to emulate Azure OpenAI and exercises the full HTTP
flow including the signed callback.
