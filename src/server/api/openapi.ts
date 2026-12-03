// The OpenAPI 3.1 document for /api/v1, built from the route registry (the
// same entries the token check uses) and the routes' own zod schemas.

import { z } from 'zod';
import { API_SCOPE_INFO } from '../../shared/api.js';
import type { ApiRegistry, ApiRoute } from './registry.js';

type Json = Record<string, unknown>;

const MEDIA: Record<NonNullable<ApiRoute['response']>, string> = {
  json: 'application/json',
  zip: 'application/zip',
  ndjson: 'application/x-ndjson',
  binary: 'application/octet-stream',
};

function bodySchema(schema: z.ZodType): Json {
  // What a client sends: defaults may be left out, transforms run after.
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Json;
  delete json.$schema;
  return json;
}

const errorResponse = (description: string): Json => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

function operation(route: ApiRoute): Json {
  const params: Json[] = [];
  for (const seg of route.path.split('/')) {
    if (seg.startsWith(':')) params.push({ name: seg.slice(1), in: 'path', required: true, schema: { type: 'string' } });
  }
  for (const q of route.query ?? []) {
    params.push({ name: q.name, in: 'query', required: q.required ?? false, description: q.description, schema: { type: 'string' } });
  }
  const scope = API_SCOPE_INFO.find((s) => s.scope === route.scope);
  const op: Json = {
    tags: [route.tag],
    summary: route.summary,
    description: [route.description, `Needs the \`${route.scope}\` scope${scope ? ` (${scope.label})` : ''}.`].filter(Boolean).join('\n\n'),
    operationId: `${route.method}${route.path.replace(/[/:-](\w)/g, (_m, c: string) => c.toUpperCase()).replace(/\W/g, '')}`,
    'x-scope': route.scope,
    responses: {
      [String(route.status ?? 200)]: { description: route.status === 202 ? 'Accepted' : route.status === 201 ? 'Created' : 'OK', content: { [MEDIA[route.response ?? 'json']]: {} } },
      400: errorResponse('Invalid request'),
      401: errorResponse('No token, or an unknown or expired one'),
      403: errorResponse('The token lacks the scope this route needs'),
    },
  };
  if (params.length) op.parameters = params;
  if (route.body) op.requestBody = { required: true, content: { 'application/json': { schema: bodySchema(route.body) } } };
  return op;
}

export function buildOpenApi(registry: ApiRegistry): Json {
  const paths = new Map<string, Map<string, Json>>();
  for (const route of registry.routes) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    const ops = paths.get(path) ?? new Map<string, Json>();
    ops.set(route.method, operation(route));
    paths.set(path, ops);
  }
  const tags = [...new Set(registry.routes.map((r) => r.tag))].map((name) => ({ name }));
  return {
    openapi: '3.1.0',
    info: {
      title: 'Pi-hole Fleet API',
      version: '1',
      description:
        'Send an API token as `Authorization: Bearer pft_…`. Each route needs one scope. ' +
        'Tokens are made on the API tokens page or set in the config file.\n\n' +
        API_SCOPE_INFO.map((s) => `- \`${s.scope}\`: ${s.description}`).join('\n'),
    },
    // Relative: resolved against wherever the document is fetched from.
    servers: [{ url: '/api/v1' }],
    tags,
    security: [{ token: [] }],
    components: {
      securitySchemes: { token: { type: 'http', scheme: 'bearer', description: 'An API token (pft_…)' } },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' }, issues: { type: 'array', items: { type: 'string' } } }, required: ['error'] },
      },
    },
    paths: Object.fromEntries([...paths].map(([path, ops]) => [path, Object.fromEntries(ops)])),
  };
}
