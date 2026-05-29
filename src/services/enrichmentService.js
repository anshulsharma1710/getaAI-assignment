const OpenAI = require("openai");
const logger = require("../utils/logger");

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const ENRICHMENT_SYSTEM_PROMPT = `You are an expert B2B lead analyst for a SaaS/AI startup. 
Analyze inbound leads and extract structured enrichment data.
You MUST respond with ONLY valid JSON — no markdown, no explanations, no backticks.`;

const ENRICHMENT_USER_PROMPT = (lead) => `
Analyze this inbound lead and return structured JSON enrichment:

Lead Data:
- Name: ${lead.name || "Unknown"}
- Email: ${lead.email}
- Company: ${lead.company || "Not provided"}
- Job Title: ${lead.job_title || "Not provided"}
- Website: ${lead.website || "Not provided"}
- Message: ${lead.message || "Not provided"}
- Phone: ${lead.phone || "Not provided"}

Return ONLY this JSON structure (no other text):
{
  "lead_category": "one of: enterprise, smb, startup, individual, agency, non-profit, unknown",
  "company_type": "descriptive company type based on domain/message (e.g., 'SaaS startup', 'retail chain', 'consulting firm')",
  "estimated_intent": "one of: purchase_ready, evaluating, researching, partnership, support, spam",
  "urgency_level": "one of: critical, high, medium, low",
  "ai_summary": "2-3 sentence summary of who this lead is and what they likely want",
  "pain_points": ["array", "of", "2-5 likely pain points based on context"]
}`;

/**
 * Enriches a lead using OpenAI.
 * Returns enrichment object or throws on failure.
 */
const enrichLead = async (lead) => {
  const startTime = Date.now();

  logger.debug("Starting AI enrichment", { lead_id: lead.lead_id, email: lead.email });

  const response = await client.chat.completions.create({
    model: "gpt-4o-mini",
    max_tokens: 600,
    messages: [
      { role: "system", content: ENRICHMENT_SYSTEM_PROMPT },
      { role: "user", content: ENRICHMENT_USER_PROMPT(lead) },
    ],
  });

  const rawText = response.choices[0]?.message?.content;
  if (!rawText) {
    throw new Error("Empty response from AI enrichment");
  }

  // Strip potential markdown fences if model misbehaves
  const cleanText = rawText.replace(/```json|```/g, "").trim();

  let enrichment;
  try {
    enrichment = JSON.parse(cleanText);
  } catch {
    logger.error("Failed to parse AI enrichment JSON", { raw: rawText, lead_id: lead.lead_id });
    throw new Error(`Malformed AI response: ${rawText.substring(0, 100)}`);
  }

  // Validate required fields are present
  const required = ["lead_category", "estimated_intent", "urgency_level", "ai_summary"];
  for (const field of required) {
    if (!enrichment[field]) {
      throw new Error(`AI enrichment missing field: ${field}`);
    }
  }

  const duration = Date.now() - startTime;
  logger.info("AI enrichment completed", {
    lead_id: lead.lead_id,
    intent: enrichment.estimated_intent,
    urgency: enrichment.urgency_level,
    duration_ms: duration,
  });

  return enrichment;
};

module.exports = { enrichLead };
