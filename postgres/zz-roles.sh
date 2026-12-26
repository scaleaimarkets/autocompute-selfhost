#!/bin/bash
# The services sign in with these roles. The image creates them without a password.
set -e
psql -v ON_ERROR_STOP=1 -v pw="$POSTGRES_PASSWORD" -U supabase_admin -d postgres <<'SQL'
alter role authenticator with password :'pw';
alter role supabase_auth_admin with password :'pw';
alter role supabase_storage_admin with password :'pw';
alter role postgres with password :'pw';
SQL
