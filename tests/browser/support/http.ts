// Chain nodes are reached over HTTP; tests answer requests per origin instead of the network.
type Route = (request: Request) => Response | Promise<Response>;
const routes = new Map<string, Route>();
const realFetch = globalThis.fetch.bind(globalThis);

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const origin = new URL(request.url).origin;
  const route = routes.get(origin);
  if (route) return route(request);
  // Vite and Vitest's own module and asset requests still reach the dev server; nothing else
  // may leave the test.
  if (origin === location.origin) return realFetch(input, init);
  throw new TypeError(`Test made an unrouted request to ${request.url}`);
};

export function serveOrigin(origin: string, route: Route): void {
  routes.set(new URL(origin).origin, route);
}

export function resetHttp(): void {
  routes.clear();
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
