import { useRef, useState } from "react";
import type { DragEvent } from "react";

const hasFiles = (event: DragEvent) =>
  event.dataTransfer.types.includes("Files");

export function useFileDrop(
  onDrop: (files: Array<File>) => void,
  disabled = false,
) {
  const depth = useRef(0);
  const [over, setOver] = useState(false);

  return {
    over: !disabled && over,
    handlers: {
      onDragEnter: (event: DragEvent) => {
        if (disabled || !hasFiles(event)) {
          return;
        }

        depth.current += 1;
        setOver(true);
      },
      onDragLeave: (event: DragEvent) => {
        if (disabled || !hasFiles(event)) {
          return;
        }

        depth.current = Math.max(0, depth.current - 1);

        if (depth.current === 0) {
          setOver(false);
        }
      },
      onDragOver: (event: DragEvent) => {
        if (!disabled && hasFiles(event)) {
          event.preventDefault();
        }
      },
      onDrop: (event: DragEvent) => {
        if (disabled || !hasFiles(event)) {
          return;
        }

        event.preventDefault();
        depth.current = 0;
        setOver(false);
        onDrop([...event.dataTransfer.files]);
      },
    },
  };
}
