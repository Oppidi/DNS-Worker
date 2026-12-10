-- Migration 0084: Add actual negotiated outbound DNS transport protocol column to logs (DoH, DoH3, DoT, DoQ, Classic)
ALTER TABLE logs ADD COLUMN upstream_protocol TEXT;
