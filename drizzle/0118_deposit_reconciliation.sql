ALTER TABLE verification_deposits
  DROP CONSTRAINT verification_deposits_handoff_check,
  ADD CONSTRAINT verification_deposits_handoff_check
    CHECK (handoff_state IS NULL OR handoff_state IN (
      'pending', 'manual_required', 'edit_failed', 'review_required',
      'reviewing', 'manual_confirmed', 'ready', 'reconciliation_required'
    ));
