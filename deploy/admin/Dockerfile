# The publisher's control panel (admin/), run from a clone of this repository
# mounted at /repo: the publisher reads releases from git. Built on the mini PC.
FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git rsync openssh-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
ENTRYPOINT ["sh", "/repo/deploy/admin/start.sh"]
