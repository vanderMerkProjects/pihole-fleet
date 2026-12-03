import { useCallback, useEffect, useState } from 'react';
import { API_SCOPE_INFO } from '../../shared/api.js';
import { getJson } from '../api';
import { ErrorBox, useBusy } from '../components';

interface Param {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  description?: string;
}

interface Operation {
  tags: string[];
  summary: string;
  description?: string;
  'x-scope': string;
  parameters?: Param[];
  requestBody?: { content: { 'application/json': { schema: unknown } } };
  // One success status (200, 201 or 202), then the errors.
  responses: Record<string, { description: string; content: Record<string, unknown> }>;
}

interface OpenApiDoc {
  servers: { url: string }[];
  tags: { name: string }[];
  paths: Record<string, Record<string, Operation>>;
}

interface Op {
  method: string;
  path: string;
  op: Operation;
}

function successOf(op: Operation): string {
  const [status, r] = Object.entries(op.responses).find(([s]) => s.startsWith('2')) ?? [];
  return r ? `Answers ${status ?? ''} with ${Object.keys(r.content).join(', ')}` : '';
}

function curl(server: string, o: Op): string {
  const lines = [`curl -H "Authorization: Bearer $PF_TOKEN"`];
  if (o.method !== 'get') lines.push(`  -X ${o.method.toUpperCase()} -H "Content-Type: application/json" -d '{…}'`);
  lines.push(`  ${server}${o.path}`);
  return lines.join(' \\\n');
}

// The token API (/api/v1), rendered from its OpenAPI document.
export function ApiDocs() {
  const [doc, setDoc] = useState<OpenApiDoc | null>(null);
  const { error, run } = useBusy();

  const load = useCallback(async () => {
    const d = await run(() => getJson<OpenApiDoc>('/api/openapi.json'));
    if (d) setDoc(d);
  }, [run]);
  useEffect(() => {
    void load();
  }, [load]);

  // This page's own address: BASE_URL may be unset (localhost) or another name.
  const server = `${window.location.origin}/api/v1`;
  const ops: Op[] = doc
    ? Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ method, path, op })))
    : [];

  return (
    <>
      <header className="page-head">
        <h1>API docs</h1>
        <a href="/api/openapi.json" download="pihole-fleet-openapi.json">
          OpenAPI document
        </a>
      </header>
      <ErrorBox error={error} />
      <div className="card">
        <p>
          The API lives at <span className="mono">{server}</span>. Send an API token with every request:
        </p>
        <pre className="code">{`curl -H "Authorization: Bearer pft_…" ${server}/status`}</pre>
        <p className="small muted">
          Tokens are made on the API tokens page (or set in the config file). Each route needs one of these scopes:
        </p>
        <table>
          <tbody>
            {API_SCOPE_INFO.map((s) => (
              <tr key={s.scope}>
                <td className="mono nowrap">{s.scope}</td>
                <td>{s.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {doc?.tags.map((tag) => (
        <section key={tag.name}>
          <h2>{tag.name}</h2>
          <div className="card api-ops">
            {ops
              .filter((o) => o.op.tags.includes(tag.name))
              .map((o) => (
                <details key={`${o.method} ${o.path}`} className="api-op">
                  <summary>
                    <span className={`method ${o.method}`}>{o.method.toUpperCase()}</span>
                    <span className="mono">{o.path}</span>
                    <span className="muted">{o.op.summary}</span>
                    <span className="tag">{o.op['x-scope']}</span>
                  </summary>
                  <div className="api-op-body">
                    {/* Markdown in the document; shown as plain text. */}
                    {o.op.description && <p className="pre small">{o.op.description.replaceAll('`', '')}</p>}
                    {o.op.parameters && (
                      <table>
                        <tbody>
                          {o.op.parameters.map((p) => (
                            <tr key={`${p.in}:${p.name}`}>
                              <td className="mono nowrap">{p.name}</td>
                              <td className="muted nowrap">
                                {p.in}
                                {p.required ? ', required' : ''}
                              </td>
                              <td>{p.description ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {o.op.requestBody && (
                      <>
                        <div className="small muted">Request body (JSON Schema)</div>
                        <pre className="code">{JSON.stringify(o.op.requestBody.content['application/json'].schema, null, 2)}</pre>
                      </>
                    )}
                    <div className="small muted">{successOf(o.op)}</div>
                    <pre className="code">{curl(server, o)}</pre>
                  </div>
                </details>
              ))}
          </div>
        </section>
      ))}
    </>
  );
}
