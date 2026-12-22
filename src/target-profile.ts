import { readdir, readFile } from 'node:fs/promises';
import { record, utc, type TriageConfig } from './issue-triage-config.ts';
import type { GitHubRest } from './github-rest.ts';

export type TargetProfile = { source: string; target: string } & Pick<TriageConfig, 'commit' | 'evidence' | 'policy'>;
const slug = /^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i;

const directory = new URL('../targets/', import.meta.url);

/** Selects a reviewed file from targets/ by name; a caller never supplies a path. Field contents are validated again by validateTriageConfig before use. */
export async function readProfile(name: string): Promise<TargetProfile> {
  const file = (await readdir(directory)).find(entry => entry === `${name}.json`);
  if (!file) throw new Error('Unknown target; add its reviewed JSON file to targets/');
  const value = record(JSON.parse(await readFile(new URL(file, directory), 'utf8')));
  if (!value || typeof value.source !== 'string' || typeof value.target !== 'string' || !slug.test(value.source) || !slug.test(value.target) ||
      value.source.toLowerCase() === value.target.toLowerCase()) throw new Error('Invalid target profile');
  return value as TargetProfile;
}

/** Writes are allowed only in a fork of the named source that the token's owner owns. */
export async function ownedFork(api: GitHubRest, profile: TargetProfile) {
  const user = record(await api('/user')), repo = record(await api(`/repos/${profile.target}`));
  const owner = record(repo?.owner), parent = record(repo?.parent);
  const createdAt = utc(repo?.created_at);
  const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
  if (!user || user.type !== 'User' || typeof user.login !== 'string' || !Number.isSafeInteger(user.id)) throw new Error('Token has no personal owner');
  if (!repo || !same(repo.full_name, profile.target) || owner?.id !== user.id || repo.fork !== true || !same(parent?.full_name, profile.source) ||
      repo.archived === true || repo.has_issues !== true || !Number.isSafeInteger(repo.id) || !createdAt) throw new Error(`${profile.target} must be your own fork of ${profile.source} with Issues enabled`);
  return { login: user.login, userId: String(user.id), repositoryId: String(repo.id), createdAt };
}
