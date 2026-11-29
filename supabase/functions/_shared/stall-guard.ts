// The same batch back on a user's next turn means nothing got written for that
// user (bad AI answer, failed update). Mark them stuck so the run moves on to other users instead
// of looping, re-billing the LLM, or stopping everyone's work.
export function createStallGuard() {
  const stuckUserIds = new Set<string>();
  const lastKey = new Map<string, string>(); // per user: users take turns (aiBatches)
  return {
    stuckUserIds,
    isStalled(rows: Array<{ user_id: string; account_uid: string; entry_reference: string }>): boolean {
      const key = rows.map((r) => `${r.account_uid}:${r.entry_reference}`).join();
      const user = rows[0].user_id;
      if (key !== lastKey.get(user)) {
        lastKey.set(user, key);
        return false;
      }
      stuckUserIds.add(user);
      lastKey.delete(user);
      return true;
    },
  };
}
