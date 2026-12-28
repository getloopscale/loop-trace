import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/** Anything that answers a fetch Request, such as the Hono app `createApp` returns. */
export interface FetchHandler {
  fetch(request: Request): Response | Promise<Response>;
}

/** A running HTTP server over a fetch handler: its origin and how to stop it. */
export interface EngineServer {
  url: string;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * TEST FIXTURE: serve the real engine over a real socket on 127.0.0.1 and a free port, so clients
 * that speak HTTP themselves (the OTLP exporter, the Python SDK in a subprocess) reach it.
 */
export async function serveEngine(app: FetchHandler): Promise<EngineServer> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const body = await readBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) headers.set(key, value.join(", "));
        }
        const hasBody = req.method !== "GET" && req.method !== "HEAD" && body.length > 0;
        const answer = await app.fetch(
          new Request(`http://127.0.0.1${req.url ?? "/"}`, {
            method: req.method ?? "GET",
            headers,
            ...(hasBody ? { body } : {}),
          }),
        );
        res.writeHead(answer.status, Object.fromEntries(answer.headers));
        res.end(Buffer.from(await answer.arrayBuffer()));
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`engine fixture failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
