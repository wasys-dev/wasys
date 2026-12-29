# SPDX-License-Identifier: MIT
FROM ruby@sha256:116b27bdc5453ebb6f185d635b64cda3ab95415035b9467f8f21622762fbfe2f
RUN apk add --no-cache openssl sqlite git perl redis
