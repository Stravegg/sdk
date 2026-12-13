/** The OpenAPI document as plain data that every language writer can print. */
import document from "../openapi.json";
import { handwritten, inlineNames, methodNames, typeNames } from "./names.ts";

export type Schema = {
	$ref?: string;
	type?: string | string[];
	description?: string;
	enum?: (string | number | null)[];
	const?: string | number | boolean;
	anyOf?: Schema[];
	items?: Schema;
	properties?: Record<string, Schema>;
	patternProperties?: Record<string, Schema>;
	required?: string[];
};

type Parameter = {
	name: string;
	in: string;
	required?: boolean;
	schema: Schema;
	description?: string;
};
type Body = { content?: Record<string, { schema: Schema }> };

export type Operation = {
	operationId: string;
	summary: string;
	description: string;
	tags: string[];
	"x-strave-sandbox"?: boolean;
	parameters?: Parameter[];
	requestBody?: Body;
	responses: Record<string, Body & { description: string }>;
};

/** A type that each language can express without its own schema logic. */
export type Type =
	| { kind: "string" | "integer" | "number" | "boolean" | "unknown" }
	| { kind: "enum"; values: string[] }
	/** A fixed set of whole numbers. */
	| { kind: "numbers"; values: number[] }
	| { kind: "const"; value: string | number | boolean }
	| { kind: "array"; item: Type }
	| { kind: "map"; value: Type }
	| { kind: "nullable"; of: Type }
	| { kind: "ref"; name: string };

export type Field = { name: string; type: Type; required: boolean; doc?: string };
export type ObjectShape = { kind: "object"; name: string; fields: Field[]; doc?: string };
export type UnionShape = {
	kind: "union";
	name: string;
	tag: string;
	variants: { value: string; shape: ObjectShape }[];
	doc?: string;
};
export type Definition =
	| ObjectShape
	| UnionShape
	| { kind: "enum"; name: string; values: string[]; doc?: string }
	| { kind: "alias"; name: string; type: Type; doc?: string };

export type Method = {
	id: string;
	namespace: string;
	name: string;
	http: string;
	/** Path parts in order: literal text, or a parameter. */
	path: (string | { param: string; type: Type })[];
	query: Field[];
	/** List routes take `cursor` and `limit`, and answer with `data` and `meta`. */
	paged: boolean;
	body: { type: Type } | "empty" | null;
	revision: boolean;
	idempotent: boolean;
	sandbox: boolean;
	summary: string;
	doc: string;
	/** `item` and `page` answers have a `data` envelope; `plain` answers do not. */
	result: { kind: "item" | "page" | "plain"; type: Type };
};

const json = "application/json";
// The import has one exact type for each schema and route. The code reads them all alike.
const { paths, components } = document as unknown as {
	paths: Record<string, Record<string, Operation>>;
	components: { schemas: Record<string, Schema> };
};
const { schemas } = components;
const definitions = new Map<string, Definition>();
const sources = new Map<string, string>();

export const pascal = (value: string) =>
	value.replace(/(?:^|[-_ ])([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
export const snake = (value: string) =>
	value
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replaceAll("-", "_")
		.toLowerCase();
const singular = (value: string) => value.replace(/ies$/, "y").replace(/(?<!s)s$/, "");

const publicName = (name: string) => typeNames[name] ?? name;

/** The shape of a schema as text. Key order, descriptions, and strictness do not matter. */
const shapeKey = (schema: Schema) =>
	JSON.stringify(schema, (key, value: unknown) => {
		if (key === "description" || key === "additionalProperties") return undefined;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
		return Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)));
	});

function define(hint: string, schema: Schema): Type {
	const name = inlineNames[hint] ?? hint;
	const source = shapeKey(schema);
	if ((sources.get(name) ?? source) !== source)
		throw new Error(`Two different schemas have the name ${name}.`);
	if (!definitions.has(name)) {
		sources.set(name, source);
		const placeholder: Definition = { kind: "alias", name, type: { kind: "unknown" } };
		definitions.set(name, placeholder);
		const definition = shapeOf(name, schema);
		definitions.delete(name);
		definitions.set(name, definition);
	}
	return { kind: "ref", name };
}

function objectShape(name: string, schema: Schema): ObjectShape {
	return {
		kind: "object",
		name,
		doc: schema.description,
		fields: Object.entries(schema.properties ?? {}).map(([key, property]) => ({
			name: key,
			type: typeOf(property, name + pascal(key)),
			required: schema.required?.includes(key) ?? false,
			doc: property.description,
		})),
	};
}

function shapeOf(name: string, schema: Schema): Definition {
	const doc = schema.description;
	if (schema.anyOf?.every((member) => member.properties)) {
		const [first] = schema.anyOf;
		const tag = Object.entries(first?.properties ?? {}).find(
			([, property]) => property.const !== undefined,
		)?.[0];
		if (!tag) throw new Error(`The union ${name} has no field that tells its members apart.`);
		return {
			kind: "union",
			name,
			tag,
			doc,
			variants: schema.anyOf.map((member) => {
				const value = String(member.properties?.[tag]?.const);
				return { value, shape: objectShape(name + pascal(value), member) };
			}),
		};
	}
	if (schema.properties) return objectShape(name, schema);
	if (schema.enum) return { kind: "enum", name, doc, values: schema.enum.map(String) };
	const type = typeOf(schema, name);
	return type.kind === "enum" ? { ...type, name, doc } : { kind: "alias", name, doc, type };
}

/** Returns the type of a schema. Inline objects get the name `hint`. */
function typeOf(schema: Schema, hint: string): Type {
	if (schema.$ref) {
		const name = schema.$ref.split("/").at(-1) ?? "";
		const target = schemas[name];
		if (!target) throw new Error(`The document has no schema ${name}.`);
		return define(publicName(name), target);
	}
	if (schema.anyOf) {
		const concrete = schema.anyOf.filter((member) => member.type !== "null");
		const [only] = concrete;
		if (concrete.length === 1 && only) return { kind: "nullable", of: typeOf(only, hint) };
		if (concrete.every((member) => member.properties)) return define(hint, schema);
		// `MatchChatVisibility` is a literal or a named enum: join the values.
		const values = concrete.flatMap((member) => {
			const target = member.$ref ? schemas[member.$ref.split("/").at(-1) ?? ""] : member;
			return target?.enum ?? (target?.const === undefined ? [] : [String(target.const)]);
		});
		if (values.length < concrete.length) throw new Error(`The union ${hint} is not supported.`);
		return { kind: "enum", values: values.map(String) };
	}
	if (Array.isArray(schema.type)) {
		const type = schema.type.find((entry) => entry !== "null");
		return {
			kind: "nullable",
			of: typeOf({ ...schema, type, enum: schema.enum?.filter((entry) => entry !== null) }, hint),
		};
	}
	if (schema.const !== undefined) return { kind: "const", value: schema.const };
	if (schema.enum) {
		const numbers = schema.enum.filter((value) => typeof value === "number");
		if (numbers.length === schema.enum.length) return { kind: "numbers", values: numbers };
		return { kind: "enum", values: schema.enum.map(String) };
	}
	if (schema.properties) return define(hint, schema);
	if (schema.type === "array")
		return { kind: "array", item: typeOf(schema.items ?? {}, singular(hint)) };
	if (schema.type === "object") {
		const [value] = Object.values(schema.patternProperties ?? {});
		return { kind: "map", value: typeOf(value ?? {}, singular(hint)) };
	}
	if (
		schema.type === "string" ||
		schema.type === "integer" ||
		schema.type === "number" ||
		schema.type === "boolean"
	)
		return { kind: schema.type };
	return { kind: "unknown" };
}

function methodOf(path: string, http: string, operation: Operation): Method {
	const id = operation.operationId;
	const fullName = methodNames[id];
	if (!fullName)
		throw new Error(`Give ${id} (${http.toUpperCase()} ${path}) a name in codegen/names.ts.`);
	const [namespace = "", name = ""] = fullName.split(".");
	const parameters = operation.parameters ?? [];
	const header = (wanted: string) =>
		parameters.some((parameter) => parameter.name.toLowerCase() === wanted);
	const query = parameters
		.filter((parameter) => parameter.in === "query")
		.map((parameter) => ({
			name: parameter.name,
			type: typeOf(parameter.schema, pascal(id) + pascal(parameter.name)),
			required: parameter.required ?? false,
			doc: parameter.description ?? parameter.schema.description,
		}));
	const body = operation.requestBody?.content?.[json]?.schema;
	const success = Object.entries(operation.responses).find(([status]) =>
		status.startsWith("2"),
	)?.[1].content?.[json]?.schema;
	if (!success) throw new Error(`${id} has no JSON answer.`);
	const data = success.properties?.data;
	const page = data !== undefined && success.properties?.meta !== undefined;
	const resultName =
		id === "deleteApplication" || success.properties?.data?.properties?.deleted
			? "DeleteResult"
			: pascal(id) + "Result";
	return {
		id,
		namespace,
		name,
		http: http.toUpperCase(),
		path: path
			.split(/(\{[^}]+\})/)
			.filter(Boolean)
			.map((part) => {
				if (!part.startsWith("{")) return part;
				const param = part.slice(1, -1);
				const schema = parameters.find(
					(parameter) => parameter.in === "path" && parameter.name === param,
				)?.schema;
				return {
					param,
					type: schema?.type === "string" ? { kind: "string" } : { kind: "integer" },
				};
			}),
		paged: page && query.some((field) => field.name === "cursor"),
		query: query.filter((field) => !page || !["cursor", "limit"].includes(field.name)),
		body: !body
			? null
			: body.$ref || Object.keys(body.properties ?? {}).length > 0
				? { type: typeOf(body, `${pascal(id)}Input`) }
				: "empty",
		revision: header("if-match"),
		idempotent: header("idempotency-key"),
		sandbox: operation["x-strave-sandbox"] ?? false,
		summary: operation.summary,
		doc: operation.description,
		result: {
			kind: page ? "page" : data ? "item" : "plain",
			type:
				page && data?.items ? typeOf(data.items, resultName) : typeOf(data ?? success, resultName),
		},
	};
}

export const methods: Method[] = Object.entries(paths).flatMap(([path, operations]) =>
	Object.entries(operations).flatMap(([http, operation]) =>
		handwritten.has(operation.operationId) ? [] : [methodOf(path, http, operation)],
	),
);

const known = new Set(
	Object.values(paths).flatMap((operations) =>
		Object.values(operations).map(({ operationId }) => operationId),
	),
);
const stale = Object.keys(methodNames).filter((id) => !known.has(id));
if (stale.length > 0)
	throw new Error(
		`codegen/names.ts names operations that the API does not have: ${stale.join(", ")}.`,
	);

define("ApiError", schemas.ApiError ?? {});

/** Namespaces in the order of the name table, each with its methods. */
export const namespaces = [
	...new Set(Object.values(methodNames).map((name) => name.split(".")[0] ?? "")),
].map((name) => ({
	name,
	methods: methods.filter((method) => method.namespace === name),
}));

export const types: Definition[] = [...definitions.values()].toSorted((a, b) =>
	a.name < b.name ? -1 : 1,
);
