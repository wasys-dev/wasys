# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache lua5.4
COPY region-lua54.lua /opt/c3/region-lua54.lua
