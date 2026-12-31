<?php
// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

/**
 * Selecting several messages at once: check boxes in the message list, and a bar with what can be done with them.
 * Roundcube has both, but hidden in menus, and on a phone hard to find.
 */
class multiselect extends rcube_plugin
{
    public $task = 'mail';
    public $noframe = true;
    public $noajax = true;

    public function init()
    {
        $rcmail = rcmail::get_instance();
        if ($rcmail->action !== '' || !$rcmail->output instanceof rcmail_output_html) {
            return;
        }
        $this->add_texts('localization/', true);
        $rcmail->output->add_label('delete', 'move', 'markasread', 'markasunread');
        $this->include_script('multiselect.js');
        $this->include_stylesheet('multiselect.css');
    }
}
