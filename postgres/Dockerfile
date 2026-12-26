# CosmoBase database server: the same Postgres build and extensions (pg_cron, pg_net, vault, vector) the
# hosted project ran, on our own disk. The version is pinned so a copied database behaves the same.
FROM supabase/postgres:17.4.1.074
# A mounted disk has a lost+found folder at its root, which initdb refuses. Keep the data one level down.
ENV PGDATA=/data/pg
COPY zz-roles.sh /docker-entrypoint-initdb.d/zz-roles.sh
COPY copy-from.sh start.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/copy-from.sh /usr/local/bin/start.sh /docker-entrypoint-initdb.d/zz-roles.sh
ENTRYPOINT ["/usr/local/bin/start.sh"]
CMD []
