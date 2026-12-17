export interface AccessibilityTraversal {
  stack: Set<number>;
  labelledBy: boolean;
  hidden: boolean;
}
