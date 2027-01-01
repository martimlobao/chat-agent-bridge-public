-- Linking that needs the user to type something into the web app (Telegram's login code and
-- two-step verification password).

-- Reported by the collector: what it waits for (LinkPrompt in the shared contract, as JSON).
ALTER TABLE links ADD COLUMN prompt TEXT CHECK (prompt IS NULL OR json_valid(prompt));

-- Written by the user and cleared by the next sync, which hands it to the collector: a secret is
-- never kept longer than that (LinkAnswer in the shared contract, as JSON).
ALTER TABLE links ADD COLUMN answer TEXT CHECK (answer IS NULL OR json_valid(answer));
