import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { act, createElement } from "react";
import { render } from "ink";
import { CommandInput } from "../packages/cli/src/command-input.js";

async function terminalInput(t: TestContext, busy = false) {
  const environment = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  };
  const previousActEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  });
  let frame = "";
  const stdout = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        frame = stripVTControlCharacters(chunk.toString());
        callback();
      },
    }),
    { columns: 100 },
  );
  const submitted: string[] = [];
  let app: ReturnType<typeof render>;
  await act(async () => {
    app = render(
      createElement(CommandInput, {
        busy,
        onSubmit: (value) => submitted.push(value),
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stdout as unknown as NodeJS.WriteStream,
        debug: true,
        patchConsole: false,
      },
    );
  });
  t.after(async () => {
    await act(async () => app.unmount());
    app.cleanup();
    stdin.destroy();
    stdout.destroy();
    if (previousActEnvironment === undefined)
      delete environment.IS_REACT_ACT_ENVIRONMENT;
    else environment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  });
  return {
    submitted,
    frame: () => frame,
    async type(value: string) {
      await act(async () => {
        stdin.write(value);
        await nextTick();
        await nextTick();
      });
    },
  };
}

test("typing slash shows suggestions; Tab completes without submitting", async (t) => {
  const input = await terminalInput(t);
  await input.type("/bud");
  assert.match(input.frame(), /Show spending and limits/);
  await input.type("\t");
  assert.match(input.frame(), /> \/budget/);
  assert.doesNotMatch(input.frame(), /Show spending and limits/);
  assert.deepEqual(input.submitted, []);
  await input.type("\r");
  assert.deepEqual(input.submitted, ["/budget "]);
});

test("arrow selection wraps and resets when the prefix changes", async (t) => {
  const input = await terminalInput(t);
  await input.type("/re");
  await input.type("\u001b[A");
  await input.type("\t");
  await input.type("\r");
  assert.deepEqual(input.submitted, ["/resume "]);
  await input.type("/re");
  await input.type("\u001b[B");
  await input.type("v");
  await input.type("\t");
  await input.type("\r");
  assert.equal(input.submitted[1], "/review ");
  await input.type("/re");
  await input.type("\u001b[B");
  await input.type("\u001b[B");
  await input.type("\t");
  await input.type("\r");
  assert.equal(input.submitted[2], "/review ");
});

test("Tab completes a command and its subcommand while preserving arguments", async (t) => {
  const input = await terminalInput(t, true);
  await input.type("/prom");
  await input.type("\t");
  assert.match(input.frame(), /Restore inherited guidance/);
  await input.type("s");
  await input.type("\u001b[B");
  await input.type("\t");
  await input.type('master "Use /skill"');
  await input.type("\t");
  assert.match(input.frame(), /steer > \/prompt set master/);
  await input.type("\r");
  assert.deepEqual(input.submitted, ['/prompt set master "Use /skill"']);
});

test("Escape dismisses suggestions until editing or Tab; Enter submits typed text", async (t) => {
  const input = await terminalInput(t);
  await input.type("/re");
  await input.type("\u001b");
  assert.doesNotMatch(input.frame(), /Resume persisted work/);
  await input.type("v");
  assert.match(input.frame(), /Review with the review department/);
  await input.type("\u007f");
  await input.type("\u001b");
  await input.type("\t");
  await input.type("\r");
  assert.deepEqual(input.submitted, ["/review "]);
  await input.type("/re");
  await input.type("\r");
  assert.equal(input.submitted[1], "/re");
});

test("suggestion scrolling keeps the selected command visible", async (t) => {
  const input = await terminalInput(t);
  await input.type("/");
  await input.type("\u001b[A");
  assert.match(input.frame(), /❯ \/prompt/);
  await input.type("\t");
  await input.type("\r");
  assert.deepEqual(input.submitted, ["/prompt "]);
});

test("buffered keys use the latest selection and completed input", async (t) => {
  const input = await terminalInput(t);
  await input.type("/re");
  await input.type("\u001b[B\t");
  await input.type("\r");
  assert.deepEqual(input.submitted, ["/resume "]);
  await input.type("/");
  await input.type("\u001b[B\u001b[B\t");
  await input.type("\r");
  assert.equal(input.submitted[1], "/test ");
  await input.type("hello\u001b[Db");
  await input.type("\r");
  assert.equal(input.submitted[2], "hellob");
});

test("normal typing and unknown commands ignore autocomplete keys", async (t) => {
  const input = await terminalInput(t);
  for (const text of ["hello /workflow", "/unknown"]) {
    await input.type(text);
    await input.type("\t");
    await input.type("\u001b[A");
    await input.type("\u001b[B");
    await input.type("\u001b");
    await input.type("\r");
  }
  assert.deepEqual(input.submitted, ["hello /workflow", "/unknown"]);
});
