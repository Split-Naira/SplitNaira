# Project history and batch distribution policy

## History actions (#1797)

| Change           | History action                           | Recorded when                    |
| ---------------- | ---------------------------------------- | -------------------------------- |
| Metadata         | `update_metadata`                        | Unsigned transaction is prepared |
| Collaborators    | `update_collaborators`                   | Unsigned transaction is prepared |
| Lock             | `lock`                                   | Unsigned transaction is prepared |
| Archive, restore | `project.archived`, `project.restored`   | Off-chain change is saved        |
| Expiration       | `expiration.state`, `expiration.reached` | Off-chain state changes          |

A prepared transaction may never be signed, so the first three rows are not proof of an on-chain change. Create, deposit, distribute and claim are on-chain actions; read them from contract events.

Read-only check for archived projects with no matching history (do not invent missing rows):

```sql
SELECT DISTINCT a."projectId" FROM project_archivals a
WHERE NOT EXISTS (SELECT 1 FROM project_edit_history h
  WHERE h.project_id = a."projectId" AND h.action = 'project.archived');
```

## Batch distribution (#1796)

The backend prepares one project at a time and does not expose `batch_distribute`. If that changes, keep input order, report each project's result, and never mark a batch successful when an entry failed. A timeout is an unknown outcome: reconcile it before allowing another submission.
