import type { Component } from "solid-js";
import { vocalContourPath, type VocalContourOptions } from "~/lib/vocalContour";

export type VocalPitchContourProps = VocalContourOptions;

// The enclosing pitch SVG starts after the canvas's piano axis.
const VocalPitchContour: Component<VocalPitchContourProps> = (props) => (
  <g transform={`translate(${-props.axisWidth} 0)`} role="img" aria-label="Detected vocal pitch, estimated dominant voice" pointer-events="none">
    <path class="pitch-vocal-contour" d={vocalContourPath(props)} fill="none" stroke="hsl(var(--pitch-vocal-contour))" stroke-width="2" pointer-events="none" />
  </g>
);

export default VocalPitchContour;
