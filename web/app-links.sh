#!/bin/sh
# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
#
# Writes the files that let the mobile app open links to this server (iOS universal links, Android App Links).
# Runs when the container starts. Without APP_IOS_APP_IDS or APP_ANDROID_PACKAGE the files are missing: 404.
set -eu
out=/tmp/app-links
mkdir -p "$out"
rm -f "$out"/*

# Each value is checked against a strict pattern, so it can go into JSON as it is.
list() {   # "a, b" -> "a","b"
  printf '%s' "$1" | tr ',' '\n' | sed 's/^ *//; s/ *$//' | grep -v '^$' | while read -r v; do
    printf '%s' "$v" | grep -Eq "$2" || { echo "app-links: ignoring \"$v\": wrong format" >&2; continue; }
    printf '"%s",' "$v"
  done | sed 's/,$//'
}

ios="$(list "${APP_IOS_APP_IDS:-}" '^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$')"
if [ -n "$ios" ]; then
  # Pages for senders (payment, web form, agents) stay in the browser; the user's own pages open in the app.
  cat >"$out/apple-app-site-association" <<JSON
{"applinks":{"details":[{"appIDs":[$ios],"components":[
{"/":"/pay/*","exclude":true},{"/":"/send","exclude":true},{"/":"/agents","exclude":true},{"/":"/api/*","exclude":true},
{"/":"*"}]}]},"webcredentials":{"apps":[$ios]}}
JSON
fi

pkg="${APP_ANDROID_PACKAGE:-}"
sha="$(list "${APP_ANDROID_SHA256:-}" '^([0-9A-F]{2}:){31}[0-9A-F]{2}$')"
if [ -n "$pkg" ] && [ -n "$sha" ] && printf '%s' "$pkg" | grep -Eq '^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$'; then
  cat >"$out/assetlinks.json" <<JSON
[{"relation":["delegate_permission/common.handle_all_urls","delegate_permission/common.get_login_creds"],
"target":{"namespace":"android_app","package_name":"$pkg","sha256_cert_fingerprints":[$sha]}}]
JSON
fi
