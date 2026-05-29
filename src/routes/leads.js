const express = require("express");
const multer = require("multer");
const { parse } = require("csv-parse");
const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");
const Lead = require("../models/Lead");
const { leadQueue } = require("../config/queue");
const logger = require("../utils/logger");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// ─── Helper: create lead + enqueue ───────────────────────────────────────────
const createAndEnqueue = async (payload, source) => {
  const lead_id = uuidv4();

  const lead = new Lead({
    lead_id,
    source,
    raw_payload: payload,
    email: payload.email?.trim().toLowerCase(),
    name: payload.name?.trim(),
    company: payload.company?.trim(),
    phone: payload.phone?.trim(),
    message: payload.message?.trim(),
    website: payload.website?.trim(),
    job_title: payload.job_title?.trim(),
    status: "queued",
    received_at: new Date(),
  });

  await lead.save();

  const job = await leadQueue.add("process-lead", { lead_id }, { jobId: lead_id });

  lead.job_id = job.id;
  await lead.save();

  logger.info("Lead queued", { lead_id, source, email: payload.email });
  return lead_id;
};

// ══════════════════════════════════════════════════════════════════════════════
// ROUTE 1: Webhook Intake
// POST /api/leads/webhook
// Accepts a JSON payload from any external system (CRM, form tool, etc.)
// ══════════════════════════════════════════════════════════════════════════════
router.post("/webhook", async (req, res) => {
  try {
    // Optional webhook signature verification
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers["x-webhook-signature"]) {
      const sig = crypto
        .createHmac("sha256", secret)
        .update(JSON.stringify(req.body))
        .digest("hex");
      if (sig !== req.headers["x-webhook-signature"]) {
        logger.warn("Webhook signature mismatch", { ip: req.ip });
        return res.status(401).json({ error: "Invalid webhook signature" });
      }
    }

    const payload = req.body;
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ error: "Invalid payload — expected JSON object" });
    }

    const lead_id = await createAndEnqueue(payload, "webhook");

    res.status(202).json({
      success: true,
      lead_id,
      message: "Lead accepted and queued for processing",
      status_url: `/api/leads/${lead_id}`,
    });
  } catch (err) {
    logger.error("Webhook intake error", { error: err.message });
    res.status(500).json({ error: "Internal server error", details: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ROUTE 2: CSV Upload Intake
// POST /api/leads/csv
// Accepts a CSV file with lead rows
// ══════════════════════════════════════════════════════════════════════════════
router.post("/csv", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No CSV file uploaded. Use multipart/form-data with field name 'file'" });
  }

  try {
    const csvData = req.file.buffer.toString("utf-8");

    const records = await new Promise((resolve, reject) => {
      parse(csvData, { columns: true, skip_empty_lines: true, trim: true }, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });

    if (!records.length) {
      return res.status(400).json({ error: "CSV file is empty or has no valid rows" });
    }

    const results = [];
    const errors = [];

    for (const row of records) {
      try {
        const lead_id = await createAndEnqueue(row, "csv");
        results.push({ lead_id, email: row.email });
      } catch (err) {
        errors.push({ email: row.email, error: err.message });
        logger.warn("CSV row failed to enqueue", { email: row.email, error: err.message });
      }
    }

    res.status(202).json({
      success: true,
      total_rows: records.length,
      queued: results.length,
      failed: errors.length,
      leads: results,
      errors,
    });
  } catch (err) {
    logger.error("CSV intake error", { error: err.message });
    res.status(500).json({ error: "Failed to process CSV", details: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ROUTE 3: Check lead status
// GET /api/leads/:id
// ══════════════════════════════════════════════════════════════════════════════
router.get("/:id", async (req, res) => {
  try {
    const lead = await Lead.findOne({ lead_id: req.params.id }).lean();
    if (!lead) {
      return res.status(404).json({ error: "Lead not found" });
    }
    res.json(lead);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ROUTE 4: List leads with filters
// GET /api/leads?queue=sales&status=completed&limit=20
// ══════════════════════════════════════════════════════════════════════════════
router.get("/", async (req, res) => {
  try {
    const { queue, status, limit = 20, page = 1 } = req.query;
    const filter = {};
    if (queue) filter["routing.queue"] = queue;
    if (status) filter.status = status;

    const leads = await Lead.find(filter)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit))
      .lean();

    const total = await Lead.countDocuments(filter);

    res.json({
      leads,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      pages: Math.ceil(total / parseInt(limit)),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
