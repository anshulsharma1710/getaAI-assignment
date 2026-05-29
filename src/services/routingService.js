const logger = require("../utils/logger");

/**
 * Routing Rules (configurable via env thresholds):
 *
 * Score >= HIGH_INTENT_THRESHOLD  → Sales Queue   (hot leads, immediate follow-up)
 * Score >= MEDIUM_INTENT_THRESHOLD → Nurture Queue  (warm leads, drip campaigns)
 * Score < MEDIUM_INTENT_THRESHOLD → Archive        (cold/low quality)
 * Invalid leads                   → Rejected       (blocked from pipeline)
 *
 * These thresholds are set via environment variables:
 *   HIGH_INTENT_THRESHOLD   (default: 70)
 *   MEDIUM_INTENT_THRESHOLD (default: 40)
 */

const HIGH_THRESHOLD = parseInt(process.env.HIGH_INTENT_THRESHOLD || "70");
const MEDIUM_THRESHOLD = parseInt(process.env.MEDIUM_INTENT_THRESHOLD || "40");

/**
 * Routes a lead to the correct queue based on its score.
 * Returns { queue, routing_reason }
 */
const routeLead = (lead, scoring) => {
  const { lead_score, confidence_score } = scoring;

  // Extra confidence penalty: if confidence is very low, downgrade one tier
  const effectiveScore =
    confidence_score < 30
      ? lead_score - 15 // penalize low confidence
      : lead_score;

  let queue;
  let routing_reason;

  if (effectiveScore >= HIGH_THRESHOLD) {
    queue = "sales";
    routing_reason = `Lead score ${lead_score} (effective: ${effectiveScore}) exceeds high-intent threshold (${HIGH_THRESHOLD}). Routed to Sales Queue for immediate follow-up.`;
  } else if (effectiveScore >= MEDIUM_THRESHOLD) {
    queue = "nurture";
    routing_reason = `Lead score ${lead_score} (effective: ${effectiveScore}) falls in medium-intent range (${MEDIUM_THRESHOLD}–${HIGH_THRESHOLD - 1}). Routed to Nurture Queue for drip campaigns.`;
  } else {
    queue = "archive";
    routing_reason = `Lead score ${lead_score} (effective: ${effectiveScore}) below medium threshold (${MEDIUM_THRESHOLD}). Routed to Archive — low intent or insufficient data.`;
  }

  logger.info("Lead routed", {
    lead_id: lead.lead_id,
    queue,
    lead_score,
    effective_score: effectiveScore,
    confidence_score,
  });

  return {
    queue,
    routing_reason,
    routed_at: new Date(),
  };
};

module.exports = { routeLead, HIGH_THRESHOLD, MEDIUM_THRESHOLD };
