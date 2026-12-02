import { useEffect, useRef, useState } from "react";
import { useLatest } from "../../lib/hooks";

// The mode and access chips' menu (their own chunks): apart from `ComposerChips`, which the entry imports.

/** Gap between a chip and the menu it opens (decision 56). */
const MENU_GAP = 4;

export function useChipMenu(onOpenChange: (open: boolean) => void) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(false);
  const openRef = useRef(false);
  const onChangeRef = useLatest(onOpenChange);
  const setOpen = (next: boolean) => {
    if (openRef.current === next) return;
    openRef.current = next;
    setOpenState(next);
    onChangeRef.current(next);
  };
  useEffect(
    () => () => {
      if (!openRef.current) return;
      openRef.current = false;
      onChangeRef.current(false);
    },
    [onChangeRef],
  );
  const at = () => {
    const r = ref.current?.getBoundingClientRect();
    return r ? { x: r.left, y: r.top - MENU_GAP } : { x: 0, y: 0 };
  };
  return { ref, open, setOpen, at };
}
