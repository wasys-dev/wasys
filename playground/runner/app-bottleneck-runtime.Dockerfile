# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache ruby perl sqlite python3 strace
COPY app-bottleneck-ruby.rb /opt/c3/app-bottleneck-ruby.rb
COPY app-bottleneck-perl.pl /opt/c3/app-bottleneck-perl.pl
COPY app-bottleneck-python.py /opt/c3/app-bottleneck-python.py
COPY app-bottleneck-sqlite.sql /opt/c3/app-bottleneck-sqlite.sql
COPY app-bottleneck-sqlite.sh /opt/c3/app-bottleneck-sqlite.sh
RUN chmod 755 /opt/c3/app-bottleneck-sqlite.sh
