# CosmoBase's one public address: /rest/v1, /auth/v1, /storage/v1, /realtime/v1, /functions/v1 and /graphql/v1.
FROM caddy:2.10-alpine
# The image's program carries a permission for ports below 1024, which the host refuses to start. A copy has none.
RUN cp /usr/bin/caddy /usr/local/bin/gateway
COPY Caddyfile /etc/caddy/Caddyfile
CMD ["gateway", "run", "--config", "/etc/caddy/Caddyfile"]
