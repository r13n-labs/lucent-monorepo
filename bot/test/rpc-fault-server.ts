import { createServer, type Server } from "node:http";

export type RpcFault =
  | "healthy"
  | "stall-after-headers"
  | "truncated-body"
  | "not-json"
  | "http-502"
  /** HTTP 200 with exactly this body, for envelope-shape cases. */
  | { readonly body: string };

const HEALTHY_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { status: "healthy", latestLedger: 100, oldestLedger: 1, ledgerRetentionWindow: 99 },
});

/** Local JSON-RPC endpoint that misbehaves after the response headers have been sent. */
export async function startFaultServer(fault: RpcFault): Promise<{
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}> {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    requests += 1;
    request.resume();
    if (typeof fault === "object") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(fault.body);
    } else if (fault === "healthy") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(HEALTHY_BODY);
    } else if (fault === "http-502") {
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("bad gateway");
    } else if (fault === "not-json") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("<html>upstream error</html>");
    } else {
      response.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
      response.write(HEALTHY_BODY.slice(0, 20));
      if (fault === "truncated-body") setTimeout(() => request.socket.destroy(), 20);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address");
  const { port } = address;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
