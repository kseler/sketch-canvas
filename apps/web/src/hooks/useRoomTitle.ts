import { useCallback, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { readRoomTitle } from '../lib/roomTitle';

// The room's name (lib/roomTitle.ts), updated when anyone renames it.
export function useRoomTitle(meta: Y.Map<unknown> | null, roomId: string): string {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!meta) return () => {};
      // Yjs calls observers with (event, transaction); React's callback takes none.
      const observer = () => onChange();
      meta.observe(observer);
      return () => meta.unobserve(observer);
    },
    [meta],
  );
  return useSyncExternalStore(subscribe, () => readRoomTitle(meta, roomId));
}
