const rateLimit = require("express-rate-limit");
const logger = require("../utils/logger");

// ─── Rate Limiters ────────────────────────────────────────────────────────────

// General API rate limit
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
});

// Strict limit for webhook ingestion
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60,
  message: { error: "Webhook rate limit exceeded. Max 60 leads/minute." },
});

// ─── Request Logger Middleware ────────────────────────────────────────────────
const requestLogger = (req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - start;
    const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
    logger[level](`${req.method} ${req.originalUrl}`, {
      status: res.statusCode,
      duration_ms: duration,
      ip: req.ip,
    });
  });
  next();
};

// ─── 404 Handler ──────────────────────────────────────────────────────────────
const notFound = (req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
};

// ─── Global Error Handler ─────────────────────────────────────────────────────
const errorHandler = (err, req, res, next) => {
  logger.error("Unhandled error", { error: err.message, stack: err.stack, path: req.path });
  res.status(err.status || 500).json({
    error: err.message || "Internal server error",
    ...(process.env.NODE_ENV !== "production" && { stack: err.stack }),
  });
};

module.exports = { apiLimiter, webhookLimiter, requestLogger, notFound, errorHandler };
