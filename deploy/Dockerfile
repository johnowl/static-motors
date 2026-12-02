# The built site (_site, from the workflow) served by Caddy. The photos come
# first: they change rarely, so their layer is reused between versions.
FROM caddy:2-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY _site/img /srv/img
COPY _site /srv
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=4 CMD wget -qO- http://127.0.0.1/healthz || exit 1
