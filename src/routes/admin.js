const express = require("express");
const Lead = require("../models/Lead");
const { leadQueue } = require("../config/queue");
const { HIGH_THRESHOLD, MEDIUM_THRESHOLD } = require("../services/routingService");
const logger = require("../utils/logger");

const router = express.Router();

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/admin/stats
// Pipeline overview — counts by status, queue, score distribution
// ══════════════════════════════════════════════════════════════════════════════
router.get("/stats", async (req, res) => {
  try {
    const [
      totalLeads,
      byStatus,
      byQueue,
      avgScore,
      recentFailed,
      queueStats,
    ] = await Promise.all([
      Lead.countDocuments(),

      Lead.aggregate([
        { $group: { _id: "$status", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),

      Lead.aggregate([
        { $match: { "routing.queue": { $exists: true } } },
        { $group: { _id: "$routing.queue", count: { $sum: 1 }, avgScore: { $avg: "$scoring.lead_score" } } },
        { $sort: { count: -1 } },
      ]),

      Lead.aggregate([
        { $match: { "scoring.lead_score": { $exists: true } } },
        {
          $group: {
            _id: null,
            avg: { $avg: "$scoring.lead_score" },
            max: { $max: "$scoring.lead_score" },
            min: { $min: "$scoring.lead_score" },
          },
        },
      ]),

      Lead.find({ status: "failed" })
        .sort({ updatedAt: -1 })
        .limit(10)
        .select("lead_id email last_error retry_count updatedAt")
        .lean(),

      // BullMQ queue metrics
      Promise.all([
        leadQueue.getWaiting(),
        leadQueue.getActive(),
        leadQueue.getFailed(),
        leadQueue.getCompleted(),
      ]),
    ]);

    const [waiting, active, failed, completed] = queueStats;

    res.json({
      pipeline: {
        total_leads: totalLeads,
        by_status: byStatus.reduce((acc, s) => ({ ...acc, [s._id]: s.count }), {}),
      },
      routing: {
        by_queue: byQueue.reduce(
          (acc, q) => ({
            ...acc,
            [q._id]: { count: q.count, avg_score: Math.round(q.avgScore || 0) },
          }),
          {}
        ),
        thresholds: {
          high_intent: HIGH_THRESHOLD,
          medium_intent: MEDIUM_THRESHOLD,
        },
      },
      scoring: avgScore[0]
        ? {
            avg_score: Math.round(avgScore[0].avg),
            max_score: avgScore[0].max,
            min_score: avgScore[0].min,
          }
        : null,
      bullmq_queue: {
        waiting: waiting.length,
        active: active.length,
        failed: failed.length,
        completed: completed.length,
      },
      recent_failures: recentFailed,
      generated_at: new Date().toISOString(),
    });
  } catch (err) {
    logger.error("Admin stats error", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/admin/execution-logs?lead_id=xxx
// Full execution log for a specific lead
// ══════════════════════════════════════════════════════════════════════════════
router.get("/execution-logs", async (req, res) => {
  try {
    const { lead_id } = req.query;
    if (!lead_id) {
      return res.status(400).json({ error: "lead_id query param required" });
    }

    const lead = await Lead.findOne({ lead_id })
      .select("lead_id email status execution_logs retry_count last_error received_at completed_at processing_duration_ms")
      .lean();

    if (!lead) return res.status(404).json({ error: "Lead not found" });

    res.json(lead);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/admin/failed-leads
// All permanently failed leads for debugging
// ══════════════════════════════════════════════════════════════════════════════
router.get("/failed-leads", async (req, res) => {
  try {
    const leads = await Lead.find({ status: "failed" })
      .sort({ updatedAt: -1 })
      .limit(50)
      .select("lead_id email raw_payload status last_error retry_count execution_logs received_at updatedAt")
      .lean();

    res.json({ count: leads.length, leads });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// POST /api/admin/retry/:lead_id
// Manually retry a failed lead
// ══════════════════════════════════════════════════════════════════════════════
router.post("/retry/:lead_id", async (req, res) => {
  try {
    const { lead_id } = req.params;
    const lead = await Lead.findOne({ lead_id });

    if (!lead) return res.status(404).json({ error: "Lead not found" });
    if (lead.status === "completed") {
      return res.status(400).json({ error: "Lead already completed — no retry needed" });
    }

    // Reset status to queued for reprocessing
    await Lead.findOneAndUpdate(
      { lead_id },
      {
        status: "queued",
        last_error: null,
        $push: {
          execution_logs: {
            stage: "manual_retry",
            status: "retry",
            message: "Manual retry triggered via admin API",
            timestamp: new Date(),
          },
        },
      }
    );

    const job = await leadQueue.add("process-lead", { lead_id }, { jobId: `retry-${lead_id}-${Date.now()}` });

    logger.info("Manual retry triggered", { lead_id, job_id: job.id });
    res.json({ success: true, lead_id, job_id: job.id, message: "Lead re-queued for processing" });
  } catch (err) {
    logger.error("Retry error", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/admin/queue/:queue_name
// View leads in a specific routing queue
// ══════════════════════════════════════════════════════════════════════════════
router.get("/queue/:queue_name", async (req, res) => {
  try {
    const { queue_name } = req.params;
    const { limit = 20, page = 1 } = req.query;

    const validQueues = ["sales", "nurture", "archive", "rejected"];
    if (!validQueues.includes(queue_name)) {
      return res.status(400).json({ error: `Invalid queue. Must be one of: ${validQueues.join(", ")}` });
    }

    const leads = await Lead.find({ "routing.queue": queue_name })
      .sort({ "scoring.lead_score": -1, createdAt: -1 })
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit))
      .select("lead_id email name company scoring enrichment routing received_at processing_duration_ms")
      .lean();

    const total = await Lead.countDocuments({ "routing.queue": queue_name });

    res.json({
      queue: queue_name,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      leads,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/admin/health
// System health check
// ══════════════════════════════════════════════════════════════════════════════
router.get("/health", async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const dbStatus = mongoose.connection.readyState === 1 ? "connected" : "disconnected";

    let redisStatus = "unknown";
    try {
      const [waiting] = await Promise.all([leadQueue.getWaiting()]);
      redisStatus = "connected";
    } catch {
      redisStatus = "disconnected";
    }

    const allHealthy = dbStatus === "connected" && redisStatus === "connected";

    res.status(allHealthy ? 200 : 503).json({
      status: allHealthy ? "healthy" : "degraded",
      services: {
        api: "running",
        mongodb: dbStatus,
        redis: redisStatus,
        bullmq_queue: redisStatus === "connected" ? "operational" : "unavailable",
      },
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({ status: "error", error: err.message });
  }
});

module.exports = router;
