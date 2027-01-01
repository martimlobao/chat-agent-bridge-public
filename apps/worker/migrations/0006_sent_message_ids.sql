-- The id the platform gave a sent message. On WhatsApp it is message_id itself; Telegram picks
-- its own, and message_id is then only the key that stops a second send.
ALTER TABLE outgoing_messages ADD COLUMN sent_message_id TEXT;
UPDATE outgoing_messages SET sent_message_id = message_id WHERE status = 'sent';
