# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache gcc musl-dev strace
COPY app-bottleneck-gcc.c /opt/c3/app-bottleneck-gcc.c
COPY app-bottleneck-gcc.sh /opt/c3/app-bottleneck-gcc.sh
COPY invalidation-causal-probe.c /opt/c3/invalidation-causal-probe.c
RUN chmod 755 /opt/c3/app-bottleneck-gcc.sh
