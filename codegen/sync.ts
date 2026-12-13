/**
 * Downloads the public OpenAPI document and keeps only what the SDKs use:
 * `bun codegen/sync.ts [url or file]`.
 *
 * The Sandbox repeats production routes below `/sandbox`. Those copies become
 * one `x-strave-sandbox` flag on the production operation.
 */
import type { Operation, Schema } from "./model.ts";

type Document = {
	info: object;
	paths: Record<string, Record<string, Operation>>;
	components: { schemas: Record<string, Schema> };
};

const source = process.argv[2] ?? "https://strave.gg/api/v2/openapi.json";
const document: Document = source.startsWith("http")
	? await (await fetch(source)).json()
	: await Bun.file(source).json();

const prefix = "/api/v2";
const sandboxPrefix = `${prefix}/sandbox`;
const sandboxOnly = new Set([`${sandboxPrefix}/`, `${sandboxPrefix}/webhooks/sample`]);

const paths: Document["paths"] = {};
for (const [path, methods] of Object.entries(document.paths)) {
	if (path.startsWith(sandboxPrefix) && !sandboxOnly.has(path)) continue;
	for (const [method, operation] of Object.entries(methods)) {
		const success = Object.entries(operation.responses ?? {}).find(([status]) =>
			status.startsWith("2"),
		);
		const sandboxPath = path.replace(prefix, sandboxPrefix);
		const name = path.slice(prefix.length).replace(/\/$/, "");
		(paths[name] ??= {})[method] = {
			operationId: operation.operationId,
			summary: operation.summary,
			description: operation.description,
			tags: operation.tags,
			"x-strave-sandbox":
				sandboxOnly.has(path) || document.paths[sandboxPath]?.[method] !== undefined,
			parameters: (operation.parameters ?? []).filter(
				({ in: location, name: header }) =>
					location !== "header" || ["if-match", "idempotency-key"].includes(header.toLowerCase()),
			),
			...(operation.requestBody && { requestBody: operation.requestBody }),
			responses: {
				...(success && { [success[0]]: { description: "Success", content: success[1].content } }),
				default: {
					description: "Error",
					content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
				},
			},
		};
	}
}

/** Schemas that an operation reaches, directly or through another schema. */
const schemas: Record<string, Schema> = {};
const keep = (value: unknown): void => {
	if (Array.isArray(value)) return value.forEach(keep);
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		const name = key === "$ref" && typeof entry === "string" ? entry.split("/").at(-1) : undefined;
		if (name && !schemas[name]) {
			const schema = document.components.schemas[name];
			if (!schema) throw new Error(`The document has no schema ${name}.`);
			schemas[name] = schema;
			keep(schema);
		} else keep(entry);
	}
};
keep(paths);

await Bun.write(
	new URL("../openapi.json", import.meta.url),
	`${JSON.stringify(
		{
			openapi: "3.1.0",
			info: document.info,
			servers: [{ url: "https://strave.gg/api/v2" }],
			paths,
			components: {
				schemas: Object.fromEntries(
					Object.entries(schemas).toSorted(([a], [b]) => (a < b ? -1 : 1)),
				),
			},
		},
		null,
		"\t",
	)}\n`,
);
console.log(
	`${Object.values(paths).flatMap(Object.keys).length} operations, ${Object.keys(schemas).length} schemas`,
);
