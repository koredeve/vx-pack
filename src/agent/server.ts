import http from "node:http";
import os from "node:os";
import { hostServiceRuntime, type HostServiceRuntime } from "virtax";
import { collectHostTelemetry, formatPrometheusMetrics } from "./smaps.js";

export interface AgentServerOptions {
  port?: number;
  host?: string;
  workerName?: string;
  procRoot?: string;
  hostServiceMode?: boolean;
}

function parseListenAddress(listen: string, fallbackHost: string, fallbackPort: number): {
  host: string;
  port: number;
} {
  const idx = listen.lastIndexOf(":");
  if (idx > 0) {
    const h = listen.slice(0, idx).replace(/^\[|\]$/g, "");
    const p = Number(listen.slice(idx + 1));
    if (Number.isFinite(p) && p > 0) return { host: h || fallbackHost, port: p };
  }
  return { host: fallbackHost, port: fallbackPort };
}

export async function startAgentServer(options: AgentServerOptions = {}): Promise<{
  server: http.Server;
  port: number;
  hostService: boolean;
  close: () => Promise<void>;
}> {
  let host = options.host ?? "0.0.0.0";
  let port = options.port ?? 9108;
  const workerName = options.workerName ?? process.env.VIRTAX_NODE_NAME ?? os.hostname();
  const procRoot = options.procRoot ?? "/proc";

  let runtime: HostServiceRuntime | undefined;
  if (options.hostServiceMode) {
    runtime = await hostServiceRuntime();
    const parsed = parseListenAddress(runtime.listen, host, port);
    host = parsed.host;
    port = parsed.port;
  }

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];

    if (url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          workerName,
          hostService: Boolean(runtime),
        }),
      );
      return;
    }

    if (url === "/self") {
      if (!runtime) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not running in --host-service mode" }));
        return;
      }
      const rawIp = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "";
      const machine = await runtime.whoIs(rawIp);
      if (!machine) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no machine at ${rawIp}` }));
        return;
      }
      const sample = await collectHostTelemetry(workerName, procRoot);
      const mem = sample.machines[machine.id];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          machineId: machine.id,
          name: machine.name,
          on: machine.on,
          workerCowRatio: sample.cowRatio,
          memory: mem ?? null,
        }),
      );
      return;
    }

    if (url === "/telemetry") {
      try {
        const sample = await collectHostTelemetry(workerName, procRoot);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(sample));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (url === "/metrics") {
      try {
        const sample = await collectHostTelemetry(workerName, procRoot);
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
        res.end(formatPrometheusMetrics(sample));
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`# error: ${(err as Error).message}\n`);
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        server,
        port: boundPort,
        hostService: Boolean(runtime),
        close: async () => {
          runtime?.close();
          await new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res())),
          );
        },
      });
    });
  });
}
