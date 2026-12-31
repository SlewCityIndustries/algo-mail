-- The time of day for reminders about held mail, in the user's own time zone.
ALTER TABLE users ADD COLUMN held_reminder_hour int CHECK (held_reminder_hour BETWEEN 0 AND 23);   -- NULL: at any time
ALTER TABLE users ADD COLUMN held_reminder_tz text;                                                -- such as America/Chicago
ALTER TABLE users ADD CHECK (held_reminder_hour IS NULL OR held_reminder_tz IS NOT NULL);
