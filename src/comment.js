// Sticky pull request comment, identified by a hidden marker on its first line.
export const MARKER = '<!-- driftverk-preview -->';
const BOT_LOGIN = 'github-actions[bot]';

// Only plain https URLs without credentials are safe to post.
export function safeUrl(value) {
  if (typeof value !== 'string' || !value || /[<>\s]/.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function expandMarker(value, sha) {
  if (sha === undefined) return String(value ?? '');
  const cleanSha = typeof sha === 'string' ? sha.trim() : '';
  return String(value ?? '').replaceAll('{sha}', cleanSha);
}

export function normalizeMarker(value, sha) {
  const marker = expandMarker(value, sha).trim();
  if (!marker) return MARKER;
  if (/[\r\n]/.test(marker)) throw new Error('comment-marker must be a single line');
  return marker;
}

export function normalizeMarkerPrefix(value, sha) {
  const raw = expandMarker(value, sha);
  if (!raw.trim()) return '';
  if (/[\r\n]/.test(raw)) throw new Error('comment-marker-prefix must be a single line');
  return raw;
}

export function parsePortLabels(value) {
  const labels = new Map();
  if (!value) return labels;
  if (value instanceof Map) return new Map(value);
  for (const raw of String(value).split(/[,\n]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq === -1) throw new Error(`Invalid port-labels entry "${entry}": use port=Label`);
    const portStr = entry.slice(0, eq).trim();
    const label = entry.slice(eq + 1).trim();
    if (!/^[1-9][0-9]*$/.test(portStr) || !label) {
      throw new Error(`Invalid port-labels entry "${entry}": use port=Label`);
    }
    labels.set(Number(portStr), label);
  }
  return labels;
}

export function formatPortLinks(links = [], portLabels = new Map()) {
  const labels = portLabels instanceof Map ? portLabels : parsePortLabels(portLabels);
  const valid = [];
  const byPort = new Map();
  for (const entry of links) {
    const url = safeUrl(entry?.url);
    if (!url) continue;
    const port = Number(entry.port);
    valid.push({ port, rawPort: entry.port, url });
    if (!byPort.has(port)) byPort.set(port, url);
  }

  const lines = [];
  const emitted = new Set();
  for (const [port, label] of labels.entries()) {
    const url = byPort.get(port);
    if (!url) continue;
    lines.push(`- ${label}: <${url}>`);
    emitted.add(port);
  }
  for (const entry of valid) {
    if (emitted.has(entry.port)) continue;
    lines.push(`- ${entry.rawPort}: <${entry.url}>`);
    emitted.add(entry.port);
  }
  return lines.join('\n');
}

function firstLine(body) {
  if (typeof body !== 'string') return '';
  const nl = body.indexOf('\n');
  return (nl === -1 ? body : body.slice(0, nl)).trim();
}

export function commentBody(result, runUrl, options = {}) {
  const sha = typeof options.sha === 'string' ? options.sha.trim() : '';
  const sha7 = sha ? sha.slice(0, 7) : '';
  const marker = normalizeMarker(options.marker, sha);
  const url = safeUrl(result.url);
  const customUrl = safeUrl(result.customUrl);
  const linksText = result.outcome === 'ready' ? formatPortLinks(options.links, options.portLabels) : '';

  if (options.template && String(options.template).trim() !== '') {
    const values = {
      status: result.outcome ?? '',
      url,
      'custom-url': customUrl,
      links: linksText,
      error: result.error ?? '',
      'run-url': safeUrl(runUrl),
      sha,
    };
    const rendered = String(options.template)
      .split(/\r?\n/)
      .filter(line => !(
        (line.includes('{url}') && !values.url) ||
        (line.includes('{custom-url}') && !values['custom-url']) ||
        (line.includes('{error}') && !values.error)
      ))
      .map(line => line.replace(/\{(status|url|custom-url|links|error|run-url|sha)\}/g, (_, key) => values[key]))
      .join('\n');
    return `${marker}\n${rendered}`;
  }

  const lines = [marker];
  switch (result.outcome) {
    case 'ready': {
      lines.push('**Driftverk preview:** ready');
      if (customUrl && url && customUrl !== url) {
        lines.push('', `Preview: ${customUrl}`, `Platform URL: ${url}`);
        if (linksText) lines.push(linksText);
      } else if (customUrl || url) {
        lines.push('', `Preview: ${customUrl || url}`);
        if (linksText) lines.push(linksText);
      } else {
        lines.push('', 'The environment is running. It has no public preview URL.');
      }
      if (sha7) lines.push('', `Commit: ${sha7}`);
      break;
    }
    case 'deleted':
      lines.push('**Driftverk preview:** deleted (PR closed)');
      break;
    case 'absent':
      lines.push('**Driftverk preview:** no preview to delete (PR closed)');
      break;
    default: {
      lines.push(`**Driftverk preview:** failed: ${result.error}`);
      if (sha7) lines.push('', `Commit: ${sha7}`);
      const link = safeUrl(runUrl);
      if (link) lines.push('', `[Workflow run](${link})`);
    }
  }
  return lines.join('\n');
}

export async function upsertComment(octokit, { owner, repo, issueNumber, body, marker = MARKER, markerPrefix = '', sha = '' }) {
  const target = normalizeMarker(marker, sha);
  const prefix = normalizeMarkerPrefix(markerPrefix, sha);
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner, repo, issue_number: issueNumber, per_page: 100,
  });

  let ownerLoginResolved = false;
  let ownerLogin = '';
  async function getTokenOwnerLogin() {
    if (ownerLoginResolved) return ownerLogin;
    ownerLoginResolved = true;
    try {
      if (typeof octokit.rest?.users?.getAuthenticated === 'function') {
        const { data } = await octokit.rest.users.getAuthenticated();
        if (typeof data?.login === 'string') ownerLogin = data.login.toLowerCase();
      }
    } catch {
      // Installation tokens (e.g. GITHUB_TOKEN) cannot call GET /user; fall back to github-actions[bot].
    }
    return ownerLogin;
  }

  let existing = null;
  for (const comment of comments) {
    const line = firstLine(comment.body);
    const matched = line === target || (prefix !== '' && line.startsWith(prefix));
    if (!matched) continue;
    if ('user' in comment) {
      const login = typeof comment.user?.login === 'string' ? comment.user.login.toLowerCase() : '';
      if (!login) continue;
      if (login !== BOT_LOGIN) {
        const tokenOwner = await getTokenOwnerLogin();
        if (!tokenOwner || login !== tokenOwner) continue;
      }
    }
    existing = comment;
    break;
  }

  if (existing) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  }
}
