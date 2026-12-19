ALTER TABLE verifications
  ADD COLUMN IF NOT EXISTS risk_level text
    CONSTRAINT verifications_risk_level_check CHECK (risk_level IN ('reliable', 'risky')),
  ADD COLUMN IF NOT EXISTS risk_counts jsonb;
