/**
 * Writes the generated files of every SDK, then formats them.
 * CI runs this and fails when a committed file changes.
 */
import { $ } from "bun";
import { go } from "./go.ts";
import { python } from "./python.ts";
import { rust } from "./rust.ts";
import { typescript } from "./typescript.ts";

const root = new URL("../", import.meta.url);

for (const [path, content] of Object.entries({ ...typescript(), ...python(), ...go(), ...rust() }))
	await Bun.write(new URL(path, root), content);

await $`bunx oxfmt codegen typescript`.cwd(root.pathname).quiet();
await $`uv run --quiet ruff format --quiet .`.cwd(`${root.pathname}python`);
await $`gofmt -w .`.cwd(`${root.pathname}go`);
await $`cargo fmt`.cwd(`${root.pathname}rust`).quiet();
