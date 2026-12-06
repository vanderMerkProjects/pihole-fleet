// Privacy settings, like Pi-hole's Settings → Privacy page: query logging,
// the privacy level and how long the database keeps history.

import type { SettingsDiff } from '../../../shared/types.js';
import type { Selection } from '../../components';
import { type Change, CheckField, Help, NumberField, RadioField, Section, SettingsForm } from './form';

const PATHS = ['dns.queryLogging', 'misc.privacylevel', 'database.DBimport', 'database.maxDBdays', 'database.network.expire'];

export function PrivacyForm({ diff, onApply }: { diff: SettingsDiff; onApply: (changes: Change[], targets: Selection) => void }) {
  return (
    <SettingsForm diff={diff} paths={PATHS} onApply={onApply}>
      <div className="grid-2 form-grid">
        <Section title="Query anonymization (privacy level)">
          <RadioField
            path="misc.privacylevel"
            choices={{
              0: { label: 'Show everything and record everything' },
              1: { label: 'Hide domains' },
              2: { label: 'Hide domains and clients' },
              3: { label: 'Anonymous mode' },
            }}
          />
          <Help>
            The privacy level can be raised without restarting the DNS resolver; lowering it restarts it (done automatically when
            applied).
          </Help>
        </Section>
        <div>
          <Section title="Query logging">
            <CheckField path="dns.queryLogging" label="Log DNS queries and replies" help="Write every query and reply to pihole.log." />
          </Section>
          <Section title="Long-term database">
            <CheckField
              path="database.DBimport"
              label="Load queries from the database on (re)start"
              help="Show the most recent history again after the DNS resolver restarts."
            />
            <NumberField path="database.maxDBdays" label="Keep queries for (days)" help="0 turns storing queries off." />
            <NumberField
              path="database.network.expire"
              label="Keep IP addresses in the network table for (days)"
              help="Addresses (and their host names) older than this are removed from the network overview."
            />
          </Section>
        </div>
      </div>
    </SettingsForm>
  );
}
