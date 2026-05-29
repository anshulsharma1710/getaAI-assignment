const OpenAI = require("openai");
const logger = require("../utils/logger");

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ─── Deterministic Signal Weights ────────────────────────────────────────────
const SIGNAL_WEIGHTS = {
  intent_signal: 0.35,
  urgency_signal: 0.25,
  completeness_signal: 0.20,
  company_signal: 0.20,
};

const INTENT_SCORES = {
  purchase_ready: 100,
  evaluating: 75,
  researching: 45,
  partnership: 60,
  support: 20,
  spam: 0,
  unknown: 25,
};

const URGENCY_SCORES = {
  critical: 100,
  high: 80,
  medium: 50,
  low: 20,
};

const CATEGORY_SCORES = {
  enterprise: 100,
  smb: 80,
  startup: 70,
  agency: 65,
  non_profit: 40,
  individual: 35,
  unknown: 30,
};

const calcCompletenessScore = (lead) => {
  const fields = [
    lead.email, lead.name, lead.company, lead.phone,
    lead.website, lead.message, lead.job_title,
  ];
  const filled = fields.filter(Boolean).length;
  return Math.round((filled / fields.length) * 100);
};

const calcDeterministicScore = (lead, enrichment) => {
  const intentRaw = INTENT_SCORES[enrichment.estimated_intent] ?? 25;
  const urgencyRaw = URGENCY_SCORES[enrichment.urgency_level] ?? 20;
  const completenessRaw = calcCompletenessScore(lead);
  const categoryKey = (enrichment.lead_category || "unknown")
    .toLowerCase()
    .replace(/[-\s]/g, "_");
  const companyRaw = CATEGORY_SCORES[categoryKey] ?? 30;

  const weightedScore =
    intentRaw * SIGNAL_WEIGHTS.intent_signal +
    urgencyRaw * SIGNAL_WEIGHTS.urgency_signal +
    completenessRaw * SIGNAL_WEIGHTS.completeness_signal +
    companyRaw * SIGNAL_WEIGHTS.company_signal;

  return {
    lead_score: Math.round(weightedScore),
    signal_breakdown: {
      intent_signal: intentRaw,
      urgency_signal: urgencyRaw,
      completeness_signal: completenessRaw,
      company_signal: companyRaw,
    },
  };
};

const SCORING_SYSTEM_PROMPT = `You are a B2B sales qualification expert.
Given a pre-computed lead score and lead data, generate a confidence score (0–100) and a qualification reason.
Confidence score reflects how certain you are about the lead score accuracy given available data.
Respond ONLY with valid JSON.`;

const SCORING_USER_PROMPT = (lead, enrichment, deterministicScore) => `
Lead Data:
- Name: ${lead.name}
- Email: ${lead.email}
- Company: ${lead.company || "N/A"}
- Message: ${lead.message || "N/A"}
- Job Title: ${lead.job_title || "N/A"}

AI Enrichment:
- Category: ${enrichment.lead_category}
- Intent: ${enrichment.estimated_intent}
- Urgency: ${enrichment.urgency_level}
- Pain Points: ${(enrichment.pain_points || []).join(", ")}
- Summary: ${enrichment.ai_summary}

Pre-computed Lead Score: ${deterministicScore.lead_score}/100
Score Breakdown:
- Intent Signal (35%): ${deterministicScore.signal_breakdown.intent_signal}/100
- Urgency Signal (25%): ${deterministicScore.signal_breakdown.urgency_signal}/100
- Data Completeness (20%): ${deterministicScore.signal_breakdown.completeness_signal}/100
- Company Type (20%): ${deterministicScore.signal_breakdown.company_signal}/100

Return ONLY this JSON:
{
  "confidence_score": <integer 0-100>,
  "qualification_reason": "<2-3 sentences explaining why this lead scored this way and what the sales team should know>"
}`;

/**
 * Full scoring pipeline: deterministic calculation + AI qualification reasoning.
 */
const scoreLead = async (lead, enrichment) => {
  const startTime = Date.now();

  const deterministicScore = calcDeterministicScore(lead, enrichment);

  logger.debug("Deterministic score calculated", {
    lead_id: lead.lead_id,
    score: deterministicScore.lead_score,
    breakdown: deterministicScore.signal_breakdown,
  });

  const response = await client.chat.completions.create({
    model: "gpt-4o-mini",
    max_tokens: 300,
    messages: [
      { role: "system", content: SCORING_SYSTEM_PROMPT },
      { role: "user", content: SCORING_USER_PROMPT(lead, enrichment, deterministicScore) },
    ],
  });

  const rawText = response.choices[0]?.message?.content;
  if (!rawText) {
    throw new Error("Empty response from AI scoring");
  }

  const cleanText = rawText.replace(/```json|```/g, "").trim();
  let aiScoring;
  try {
    aiScoring = JSON.parse(cleanText);
  } catch {
    throw new Error(`Malformed AI scoring response: ${rawText.substring(0, 100)}`);
  }

  const finalScore = {
    lead_score: deterministicScore.lead_score,
    confidence_score: aiScoring.confidence_score ?? 50,
    qualification_reason: aiScoring.qualification_reason ?? "AI reasoning unavailable",
    signal_breakdown: deterministicScore.signal_breakdown,
  };

  const duration = Date.now() - startTime;
  logger.info("Lead scoring completed", {
    lead_id: lead.lead_id,
    lead_score: finalScore.lead_score,
    confidence: finalScore.confidence_score,
    duration_ms: duration,
  });

  return finalScore;
};

module.exports = { scoreLead };
