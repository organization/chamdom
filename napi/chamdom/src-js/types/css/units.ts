export interface Length {
  pct: number;
  px: number;
}

export interface UnitToken {
  kind: string;
  value: number;
  unit: string;
}

export interface Linear {
  pct: number;
  px: number;
  scalar: boolean;
}
