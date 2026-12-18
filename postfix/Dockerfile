FROM alpine:3
RUN apk add --no-cache postfix cyrus-sasl-login cyrus-sasl ca-certificates openssl
COPY master.cf /etc/postfix/master.cf
COPY entrypoint.sh /entrypoint.sh
EXPOSE 25 465 587
CMD ["/bin/sh", "/entrypoint.sh"]
