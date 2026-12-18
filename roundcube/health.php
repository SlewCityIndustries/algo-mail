<?php
// Healthy means that the sign-in form appears. An open port alone says nothing: without its database tables the
// webmail still answers, with an error.
$host = getenv('WEBMAIL_HOST');
$page = @file_get_contents('http://127.0.0.1:8000/', false, stream_context_create(['http' => ['header' => "Host: $host", 'timeout' => 5]]));
exit($page && str_contains($page, 'rcmloginuser') ? 0 : 1);
