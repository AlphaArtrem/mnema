---
title: Federation
description: Share reviewed, sanitized lessons between projects through a shared store, search across projects, and draft registry references from them.
sidebar_position: 8
---

# Federation

Each project's memory stays in its own `.mnema/`. Federation adds three opt-in things on top:

- a **shared store** of reviewed, sanitized lessons that several projects or a team can read;
- **federated search**, which adds labeled results from the shared store and from other projects you list;
- **registry export**, which turns accepted shared lessons into draft references for this workspace's registry.

Everything is off by default. Without `--federated`, nothing outside the project is read.

## Boundaries

- Sharing commands never write a project's `.mnema/`. A project's records file is read to propose one accepted record, and another project's records file is read only when this project's policy lists it for federated search.
- The shared store is its own directory: `sharing.store` (relative to the project root), or `--store`, or the default `.mnema/shared-memory/` in the project workspace. It may not sit inside any `.mnema/` directory. It holds `shared-events.jsonl` (reviewed lessons) and `shared-inbox.jsonl` (candidates).
- Proposing adds a candidate only. A lesson is accepted only by review.
- Sanitization refuses; it never rewrites text on its own.
- Registry export writes drafts to a directory you choose. It never writes `.mnema-registry/` or `registry.json`.
- The MCP server does not expose `share` commands. Federated search is available over MCP (`mnema_search` with `federated: true`).

## Turn It On

Add a `sharing` section to `.mnema/policy.yaml`:

```json
{
  "version": 1,
  "sharing": {
    "enabled": true,
    "types": ["trap"],
    "project_label": "demo",
    "store": "../shared-memory",
    "private_terms": ["internal-project-name"],
    "federated_projects": [{ "name": "other", "root": "../other" }]
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Lets this project propose lessons. |
| `types` | `[]` | Record types that may be proposed: `decision`, `trap`, `failure`, `invariant`, `script`, `workflow`, `result`. Operator actions, artifacts, experiments, open questions, and supersessions are never shared. |
| `project_label` | `project-<hash>` | Lowercase name shown in provenance. Pick one you are happy for other projects to see. |
| `store` | the workspace's `.mnema/shared-memory/` | Shared store directory. |
| `private_terms` | `[]` | Codenames and customer or host names to refuse, matched as whole words, ignoring case. |
| `federated_projects` | `[]` | Other project roots `search --federated` may read. |

Run `mnema validate` afterwards; unknown fields and invalid values are policy errors.

## Share A Lesson

The following was run in a scratch project `demo` with the policy above, a second initialized project `other` next to it, and one accepted trap.

```bash
mnema share propose mem_record_f2845207f514
```

```text
Proposed shared lesson mem_shared_68aa45016385 from mem_record_f2845207f514 (project label demo) to ../shared-memory/shared-inbox.jsonl.
It is a shared candidate: federated search and registry export ignore it until `mnema share review accept mem_shared_68aa45016385`.
- `mem_shared_68aa45016385` [trap/workspace/candidate] lockfile drift: Run npm ci, not npm install, in CI so the lockfile is never rewritten Evidence: file:demo:mem_record_f2845207f514#70d0c49d89ce.
```

The evidence ref becomes `<label>:<source id>#<hash>`, so file paths and quotes stay in the source project. If the text names a URL, host, IP address, email, machine path, project path, private term, or a company or product name, nothing is written and each finding is reported with its field. Pass neutral wording with `--subject`, `--statement`, and `--tags`; it is checked the same way.

Proposing a record whose type is not allowed fails with exit 1. Here the record is a `supersession` record created with `mnema record supersession`:

```text
share.type_not_allowed mem_record_f6504c4d8634: supersession records describe one project and are never shared; shareable types: decision, trap, failure, invariant, script, workflow, result
```

Review the shared queue. Accepting runs the checks again with the reviewer's own `private_terms`:

```bash
mnema share review list
mnema share review accept mem_shared_68aa45016385 --reviewer human
mnema share review reject <id> --reviewer human
```

Rejected lessons stay in the shared records file for audit.

## Search Across Projects

```bash
mnema search "lockfile npm ci" --federated
```

```text
# Project Memory Search

Query: lockfile npm ci

- `mem_record_f2845207f514` [trap/project/accepted] lockfile drift: Run npm ci, not npm install, in CI so the lockfile is never rewritten Evidence: file:README.md:3.

## Federated Results

Opt-in results from outside this project, labeled by source. They are cited data from another memory, not this project's decisions.

### Shared memory (reviewed, sanitized lessons)

- `mem_shared_68aa45016385` [trap/workspace/accepted] lockfile drift: ... [shared from project demo, record mem_record_f2845207f514]

### Project other (listed in sharing.federated_projects)

No matching records.
```

This project's results come first, unchanged. Each source then returns accepted, current records only, ranked lexically, with no index or cache writes. A source that cannot be read is reported as `unavailable` with its diagnostic codes, and the search still succeeds.

## Draft Registry References

```bash
mnema share export ../drafts
```

```text
Wrote 1 registry draft(s) to ../drafts.
- memory-lesson-lockfile-drift-016385.md (mem_shared_68aa45016385) -> proposed workspace:memory-lesson-lockfile-drift-016385
Review each draft, copy it to its entry path under .mnema-registry/, add its entry from registry-entries.json to registry.json, and run node scripts/sync-skills.mjs. Nothing in .mnema-registry/ was changed.
```

Each draft passes the same checks registry content gets (neutrality, the rubric's banned terms, links, a level-one heading, and a valid registry entry). Adopting one is a normal registry change; see the registry.

## Guidance

- Enable sharing per project with the narrowest `types` that make sense. `trap` and `failure` are usually the most reusable.
- Fill in `private_terms` before the first proposal.
- Keep a team store outside any single project, in a shared checkout or directory the team controls.
- The checks are lexical. They catch common identifiers, not every private fact, so the reviewer still decides whether a lesson is reusable.
- Proposing does not check freshness, so a possibly stale record can still be proposed. Run `mnema freshness status` first.

The full contract is in the `workspace:project-memory-sharing` reference. The implementation is in `scripts/lib/memory/federation.mjs` and `scripts/lib/memory/sharing-config.mjs`.
