// Deterministic network doubles for safeFetch (no live calls in tests).
import { Readable } from "node:stream";
import type {
  LookupAddress,
  SafeLookup,
  SafeTransport,
  TransportRequest,
} from "@/lib/net/safe-fetch";

export const publicLookup: SafeLookup = async (): Promise<LookupAddress[]> => [
  { address: "93.184.216.34", family: 4 },
];

export function routeTransport(
  routes: Record<string, { status?: number; body: string }>
): SafeTransport & { requests: TransportRequest[] } {
  const requests: TransportRequest[] = [];
  const fn = (async (req: TransportRequest) => {
    requests.push(req);
    const route = routes[req.url.href];
    if (!route) throw new Error(`no route for ${req.url.href}`);
    return {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
      body: Readable.from([Buffer.from(route.body)]),
    };
  }) as SafeTransport & { requests: TransportRequest[] };
  fn.requests = requests;
  return fn;
}
