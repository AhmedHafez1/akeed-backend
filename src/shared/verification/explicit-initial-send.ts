/** Recorded only when a signed-in merchant explicitly starts verification. */
export const explicitInitialSendMetadata = { explicit_initial_send: true };

export function isExplicitInitialSend(metadata: unknown): boolean {
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    'explicit_initial_send' in metadata &&
    metadata.explicit_initial_send === true
  );
}
