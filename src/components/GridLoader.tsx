import { memo, type CSSProperties } from "react";
import { GRID_FRAMES, gridLoaderArt } from "../lib/grid-loader";

const strips = new Map<number, CSSProperties>();

/**
 * The frames are a long image URL. One shared rule per size keeps it out of every row.
 * An adopted sheet, because the release content policy can refuse an inline <style>.
 */
function stripStyle(size: number): CSSProperties {
  let style = strips.get(size);
  if (style) return style;
  style = { width: size * GRID_FRAMES };
  const { moving, still } = gridLoaderArt(size);
  if (typeof document !== "undefined" && "adoptedStyleSheets" in document && "replaceSync" in CSSStyleSheet.prototype) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`.grid-loader[data-size="${size}"] { --grid-moving: ${moving}; --grid-still: ${still}; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } else {
    style = { ...style, "--grid-moving": moving, "--grid-still": still } as CSSProperties;
  }
  strips.set(size, style);
  return style;
}

/** Nine cells. The bright one walks the ring. Used for sidebar loading. */
export const GridLoader = memo(function GridLoader({
  size = 12,
  label = "Loading",
}: {
  size?: number;
  label?: string;
}) {
  return (
    <span
      role="status"
      aria-label={label}
      className="relative inline-block shrink-0 overflow-hidden"
      style={{ width: size, height: size }}
    >
      <span
        data-size={size}
        className="grid-loader absolute top-0 left-0 block h-full"
        style={stripStyle(size)}
      />
    </span>
  );
});
