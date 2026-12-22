# AutoCompute self-hosted free stack

Build files for the self-hosted AutoCompute platform on free hosting.

| Folder | What it runs |
|---|---|
| `auth/` | CosmoBase auth (GoTrue) |
| `rest/` | CosmoBase REST (PostgREST) |
| `storage/` | CosmoBase object storage (storage-api) |
| `gateway/` | One HTTPS origin that serves `/auth/v1`, `/rest/v1` and `/storage/v1` |

Secrets are set as service environment variables on the host, never in this repository.
