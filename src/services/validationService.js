const Lead = require("../models/Lead");
const logger = require("../utils/logger");

// ─── Email Regex ─────────────────────────────────────────────────────────────
const EMAIL_REGEX = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/;

// ─── Disposable/Spam email domains ───────────────────────────────────────────
const SPAM_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com",
  "throwaway.email", "yopmail.com", "sharklasers.com", "guerrillamailblock.com",
  "fakeinbox.com", "trashmail.com", "dispostable.com", "mailnull.com",
  "spamgourmet.com", "maildrop.cc", "spam4.me",
]);

// ─── Spam Name Patterns ───────────────────────────────────────────────────────
const SPAM_NAME_PATTERNS = [
  /^test$/i, /^fake$/i, /^asdf/i, /^[a-z]{1,2}$/i,
  /^[0-9]+$/, /^\s*$/, /^anonymous$/i, /^null$/i, /^undefined$/i,
];

// ─── Spam Message Patterns ────────────────────────────────────────────────────
const SPAM_MESSAGE_PATTERNS = [
  /buy cheap/i, /click here/i, /free money/i, /make money fast/i,
  /\bviagra\b/i, /\bcasino\b/i, /\blottery\b/i, /urgent transfer/i,
];

/**
 * Validates a single lead object.
 * Returns { is_valid, failure_reason }
 */
const validateLead = async (lead) => {
  const { email, name, message, company } = lead;

  // ── Required field checks ────────────────────────────────────────────────
  if (!email) {
    return { is_valid: false, failure_reason: "Missing required field: email" };
  }
  if (!name) {
    return { is_valid: false, failure_reason: "Missing required field: name" };
  }

  // ── Email format check ───────────────────────────────────────────────────
  const emailTrimmed = email.trim().toLowerCase();
  if (!EMAIL_REGEX.test(emailTrimmed)) {
    return { is_valid: false, failure_reason: `Invalid email format: ${email}` };
  }

  // ── Disposable/spam email domain check ───────────────────────────────────
  const emailDomain = emailTrimmed.split("@")[1];
  if (SPAM_DOMAINS.has(emailDomain)) {
    return { is_valid: false, failure_reason: `Disposable/spam email domain detected: ${emailDomain}` };
  }

  // ── Spam name check ──────────────────────────────────────────────────────
  const nameTrimmed = (name || "").trim();
  for (const pattern of SPAM_NAME_PATTERNS) {
    if (pattern.test(nameTrimmed)) {
      return { is_valid: false, failure_reason: `Suspicious name detected: "${name}"` };
    }
  }

  // ── Spam message check ───────────────────────────────────────────────────
  if (message) {
    for (const pattern of SPAM_MESSAGE_PATTERNS) {
      if (pattern.test(message)) {
        return { is_valid: false, failure_reason: `Spam message pattern detected` };
      }
    }
  }

  // ── Minimum data quality check ───────────────────────────────────────────
  // Lead must have at least email + name, and ideally one of: company, message, phone
  const hasContext = company || message || lead.phone || lead.website;
  if (!hasContext) {
    return {
      is_valid: false,
      failure_reason: "Lead missing context: requires at least one of company, message, phone, or website",
    };
  }

  return { is_valid: true, failure_reason: null };
};

/**
 * Check if this email already exists in DB (deduplication).
 */
const checkDuplicate = async (email, currentLeadId) => {
  try {
    const existing = await Lead.findOne({
      email: email.trim().toLowerCase(),
      lead_id: { $ne: currentLeadId },
      "validation.is_valid": true,
    });
    return !!existing;
  } catch (err) {
    logger.error("Duplicate check failed", { error: err.message, email });
    return false; // fail open — don't block lead on DB error
  }
};

module.exports = { validateLead, checkDuplicate };
