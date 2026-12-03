import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../app.js";
import { buildMagpieStatus, probeMagpie, type MagpieRuntime } from "../magpie/status.js";
import { countForeignProviders } from "../pi-config.js";

export function registerMagpieRoutes(app: FastifyInstance, deps: AppDeps): void {
  const runtime: MagpieRuntime = deps.magpieRuntime ?? { proxyPort: null };
  app.get("/api/magpie", async (request) => {
    const { config } = deps;
    const probe = config.magpie ? await probeMagpie(config.magpie) : null;
    return buildMagpieStatus({
      config,
      runtime,
      probe,
      requestHost: request.headers.host ?? "",
      foreignProviders: countForeignProviders(config.piAgentDir),
    });
  });
}
