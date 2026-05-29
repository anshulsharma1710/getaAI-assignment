require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");

const connectDB = require("./config/db");
const logger = require("./utils/logger");
const { apiLimiter, webhookLimiter, requestLogger, notFound, errorHandler } = require("./middleware");

const leadsRouter = require("./routes/leads");
const adminRouter = require("./routes/admin");

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Security & Parsing ───────────────────────────────────────────────────────
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// ─── Request Logging ──────────────────────────────────────────────────────────
app.use(requestLogger);

// ─── Rate Limiting ────────────────────────────────────────────────────────────
app.use("/api/leads/webhook", webhookLimiter);
app.use("/api", apiLimiter);

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use("/api/leads", leadsRouter);
app.use("/api/admin", adminRouter);

// ─── Root ─────────────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    service: "Geta.ai Lead Processing Pipeline",
    version: "1.0.0",
    status: "running",
    endpoints: {
      intake: {
        webhook: "POST /api/leads/webhook",
        csv_upload: "POST /api/leads/csv",
      },
      query: {
        get_lead: "GET /api/leads/:id",
        list_leads: "GET /api/leads?queue=sales&status=completed",
      },
      admin: {
        stats: "GET /api/admin/stats",
        health: "GET /api/admin/health",
        execution_logs: "GET /api/admin/execution-logs?lead_id=xxx",
        failed_leads: "GET /api/admin/failed-leads",
        retry_lead: "POST /api/admin/retry/:lead_id",
        view_queue: "GET /api/admin/queue/:queue_name",
      },
    },
  });
});

// ─── Error Handling ───────────────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ─── Bootstrap ───────────────────────────────────────────────────────────────
const start = async () => {
  await connectDB();
  app.listen(PORT, () => {
    logger.info(`Geta Lead Pipeline API running on port ${PORT}`);
    logger.info(`Environment: ${process.env.NODE_ENV || "development"}`);
    logger.info(`Routing thresholds — High: ${process.env.HIGH_INTENT_THRESHOLD || 70}, Medium: ${process.env.MEDIUM_INTENT_THRESHOLD || 40}`);
  });
};

start().catch((err) => {
  logger.error("Failed to start server", { error: err.message });
  process.exit(1);
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────────
process.on("SIGTERM", async () => {
  logger.info("SIGTERM received — shutting down gracefully");
  process.exit(0);
});

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { reason: String(reason) });
});
