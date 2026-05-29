require("dotenv").config();
const { Worker } = require("bullmq");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const { redisConnection, QUEUE_NAME } = require("../config/queue");
const Lead = require("../models/Lead");
const { validateLead, checkDuplicate } = require("../services/validationService");
const { enrichLead } = require("../services/enrichmentService");
const { scoreLead } = require("../services/scoringService");
const { routeLead } = require("../services/routingService");
const logger = require("../utils/logger");

// ─── Helper: Append execution log to lead ────────────────────────────────────
const appendLog = async (leadId, stage, status, message, attempt = 1, duration_ms = null) => {
  await Lead.findOneAndUpdate(
    { lead_id: leadId },
    {
      $push: {
        execution_logs: {
          stage,
          status,
          message,
          attempt,
          duration_ms,
          timestamp: new Date(),
        },
      },
    }
  );
};

// ─── Helper: Update lead status ───────────────────────────────────────────────
const updateStatus = async (leadId, status, extra = {}) => {
  await Lead.findOneAndUpdate({ lead_id: leadId }, { status, ...extra });
};

// ─── Simulate random failure for testing (10% rate) ──────────────────────────
const maybeSimulateFailure = (stage) => {
  if (process.env.SIMULATE_FAILURES === "true") {
    // Simulate ~15% failure rate for AI stages to demonstrate retry logic
    const aiStages = ["enrichment", "scoring"];
    if (aiStages.includes(stage) && Math.random() < 0.15) {
      throw new Error(`[SIMULATED] ${stage} API timeout — demonstrating retry recovery`);
    }
  }
};

// ─── Main Pipeline Processor ──────────────────────────────────────────────────
const processLead = async (job) => {
  const { lead_id } = job.data;
  const attempt = job.attemptsMade + 1;
  const pipelineStart = Date.now();

  logger.info(`Processing lead [attempt ${attempt}]`, { lead_id, job_id: job.id });

  // ── Load lead from DB ──────────────────────────────────────────────────────
  const lead = await Lead.findOne({ lead_id });
  if (!lead) {
    throw new Error(`Lead not found in DB: ${lead_id}`);
  }

  // ── Idempotency: skip if already completed ────────────────────────────────
  if (lead.status === "completed") {
    logger.info("Lead already completed, skipping (idempotent)", { lead_id });
    return { lead_id, skipped: true, reason: "already_completed" };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 1: VALIDATION
  // ══════════════════════════════════════════════════════════════════════════
  await updateStatus(lead_id, "validating");
  const stepStart = Date.now();

  try {
    const { is_valid, failure_reason } = await validateLead(lead.toObject());

    if (!is_valid) {
      // Invalid lead — blocked from downstream, logged with reason
      await Lead.findOneAndUpdate(
        { lead_id },
        {
          status: "rejected",
          "validation.is_valid": false,
          "validation.failure_reason": failure_reason,
          "validation.validated_at": new Date(),
          "routing.queue": "rejected",
          "routing.routing_reason": failure_reason,
          "routing.routed_at": new Date(),
        }
      );
      await appendLog(lead_id, "validation", "failure", failure_reason, attempt, Date.now() - stepStart);
      logger.warn("Lead rejected at validation", { lead_id, reason: failure_reason });
      return { lead_id, status: "rejected", reason: failure_reason };
    }

    // Check for duplicates
    const isDuplicate = await checkDuplicate(lead.email, lead_id);
    if (isDuplicate) {
      await Lead.findOneAndUpdate(
        { lead_id },
        {
          status: "rejected",
          "validation.is_valid": false,
          "validation.is_duplicate": true,
          "validation.failure_reason": "Duplicate lead — email already exists in system",
          "validation.validated_at": new Date(),
          "routing.queue": "rejected",
          "routing.routing_reason": "Duplicate",
          "routing.routed_at": new Date(),
        }
      );
      await appendLog(lead_id, "validation", "failure", "Duplicate email", attempt, Date.now() - stepStart);
      logger.warn("Lead rejected as duplicate", { lead_id, email: lead.email });
      return { lead_id, status: "rejected", reason: "duplicate" };
    }

    await Lead.findOneAndUpdate(
      { lead_id },
      {
        "validation.is_valid": true,
        "validation.validated_at": new Date(),
      }
    );
    await appendLog(lead_id, "validation", "success", "Validation passed", attempt, Date.now() - stepStart);
  } catch (err) {
    await appendLog(lead_id, "validation", "failure", err.message, attempt);
    throw err; // BullMQ handles retry
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 2: AI ENRICHMENT
  // ══════════════════════════════════════════════════════════════════════════
  await updateStatus(lead_id, "enriching");
  const enrichStart = Date.now();
  let enrichment;

  try {
    maybeSimulateFailure("enrichment");
    enrichment = await enrichLead(lead.toObject());

    await Lead.findOneAndUpdate({ lead_id }, { enrichment });
    await appendLog(lead_id, "enrichment", "success", `Intent: ${enrichment.estimated_intent}`, attempt, Date.now() - enrichStart);
  } catch (err) {
    await Lead.findOneAndUpdate({ lead_id }, { last_error: err.message, $inc: { retry_count: 1 } });
    await appendLog(lead_id, "enrichment", attempt < 3 ? "retry" : "failure", err.message, attempt, Date.now() - enrichStart);
    logger.error("AI enrichment failed", { lead_id, attempt, error: err.message });
    throw err; // triggers BullMQ retry with exponential backoff
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 3: AI SCORING
  // ══════════════════════════════════════════════════════════════════════════
  await updateStatus(lead_id, "scoring");
  const scoreStart = Date.now();
  let scoring;

  try {
    maybeSimulateFailure("scoring");
    scoring = await scoreLead(lead.toObject(), enrichment);

    await Lead.findOneAndUpdate({ lead_id }, { scoring });
    await appendLog(lead_id, "scoring", "success", `Score: ${scoring.lead_score}/100`, attempt, Date.now() - scoreStart);
  } catch (err) {
    await Lead.findOneAndUpdate({ lead_id }, { last_error: err.message, $inc: { retry_count: 1 } });
    await appendLog(lead_id, "scoring", attempt < 3 ? "retry" : "failure", err.message, attempt, Date.now() - scoreStart);
    logger.error("AI scoring failed", { lead_id, attempt, error: err.message });
    throw err;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // STEP 4: ROUTING
  // ══════════════════════════════════════════════════════════════════════════
  await updateStatus(lead_id, "routing");
  const routeStart = Date.now();

  try {
    const routing = routeLead(lead.toObject(), scoring);

    const totalDuration = Date.now() - pipelineStart;
    await Lead.findOneAndUpdate(
      { lead_id },
      {
        status: "completed",
        routing,
        completed_at: new Date(),
        processing_duration_ms: totalDuration,
      }
    );

    await appendLog(lead_id, "routing", "success", `Routed to: ${routing.queue}`, attempt, Date.now() - routeStart);

    logger.info("Lead pipeline completed", {
      lead_id,
      queue: routing.queue,
      score: scoring.lead_score,
      total_ms: totalDuration,
    });

    return {
      lead_id,
      status: "completed",
      queue: routing.queue,
      score: scoring.lead_score,
      duration_ms: totalDuration,
    };
  } catch (err) {
    await appendLog(lead_id, "routing", "failure", err.message, attempt);
    throw err;
  }
};

// ─── Worker Registration ──────────────────────────────────────────────────────
const startWorker = async () => {
  await connectDB();

  const worker = new Worker(QUEUE_NAME, processLead, {
    connection: redisConnection,
    concurrency: 5, // process 5 leads in parallel
  });

  worker.on("completed", (job, result) => {
    logger.info("Job completed", { job_id: job.id, result });
  });

  worker.on("failed", async (job, err) => {
    const lead_id = job?.data?.lead_id;
    logger.error("Job failed", {
      job_id: job?.id,
      lead_id,
      attempt: job?.attemptsMade,
      error: err.message,
    });

    // Mark as permanently failed after all retries exhausted
    if (job && job.attemptsMade >= (job.opts?.attempts ?? 3) - 1) {
      await Lead.findOneAndUpdate(
        { lead_id },
        {
          status: "failed",
          last_error: err.message,
        }
      ).catch((e) => logger.error("Failed to mark lead as failed", { error: e.message }));

      logger.error("Lead permanently failed after all retries", { lead_id });
    }
  });

  worker.on("error", (err) => {
    logger.error("Worker error", { error: err.message });
  });

  logger.info(`Worker started, listening on queue: ${QUEUE_NAME}`);
};

startWorker();
