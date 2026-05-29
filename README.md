# Geta.ai — AI Lead Processing Pipeline

> **Option 1 — AI Workflow Automation System**
> An end-to-end, production-grade inbound lead processing and enrichment pipeline with failure recovery, deterministic scoring, and intelligent routing.

---

## Demo

> **Video walkthrough:** [Link to your Loom/YouTube video]
> **Live deployment:** [Optional — Render/Railway/EC2 URL]

---

## Architecture Overview

```
Inbound Lead (Webhook / CSV)
          │
          ▼
┌─────────────────────┐
│   Express API        │  ← Rate limiting, signature verification
│  POST /api/leads/    │
└────────┬────────────┘
         │  Persists raw payload to MongoDB
         │  Enqueues job to BullMQ (Redis)
         ▼
┌─────────────────────┐
│    BullMQ Queue      │  ← Async, background, retryable
│  (Redis-backed)      │
└────────┬────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────┐
│                  Lead Worker Pipeline                    │
│                                                         │
│  Step 1: Validation                                     │
│    ├── Email format check                               │
│    ├── Disposable domain detection                      │
│    ├── Spam name/message pattern matching               │
│    ├── Required field check                             │
│    └── Duplicate detection (email dedup vs DB)          │
│         ↓ Invalid → Rejected (logged, payload preserved)│
│                                                         │
│  Step 2: AI Enrichment (Claude API)                     │
│    ├── Lead category                                    │
│    ├── Company type                                     │
│    ├── Estimated intent                                 │
│    ├── Urgency level                                    │
│    ├── AI summary                                       │
│    └── Pain points                                      │
│         ↓ Failure → Retry (exponential backoff)         │
│                                                         │
│  Step 3: AI Scoring Engine (Claude API)                 │
│    ├── Deterministic weighted score (0–100)             │
│    │     Intent (35%) + Urgency (25%)                   │
│    │     + Completeness (20%) + Company Type (20%)      │
│    ├── AI confidence score                              │
│    └── Qualification reason (explainable)               │
│         ↓ Failure → Retry (exponential backoff)         │
│                                                         │
│  Step 4: Intelligent Routing                            │
│    ├── Score ≥ 70  → Sales Queue                        │
│    ├── Score 40–69 → Nurture Queue                      │
│    └── Score < 40  → Archive                            │
└─────────────────────────────────────────────────────────┘
         │
         ▼
┌─────────────────────┐
│     MongoDB          │  ← All data persisted
│  - raw_payload       │
│  - enrichment        │
│  - scoring           │
│  - routing decision  │
│  - execution_logs    │
│  - retry attempts    │
└─────────────────────┘
```

---

## Key Engineering Decisions

### 1. Why BullMQ + Redis for the queue?
- **Durability**: Jobs survive server restarts (Redis persistence)
- **Retry logic**: Built-in exponential backoff, configurable attempts
- **Idempotency**: Each lead has a UUID `lead_id` — re-queuing a completed lead is a no-op
- **Concurrency**: Worker runs 5 parallel processors — horizontally scalable

### 2. Why two separate AI calls (enrichment + scoring)?
- **Separation of concerns**: Enrichment is descriptive, scoring is evaluative
- **Smaller prompts = better accuracy**: Each call has a focused, narrow task
- **Independent retry**: If scoring fails, enrichment data is already saved — no repeat work
- **Explainability**: Scoring uses a **deterministic weighted formula** (never random), AI only generates the confidence + reason

### 3. Deterministic Scoring — Not AI-Generated Scores
The `lead_score` is computed by a pure function:
```
score = Intent(35%) + Urgency(25%) + Completeness(20%) + CompanyType(20%)
```
Each signal has a fixed lookup table. This means:
- **Same input → same score, always**
- **Fully auditable** — you can trace exactly why a lead scored 73
- AI is used only to generate a human-readable `qualification_reason` and `confidence_score`

### 4. Failure Recovery
Every AI call is wrapped in try/catch. BullMQ retries with exponential backoff (5s → 10s → 20s). After max retries:
- Lead is marked `status: "failed"`
- All retry attempts are logged in `execution_logs`
- `last_error` field preserved for debugging
- Manual retry available via `POST /api/admin/retry/:lead_id`

### 5. Idempotency
- Each lead gets a UUID `lead_id` at intake
- Worker checks `if (lead.status === "completed") return` before processing
- BullMQ job ID = `lead_id`, preventing duplicate job submissions for same lead

---

## Setup Instructions

### Prerequisites
- Docker & Docker Compose
- Node.js 20+ (for local dev)
- Anthropic API key

### 1. Clone & Configure
```bash
git clone https://github.com/YOUR_USERNAME/geta-lead-pipeline
cd geta-lead-pipeline
cp .env.example .env
# Edit .env and add your ANTHROPIC_API_KEY
```

### 2. Run with Docker Compose (Recommended)
```bash
docker-compose up --build
```
This starts:
- **API server** on `http://localhost:3000`
- **Background worker** processing the BullMQ queue
- **MongoDB** on port 27017
- **Redis** on port 6379

### 3. Local Development (without Docker)
```bash
# Start Redis and MongoDB separately (or use cloud versions)
npm install
npm run dev          # API server
npm run worker       # Background worker (separate terminal)
```

### Environment Variables
| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | API port |
| `MONGO_URI` | `mongodb://mongo:27017/geta_leads` | MongoDB connection |
| `REDIS_HOST` | `redis` | Redis host |
| `REDIS_PORT` | `6379` | Redis port |
| `ANTHROPIC_API_KEY` | — | **Required** — Claude API key |
| `HIGH_INTENT_THRESHOLD` | `70` | Score above this → Sales Queue |
| `MEDIUM_INTENT_THRESHOLD` | `40` | Score above this → Nurture Queue |
| `MAX_RETRY_ATTEMPTS` | `3` | BullMQ retry attempts |
| `RETRY_DELAY_MS` | `5000` | Base delay for exponential backoff |
| `SIMULATE_FAILURES` | `false` | Set `true` to demo retry recovery |
| `WEBHOOK_SECRET` | — | Optional HMAC webhook verification |

---

## API Reference

### Intake

#### `POST /api/leads/webhook`
Submit a single lead via webhook.
```bash
curl -X POST http://localhost:3000/api/leads/webhook \
  -H "Content-Type: application/json" \
  -d @sample_webhook_payload.json
```

**Response:**
```json
{
  "success": true,
  "lead_id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  "message": "Lead accepted and queued for processing",
  "status_url": "/api/leads/f47ac10b-..."
}
```

#### `POST /api/leads/csv`
Upload a CSV file with multiple leads.
```bash
curl -X POST http://localhost:3000/api/leads/csv \
  -F "file=@sample_leads.csv"
```

### Query

#### `GET /api/leads/:id`
Check processing status and full data for a lead.

#### `GET /api/leads?queue=sales&status=completed&limit=20`
List leads with filters.

### Admin / Observability

| Endpoint | Description |
|---|---|
| `GET /api/admin/health` | System health check |
| `GET /api/admin/stats` | Pipeline stats, queue counts, score distribution |
| `GET /api/admin/execution-logs?lead_id=xxx` | Full execution log for a lead |
| `GET /api/admin/failed-leads` | All permanently failed leads |
| `POST /api/admin/retry/:lead_id` | Manually retry a failed lead |
| `GET /api/admin/queue/sales` | View Sales Queue leads |
| `GET /api/admin/queue/nurture` | View Nurture Queue leads |
| `GET /api/admin/queue/archive` | View Archive leads |
| `GET /api/admin/queue/rejected` | View rejected/invalid leads |

---

## Testing the Pipeline

### 1. Submit a webhook lead
```bash
curl -X POST http://localhost:3000/api/leads/webhook \
  -H "Content-Type: application/json" \
  -d '{"name":"Priya Sharma","email":"priya@enterprise.com","company":"Enterprise Corp","job_title":"CTO","message":"We need to automate our lead pipeline urgently — evaluating 3 vendors this week."}'
```

### 2. Upload CSV bulk leads
```bash
curl -X POST http://localhost:3000/api/leads/csv -F "file=@sample_leads.csv"
```

### 3. Check pipeline stats
```bash
curl http://localhost:3000/api/admin/stats | jq
```

### 4. View Sales Queue
```bash
curl http://localhost:3000/api/admin/queue/sales | jq
```

### 5. Test failure recovery
```bash
# Enable failure simulation in .env: SIMULATE_FAILURES=true
# Then submit leads — 15% of AI calls will fail and retry automatically
# Watch execution_logs to see retry attempts
curl http://localhost:3000/api/admin/execution-logs?lead_id=YOUR_LEAD_ID | jq
```

---

## Routing Logic

| Score Range | Queue | Action |
|---|---|---|
| 70–100 | 🔴 **Sales Queue** | Immediate follow-up, high-priority |
| 40–69 | 🟡 **Nurture Queue** | Drip campaigns, periodic outreach |
| 0–39 | ⚫ **Archive** | Low priority, no immediate action |
| Invalid | ❌ **Rejected** | Blocked from pipeline, reason logged |

Thresholds are configurable via `HIGH_INTENT_THRESHOLD` and `MEDIUM_INTENT_THRESHOLD` env variables.

---

## Failure Scenarios Handled

| Failure | Recovery Strategy |
|---|---|
| LLM timeout / rate limit | Exponential backoff retry (3 attempts) |
| Malformed AI JSON response | JSON strip + parse, error logged, retry triggered |
| DB connection issue | Mongoose auto-reconnect + job stays in BullMQ queue |
| Duplicate lead submission | Detected at validation, rejected with reason, not re-processed |
| Worker crash mid-job | BullMQ job stays in queue, reprocessed on worker restart |
| Partial workflow execution | Each stage updates DB independently — completed stages not repeated on retry |
| Webhook payload missing fields | Validation layer catches and rejects with specific failure reason |

---

## Tradeoffs & Limitations

1. **Partial idempotency**: If enrichment succeeds but scoring fails, retry re-runs only scoring — but the current implementation re-runs enrichment too. A more surgical approach would checkpoint each stage separately with a `completed_stages[]` array.
2. **MongoDB vs PostgreSQL**: Chose MongoDB for flexible schema during rapid iteration. For production with strict relational requirements, PostgreSQL + Prisma would be better.
3. **Single LLM provider**: Using only Claude. Production version should have a fallback (OpenAI) for higher availability.
4. **No streaming logs**: Execution logs are batch-written to DB. Real-time streaming would require WebSockets or SSE.

## What I'd Improve With More Time

- [ ] Add LangGraph for more complex multi-agent enrichment
- [ ] Slack/Discord notifications for high-intent leads entering Sales Queue
- [ ] Admin dashboard UI (React) with real-time queue visibility
- [ ] Vector DB (Pinecone) for semantic deduplication beyond exact email match
- [ ] Rate limit per-source (webhook vs CSV have different abuse profiles)
- [ ] Prometheus metrics + Grafana dashboard
- [ ] Full test suite (Jest + integration tests against test DB)

---

## Project Structure

```
geta-lead-pipeline/
├── src/
│   ├── index.js                  # Express app entry point
│   ├── config/
│   │   ├── db.js                 # MongoDB connection
│   │   └── queue.js              # BullMQ + Redis setup
│   ├── models/
│   │   └── Lead.js               # Mongoose schema (full pipeline state)
│   ├── routes/
│   │   ├── leads.js              # Intake + query endpoints
│   │   └── admin.js              # Observability + admin endpoints
│   ├── services/
│   │   ├── validationService.js  # Email, spam, duplicate checks
│   │   ├── enrichmentService.js  # Claude AI enrichment
│   │   ├── scoringService.js     # Deterministic score + AI reasoning
│   │   └── routingService.js     # Queue routing logic
│   ├── workers/
│   │   └── leadWorker.js         # BullMQ worker — full pipeline
│   ├── middleware/
│   │   └── index.js              # Rate limiting, logging, error handling
│   └── utils/
│       └── logger.js             # Winston structured logger
├── logs/                         # Auto-generated log files
├── sample_leads.csv              # Test CSV with valid + invalid leads
├── sample_webhook_payload.json   # Test webhook payload
├── docker-compose.yml
├── Dockerfile
├── .env.example
└── README.md
```
