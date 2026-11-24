import { test } from "node:test";
import assert from "node:assert/strict";
import { commands } from "../packages/core/src/departments.js";
import { slashSuggestions } from "../packages/cli/src/slash-commands.js";

test("slash suggestions include every supported command and filter by prefix", () => {
  const all = slashSuggestions("/");
  assert.deepEqual(
    all.map((suggestion) => suggestion.label),
    commands.map((command) => `/${command}`),
  );
  assert.ok(all.every((suggestion) => suggestion.description.length > 0));
  assert.deepEqual(
    slashSuggestions("/re").map((suggestion) => suggestion.value),
    ["/review ", "/resume "],
  );
  assert.equal(slashSuggestions("  /bud")[0]?.value, "  /budget ");
});

test("slash suggestions complete only the current subcommand token", () => {
  for (const [input, expected] of [
    ["/prompt ", ["/prompt show ", "/prompt set ", "/prompt reset "]],
    ["/prompt s", ["/prompt show ", "/prompt set "]],
    ["/skill a", ["/skill add ", "/skill assign "]],
    ["/skill un", ["/skill unassign "]],
    [
      "/workflow ",
      [
        "/workflow plan ",
        "/workflow save ",
        "/workflow list ",
        "/workflow show ",
        "/workflow run ",
      ],
    ],
    [" /workflow  ru", [" /workflow  run "]],
    ["/prompt show", ["/prompt show "]],
  ] as const) {
    assert.deepEqual(
      slashSuggestions(input).map((suggestion) => suggestion.value),
      expected,
      input,
    );
  }
});

test("ordinary messages, unknown commands, and command arguments have no suggestions", () => {
  for (const input of [
    "",
    "hello",
    "explain /prompt",
    "/unknown",
    "/prompt unknown",
    "/plan ",
    "/build fix the test",
    "/prompt show ",
    '/prompt set master "Use /skill"',
    "/workflow run release",
    "/skill add ./",
    "/permissions read,edit",
    "/prompt\nshow",
    "/Prompt",
  ]) {
    assert.deepEqual(slashSuggestions(input), [], input);
  }
});
