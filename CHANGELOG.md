# Changelog

A release is the tag `rice-flow-v<version>`. Each package has its own version; a package that did not change keeps its version.

## Unreleased

- `dmn`: a decision table with a cell or allowed values that cannot be read, or with an unknown hit policy or aggregation, is null and its trace says
  why. Before, such a cell counted as the test `null`, so its rule matched an empty input; unreadable allowed values allowed everything; an unknown hit
  policy collected and an unknown aggregation answered with one of the outputs.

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
