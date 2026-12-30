# SPDX-License-Identifier: MIT
FROM alpine:3.23
RUN apk add --no-cache ruby perl sqlite python3 strace
COPY app-bottleneck-ruby.rb /opt/c3/app-bottleneck-ruby.rb
COPY app-bottleneck-perl.pl /opt/c3/app-bottleneck-perl.pl
COPY app-bottleneck-python.py /opt/c3/app-bottleneck-python.py
COPY app-bottleneck-sqlite.sql /opt/c3/app-bottleneck-sqlite.sql
COPY app-bottleneck-sqlite.sh /opt/c3/app-bottleneck-sqlite.sh
COPY app-bottleneck-sqlite-memory.sh /opt/c3/app-bottleneck-sqlite-memory.sh
RUN { \
      printf '.output /dev/null\nPRAGMA temp_store=MEMORY;\nPRAGMA journal_mode=OFF;\nPRAGMA mmap_size=0;\n.output stdout\n'; \
      cat /opt/c3/app-bottleneck-sqlite.sql; \
    } > /opt/c3/app-bottleneck-sqlite-memory.sql \
 && chmod 755 /opt/c3/app-bottleneck-sqlite.sh /opt/c3/app-bottleneck-sqlite-memory.sh
