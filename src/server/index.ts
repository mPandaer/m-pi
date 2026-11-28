import { startServer } from "./start.js";

try {
  const server = await startServer();
  console.log(JSON.stringify({ level: "info", msg: "m-pi listening", url: server.url }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.close().finally(() => process.exit(0));
    });
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
