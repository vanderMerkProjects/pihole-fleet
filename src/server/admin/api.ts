import type { ApiTokenConfig } from '../api/tokens.js';
import type {
  AuthSettingsView,
  BackupDestinationInput,
  BackupPolicyInput,
  BackupSettingsView,
  CfAccessInput,
  CompanionEndpointInput,
  CompanionSettingsView,
  CompanionTargetInput,
  InstanceInput,
  InstanceView,
  LocalLoginInput,
  OidcInput,
  PrometheusStatusView,
  SiteSettingsInput,
  SiteSettingsView,
} from '../../shared/types.js';
import type { ApiTokenCreated, ApiTokenInput, ApiTokenSettingsView, ApiTokenUpdate } from '../../shared/api.js';
import type { Session } from '../auth/session.js';
import type { Via } from '../auth/warnings.js';

// A refusal to show the user, with its HTTP status.
export class AdminError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export type ChangedBy = Pick<Session, 'u'> & {
  // Set when an API token asks: checked again when the change is made.
  token?: ApiTokenConfig | undefined;
};

// What the Sign-in and Instances pages can do. Implemented by the Runtime,
// which owns the stored settings and rebuilds what a change affects.
export interface AdminApi {
  authView(cfToken: string | undefined, via?: Via): Promise<AuthSettingsView>;
  saveLocal(input: LocalLoginInput, session: Session): Promise<void>;
  removeLocal(session: Session): Promise<void>;
  // Stores an SSO configuration as pending; it is switched on by a
  // successful test sign-in.
  saveOidc(input: OidcInput, session: Session): Promise<void>;
  cancelOidc(): void;
  removeOidc(session: Session): Promise<void>;
  // Switched on only when this request itself carries a valid Access token
  // for these settings.
  saveCfAccess(input: CfAccessInput, cfToken: string | undefined, session: Session): Promise<void>;
  removeCfAccess(session: Session): Promise<void>;
  setNoLogin(enabled: boolean, session: Session): Promise<void>;

  instances(): InstanceView[];
  testInstance(input: InstanceInput): Promise<void>;
  addInstance(input: InstanceInput, session: Session): Promise<void>;
  updateInstance(name: string, input: InstanceInput, session: Session): Promise<void>;
  removeInstance(name: string, session: Session): Promise<void>;

  siteSettings(): SiteSettingsView;
  // Site changes also come from API tokens, so they take only who made them.
  saveSiteSettings(input: SiteSettingsInput, by: ChangedBy): Promise<void>;
  // Returns the new site's id.
  addSite(name: string, by: ChangedBy): Promise<string>;
  renameSite(id: string, name: string, by: ChangedBy): Promise<void>;
  // Only an empty site that nothing else refers to.
  removeSite(id: string, by: ChangedBy): Promise<void>;
  // Also for instances from the environment.
  setInstanceSite(instance: string, site: string, by: ChangedBy): Promise<void>;

  backupSettings(): BackupSettingsView;
  // Writes, lists and deletes a marker file with these settings. `id` names
  // the stored destination whose credentials fill in the ones left out.
  testBackupDestination(input: BackupDestinationInput, id?: string): Promise<void>;
  addBackupDestination(input: BackupDestinationInput, session: Session): Promise<void>;
  updateBackupDestination(id: string, input: BackupDestinationInput, session: Session): Promise<void>;
  // Backups already stored there are left in place.
  removeBackupDestination(id: string, session: Session): Promise<void>;
  saveBackupPolicy(input: BackupPolicyInput, session: Session): Promise<void>;
  // Turns the built-in DATA_DIR/backups destination on or off (its backups stay).
  setBuiltInDestination(enabled: boolean, session: Session): Promise<void>;

  companionSettings(): CompanionSettingsView;
  // Reads the endpoint once with these settings. `name` names the stored
  // endpoint whose credentials fill in the ones left out.
  testCompanion(input: CompanionEndpointInput, name?: string): Promise<void>;
  addCompanion(input: CompanionEndpointInput, session: Session): Promise<void>;
  updateCompanion(name: string, input: CompanionEndpointInput, session: Session): Promise<void>;
  removeCompanion(name: string, session: Session): Promise<void>;
  // Whether the server that is set answers now; null when none is set.
  prometheusStatus(): Promise<PrometheusStatusView | null>;
  testPrometheus(input: CompanionTargetInput): Promise<void>;
  savePrometheus(input: CompanionTargetInput, session: Session): Promise<void>;
  // Refused while stored endpoints read from it.
  removePrometheus(session: Session): Promise<void>;

  apiTokens(): ApiTokenSettingsView;
  // Returns the token itself, which is not stored and can't be shown again.
  createApiToken(input: ApiTokenInput, session: Session): Promise<ApiTokenCreated>;
  // Name, scopes and sites; the token's value stays the same.
  updateApiToken(name: string, input: ApiTokenUpdate, session: Session): Promise<void>;
  // A new value with the same access and end date; the old one stops at once.
  replaceApiToken(name: string, revision: string, session: Session): Promise<ApiTokenCreated>;
  removeApiToken(name: string, session: Session): Promise<void>;
}
