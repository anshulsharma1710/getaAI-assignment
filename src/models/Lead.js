const mongoose = require("mongoose");

// ─── Execution Log Sub-Schema ───────────────────────────────────────────────
const ExecutionLogSchema = new mongoose.Schema(
  {
    stage: { type: String, required: true },
    status: { type: String, enum: ["success", "failure", "retry", "skipped"], required: true },
    message: { type: String },
    attempt: { type: Number, default: 1 },
    duration_ms: { type: Number },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

// ─── AI Enrichment Sub-Schema ───────────────────────────────────────────────
const EnrichmentSchema = new mongoose.Schema(
  {
    lead_category: String,
    company_type: String,
    estimated_intent: String,
    urgency_level: { type: String, enum: ["critical", "high", "medium", "low"] },
    ai_summary: String,
    pain_points: [String],
  },
  { _id: false }
);

// ─── AI Scoring Sub-Schema ──────────────────────────────────────────────────
const ScoringSchema = new mongoose.Schema(
  {
    lead_score: { type: Number, min: 0, max: 100 },
    confidence_score: { type: Number, min: 0, max: 100 },
    qualification_reason: String,
    signal_breakdown: {
      intent_signal: Number,
      urgency_signal: Number,
      completeness_signal: Number,
      company_signal: Number,
    },
  },
  { _id: false }
);

// ─── Main Lead Schema ───────────────────────────────────────────────────────
const LeadSchema = new mongoose.Schema(
  {
    // Identifiers
    lead_id: { type: String, required: true, unique: true, index: true },
    source: { type: String, enum: ["webhook", "csv", "api", "form"], required: true },

    // Raw payload (preserved always)
    raw_payload: { type: mongoose.Schema.Types.Mixed, required: true },

    // Core fields
    email: { type: String, index: true },
    name: String,
    company: String,
    phone: String,
    message: String,
    website: String,
    job_title: String,

    // Pipeline status
    status: {
      type: String,
      enum: [
        "queued",
        "validating",
        "enriching",
        "scoring",
        "routing",
        "completed",
        "failed",
        "rejected",
      ],
      default: "queued",
      index: true,
    },

    // Validation
    validation: {
      is_valid: { type: Boolean, default: null },
      failure_reason: String,
      is_duplicate: { type: Boolean, default: false },
      validated_at: Date,
    },

    // AI outputs
    enrichment: EnrichmentSchema,
    scoring: ScoringSchema,

    // Routing
    routing: {
      queue: { type: String, enum: ["sales", "nurture", "archive", "rejected"] },
      routed_at: Date,
      routing_reason: String,
    },

    // Observability
    execution_logs: [ExecutionLogSchema],
    retry_count: { type: Number, default: 0 },
    last_error: String,
    job_id: String,

    // Timestamps
    received_at: { type: Date, default: Date.now },
    completed_at: Date,
    processing_duration_ms: Number,
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
  }
);

// ─── Indexes ────────────────────────────────────────────────────────────────
LeadSchema.index({ "routing.queue": 1, createdAt: -1 });
LeadSchema.index({ status: 1, createdAt: -1 });
LeadSchema.index({ "scoring.lead_score": -1 });

module.exports = mongoose.model("Lead", LeadSchema);
