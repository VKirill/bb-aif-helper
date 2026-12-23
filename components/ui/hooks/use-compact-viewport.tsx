import { useMediaQuery } from "./use-media-query.js";

export function useIsCompactViewport(): boolean {
  return useMediaQuery("(max-width: 767px)");
}
