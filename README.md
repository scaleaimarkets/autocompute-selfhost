# AutoCompute self-hosted free stack

Build files for the self-hosted AutoCompute platform on free hosting.

| Folder | What it runs |
|---|---|
| `auth/` | CosmoBase auth (GoTrue) |
| `rest/` | CosmoBase REST (PostgREST) |
| `storage/` | CosmoBase object storage (storage-api) |
| `gateway/` | One HTTPS origin that serves `/auth/v1`, `/rest/v1` and `/storage/v1` |
| `runtime-router/` | Sends Panel runtime calls to the runtime host that owns each application (more than one free runtime host) |
| `db/` | SQL patches for the database schema (`storage-schema.sql`: grants, RLS + service_role policies, cascade + prefix cleanup for the storage API; `panel-artifact-store.sql`: database table + functions that hold Panel artifacts durably) |

Run `db/close-public-access.sql` last, and again after any other SQL here. It keeps the public API roles out of every table and function; only `service_role` has access.

Secrets are set as service environment variables on the host, never in this repository.
