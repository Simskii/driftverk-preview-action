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

export function commentBody(result, runUrl) {
  const lines = [MARKER];
  switch (result.outcome) {
    case 'ready': {
      lines.push('**Driftverk preview:** ready');
      const url = safeUrl(result.url);
      lines.push('', url ? `Preview: ${url}` : 'The environment is running. It has no public preview URL.');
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
      const link = safeUrl(runUrl);
      if (link) lines.push('', `[Workflow run](${link})`);
    }
  }
  return lines.join('\n');
}

export async function upsertComment(octokit, { owner, repo, issueNumber, body }) {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner, repo, issue_number: issueNumber, per_page: 100,
  });
  const existing = comments.find(comment => comment.body?.startsWith(MARKER));
  if (existing) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  }
}
