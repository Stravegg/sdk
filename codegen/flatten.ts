import {
	pascal,
	types,
	type Field,
	type ObjectShape,
	type Type,
	type UnionShape,
} from "./model.ts";

/** Objects that a joined union needs, because its variants use one field name for different objects. */
const joined = new Map<string, ObjectShape>();

function objectOf(type: Type): ObjectShape | undefined {
	if (type.kind !== "ref") return undefined;
	const definition = joined.get(type.name) ?? types.find(({ name }) => name === type.name);
	return definition?.kind === "object" ? definition : undefined;
}

/** One type for a field that has a different type in two variants. */
function join(name: string, left: Type, right: Type): Type {
	if (JSON.stringify(left) === JSON.stringify(right)) return left;
	const [first, second] = [objectOf(left), objectOf(right)];
	if (!first || !second) throw new Error(`${name} has two types that cannot be joined.`);
	const fields = new Map(
		[...first.fields, ...second.fields].map((field) => [field.name, { ...field, required: false }]),
	);
	joined.set(name, { kind: "object", name, doc: first.doc, fields: [...fields.values()] });
	return { kind: "ref", name };
}

/**
 * Joins the variants of a tagged union into one object, for languages that
 * have no unions. A field that only some variants have becomes optional.
 */
export function flatten(union: UnionShape): { fields: Field[]; objects: ObjectShape[] } {
	joined.clear();
	const entries = new Map<string, { field: Field; variants: string[]; required: string[] }>();
	for (const { value, shape } of union.variants)
		for (const field of shape.fields) {
			const type: Type =
				field.type.kind === "const" && typeof field.type.value === "string"
					? { kind: "string" }
					: field.type;
			const entry = entries.get(field.name) ?? {
				field: { ...field, type },
				variants: [],
				required: [],
			};
			entry.field = {
				...entry.field,
				type: join(union.name + pascal(field.name), entry.field.type, type),
			};
			entry.variants.push(value);
			if (field.required) entry.required.push(value);
			entries.set(field.name, entry);
		}
	const total = union.variants.length;
	const fields = [...entries.values()].map(({ field, variants, required }) => {
		const scope = `Only for ${union.tag} ${variants.join(", ")}${required.length > 0 ? " (required)" : ""}.`;
		const note =
			field.name === union.tag
				? `One of ${variants.join(", ")}.`
				: variants.length < total
					? scope
					: "";
		return {
			...field,
			required: required.length === total,
			doc: [field.doc, note].filter(Boolean).join(" "),
		};
	});
	return { fields, objects: [...joined.values()] };
}
