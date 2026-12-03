export class RingBuffer {
  readonly #values: Float64Array;
  #next = 0;
  #length = 0;

  constructor(capacity = 128) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Capacity must be a positive integer");
    this.#values = new Float64Array(capacity);
  }
  get length() { return this.#length; }
  clear() { this.#length = 0; this.#next = 0; }
  push(value: number) {
    if (!Number.isFinite(value)) throw new RangeError("Expected a finite sample");
    this.#values[this.#next] = value;
    this.#next = (this.#next + 1) % this.#values.length;
    this.#length = Math.min(this.#length + 1, this.#values.length);
  }
  at(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.#length) throw new RangeError("Sample index out of range");
    const slot = (this.#values.length + this.#next - this.#length + index) % this.#values.length;
    return this.#values[slot]!;
  }
  toArray() { return Array.from({ length: this.#length }, (_, i) => this.at(i)); }
}
