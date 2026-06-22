import { describe, it, expect } from "vitest";
import { computeCost } from "../src/cost";

describe("computeCost", () => {
  it("returns undefined for no usages", () => {
    expect(computeCost([])).toBeUndefined();
  });

  it("computes cost for a single known model", () => {
    const cost = computeCost([
      { model: "claude-haiku-4-5", inputTokens: 1_000_000, outputTokens: 1_000_000 },
    ]);
    // 1.00 in + 5.00 out per 1M tokens.
    expect(cost).toEqual({
      usd: 6,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      models: [{ id: "claude-haiku-4-5", input_tokens: 1_000_000, output_tokens: 1_000_000 }],
    });
  });

  it("merges multiple usages for the same model id into one entry", () => {
    const cost = computeCost([
      { model: "claude-sonnet-4-6", inputTokens: 500_000, outputTokens: 100_000 },
      { model: "claude-sonnet-4-6", inputTokens: 500_000, outputTokens: 100_000 },
    ])!;
    expect(cost.models).toHaveLength(1);
    expect(cost.models[0]).toEqual({
      id: "claude-sonnet-4-6",
      input_tokens: 1_000_000,
      output_tokens: 200_000,
    });
    expect(cost.input_tokens).toBe(1_000_000);
    expect(cost.output_tokens).toBe(200_000);
    // 1M in * 3.00 + 0.2M out * 15.00 = 3 + 3 = 6.
    expect(cost.usd).toBe(6);
  });

  it("sums across distinct models and totals", () => {
    const cost = computeCost([
      { model: "claude-haiku-4-5", inputTokens: 1_000_000, outputTokens: 0 },
      { model: "claude-opus-4-8", inputTokens: 0, outputTokens: 1_000_000 },
    ])!;
    expect(cost.models).toHaveLength(2);
    expect(cost.input_tokens).toBe(1_000_000);
    expect(cost.output_tokens).toBe(1_000_000);
    // haiku 1M in = 1.00; opus 1M out = 25.00.
    expect(cost.usd).toBe(26);
  });

  it("counts unknown model tokens but adds $0 to usd", () => {
    const cost = computeCost([
      { model: "mystery-model", inputTokens: 1234, outputTokens: 567 },
      { model: "claude-haiku-4-5", inputTokens: 1_000_000, outputTokens: 0 },
    ])!;
    expect(cost.input_tokens).toBe(1_001_234);
    expect(cost.output_tokens).toBe(567);
    expect(cost.models).toHaveLength(2);
    // Only the known haiku input (1M * 1.00) contributes.
    expect(cost.usd).toBe(1);
  });

  it("rounds usd to 6 decimals", () => {
    // 1 input token of haiku = 1.00 / 1e6 = 0.000001 exactly.
    const cost = computeCost([
      { model: "claude-haiku-4-5", inputTokens: 1, outputTokens: 0 },
    ])!;
    expect(cost.usd).toBe(0.000001);
  });
});
