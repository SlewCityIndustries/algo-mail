<?php
// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.
//
// Settings of the webmail, read after the image's own. Server addresses come from docker-compose.yml.
$config['product_name'] = getenv('SITE_NAME') ?: 'AlgoMail';
$config['mail_domain'] = getenv('ROUNDCUBEMAIL_USERNAME_DOMAIN');
$config['cipher_method'] = 'AES-256-CBC';      // encrypts the password in the session; the key is in secrets/
$config['use_https'] = true;                   // HTTPS ends at the reverse proxy
$config['session_samesite'] = 'Strict';
$config['trusted_host_patterns'] = ['^' . preg_quote(getenv('WEBMAIL_HOST')) . '$'];
$config['max_message_size'] = '25M';
$config['enable_spellcheck'] = false;          // would send text to an outside service or need dictionaries
// The visitor's address comes from the reverse proxy, and only from there. It is needed to count wrong passwords.
$config['proxy_whitelist'] = array_merge(...array_map(
    fn ($h) => filter_var($h, FILTER_VALIDATE_IP) ? [$h] : (gethostbynamel($h) ?: []),
    array_filter(explode(' ', getenv('WEBMAIL_TRUSTED_PROXIES') ?: ''))));
$config['login_rate_limit'] = 5;

$config['create_default_folders'] = true;
$config['drafts_mbox'] = 'Drafts';
$config['sent_mbox'] = 'Sent';
$config['junk_mbox'] = 'Junk';
$config['trash_mbox'] = 'Trash';
$config['archive_mbox'] = 'Archive';

// Filter rules (Settings, Filters and Forwarding). Dovecot keeps and runs them; see dovecot/dovecot.conf.
$config['managesieve_host'] = 'dovecot:4190';      // plain, on a network of its own inside this server, like IMAP on 143
$config['managesieve_auth_type'] = 'PLAIN';
$config['managesieve_script_name'] = 'roundcube';
$config['managesieve_vacation'] = 0;               // automatic answers are off in Dovecot, so the webmail hides them
$config['managesieve_forward'] = 1;                // the simple "forward everything" page
$config['managesieve_raw_editor'] = true;
