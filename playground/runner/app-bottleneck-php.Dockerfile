# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache php84 php84-openssl php84-zlib php84-mbstring
COPY app-bottleneck-php.php /opt/c3/app-bottleneck-php.php
