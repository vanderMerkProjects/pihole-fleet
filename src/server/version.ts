// Which build this is, and whether GitHub has a newer one. Images are built
// from every commit on main (and from tags), with the commit baked in. A
// development build has none, and is never compared.

import { fetch as undiciFetch } from 'undici';
import { REPO, REPO_URL as SITE } from '../shared/repo.js';
import type { VersionView } from '../shared/types.js';

const API = `https://api.github.com/repos/${REPO}`;
const FRESH_MS = 12 * 3600_000;
// After a failed check, such as without internet access.
const RETRY_MS = 3600_000;

export interface BuildInfo {
  // Full commit hash; null for a development build.
  commit: string | null;
  // The tag the image was built from, such as v1.2.0; null for one from main.
  tag: string | null;
  // Whether GitHub may be asked for newer versions.
  check: boolean;
}

export function buildInfo(env: NodeJS.ProcessEnv): BuildInfo {
  const commit = (env.PF_COMMIT ?? '').trim();
  const tag = (env.PF_VERSION ?? '').trim();
  return {
    commit: /^[0-9a-f]{40}$/.test(commit) ? commit : null,
    tag: /^v[0-9][\w.-]{0,60}$/.test(tag) ? tag : null,
    check: env.UPDATE_CHECK !== 'false',
  };
}

// A tag such as v1.2.0 or v1.2.0-rc1 as a number to compare; null for others.
function release(tag: string): { order: number; pre: boolean } | null {
  const [core = '', ...pre] = tag.split('-');
  const parts = core.replace(/^v/, '').split('.');
  if (parts.length !== 3 || !parts.every((p) => /^\d{1,5}$/.test(p))) return null;
  return { order: parts.reduce((sum, p) => sum * 100_000 + Number(p), 0), pre: pre.length > 0 };
}

// Whether release tag `a` comes before `b`; null when that can't be told.
function isOlder(a: string, b: string): boolean | null {
  const [x, y] = [release(a), release(b)];
  if (!x || !y) return null;
  if (x.order !== y.order) return x.order < y.order;
  // A pre-release comes before its release; two of them aren't compared.
  return x.pre && y.pre ? null : x.pre;
}

type GetJson = (url: string) => Promise<unknown>;

const getJson: GetJson = async (url) => {
  const res = await undiciFetch(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'pihole-fleet' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`GitHub answered HTTP ${res.status}`);
  }
  return res.json();
};

export class VersionChecker {
  private cached: { until: number; view: Promise<VersionView> } | null = null;

  constructor(
    private readonly build: BuildInfo,
    private readonly get: GetJson = getJson,
    private readonly now: () => number = Date.now
  ) {}

  view(): Promise<VersionView> {
    const { commit, tag, check } = this.build;
    const base: VersionView = { name: tag ?? commit?.slice(0, 7) ?? null, state: 'unknown', behind: null, url: SITE };
    if (!commit || !check) return Promise.resolve(base);
    if (this.cached && this.cached.until > this.now()) return this.cached.view;
    const entry = { until: this.now() + FRESH_MS, view: Promise.resolve(base) };
    entry.view = this.compare(base, commit, tag).catch(() => {
      entry.until = this.now() + RETRY_MS;
      return base;
    });
    this.cached = entry;
    return entry.view;
  }

  private async compare(base: VersionView, commit: string, tag: string | null): Promise<VersionView> {
    if (tag) {
      const latest = (await this.get(`${API}/releases/latest`)) as { tag_name?: unknown };
      if (typeof latest.tag_name !== 'string') return base;
      if (latest.tag_name === tag) return { ...base, state: 'current' };
      // This build can be newer than the latest release, before that is out.
      const older = isOlder(tag, latest.tag_name);
      if (older === null) return base;
      return older ? { ...base, state: 'outdated', url: `${SITE}/releases` } : { ...base, state: 'current' };
    }
    const diff = (await this.get(`${API}/compare/${commit}...main?per_page=1`)) as { ahead_by?: unknown };
    if (typeof diff.ahead_by !== 'number') return base;
    return diff.ahead_by === 0
      ? { ...base, state: 'current' }
      : { ...base, state: 'outdated', behind: diff.ahead_by, url: `${SITE}/compare/${commit}...main` };
  }
}
