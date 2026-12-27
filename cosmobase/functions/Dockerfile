# CosmoBase functions: each folder is one, served at /functions/v1/<folder>.
FROM supabase/edge-runtime:v1.84.1
COPY . /home/deno/functions
CMD ["start", "--main-service", "/home/deno/functions/main", "--port", "9000"]
