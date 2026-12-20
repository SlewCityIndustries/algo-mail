FROM alpine:3
RUN apk add --no-cache dovecot dovecot-lmtpd dovecot-pgsql dovecot-pigeonhole-plugin postgresql-client
# Owner of all mailbox files. A fixed number, so the volume fits every future image.
RUN addgroup -g 5000 mailbox && adduser -D -H -u 5000 -G mailbox -h /srv/mail -s /sbin/nologin mailbox && mkdir -p /srv/mail && chown mailbox:mailbox /srv/mail
COPY dovecot.conf /etc/dovecot/dovecot.conf
COPY entrypoint.sh /entrypoint.sh
# 993 for mail programs. 4190 (ManageSieve, for the webmail's filter rules) stays inside, like 143.
EXPOSE 993
CMD ["/bin/sh", "/entrypoint.sh"]
