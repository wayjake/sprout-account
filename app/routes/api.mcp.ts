import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createSproutMcpServer } from "~/.server/mcp";
import type { Route } from "./+types/api.mcp";

/**
 * The MCP endpoint (`/mcp`, streamable HTTP) — see `app/.server/mcp.ts` for why
 * it lives in the app server rather than in a process of its own.
 *
 * Stateless: a new server and transport per request, JSON responses rather
 * than SSE. Every tool reads its state from the database, so there is nothing
 * for an MCP session to hold.
 *
 * The tools read arbitrary PDFs off this machine by path, so the endpoint
 * answers loopback callers only. An agent's HTTP client sends no `Origin`; a
 * web page always does, so any foreign `Origin` is refused, and the `Host`
 * check closes the DNS-rebinding route where a page on a hostile domain
 * resolves that domain to 127.0.0.1.
 */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function refuse(request: Request): Response | null {
  const host = request.headers.get("host");
  if (host && !LOOPBACK.has(hostnameOf(`http://${host}`) ?? "")) {
    return new Response("Forbidden host", { status: 403 });
  }
  const origin = request.headers.get("origin");
  if (origin && !LOOPBACK.has(hostnameOf(origin) ?? "")) {
    return new Response("Forbidden origin", { status: 403 });
  }
  return null;
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

async function handle(request: Request): Promise<Response> {
  const refused = refuse(request);
  if (refused) return refused;
  const origin = new URL(request.url).origin;
  const server = createSproutMcpServer(origin);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

/**
 * POST only. A stateless server has no session to push notifications through,
 * so the GET stream would sit open with nothing ever written to it, and there
 * is no session for DELETE to end. 405 is what tells a client to stop asking.
 */
const postOnly = () =>
  new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });

export async function loader() {
  return postOnly();
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") return postOnly();
  return handle(request);
}
