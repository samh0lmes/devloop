import type { Project } from './config.ts';
import type { Ticket } from './state.ts';
import { Human, Infrastructure } from './contract.ts';
export async function fetchTicket(
  p: Project,
  key: string,
  signal: AbortSignal,
): Promise<Ticket> {
  const token = process.env[p.linear.authEnv];
  if (!token) throw new Infrastructure('Missing ' + p.linear.authEnv);
  async function query(fields: string, extra: Record<string, unknown> = {}) {
    const variables = { id: key, ...extra };
    const response = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      signal,
      headers: { Authorization: token!, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query:
          'query($id:String!' +
          (Object.keys(extra).length ? ',$after:String' : '') +
          '){organization{id} issue(id:$id){identifier team{id} ' +
          fields +
          '}}',
        variables,
      }),
    });
    if ([401, 403].includes(response.status))
      throw new Infrastructure(
        'Linear rejected the configured credential (HTTP ' +
          response.status +
          ')',
      );
    if (!response.ok) throw Error('Linear HTTP ' + response.status);
    const json = await response.json();
    if (json.errors || !json.data?.issue)
      throw Error(
        'Linear query failed: ' +
          JSON.stringify(json.errors ?? 'issue missing').slice(0, 500),
      );
    const { organization, issue } = json.data;
    if (
      organization.id !== p.linear.workspaceId ||
      !p.linear.teamIds.includes(issue.team.id) ||
      issue.identifier !== key
    )
      throw new Human(
        'Ticket identity does not match configured workspace/team/prefix',
      );
    return issue;
  }
  async function pages(field: string, selection: string) {
    let cursor = null;
    const nodes = [];
    for (let i = 0; i < 20; i++) {
      const issue = await query(
        field +
          '(first:50,after:$after){nodes{' +
          selection +
          '} pageInfo{hasNextPage endCursor}}',
        { after: cursor },
      );
      const page = issue[field];
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return nodes;
      cursor = page.pageInfo.endCursor;
    }
    throw new Human('Linear context exceeds pagination limit for ' + field);
  }
  const core = await query('title description url');
  const comments = await pages('comments', 'body');
  const labels = await pages('labels', 'name');
  const attachments = await pages('attachments', 'title url');
  const documents = await pages('documents', 'title url content');
  const links: unknown[] = [...attachments, ...documents];
  for (const [field, target] of [
    ['relations', 'relatedIssue'],
    ['inverseRelations', 'issue'],
  ]) {
    const rels = await pages(
      field,
      'type ' + target + '{identifier title url description team{id}}',
    );
    for (const rel of rels) {
      const issue = rel[target];
      if (issue && p.linear.teamIds.includes(issue.team.id))
        links.push({
          relation:
            rel.type === 'blocks' && field === 'inverseRelations'
              ? 'blockedBy'
              : rel.type,
          identifier: issue.identifier,
          title: issue.title,
          url: issue.url,
          description: issue.description,
        });
    }
  }
  const ticket = {
    identifier: key,
    title: core.title,
    description: core.description ?? '',
    url: core.url,
    labels: labels.map((x) => x.name),
    comments: comments.map((x) => x.body),
    links,
  };
  if (JSON.stringify(ticket).length > 200000)
    throw new Human('Ticket context exceeds 200,000 characters');
  return ticket;
}
