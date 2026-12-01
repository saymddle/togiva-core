import type { IncomingMessage, ServerResponse } from "node:http";
import { createApi } from "./bootstrap.js";
import { loadConfig } from "./config.js";

/**
 * Serverless entry (Vercel Node.js function). One Fastify instance per warm
 * function instance; requests are handed to Fastify's own HTTP handler.
 * Keep DATABASE_POOL_MAX small here and point DATABASE_URL at the Supabase
 * transaction pooler (port 6543).
 */
const { app } = createApi(loadConfig(), { applicationName: "togiva-api-vercel" });
const ready = app.ready();

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await ready;
  app.server.emit("request", req, res);
}
