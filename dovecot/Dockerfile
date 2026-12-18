FROM alpine:3
RUN apk add --no-cache dovecot dovecot-lmtpd dovecot-pgsql postgresql-client
# Owner of all mailbox files. A fixed number, so the volume fits every future image.
RUN addgroup -g 5000 mailbox && adduser -D -H -u 5000 -G mailbox -h /srv/mail -s /sbin/nologin mailbox && mkdir -p /srv/mail && chown mailbox:mailbox /srv/mail
COPY dovecot.conf /etc/dovecot/dovecot.conf
COPY entrypoint.sh /entrypoint.sh
EXPOSE 993
CMD ["/bin/sh", "/entrypoint.sh"]
