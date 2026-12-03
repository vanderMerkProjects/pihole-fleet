import type {
  AuthSettingsView,
  BackupDestinationInput,
  BackupPolicyInput,
  BackupSettingsView,
  CfAccessInput,
  InstanceInput,
  InstanceView,
  LocalLoginInput,
  OidcInput,
} from '../../shared/types.js';
import type { Session } from '../auth/session.js';

// A refusal to show the user, with its HTTP status.
export class AdminError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

// What the Sign-in and Instances pages can do. Implemented by the Runtime,
// which owns the stored settings and rebuilds what a change affects.
export interface AdminApi {
  authView(cfToken: string | undefined): Promise<AuthSettingsView>;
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
}
