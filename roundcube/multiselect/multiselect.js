// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

window.rcmail && rcmail.addEventListener('init', function () {
    var list = rcmail.message_list,
        header = $('#messagelist-header');

    if (!list || !header.length) {
        return;
    }

    var text = function (name) { return rcmail.gettext(name, 'multiselect'); };

    // Check boxes are on until somebody turns them off with Select > Selection, which the skin remembers.
    if ((rcmail.local_storage_get_item('prefs.elastic', {}) || {})['list-selection'] == null) {
        $(rcmail.gui_objects.messagelist).addClass('withselection');
    }

    var bar = $('<div id="multiselect-bar" role="toolbar">').attr('aria-label', text('actions')).hide();

    // The bar lies over the list's header, so the list does not move under a finger that is ticking boxes.
    var button = function (name, label, title, action) {
        return $('<a href="#" role="button">').addClass(name).attr('title', title)
            .append($('<span>').text(label))
            .on('click', function (e) {
                e.preventDefault();
                if (!$(this).is('.disabled')) {
                    action(this, e);
                }
            })
            .appendTo(bar);
    };

    button('clear', '', text('clear'), function () { rcmail.command('select-none'); update(); }).attr('aria-label', text('clear'));
    var count = $('<span class="count" role="status">').appendTo(bar);
    var all = button('all', text('all'), text('selectpage'), function () {
        rcmail.command(whole_page() ? 'select-none' : 'select-all', 'page');
        update();
    });
    var archive = rcmail.env.archive_folder && button('archive', text('archive'), text('archive'), function () { rcmail.command('plugin.archive'); });
    button('delete', rcmail.gettext('delete'), rcmail.gettext('delete'), function (obj, e) { rcmail.command('delete', '', obj, e); });
    button('move', rcmail.gettext('move'), rcmail.gettext('move'), function (obj, e) { rcmail.command('move', '', obj, e); });
    var mark = button('readstate', '', '', function () { rcmail.command('mark', any_unread() ? 'read' : 'unread'); setTimeout(update, 0); });
    header.append(bar);

    function any_unread() {
        return list.get_selection().some(function (uid) { return (list.rows[uid] || {}).unread; });
    }

    function whole_page() {
        return list.rowcount > 0 && list.get_selection().length >= list.rowcount;
    }

    function in_archive() {
        var folder = rcmail.env.archive_folder;
        return rcmail.env.mailbox == folder || String(rcmail.env.mailbox).indexOf(folder + rcmail.env.delimiter) === 0;
    }

    function update() {
        var n = list.get_selection().length,
            // One message that is merely open is not a selection.
            show = n > 1 || (n == 1 && list.multi_selecting),
            unread = show && any_unread();

        // "All" in the Select menu covers the messages on other pages too.
        n = rcmail.select_all_mode ? rcmail.env.messagecount : n;
        count.text(n).attr('aria-label', text('selected').replace('$n', n));
        all.toggleClass('on', whole_page());
        if (archive) {
            archive.toggle(!in_archive());
        }
        mark.toggleClass('unread', !unread).attr('title', rcmail.gettext(unread ? 'markasread' : 'markasunread'))
            .children('span').text(text(unread ? 'read' : 'unread'));
        bar.toggle(show);
        header.toggleClass('multiselecting', show);
    }

    list.addEventListener('select', update);
    // Rows also go without a "select": moved, deleted, or another folder opened.
    ['listupdate', 'afterlist', 'aftermark', 'aftermove', 'afterdelete', 'afterplugin.archive', 'afterselect-all', 'afterselect-none'].forEach(function (name) {
        rcmail.addEventListener(name, function () { setTimeout(update, 0); });
    });
});
