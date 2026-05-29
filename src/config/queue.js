const { Queue } = require("bullmq");
const logger = require("../utils/logger");

const redisConnection = {
  host: process.env.REDIS_HOST || "localhost",
  port: parseInt(process.env.REDIS_PORT || "6379"),
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
};

const QUEUE_NAME = "lead-processing";

const leadQueue = new Queue(QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: parseInt(process.env.MAX_RETRY_ATTEMPTS || "3"),
    backoff: {
      type: "exponential",
      delay: parseInt(process.env.RETRY_DELAY_MS || "5000"),
    },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  },
});

leadQueue.on("error", (err) => {
  logger.error("BullMQ Queue error", { error: err.message });
});

logger.info(`BullMQ queue initialized: ${QUEUE_NAME}`);

module.exports = { leadQueue, redisConnection, QUEUE_NAME };
