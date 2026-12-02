// The real sync resource handlers against a fake client: DNS reads must not
// mistake a bad response for "no records", and deletions are verified.

import { describe, expect, it } from 'vitest';
import { PiholeApiError } from '../../src/server/pihole/client.js';
import { handlerFor } from '../../src/server/sync/resources.js';
import type { PiDomain } from '../../src/shared/types.js';

const DEFAULT_GROUP = { id: 0, name: 'Default', comment: null, enabled: true };

function domain(name: string): PiDomain {
  return { id: 1, domain: name, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true };
}

// Pi-hole's batch delete: 204 when something was deleted, 404 when nothing was.
function domainClient(present: string[], opts: { ignore?: string[] } = {}) {
  let domains = present.map(domain);
  return {
    name: 'fake',
    getGroups: async () => [DEFAULT_GROUP],
    getDomains: async () => domains,
    deleteDomains: async (items: { domain: string }[]) => {
      const before = domains.length;
      const gone = new Set(items.map((i) => i.domain).filter((d) => !opts.ignore?.includes(d)));
      domains = domains.filter((d) => !gone.has(d.domain));
      if (domains.length === before) throw new PiholeApiError('{"took":0.001}', 404);
    },
  };
}

const value = (name: string) => ({ domain: name, type: 'deny', kind: 'exact', comment: null, groups: ['Default'], enabled: true });

describe('sync resource handlers', () => {
  it('reject a DNS record response without the record list', async () => {
    const hosts = handlerFor('dnsHosts');
    const answer = (config: unknown) => ({ name: 'fake', getConfigElement: async () => ({ config }) });
    await expect(hosts.read(answer({ dns: {} }) as never)).rejects.toThrow(/no dns.hosts list/);
    await expect(hosts.read(answer({ dns: { hosts: 'oops' } }) as never)).rejects.toThrow(/no dns.hosts list/);
    await expect(hosts.read(answer({}) as never)).rejects.toThrow();
    const ok = await hosts.read(answer({ dns: { hosts: ['10.0.0.5 nas.lan'] } }) as never);
    expect([...ok.keys()]).toEqual(['nas.lan']);
    await expect(handlerFor('dnsCnames').read(answer({ dns: { cnameRecords: null } }) as never)).rejects.toThrow(/cnameRecords/);
  });

  it('fail a deletion that Pi-hole did not carry out', async () => {
    const c = domainClient(['a.example', 'b.example'], { ignore: ['b.example'] });
    await expect(handlerFor('domains').apply(c as never, [], [value('a.example'), value('b.example')])).rejects.toThrow(
      /1 domain\(s\) could not be deleted: deny\/exact\/b.example/
    );
  });

  it('accept a 404 when everything to delete is already gone', async () => {
    const c = domainClient([]);
    await expect(handlerFor('domains').apply(c as never, [], [value('a.example')])).resolves.toBeUndefined();
  });
});
