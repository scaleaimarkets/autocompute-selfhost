# CosmoBase gateway: one HTTPS origin with /auth/v1, /rest/v1 and /storage/v1.
FROM nginx:1.27-alpine
COPY default.conf.template /etc/nginx/templates/default.conf.template
# The three services behind the gateway. Override on the host to move one.
ENV PORT=8000 \
    AUTH_HOST=autocompute-auth.onrender.com \
    REST_HOST=autocompute-rest.onrender.com \
    STORAGE_HOST=autocompute-storage.onrender.com
