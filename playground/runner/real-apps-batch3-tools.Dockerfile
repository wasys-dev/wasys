# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache zstd xz bzip2 lua5.4 jq redis
