import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

// Read-only. Check both versions even when one endpoint is unreachable or has drifted.
export async function checkSpecs(request = fetch) {
  return Promise.all(['v2', 'v3'].map(async version => {
    const pinned = JSON.parse(readFileSync(new URL('../specs/' + version + '.json', import.meta.url), 'utf8'));
    let response, text;
    try {
      response = await request('https://csapi.wellsky.com/client-api-prod/swagger/' + version + '/swagger.json',
        { signal: AbortSignal.timeout(30_000), redirect: 'error' });
      if (!response.ok) return {version, status:'unavailable', reason:'HTTP ' + response.status};
      text = await response.text();
    } catch {
      return {version, status:'unavailable', reason:'connection, timeout or interrupted response'};
    }
    let live;
    try { live = JSON.parse(text); } catch { /* A proxy error page is not a specification. */ }
    if (typeof live?.openapi !== 'string' || !live.paths || typeof live.paths !== 'object' || Array.isArray(live.paths)) {
      return {version, status:'unavailable', reason:'invalid OpenAPI document'};
    }
    return {version, status:isDeepStrictEqual(live, pinned) ? 'match' : 'drift'};
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  for (const {version, status, reason} of await checkSpecs()) {
    if (status === 'match') console.log(version + ': live specification matches pinned snapshot');
    else {
      process.exitCode = 1;
      console.error(version + (status === 'drift'
        ? ': upstream specification changed. Review the diff and provenance before regenerating.'
        : ': comparison unavailable (' + reason + '). Drift unknown.'));
    }
  }
}
