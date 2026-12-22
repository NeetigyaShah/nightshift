/** Small operator-script client. The unattended runtime keeps its own repository-bound clients. */
export function githubRest(token: string | undefined, fetcher: typeof fetch = fetch) {
  if (!token || !/^github_pat_[A-Za-z0-9_]{20,500}$/.test(token)) throw new Error('GH_TOKEN must hold a fine-grained personal access token');
  return async (path: string, body?: object): Promise<unknown> => {
    const response = await fetcher(`https://api.github.com${path}`, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      await response.body?.cancel();
      const wait = response.headers.get('retry-after');
      throw new Error(`GitHub ${response.status} for ${path.split('?')[0]}${wait ? `; retry after ${wait}s` : ''}`);
    }
    return response.json();
  };
}
export type GitHubRest = ReturnType<typeof githubRest>;
