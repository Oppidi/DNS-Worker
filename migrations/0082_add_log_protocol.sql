-- Migration 0082: Add inbound DNS request protocol column to logs (DoH, DoH3, DoT, DoQ, Classic)
ALTER TABLE logs ADD COLUMN protocol TEXT;
