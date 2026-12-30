# Changelog

A release is the tag `rice-flow-v<version>`. Each package has its own version; a package that did not change keeps its version.

## 0.1.13

`store` is 0.1.11; `runtime-services` and `api` are 0.1.12. All other packages stay as they are.

Replace the three together, workers and API servers alike. The store has no new migration.

- store: a timer that fires while a new version is deployed no longer starts the old version. Running instances and a start that
  names a version stay as they are.
- store: an immediate search refresh handles the writes that were there when it began. With steady writers it could go on without
  an end.
- runtime-services: job events that arrive during a hand-over share one following pass. An outcome that could not be handed over
  waits 500 ms, then twice as long each time up to 30 seconds, and does not slow the others. Each broker counts these waits for
  itself; after a restart the first try comes at once.

## 0.1.12

`store` is 0.1.10; `runtime-services` and `api` are 0.1.11. All other packages stay as they are.

Replace the three together, workers and API servers alike. The store has one new migration (9), which adds three columns and an index
to the table of pending search writes. An older worker beside a new one still works, but it does not know the claims and can send a
document to the search server a second time.

- store: a deployment that renames a start message while the last instance ends no longer leaves a buffered message without a start.
- store: a deployment that reuses decision requirements deleted in the same moment plans again. It left a decision that could not be
  evaluated.
- store: a second attempt that lost the reservation of an instance is refused when it names another definition. It reported success.
- store: feeding an external search server no longer holds a connection and row locks while it waits. A worker claims its rows for a
  minute, sends, and confirms only its own claim. The claim of a lost worker is free again after that minute.
- store, runtime-services: job failures without a code or a text are one group in the statistics, and it can be filtered by the values
  it shows. Incident statistics count only running instances that are not suspended.

## 0.1.11

`store` is 0.1.9; `runtime-services` and `api` are 0.1.10. All other packages stay as they are.

Replace the three together, workers and API servers alike. The store has no new migration. Stored rows stay readable. An idle
transaction now ends after 60 seconds: set `idle_in_transaction_session_timeout` in the connection string if your own code holds one longer.

- api: `POST /rice-flow/v1/migration-plans/validation` refuses a plan whose inline model differs from the stored definition named
  beside it, and a source definition that is not the one of the instance. The migration only takes the key, so such a plan was
  checked against one model and carried out with another.
- runtime-services: a conditional evaluation with an operation id saves the matching definitions, start events and
  instance keys before the first start. A retry uses the same selection even after a deployment or a partial start.
- store: a duplicate publication keeps its message key and duplicate result for retries with the same operation id,
  even after the buffered message expires.
- runtime-services: conditional evaluation follows search cursors so it can read all active definitions at and beyond
  the search result window.
- store: a PostgreSQL server that accepts a connection and says nothing ends the wait after 30 seconds
  (`connectTimeoutMs`). A caller also waits that long at most for a free connection.
- store: a transaction that does nothing for 60 seconds is ended by the server, so a lost process holds no lock. A value in the
  connection string wins. The transaction that feeds an external search server has no such limit. A pool you pass in keeps its
  own settings.

## 0.1.10

`store` is 0.1.8; `runtime-services` and `api` are 0.1.9; `bpmn-temporal` and `dmn` are 0.1.6; `bpmn-runtime` and `camunda` are
0.1.3; `feel`, `xpath`, `bpmn`, `decision-engine` and `workflow-engine` are 0.1.2; `regex` and `juel` are 0.1.1. `model` and
`interchange` stay as they are.

Replace them together, workers and API servers alike. The store has no new migration. Stored rows stay readable.

Before the update: the identities of the evaluators change. Compiled FEEL and JUEL programs run as before. A bounded workflow
bundle pins the identity of `decision-engine`; a decision of a bundle with the old one ends with `decision-record-pin`. Let its
workflows end first, or keep their workers on the old package, and release the bundle again. Details: `docs/ORIGIN.md`.

Known: the results of a batch operation are written at its end, so a batch stays `ACTIVE` when the server stops in between. A
timer that is installed late, by a server that ends right after the call, stays until the next deployment of its process.

- `decision-engine`: an evaluation that waits for a replacement worker gets an answer when that worker does not start, and the
  start fails at once when a worker exits before it is ready.
- `decision-engine`, `feel`, `regex`: a name that is unknown once is asked again.
- `feel`, `juel`: an entry named `__proto__` stays in the JSON result.
- `store`: pages keep one order in every store, also for entries with equal values.
- `runtime-services`: a job failure that is delivered again counts once.
- `runtime-services`: a timer of an older version that is installed late, after a newer deployment took over, is removed.
- `bpmn-temporal`: a timer start moves to the new task queue when only the queue changed; its anchor and remaining runs stay.

- `runtime-services`, `api`: job outcomes that cannot be handed to Temporal make one report for each pass, and the server
  waits longer after each failed round, up to 30 seconds. Before, it tried twice a second and reported every outcome.

- `dmn-tck` rejects conflicting outcomes for the same case and accepts one leading byte order mark in results CSV.
- `camunda` reads CDATA and numeric character references in `processes.xml`. The ZIP reader checks CRC-32 and
  rejects duplicate names and names with invalid UTF-8.
- `api` rejects invalid UTF-8 when reading request JSON, multipart headers, tenant ids, deployment text and Temporal namespaces.

- Commands run through symbolic links. The DMN TCK rejects missing or blank option values before loading the engine,
  fails unfinished runs and restores the previous report if it cannot replace the results file.
- The end-to-end harness checks every `--only` selector before setup and reports cleanup failures with the run id.
  The consumer check rejects empty names in `--published` before packing.

- `store`: a substring that becomes empty after normalization matches nothing on every backend.
- `decision-engine`: after a failed transfer the worker takes the next queued request. Pool measurements cover live
  workers that have started. Counts include past workers.

## 0.1.9

`store` is 0.1.7; `runtime-services` and `api` are 0.1.8. All others stay as they are in 0.1.8.

Replace the three together, workers and API servers alike. The store has no new migration. Stored rows stay readable.

Known: the two faults named in 0.1.4 are still open.

- `store`: records of a deleted process instance that arrive again stay skipped, on every backend. Before, they brought the
  deleted history back.
- `runtime-services`: removing a deployment removes every decision of it, not only the first page.

## 0.1.8

`interchange` is 0.1.3; `dmn` and `bpmn-temporal` are 0.1.5; `store` is 0.1.6; `runtime-services` and `api` are 0.1.7. All
others stay as they are in 0.1.7.

Replace the six together, workers and API servers alike. The store has no new migration. Stored rows stay readable.

Known: the two faults named in 0.1.4 are still open.

- `bpmn-temporal` moves a repeating timer whose start has fractions of a second to the next whole second. A monthly or
  yearly start could skip its first run.
- `bpmn-temporal` applies the job timeout to queue time, all attempts and retry delays together.
- `store` rejects invalid ranked search limits and offsets on every backend.
- `runtime-services` keeps the requested wait state order across pages.
- `api` returns HTTP 400 for cursors on wait state and variable name searches. Use `page.from` and `page.limit`.
- `store` refuses a date in a filter or cursor that is no day of the calendar or has no offset.
- `store` splits OpenSearch batches on HTTP 413. A refused document stays pending while other rows proceed.
- `store` retries incomplete refreshes across restarts in immediate mode. Each request has a 30 second default timeout.
- `api` cancels an active search drain when its pump stops.
- `api` refuses whole JSON numbers that lose precision even when written with a decimal point or exponent.
- `interchange` reads numeric XML references above U+FFFF in BPMN and DMN and rejects invalid character references.
- `interchange` changes DMN namespace declarations only on start tags, leaving text and other attributes alone.
- `interchange` preserves whitespace-only text when writing DMN and BPMN elements.

## 0.1.7

`bpmn-temporal` is 0.1.4; `store` is 0.1.5; `runtime-services` and `api` are 0.1.6. All others stay as they are in 0.1.6.

Replace the four together, workers and API servers alike. The store runs migrations 5 to 8 on its first start: indexes for large
stores, a list of canceled jobs and a table of reserved starts. No row is lost. The first start takes longer on a large store.

Known: the two faults named in 0.1.4 are still open.

- `store`: projected cancellations close jobs even if registration arrives later (migration 7).
- `bpmn-temporal`: open jobs keep their keys and use the new element ids after migration.
- `bpmn-temporal`: competing claims without override have one winner. Only one completion succeeds per user task.
- `runtime-services`: a disconnected worker releases only its own activation.
- `api`: direct and batch job updates apply retries, timeout and priority together for each job.
- Decision retries return the first saved result and keep its definition version and history.
- Accepted starts keep their definition until the instance takes over. Draining definitions refuse new starts (migration 8).
- History deletion is refused until the instance releases its message start key.
- A retried signal reaches only the subscriptions and start events selected by the first broadcast.
- Repeating subscriptions take buffered messages in order, including messages sent before the subscription opened.
- Clock pins and resets apply across servers. Workflows ignore older clock revisions.
- Definition deletion checks the primary store again on completion and repeated deletion.
- `runtime-services`: a failed handover waits for the next pass. Other jobs still reach their workflows in this pass.
- `runtime-services`: effective variables include local values past the first 10,000 rows. Wait state searches read
  related rows in batches and count every match. Sequence flow history lists every taken flow in key order.
- `runtime-services`: decision history looks up matched rules by id once the table is indexed. The first occurrence wins.
- `api`: a request to wait for process completion can run longer than 2,147,483,647 ms.
- `store`: large payloads stay out of OpenSearch keyword fields. One refused document no longer stops the others.
- `store`: job activations are written together. Leases start after selection.
- `store`: a shortened preview ends with a whole character.
- `store`: PostgreSQL uses indexed columns to filter by process instance and order by key (migration 5).
  A new version reads the highest version through its index (migration 6).
- `bpmn-temporal`: a clock that was set back to real time stays so when a long instance goes on in a new run.

## 0.1.6

`bpmn-runtime` and `interchange` are 0.1.2; `bpmn-temporal` is 0.1.3; `dmn` and `store` are 0.1.4; `runtime-services` and `api` are 0.1.5. All others
stay as they are in 0.1.5.

Replace the seven together. The store gets migration 4 (`pending-start-registrations`), a new table; old rows stay as they are.
Read the first point below before you deploy a process with a timer start whose name contains `:` or `%`.

Known: the two faults named in 0.1.4 are still open.

- `bpmn-temporal`, `runtime-services`: timer cleanup leaves other processes' schedules alone. Only `:` and `%` in a name change its schedule id.
  A schedule that was made before under such a name stays: delete it by hand before the process is deployed again, or it starts twice.
- `bpmn-runtime`, `bpmn-temporal`, `api`: variables named `constructor`, `toString` or `__proto__` keep their keys and values across steps.
  Known: a context that a FEEL or JUEL expression returns still loses an entry named `__proto__`.
- `runtime-services`, `store`: a deployment refuses duplicate form, resource and decision ids and names both files. The memory store refuses
  two keys for the same version in one write.
- `runtime-services`: a colon in a tenant or process id no longer gives another process its JUEL beans.
- `runtime-services`, `store`, `bpmn-temporal`: a deployment finds the forms, resources, called processes and decisions it included even when
  it reused their keys. A decision with the binding `deployment` that its deployment does not include is an incident now; before, the latest version
  was used without a word.
- `dmn`: a namespace can contain `#`. A type named `Customer.code` no longer replaces the type of the field `code` of `Customer`.
- `api`: a tenant cannot take a namespace already mapped to another tenant, including the default namespace.
- `api`: multipart deployments keep filenames with escaped quotes and split files only at complete delimiter lines.
- `decision-engine`, `runtime-services`: the tests find their child script and workflows in a checkout with spaces or `#` in its path.
- `runtime-services`: a message start that is repeated after its process ended does not run the process again.
- `runtime-services`, `store`: an older deployment that finishes late no longer takes back the start events of a newer one, and a registration of
  start events that was interrupted is finished by the server.
- `bpmn-temporal`: a timer start that is deployed again unchanged keeps its schedule and the rest of its cycle, and an overdue one starts once.
- `runtime-services`: a timer cycle that cannot be scheduled is refused at deployment.
- `dmn`, `runtime-services`: a decision asked for by its id is that decision, also when another one has the same name. A decision with a decision
  service in its requirements uses the result of the service and is in the history.
- `runtime-services`: a message that one process accepted counts as delivered when another process did not take it. A failed connection is an error.
- `runtime-services`: a conditional start whose condition fails is an error with the process and the element, and nothing starts. A variable that the
  request does not carry means that the condition is not met, as before.
- `api`: a number that would change its value is refused with 400 and its path. Before, it was rounded.
- `dmn`: a rule with too many or too few entries is refused. With the hit policy FIRST only the output of the first rule is evaluated.
- `interchange`: text between the elements of an extension keeps its place.

## 0.1.5

`interchange` is 0.1.1; `camunda` is 0.1.2; `dmn` and `store` are 0.1.3; `runtime-services` and `api` are 0.1.4. All others stay as they are in 0.1.4.

Replace the six together. A server with more than 1000 rows of one kind needs this version; so does everybody who converts models between Camunda 7
and 8. A model that was converted before and has one of the cases below should be converted again from its original.

Known: the two faults named in 0.1.4 are still open.

- `api`: whatever reads the rows of an instance or a server reads all of them. Before, only the first 1000 counted: a migration plan without a mapping
  for a later element was valid, later incidents stayed open although the answer was 200, and a pinned clock did not reach every instance. A decision
  instance that cannot be loaded is an error now; before, the answer was only shorter.
- `api`: `requestTimeout` ends the wait of `awaitCompletion` with 504. The instance goes on. Before, it was ignored.
- `api`: tags at the start of an instance are refused with 501. Before, they were answered but stored nowhere.
- `runtime-services`: a called process and a form bound to a deployment are found behind 1000 newer versions.
- `store`: `searchAll` reads every row a filter finds.
- `camunda`: fixed text starting with `=` stays fixed in Camunda 8 FEEL attributes.
- `camunda`: repeated event definitions keep their own values. Reading reports what cannot fit in the fragment.
- `camunda`: Camunda 7 listeners keep their implementation kind, even for dotted delegate names.
- `camunda`: Camunda 8 export reports which variable mapping loses local scope.
- `camunda`: Camunda 7 delegate fields keep literal text and expressions distinct.
- `camunda`: Camunda 7 listeners keep fields named `script` and `resource`.
- `interchange`, `camunda`, `api`: small versions of the base libraries (`bpmn-moddle` 10.4.0, `dmn-moddle` 12.3.0, `jose` 6.3.1).

## 0.1.4

`store` is 0.1.2; `runtime-services` and `api` are 0.1.3. All others stay as they are in 0.1.3.

The versions before have these faults, so every server should move to this one. Replace the three together.

Known: a decision that waits for a replacement worker of `decision-engine` is answered only with the next evaluation when that worker does not start; the
results of a batch operation are written at its end, so a batch stays `ACTIVE` when the server stops in between.

- `store`: a restart of PostgreSQL no longer ends the process. An idle connection that was lost is replaced by the next query; `onConnectionError` reports it.
- `store`: a pool that was given host, user and password one by one works. Before, the store could not allocate a key with it.
- `store`: a document stays in the outbox until OpenSearch confirmed it. Before, an answer of a proxy or a missing index counted as indexed, and the
  document was never found.
- `store`: a store that cannot open closes its connections.
- `runtime-services`: a message for an instance whose workflow was terminated goes to the next subscription or back to the buffer, and a signal reaches
  the other instances. Before, the message was carried again and again and the signal failed for everyone.
- `runtime-services`: a message whose answer got lost counts as delivered when it is carried again, also after it ended its instance.
- `runtime-services`: a message throw event that is tried again publishes its message once. Before, a message without a correlation key started a second
  instance.
- `runtime-services`: a definition that is deleted stays until its suspended instances have ended too. Before, it was removed and they could not go on.
- `runtime-services`: content that is deployed again while its version is being deleted becomes a new version. Before, it went with the old one.
- `runtime-services`: a call activity starts no definition that is being deleted; it takes the latest active version.
- `api`: a login server that does not deliver its keys is `503`. Before, every token was answered with `401 invalid token`.
- `api`: `startUnifiedServer` reports what fails behind the requests (`onError`, by default on the error output): an unexpected error, a delivery, the
  search index, a lost database connection, a stopped Temporal worker. Before, all of it was silent.
- `api`: `startUnifiedServer` indexes what a failed write to OpenSearch left behind, and its rounds no longer pile up when Temporal is slow.
- `api`, `runtime-services`, `store`: a job activation ends when its client hangs up. Before, the wait went on until `requestTimeout`, took the next
  job for a worker that was gone, and held it until its timeout. `JobTable.claim` and `JobService.activate` take a `signal`.
- `store`: OpenSearch results that lack a shard or ran out of time are a failure. Before, they passed as the whole result. A refused read is no longer
  a missing document, and a refused refresh or drop is reported.

## 0.1.3

`feel`, `xpath`, `bpmn-runtime`, `bpmn`, `camunda` and `store` are 0.1.1; `dmn`, `bpmn-temporal`, `runtime-services` and `api` are 0.1.2. `bpmn`, `camunda`,
`store`, `dmn`, `bpmn-temporal`, `runtime-services` and `api` have no change of their own; they use the new packages. All others stay as they are.

The versions before have these faults, so every worker should move to this one. A running workflow stays on its worker version until it continues as new.

- `feel`: a warning names a number, a date, a duration or a range as FEEL writes it. Before, a number was `[object Object]`.
- `feel`: a rule condition with `?` that cannot be decided, such as `? > 3` or `starts with(?, "x")` without an input, matches no rule. Before, its
  null was compared with the missing input, so the rule matched.
- `bpmn-runtime`: an inclusive join in a loop no longer waits forever beside a parallel branch. The join follows the whole rule of BPMN 2.0.2 now: it
  does not wait for a token that can also reach a flow which has already delivered. The complex gateway follows the same rule. A token that can still
  choose between both flows therefore no longer holds the join back; it starts the gateway again when it arrives.
- `bpmn-runtime`: a timer date with a zone name, such as `2026-06-01T10:00:00@Europe/Berlin`, fires in that zone, also as the start of a cycle. Before, it was read
  as UTC. A date with a space instead of `T` is UTC on every server; before, it was in the time zone of the server.
- `bpmn-runtime`: a timer date that does not exist (30 February), a duration beyond the year 9999 and an endless cycle without a pause (`R/PT0S`) raise an
  incident. Before, the date moved to March, the duration stopped the engine with an error and the cycle ran without end.
- `xpath`: a data object that an expression selects keeps its value. Before, a number or `true` came back as text, `null` and an empty list as `""`,
  an object with the one key `item` as a list, and a key that is no XML name got lost. A mapping that relied on the text form needs `string(...)` now.
- `xpath`: `current-date#0`, a comment inside the parentheses and similar forms read the workflow time. Before, they read the clock of the server, so
  a replay could go another way. A form that is not known and `function-lookup` are an error.
- `xpath`: a key in any script, such as `größe`, can be a path step. Before, it selected nothing. A map comes back as an object.

## 0.1.2

`dmn`, `bpmn-temporal`, `runtime-services` and `api` are 0.1.1. `api` has no change of its own; it uses the new packages. All others stay as they are:
`decision-engine` and `workflow-engine` at 0.1.1, `model` at 0.2.0, the rest at 0.1.0.

- `dmn`: a decision table with a cell or allowed values that cannot be read, or with an unknown hit policy or aggregation, is null and its trace says
  why. Before, such a cell counted as the test `null`, so its rule matched an empty input; unreadable allowed values allowed everything; an unknown hit
  policy collected and an unknown aggregation answered with one of the outputs.
- `dmn` and `runtime-services`: a deployment refuses a DMN file with an expression, a table or a reference that cannot be read, and names the decision and
  the place. `unreadable` of `dmn` gives the same list to other callers. Before, such a file was accepted and only its evaluation failed.
- `bpmn-temporal`: a step that needs more keys than its block holds gets them. Before, a new instance with a multi-instance activity of about 330
  entries or more never went on and asked for new keys without end. A process that goes round without a wait ends with the error `EndlessStep`.
- `bpmn-temporal`: results that arrive while an instance moves to a new run are no longer lost. Before, a finished job was issued a second time, and an
  instance with about 1,400 open jobs or more went in circles.
- `bpmn-temporal`: an instance keeps at most 1,500 jobs, 1,500 child processes and 300 short calls open; the others wait. Before, an instance with more
  than 2,000 stood still, because Temporal takes no further command from it.
- `bpmn-temporal`: an instance saves after every 100 inputs, so that many answers at once do not run into the time limit of a workflow task. Measured: a
  parallel activity over 3,000 entries finishes; 6,000 do not yet, because every step copies the whole state.

Known limit: that parallel activity with 6,000 entries. Running instances stay on the worker they were started with; see
`docs/runbooks/worker-deployment-upgrade.md` for the update.

## 0.1.1

Only `decision-engine` and `workflow-engine`. All other packages stay at 0.1.0, `model` at 0.2.0.

- `decision-engine` reads DMN files with `fast-xml-parser` 5.12.1. With the version before, a crafted file inside the size limit of 256 KB could keep
  the program busy for many seconds (CVE-2026-141469).
- Both packages declare every package they import. `workflow-engine` uses the new `decision-engine`.

## 0.1.0

The first release of the standards engines. Thirteen packages are new on the registry, each at 0.1.0: `regex`, `feel`, `juel`,
`xpath`, `interchange`, `dmn`, `bpmn`, `bpmn-runtime`, `bpmn-temporal`, `camunda`, `store`, `runtime-services` and `api`.

Three packages were published before and stay as they are: `model` 0.2.0, `decision-engine` 0.1.0 and `workflow-engine` 0.1.0. The new
packages pin them exactly.

What to know before you use it:

- The versions start with 0: a minor version may break. Pin exact versions and move all packages together.
- `model` 0.2.0 on the registry does not have the entry point of the standard profile (`rice-flow-standard-v1.json`) that the source has. No package
  needs it at run time. It comes with the next version of `model`.
- `pack all` lists the source of all packages, so its digests of the three published ones can differ from the registry. Take theirs from the
  registry.
- `bpmn-temporal`, `runtime-services` and `api` need a Temporal server. `store` needs PostgreSQL or OpenSearch unless it runs in memory.
- Stored process states carry the hash of the compiled process. Do not change the version of `bpmn` under running processes; see
  `docs/runbooks/worker-deployment-upgrade.md`.
- The limits of an engine and its conformance results are in the README of its package, where it has them.
