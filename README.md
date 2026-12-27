# AutoCompute self-hosted free stack

Build files for the self-hosted AutoCompute platform on free hosting.

| Folder | What it runs |
|---|---|
| `auth/` | CosmoBase auth (GoTrue) |
| `rest/` | CosmoBase REST (PostgREST) |
| `storage/` | CosmoBase object storage (storage-api) |
| `gateway/` | One HTTPS origin that serves `/auth/v1`, `/rest/v1` and `/storage/v1` |
| `runtime-router/` | Sends Panel runtime calls to the runtime host that owns each application (more than one free runtime host) |
| `cosmobase/` | CosmoBase for all applications: `rest`, `auth`, `storage`, `realtime`, `functions` and the `gateway` in front of them |
| `postgres/` | CosmoBase database server on a persistent disk, and `copy-from.sh`, which copies another database into it |
| `db/` | SQL patches for the database schema (`storage-schema.sql`: grants, RLS + service_role policies, cascade + prefix cleanup for the storage API; `panel-artifact-store.sql`: database table + functions that hold Panel artifacts durably) |

Secrets are set as service environment variables on the host, never in this repository.
