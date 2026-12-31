-- Reminder emails about mail that is held for payment (see src/reminders.ts).
ALTER TABLE users ADD COLUMN held_reminder_days int CHECK (held_reminder_days BETWEEN 1 AND 30);   -- NULL: never
ALTER TABLE users ADD COLUMN held_reminded_at timestamptz;
