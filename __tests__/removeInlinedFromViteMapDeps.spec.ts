import { describe, test, expect } from "vitest"
import { parseAst } from "rollup/parseAst"
import { normalizeMapDepUrl, removeInlinedFromViteMapDeps } from "../dist/esm/index.js"

const parse = (code: string) => parseAst(code)

const chunk = (table: string, calls: string[]) =>
	`const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=[${table}])))=>i.map(i=>d[i]);` + calls.map((c) => `__vite__mapDeps([${c}])`).join(";")

const host = "assets/index-9z8y.js"
const remove = (code: string, inlined: string[]) => removeInlinedFromViteMapDeps(code, host, new Set(inlined), parse)

describe("normalizeMapDepUrl", () => {
	test("keeps outDir-relative paths as-is", () => {
		expect(normalizeMapDepUrl("script/afg-a1b2.css", "script/event-c3d4.js")).toBe("script/afg-a1b2.css")
	})

	test("resolves runtime-relative URLs against the host chunk", () => {
		expect(normalizeMapDepUrl("./afg-a1b2.css", "script/event-c3d4.js")).toBe("script/afg-a1b2.css")
		expect(normalizeMapDepUrl("../shared/c3d4.css", "script/sub/event-e5f6.js")).toBe("script/shared/c3d4.css")
	})

	test("returns null for anything not resolvable to a bundle path", () => {
		expect(normalizeMapDepUrl("/script/abs.css", host)).toBeNull()
		expect(normalizeMapDepUrl("https://cdn.example.com/x.css", host)).toBeNull()
		expect(normalizeMapDepUrl("//cdn.example.com/x.css", host)).toBeNull()
		expect(normalizeMapDepUrl("../../escape.css", "script/x.js")).toBeNull()
		expect(normalizeMapDepUrl("data:text/css;base64,e30=", host)).toBeNull()
	})
})

describe("removeInlinedFromViteMapDeps", () => {
	test("removes inlined deps from the table and remaps call-site indexes", () => {
		const code = chunk(`"assets/lazy-a1b2.js","assets/main-c3d4.css","assets/x-e5f6.js"`, ["0,1", "2,0"])
		const output = remove(code, ["assets/main-c3d4.css"])
		expect(output).toContain(`m.f=["assets/lazy-a1b2.js","assets/x-e5f6.js"]`)
		expect(output).toContain("__vite__mapDeps([0])")
		expect(output).toContain("__vite__mapDeps([1,0])")
		expect(output).not.toContain("main-c3d4.css")
	})

	test("removing all deps leaves an empty table and empty call lists", () => {
		const code = chunk(`"assets/main-c3d4.css"`, ["0"])
		const output = remove(code, ["assets/main-c3d4.css"])
		expect(output).toContain("m.f=[]")
		expect(output).toContain("__vite__mapDeps([])")
	})

	test("resolves runtime-relative dep URLs before matching", () => {
		const code = chunk(`"./lazy-a1b2.js","./afg-c3d4.css"`, ["0,1"])
		const output = removeInlinedFromViteMapDeps(code, "script/event-e5f6.js", new Set(["script/afg-c3d4.css"]), parse)
		expect(output).toContain(`m.f=["./lazy-a1b2.js"]`)
		expect(output).toContain("__vite__mapDeps([0])")
	})

	test("handles string literal forms that are valid JavaScript", () => {
		// Single-quoted table entries are plain Literals for the parser.
		const single = chunk(`'assets/a.css','assets/b.js'`, ["0,1"])
		expect(remove(single, ["assets/a.css"])).toContain(`m.f=["assets/b.js"]`)
		// Trailing commas and whitespace are valid JavaScript and are rewritten correctly.
		const helper = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css","assets/b.js"])))=>i.map(i=>d[i]);`
		const output = remove(helper + `__vite__mapDeps([0,]);__vite__mapDeps ([ 1 ])`, ["assets/a.css"])
		expect(output).toContain(`m.f=["assets/b.js"]`)
		expect(output).toContain("__vite__mapDeps([])")
		expect(output).toContain("__vite__mapDeps ([0])")
	})

	test("does not touch call-site lookalikes in strings or comments", () => {
		const helper = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css","assets/b.js"])))=>i.map(i=>d[i]);`
		const code = helper + `__vite__mapDeps([0,1]);const marker="prefix __vite__mapDeps([1])";/* __vite__mapDeps([1]) */;`
		const output = remove(code, ["assets/a.css"])
		// The genuine call is remapped; text inside strings/comments is not an AST identifier
		// and keeps its original form.
		expect(output).toContain(`m.f=["assets/b.js"]`)
		expect(output).toContain("__vite__mapDeps([0])")
		expect(output).toContain(`"prefix __vite__mapDeps([1])"`)
		expect(output).toContain(`/* __vite__mapDeps([1]) */`)
	})

	test("fail-safe: leaves files with member-expression uses of the name untouched", () => {
		const helper = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css","assets/b.js"])))=>i.map(i=>d[i]);`
		const realCall = `__vite__mapDeps([0,1])`
		expect(remove(helper + realCall + `obj.__vite__mapDeps([1])`, ["assets/a.css"])).toBe(helper + realCall + `obj.__vite__mapDeps([1])`)
		expect(remove(helper + realCall + `obj . __vite__mapDeps([1])`, ["assets/a.css"])).toBe(helper + realCall + `obj . __vite__mapDeps([1])`)
	})

	test("handles filenames containing commas or quotes via real string parsing", () => {
		const code = chunk(`"assets/a,x.css","assets/b.js"`, ["0,1"])
		const output = remove(code, ["assets/a,x.css"])
		expect(output).toContain(`m.f=["assets/b.js"]`)
		expect(output).toContain("__vite__mapDeps([0])")
	})

	test("returns code unchanged when no helper is present", () => {
		const code = `const x = 1; import("./lazy.js")`
		expect(remove(code, ["assets/a.css"])).toBe(code)
	})

	test("returns code unchanged when the parser rejects the code", () => {
		const code = chunk(`"assets/a.css"`, ["0"])
		expect(removeInlinedFromViteMapDeps(code, host, new Set(["assets/a.css"]), () => { throw new Error("no parse") })).toBe(code)
	})

	test("returns code unchanged when no dep is in the inlined set", () => {
		const code = chunk(`"assets/lazy-a1b2.js"`, ["0"])
		expect(remove(code, ["assets/main-c3d4.css"])).toBe(code)
	})

	test("fail-safe: leaves code with multiple helpers untouched", () => {
		const one = chunk(`"assets/a.css"`, ["0"])
		const output = remove(one + "\n" + one, ["assets/a.css"])
		expect((output.match(/m\.f=\[/g) || []).length).toBe(2)
		expect(output).toContain("a.css")
	})

	test("fail-safe: detects helper definition variants with whitespace", () => {
		const helper = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.map(i=>d[i]);`
		const variant = `const __vite__mapDeps = (i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/c.css"])))=>i.map(i=>d[i]);`
		expect(remove(helper + variant + `__vite__mapDeps([0])`, ["assets/a.css"])).toBe(helper + variant + `__vite__mapDeps([0])`)
	})

	test("fail-safe: leaves tables with runtime expressions untouched", () => {
		const code = chunk(`"assets/a.css",globalThis.__asset("assets/b.js")`, ["0,1"])
		expect(remove(code, ["assets/a.css"])).toBe(code)
	})

	test("fail-safe: leaves out-of-range call-site indexes untouched", () => {
		const code = chunk(`"assets/a.css","assets/b.js"`, ["0,2"])
		expect(remove(code, ["assets/a.css"])).toBe(code)
	})

	test("fail-safe: leaves deps that cannot be normalized untouched", () => {
		const code = chunk(`"assets/a.css","/abs/b.js"`, ["0,1"])
		expect(remove(code, ["assets/a.css"])).toBe(code)
	})

	test("fail-safe: leaves files with non-array or multi-arg same-name calls untouched", () => {
		const base = chunk(`"assets/a.css","assets/b.js"`, ["0,1"])
		expect(remove(base + `;__vite__mapDeps(otherIndexes)`, ["assets/a.css"])).toBe(base + `;__vite__mapDeps(otherIndexes)`)
		expect(remove(base + `;__vite__mapDeps([0], extra)`, ["assets/a.css"])).toBe(base + `;__vite__mapDeps([0], extra)`)
	})

	test("fail-safe: leaves files with shadowed bindings of the name untouched", () => {
		const base = chunk(`"assets/a.css","assets/b.js"`, ["0,1"])
		const shadowed = [
			`function user(__vite__mapDeps) { return __vite__mapDeps([1]) }`,
			`function user() { const __vite__mapDeps = () => {}; return __vite__mapDeps([1]) }`,
			`function __vite__mapDeps() {}`,
			`try {} catch (__vite__mapDeps) {}`,
			`class __vite__mapDeps {}`,
		]
		for (const extra of shadowed) {
			expect(remove(base + ";" + extra, ["assets/a.css"])).toBe(base + ";" + extra)
		}
	})

	test("fail-safe: rejects a same-named declaration that is not Vite's helper template", () => {
		// A user function with the same name and an `.f = [...]` inside is not the helper.
		const userFn = `const __vite__mapDeps = () => { x.f = ["assets/a.css"] };__vite__mapDeps([0])`
		expect(remove(userFn, ["assets/a.css"])).toBe(userFn)
		// The real helper nested inside a block/IIFE instead of top level is not trusted either.
		const helper = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.map(i=>d[i]);`
		const nested = `{ ${helper}__vite__mapDeps([0]) }`
		expect(remove(nested, ["assets/a.css"])).toBe(nested)
	})

	test("fail-safe: rejects near-miss helper bodies and declaration forms", () => {
		const nearMisses = [
			// Body is i.filter, not i.map
			`const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.filter(x=>x);`,
			// Body callback returns d[0], not d[i]
			`const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.map(i=>d[0]);`,
			// let instead of const
			`let __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.map(i=>d[i]);`,
			// multiple declarators in one declaration
			`const a=1,__vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/a.css"])))=>i.map(i=>d[i]);`,
		]
		for (const code of nearMisses) {
			expect(remove(code + `__vite__mapDeps([0])`, ["assets/a.css"])).toBe(code + `__vite__mapDeps([0])`)
		}
	})

	test("fail-safe: rejects alias, indirect and other non-call references of the name", () => {
		const base = chunk(`"assets/a.css","assets/b.js"`, ["0,1"])
		const indirectUses = [
			`const alias = __vite__mapDeps; alias([0,1])`,
			`__vite__mapDeps.call(null, [0,1])`,
			`;(0, __vite__mapDeps)([0,1])`,
			`new __vite__mapDeps()`,
			`for (const x of __vite__mapDeps) {}`,
			`const o = { __vite__mapDeps: 1 }`,
		]
		for (const extra of indirectUses) {
			expect(remove(base + ";" + extra, ["assets/a.css"])).toBe(base + ";" + extra)
		}
	})
})
