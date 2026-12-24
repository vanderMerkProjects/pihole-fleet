// The routes API tokens may use, with what they need and what they take.
// Routers register their token-usable routes through `documented()`, which
// adds the route to the router and to this registry. The /api/v1 guard lets
// a token through only to a route found here, with the scope listed for it,
// and the OpenAPI document is built from the same entries: a route that
// isn't registered here is neither reachable with a token nor documented.

import type { NextFunction, Request, Response, Router } from 'express';
import type { z } from 'zod';
import type { ApiScope } from '../../shared/api.js';

export type ApiMethod = 'get' | 'post' | 'put' | 'delete';

export interface ApiQueryParam {
  name: string;
  description: string;
  required?: boolean;
}

export type ApiSuccess = 200 | 201 | 202;

export interface ApiRouteDoc {
  scope: ApiScope;
  summary: string;
  description?: string;
  body?: z.ZodType;
  query?: ApiQueryParam[];
  // A read that takes `?site=`.
  bySite?: boolean;
  // What a successful answer is; JSON when not given.
  response?: 'json' | 'zip' | 'ndjson' | 'binary';
  // Its status, or each status it can answer with; 200 when not given.
  status?: ApiSuccess | ApiSuccess[];
}

export interface ApiRoute extends ApiRouteDoc {
  method: ApiMethod;
  // Express syntax: segments, `:param` for one path segment.
  path: string;
  tag: string;
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;

interface Compiled {
  route: ApiRoute;
  // Path segments; null stands for a `:param`, which matches any one segment.
  segments: (string | null)[];
}

// "/a/b/" → ["a", "b"]: a trailing slash matches, as Express does by default.
function segmentsOf(path: string): string[] {
  const parts = path.split('/').slice(1);
  return parts.at(-1) === '' ? parts.slice(0, -1) : parts;
}

function matches(pattern: (string | null)[], path: string[]): boolean {
  return pattern.length === path.length && pattern.every((seg, i) => (seg === null ? Boolean(path.at(i)) : seg === path.at(i)));
}

export class ApiRegistry {
  private readonly compiled: Compiled[] = [];

  get routes(): ApiRoute[] {
    return this.compiled.map((c) => c.route);
  }

  add(route: ApiRoute): void {
    if (!route.path.startsWith('/')) throw new Error(`API route path must start with "/": ${route.path}`);
    if (this.compiled.some((c) => c.route.method === route.method && c.route.path === route.path)) {
      throw new Error(`API route ${route.method.toUpperCase()} ${route.path} is registered twice`);
    }
    this.compiled.push({ route, segments: segmentsOf(route.path).map((seg) => (seg.startsWith(':') ? null : seg)) });
  }

  // The registered route for a request method and path (relative to /api/v1).
  match(method: string, path: string): ApiRoute | null {
    const m = method.toLowerCase() === 'head' ? 'get' : method.toLowerCase();
    const segments = segmentsOf(path);
    return this.compiled.find((c) => c.route.method === m && matches(c.segments, segments))?.route ?? null;
  }
}

// Registers routes on `r` and, with their documentation, in the registry.
export function documented(r: Router, registry: ApiRegistry, tag: string) {
  const add =
    (method: ApiMethod) =>
    (path: string, doc: ApiRouteDoc, ...handlers: Handler[]): void => {
      registry.add({ ...doc, method, path, tag });
      switch (method) {
        case 'get':
          r.get(path, ...handlers);
          break;
        case 'post':
          r.post(path, ...handlers);
          break;
        case 'put':
          r.put(path, ...handlers);
          break;
        case 'delete':
          r.delete(path, ...handlers);
          break;
      }
    };
  return { get: add('get'), post: add('post'), put: add('put'), delete: add('delete') };
}
