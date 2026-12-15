import test from "node:test";
import assert from "node:assert/strict";
import { catalog, resolveRoute, approvedRoute } from "./catalog.mjs";
import { consolidate, defaultAgents, upgradeRoster } from "./roles.mjs";

test("model choices are restricted to supported effort combinations", () => {
  for (const item of catalog) {
    for (const effort of item.efforts) {
      const route = resolveRoute({ ...item, effort });
      assert.equal(
        route.model,
        item.cli === "gemini" ? item.id + "-" + effort : item.id
      );
      assert.equal(route.provider, item.cli);
      assert.equal(route.effort, effort);
    }
    assert.throws(() => resolveRoute({ ...item, effort: "--model" }));
  }
  assert.throws(() =>
    resolveRoute({
      provider: "Google",
      model: "Gemini 4 Hydrogen",
      effort: "ultra",
    })
  );
  assert.throws(() =>
    resolveRoute({ provider: "Anthropic", model: "--settings", effort: "high" })
  );
  for (const member of defaultAgents)
    assert.equal(approvedRoute(member, defaultAgents).effort, member.effort);
});
test("explicit choices survive a later bootstrap even when matching an old default", () => {
  const choice = {
    id: "frontend",
    model: "GPT-6.2 Sol",
    provider: "OpenAI",
    effort: "medium",
    dispatchVersion: 1,
  };
  assert.deepEqual(upgradeRoster([choice]), [choice]);
  const [merged] = consolidate(upgradeRoster([choice]));
  assert.equal(merged.id, "fullstack");
  assert.equal(approvedRoute(merged, defaultAgents).model, "gpt-6.2-sol");
  assert.throws(() =>
    approvedRoute({ ...merged, dispatchVersion: undefined }, defaultAgents)
  );
});
