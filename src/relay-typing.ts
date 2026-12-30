// Length-based typing pause after a completed reply arrives, capped at 10s.
// 0.5s plus 20ms per character gives a brief pause for short replies.
export function relayTypingDelay(text: string) {
  return Math.min(10_000, 500 + text.length * 20);
}
