// Rails + Graphiti + Sorbet app (test/apps/blog) transpiled, then exercised over real HTTP.
// Expected values are derived by hand from the Ruby source: there is no Rails here to record.
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { rb, load_schema } = await import(pathToFileURL(path.resolve(process.argv[2], "index.ts")).href);
const db = rb.establish_connection({ adapter: "pglite" });
await load_schema();
const server = await rb.serve(0), base = `http://127.0.0.1:${server.address().port}/api/v1`;
let n = 0;
const api = async (verb: string, p: string, body?: any) => { const r = await fetch(base + p, { method: verb, headers: { "content-type": "application/vnd.api+json" }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, json: t ? JSON.parse(t) : null }; };
const test = async (name: string, f: () => Promise<void>) => { try { await f(); n++; console.log("ok   " + name); } catch (e: any) { process.exitCode = 1; console.log(`FAIL ${name}\n     ${e.message}\n     ${rb.lastException?.full_message?.() ?? ""}`); } };
const post = (attributes: any, relationships?: any, id?: string) => ({ data: { type: "posts", id, attributes, relationships } });

await test("create, with typed model method in the response", async () => {
  const r = await api("POST", "/authors", { data: { type: "authors", attributes: { name: "ada lovelace" } } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.data.attributes, { name: "ada lovelace", active: true, initials: "AL" });
});
await test("create linked to a belongs_to; before_attributes and before_save run", async () => {
  const r = await api("POST", "/posts", post({ title: "  Notes ", body: "one two three four five six", status: "published" }, { author: { data: { type: "authors", id: "1" } } }));
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.data.attributes, { title: "Notes", body: "one two three four five six", status: "published", words: 6, live: true });
  assert.equal(rb.constantize("Post").first().author_id(), 1);
});
await test("extra attribute computed through T::Struct and T.let ivars", async () => {
  const r = await api("GET", "/posts/1?extra_fields[posts]=minutes&include=author");
  assert.equal(r.json.data.attributes.minutes, 3);
  assert.equal(r.json.included[0].attributes.initials, "AL");
});
await test("T::Enum default, custom filter, stats", async () => {
  await api("POST", "/posts", post({ title: "Second" }, { author: { data: { type: "authors", id: "1" } } }));
  const live = await api("GET", "/posts?filter[live]=true&stats[total]=count"), draft = await api("GET", "/posts?filter[published]=false");
  assert.deepEqual([live.json.data.map((d: any) => d.id), live.json.meta.stats.total.count, draft.json.data.map((d: any) => [d.id, d.attributes.live])], [["1"], 1, [["2", false]]]);
});
await test("validation failure renders errors and saves nothing", async () => {
  const r = await api("POST", "/posts", post({ title: "x".repeat(21) }, { author: { data: { type: "authors", id: "1" } } }));
  assert.equal(r.status, 422);
  assert.deepEqual(r.json.errors[0], { code: "unprocessable_entity", status: "422", title: "Validation Error", detail: "Title is too long (maximum is 20 characters)", source: { pointer: "/data/attributes/title" }, meta: { attribute: "title", message: "is too long (maximum is 20 characters)", code: "too_long" } });
  assert.equal(rb.constantize("Post").count(), 2);
});
await test("unwritable and unknown attributes are both rejected", async () => {
  const r = await api("POST", "/posts", post({ title: "a", words: 3, nope: 1 }));
  assert.equal(r.status, 400);
  assert.deepEqual(r.json.errors.map((e: any) => [e.source.pointer, e.meta.code]), [["data/attributes/words", "unwritable_attribute"], ["data/attributes/nope", "unknown_attribute"]]);
});
await test("update; mismatched type is a conflict; missing record is 404", async () => {
  const r = await api("PUT", "/posts/2", post({ title: "Renamed", body: "a b" }, undefined, "2"));
  assert.deepEqual([r.status, r.json.data.attributes.title, r.json.data.attributes.words], [200, "Renamed", 2]);
  assert.equal((await api("PUT", "/posts/2", { data: { type: "authors", id: "2", attributes: {} } })).status, 409);
  assert.equal((await api("PUT", "/posts/99", post({ title: "z" }, undefined, "99"))).status, 404);
});
await test("sideposting that is not implemented fails loudly and leaves the server up", async () => {
  const quiet = console.error; console.error = () => {};
  const r = await api("POST", "/authors", { data: { type: "authors", attributes: { name: "x" }, relationships: { posts: { data: [{ type: "posts", id: "1" }] } } } });
  console.error = quiet;
  assert.equal(r.status, 500);
  assert.equal(rb.constantize("Author").count(), 1);
});
await test("typed model helpers", async () => {
  const P = rb.constantize("Post"), p = P.find(1);
  assert.deepEqual([p.excerpt(), p.excerpt(3), P.new().excerpt(), rb.constantize("Author").first().word_count()], ["one two th...", "one...", null, 8]);
});
await test("destroy cascades", async () => {
  const r = await api("DELETE", "/authors/1");
  assert.deepEqual([r.status, r.json], [200, { meta: {} }]);
  assert.equal(rb.constantize("Post").count(), 0);
});
server.close(); server.closeAllConnections(); db.close();
console.log(`${n} blog tests passed`);
