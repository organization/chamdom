export interface Interest {
  target: number;
  gain: object | null;
  lose: object | null;
  suppressFocus: boolean;
  explicit: boolean;
}
