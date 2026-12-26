import dotenv from "dotenv";
dotenv.config();

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || "0.0.0.0",
  jwtSecret: process.env.JWT_SECRET || "mirro-dev-secret-change-in-prod",
  databaseUrl: process.env.DATABASE_URL || "",
  redisUrl: process.env.REDIS_URL || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  groqApiKey: process.env.GROQ_API_KEY || "",
  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS !== "false",
  compactionThreshold: Number(process.env.COMPACTION_THRESHOLD || 50),
  corsOrigin: process.env.CORS_ORIGIN || "*",
};
