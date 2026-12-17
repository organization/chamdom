export type Affine = [number, number, number, number, number, number];

export interface SvgBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SvgViewport {
  width: number;
  height: number;
}

export interface TextRun {
  element: number;
  node: number;
  box: SvgBox;
  offset: (index: number) => number;
}

export interface SvgLayout {
  box: SvgBox;
  matrix: number[];
}
