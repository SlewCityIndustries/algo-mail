# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# The bundled reverse proxy: nginx with the AlgoMail sites. openssl makes the temporary certificates that let
# nginx start before Let's Encrypt has issued the real ones.
FROM nginx:1-alpine
RUN apk add --no-cache openssl && rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/nginx.conf
COPY proxy_params.conf sites.conf.template /etc/nginx/algomail/
COPY --chmod=0755 40-algomail.sh /docker-entrypoint.d/40-algomail.sh
