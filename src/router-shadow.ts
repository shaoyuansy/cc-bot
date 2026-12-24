export type ShadowDelta = { sequence: number; payload: unknown };
export type ShadowSwap = { successor: string; summary: string; deltas: readonly ShadowDelta[] };
/** Coordinates a forked Router successor without changing business decisions. */
export class RouterShadowCoordinator {
  #base?: string; #baseSequence = 0; #successor?: string; #summary?: string; #deltas: ShadowDelta[] = [];
  begin(base: string, sequence: number) { this.#base = base; this.#baseSequence = sequence; this.#successor = undefined; this.#summary = undefined; this.#deltas = []; }
  append(delta: ShadowDelta) { if (this.#base && delta.sequence > this.#baseSequence) this.#deltas.push(delta); }
  ready(successor: string, summary: string) { if (!this.#base || !successor || !summary) return false; this.#successor = successor; this.#summary = summary; return true; }
  swap(current: string, pendingPeerOrTool = false): ShadowSwap | undefined {
    if (!this.#base || current !== this.#base || pendingPeerOrTool || !this.#successor || !this.#summary) return;
    const result = { successor: this.#successor, summary: this.#summary, deltas: [...this.#deltas] };
    this.#base = undefined; this.#successor = undefined; this.#summary = undefined; this.#deltas = [];
    return result;
  }
  reset() { this.#base = undefined; this.#successor = undefined; this.#summary = undefined; this.#deltas = []; }
  get active() { return !!this.#base; }
}
