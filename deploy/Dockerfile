# The web server only: the site is mounted at /srv (the folder the publisher
# on the mini PC keeps up to date; see vps-piracicaba, sites/static-motors).
FROM caddy:2-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=4 CMD wget -qO- http://127.0.0.1/healthz || exit 1
