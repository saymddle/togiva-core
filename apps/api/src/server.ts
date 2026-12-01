import { createApi } from "./bootstrap.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { app, db } = createApi(config);
await app.listen({ port: config.port, host: "0.0.0.0" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await app.close();
    await db.close();
    process.exit(0);
  });
}
