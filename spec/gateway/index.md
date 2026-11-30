# Hub Handout & Gateway Retry

## Story: Single-flight Hub bootstrap retry

> As an OpenClaw gateway operator booting alongside the Hub, handout retries never spin faster than a bounded positive interval and apply the Hub handout once the pending marker clears.

### Retry intervals remain bounded and handout application stops further polling

Negative, zero, or oversized intervals clamp to safe timer bounds, and clearing the pending file marks the handout applied.

```quint
type HandoutState = {
  pending: bool,
  intervalMs: int,
  applied: bool,
}

pure val initial: HandoutState = {
  pending: true,
  intervalMs: 30000,
  applied: false,
}

pure def canApplyHandout(h: HandoutState): bool =
  not(h.pending) and not(h.applied) and h.intervalMs > 0

pure def clearPending(h: HandoutState): HandoutState =
  { ...h, pending: false }

pure def applyHandout(h: HandoutState): HandoutState =
  { ...h, applied: true }

pure def alwaysPositiveInterval(h: HandoutState): bool =
  h.intervalMs > 0

pure def sometimesApplied(h: HandoutState): bool =
  h.applied
```
