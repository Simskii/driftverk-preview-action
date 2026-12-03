// Sticky pull request comment, identified by a hidden marker on its first line.
export const MARKER = '<!-- driftverk-preview -->';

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

export function normalizeMarker(value) {
  const marker = String(value ?? '').trim();
  if (!marker) return MARKER;
  if (/[\r\n]/.test(marker)) throw new Error('comment-marker must be a single line');
  return marker;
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
  const lines = [];
  for (const entry of links) {
    const url = safeUrl(entry?.url);
    if (!url) continue;
    const port = Number(entry.port);
    const label = labels.get(port) ?? String(entry.port);
    lines.push(`- ${label}: ${url}`);
  }
  return lines.join('\n');
}

function firstLine(body) {
  if (typeof body !== 'string') return '';
  const nl = body.indexOf('\n');
  return (nl === -1 ? body : body.slice(0, nl)).trim();
}

export function commentBody(result, runUrl, options = {}) {
  const marker = normalizeMarker(options.marker);
  const url = safeUrl(result.url);
  const linksText = formatPortLinks(options.links, options.portLabels);
  const sha = typeof options.sha === 'string' ? options.sha.trim() : '';
  const sha7 = sha ? sha.slice(0, 7) : '';

  if (options.template && String(options.template).trim() !== '') {
    const values = {
      status: result.outcome ?? '',
      url,
      links: linksText,
      error: result.error ?? '',
      'run-url': safeUrl(runUrl),
      sha,
    };
    const rendered = String(options.template).replace(
      /\{(status|url|links|error|run-url|sha)\}/g,
      (_, key) => values[key],
    );
    return `${marker}\n${rendered}`;
  }

  const lines = [marker];
  switch (result.outcome) {
    case 'ready': {
      lines.push('**Driftverk preview:** ready');
      if (url) {
        lines.push('', `Preview: ${url}`);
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

export async function upsertComment(octokit, { owner, repo, issueNumber, body, marker = MARKER }) {
  const target = normalizeMarker(marker);
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner, repo, issue_number: issueNumber, per_page: 100,
  });
  const existing = comments.find(comment => firstLine(comment.body) === target);
  if (existing) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  }
}
