# SPDX-License-Identifier: MIT
FROM --platform=linux/amd64 alpine:3.21.3
RUN apk add --no-cache --no-progress python3 nodejs npm
COPY integration/upstream-apps/guest/ /opt/c3-upstream-apps/
COPY integration/upstream-apps/guest/init /init
RUN chmod 0755 /init
