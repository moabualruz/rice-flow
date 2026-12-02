// Search scenarios, run once per search backend (owner ruling 2026-11-30: pluggable search, PostgreSQL by default with its
// full-text features, and an OpenSearch adapter). Each scenario creates its own tagged data, then exercises filters,
// advanced operators, sort, offset and cursor paging and the full-text `$like` operator on both backends.
import { camundaClient, deploy, instanceState, invoke, type LooseCamunda, start } from './camunda.js';
import { check, eventually, field, type Scenario, type ScenarioContext, unique } from './scenario.js';

const wait = (ms = 2000) => ({ consistency: { waitUpToMs: ms, pollIntervalMs: 250 } });
const items = (page: unknown) => (field(page, 'items') as Record<string, unknown>[] | undefined) ?? [];

async function taggedInstances(client: LooseCamunda, tag: string, count: number): Promise<string[]> {
  await deploy(client, 'user-task.bpmn');
  const keys: string[] = [];
  for (let n = 0; n < count; n += 1) keys.push(await start(client, 'e2e-user-task', { e2eTag: tag, n, note: `${tag} note number ${n}` }));
  return keys;
}

/** Waits until the search index shows every tagged instance, so later assertions test the query, not ingestion lag. */
async function indexed(client: LooseCamunda, tag: string, count: number): Promise<void> {
  await eventually(`${count} tagged variables in search`, async () => {
    const page = await invoke(client, 'searchVariables', { filter: { name: 'e2eTag', value: JSON.stringify(tag) }, page: { limit: 100 } }, wait());
    return items(page).length >= count ? true : undefined;
  });
}

const S = (id: string, title: string, run: (client: LooseCamunda, ctx: ScenarioContext) => Promise<void>): Scenario => ({
  id: `search.${id}`,
  gate: 'G5',
  title,
  needs: ['U10', 'U11', 'U12', 'U15'],
  perBackend: true,
  timeoutMs: 90_000,
  run: (ctx) => run(camundaClient(ctx), ctx),
});

export const searchScenarios: readonly Scenario[] = [
  S('process-instances-paging', 'Process instance search: filter, sort descending, offset page and cursor page agree', async (client, ctx) => {
    const tag = unique('page');
    const keys = await taggedInstances(client, tag, 5);
    await indexed(client, tag, 5);
    const filter = { processDefinitionId: 'e2e-user-task', processInstanceKey: { $in: keys }, state: 'ACTIVE' };
    const sort = [{ field: 'processInstanceKey', order: 'DESC' }];
    const first = await invoke(client, 'searchProcessInstances', { filter, sort, page: { from: 0, limit: 2 } }, wait());
    check(field(first, 'page.totalItems') === 5, `totalItems ${String(field(first, 'page.totalItems'))}, expected 5`);
    const firstKeys = items(first).map((item) => item.processInstanceKey as string);
    const expected = [...keys].sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1));
    check(JSON.stringify(firstKeys) === JSON.stringify(expected.slice(0, 2)), `offset page ${firstKeys.join(',')}, expected ${expected.slice(0, 2).join(',')}`);
    const cursor = field(first, 'page.endCursor');
    check(typeof cursor === 'string' && cursor.length > 0, 'no endCursor on the first page');
    // The Camunda SDK 10.3.0 request schema puts LimitPagination first in a non-strict union and strips `page.after` and
    // `page.from`, so send the documented cursor and offset paging requests directly over HTTP to verify `/v2` paging.
    const postSearch = async (page: Record<string, unknown>) => {
      const response = await fetch(`${ctx.httpUrl}/v2/process-instances/search`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.keys.admin}`, 'content-type': 'application/json' },
        body: JSON.stringify({ filter, sort, page }),
      });
      check(response.ok, `searchProcessInstances answered ${response.status}`);
      return (await response.json()) as unknown;
    };
    const next = await postSearch({ after: cursor, limit: 2 });
    const nextKeys = items(next).map((item) => item.processInstanceKey as string);
    check(JSON.stringify(nextKeys) === JSON.stringify(expected.slice(2, 4)), `cursor page ${nextKeys.join(',')}, expected ${expected.slice(2, 4).join(',')}`);
    const offset = await postSearch({ from: 2, limit: 2 });
    check(JSON.stringify(items(offset).map((item) => item.processInstanceKey)) === JSON.stringify(nextKeys), 'offset and cursor paging disagree');
  }),
  S('variables-like', 'Variable search: exact value, `$like` wildcards over values (full text) and `$in` names', async (client) => {
    const tag = unique('fts');
    await taggedInstances(client, tag, 3);
    await indexed(client, tag, 3);
    const like = await invoke(client, 'searchVariables', { filter: { name: 'note', value: { $like: `*${tag} note number*` } }, page: { limit: 100 } }, wait());
    check(items(like).length === 3, `$like matched ${items(like).length} notes, expected 3`);
    const single = await invoke(client, 'searchVariables', { filter: { name: 'note', value: { $like: `*${tag} note number 1*` } } }, wait());
    check(items(single).length === 1, `$like for one note matched ${items(single).length}`);
    const names = await invoke(client, 'searchVariables', { filter: { name: { $in: ['e2eTag', 'n'] }, value: { $like: `*${tag}*` } } }, wait());
    check(
      items(names).every((item) => item.name === 'e2eTag'),
      '$in names combined with $like returned another variable',
    );
  }),
  S('user-tasks', 'User task search by state, candidate group and process instance, sorted by creation date', async (client) => {
    const tag = unique('tasks');
    const keys = await taggedInstances(client, tag, 3);
    const page = await eventually('three created user tasks', async () => {
      const result = await invoke(
        client,
        'searchUserTasks',
        { filter: { state: 'CREATED', candidateGroup: 'e2e-reviewers', processInstanceKey: { $in: keys } }, sort: [{ field: 'creationDate', order: 'ASC' }] },
        wait(),
      );
      return items(result).length === 3 ? result : undefined;
    });
    const dates = items(page).map((item) => String(item.creationDate));
    check(JSON.stringify(dates) === JSON.stringify([...dates].sort()), 'user tasks are not sorted by creationDate');
  }),
  S('incidents', 'Incident search by error type and process instance', async (client) => {
    await deploy(client, 'incident.bpmn');
    const key = await start(client, 'e2e-incident');
    const job = await eventually('an incident job', async () => {
      const result = await invoke(client, 'activateJobs', { type: 'e2e-incident', maxJobsToActivate: 10, timeout: 30_000, worker: 'rice-flow-e2e' });
      return ((field(result, 'jobs') as Record<string, unknown>[] | undefined) ?? []).find((candidate) => candidate.processInstanceKey === key);
    });
    await invoke(client, 'failJob', { jobKey: job.jobKey, retries: 0, errorMessage: 'search scenario failure' });
    await eventually('the incident in search', async () => {
      const page = await invoke(client, 'searchIncidents', { filter: { errorType: 'JOB_NO_RETRIES', processInstanceKey: key } }, wait());
      return items(page).length === 1 ? true : undefined;
    });
    await invoke(client, 'cancelProcessInstance', { processInstanceKey: key });
    await instanceState(client, key, 'TERMINATED');
  }),
];
