// DEMO_LIVE fixture: intentionally missing the excessive-discount boundary.
export function payable(total: number, discount: number): number {
  return total - discount;
}
