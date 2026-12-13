-- Add DNS response TTL column to query logs
ALTER TABLE logs ADD COLUMN ttl INTEGER;
