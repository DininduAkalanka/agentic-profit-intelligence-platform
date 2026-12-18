FROM postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
# Security fixes newer than the base image, as minimum versions: Alpine keeps only the latest build of each package,
# so an exact pin breaks the build as soon as a newer fix is published.
# Both the application stack and the test harness start PostgreSQL directly as postgres.
RUN apk add --no-cache --upgrade \
        'busybox>=1.37.0-r35' 'busybox-binsh>=1.37.0-r35' 'ssl_client>=1.37.0-r35' 'krb5-libs>=1.22.4-r0' \
        'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'libxml2>=2.13.9-r5' \
    && rm /usr/local/bin/gosu
USER postgres
