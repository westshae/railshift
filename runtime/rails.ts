// Rails.application, routing, ActionController::API and an HTTP entry point.
import * as c from "./core.ts";
import { RObject, RHash, IndifferentHash, call, exc, hash, isNil, isPlain, mangle, nameOf, register, truthy, className, camelize, constantize, asHash, to_s, singularize, underscore } from "./core.ts";
import { ActiveRecord } from "./active_record.ts";
import { ResourceProxy, with_context, Errors as GErrors } from "./graphiti.ts";

type Fn = (...a: any[]) => any;

/** `config.anything.nested = value` */
export class OpenConfig extends RObject {
  v = new Map<string, any>();
  method_missing(n: symbol, ...a: any[]): any {
    const k = n.description!;
    if (k.endsWith("=")) { this.v.set(k.slice(0, -1), a[0]); return a[0]; }
    if (a.length) return null; // load_defaults, autoload_lib and similar boot settings
    if (!this.v.has(k)) this.v.set(k, new OpenConfig());
    return this.v.get(k);
  }
  plus() { return this; } shl() { return this; }
}

// ---------------------------------------------------------------- routing
interface Route { verb: string; path: string; re: RegExp; keys: string[]; controller: string; action: string; name: string | null; defaults: RHash; redirect?: { to: string; status: number } }
const STATUS: Record<string, number> = { ok: 200, created: 201, accepted: 202, no_content: 204, bad_request: 400, unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, unprocessable_entity: 422, unprocessable_content: 422, internal_server_error: 500 };
export const statusCode = (s: any): number => (typeof s === "number" ? s : STATUS[nameOf(s)] ?? c.raise(c.ArgumentError, `unknown status ${nameOf(s)}`));
type Verb = (path: any, o?: any) => void;
export interface Mapper { get: Verb; post: Verb; put: Verb; patch: Verb; delete: Verb }
export class Mapper extends RObject {
  set: RouteSet; prefix = ""; module = ""; as_ = ""; defaults = new RHash(); only: any = null;
  constructor(s: any = null) { super(); this.set = s; }
  private sub(o: any): Mapper { const m = new Mapper(this.set); m.prefix = this.prefix + (o.path !== undefined ? "/" + to_s(o.path).replace(/^\/|\/$/g, "") : ""); m.module = this.module + (o.module ? nameOf(o.module) + "/" : ""); m.as_ = this.as_ + (o.as ? nameOf(o.as) + "_" : ""); m.defaults = this.defaults.merge(asHash(o.defaults)); return m; }
  scope(...a: any[]) { const f = a.pop() as Fn, o = isPlain(a.at(-1)) ? a.pop() : {}; if (a.length) o.path = nameOf(a[0]); f.call(this.sub(o)); }
  namespace(n: any, ...a: any[]) { const f = a.pop() as Fn; f.call(this.sub({ path: nameOf(n), module: n, as: n, ...(a[0] ?? {}) })); }
  constraints(_o: any, f?: Fn) { f?.call(this); }
  root(o: any) { this.route("GET", "/", isPlain(o) ? o : { to: o }, "root"); }
  redirect(to: string, o: any = {}) { return { redirect: to, status: o.status ?? 301 }; }
  mount() {}
  private add(verb: string, path: string, controller: string, action: string, name: string | null) {
    const full = (this.prefix + (path.startsWith("/") || !path ? path : "/" + path)).replace(/\/$/, "") || "/", keys: string[] = [];
    const re = new RegExp("^" + full.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_m, k) => { keys.push(k); return "([^/]+?)"; }) + "(?:\\.(\\w+))?$");
    this.set.routes.push({ verb, path: full, re, keys, controller: this.module + controller, action, name: name && this.as_ + name, defaults: this.defaults });
  }
  route(verb: string, path: any, o: any, name?: string) {
    const p = nameOf(path);
    if (o.to?.redirect) { this.set.routes.push({ verb, path: p, re: /^\/$/, keys: [], controller: "", action: "", name: name ?? null, defaults: new RHash(), redirect: { to: o.to.redirect, status: o.to.status } }); return; }
    const [ct, ac] = o.to ? nameOf(o.to).split("#") : [o.controller ? nameOf(o.controller) : p.split("/")[0], o.action ? nameOf(o.action) : p.split("/").at(-1)!];
    this.add(verb, p, ct, ac, name ?? (o.as ? nameOf(o.as) : p.replace(/^\//, "").replace(/\W+/g, "_")));
  }
  resources(...a: any[]) {
    const f = typeof a.at(-1) === "function" ? (a.pop() as Fn) : null, o = isPlain(a.at(-1)) ? a.pop() : {};
    let acts = ["index", "create", "show", "update", "destroy"];
    if (o.only !== undefined) acts = acts.filter((x) => [o.only].flat().map(nameOf).includes(x));
    if (o.except !== undefined) acts = acts.filter((x) => ![o.except].flat().map(nameOf).includes(x));
    for (const r of a.map(nameOf)) {
      const ct = o.controller ? nameOf(o.controller) : r, p = o.path !== undefined ? nameOf(o.path) : r, id = o.param ? nameOf(o.param) : "id";
      // Rails names the collection route `x_index` when singular and plural coincide.
      const plural = singularize(r) === r ? r + "_index" : r;
      if (acts.includes("index")) this.add("GET", p, ct, "index", plural);
      if (acts.includes("create")) this.add("POST", p, ct, "create", null);
      if (acts.includes("show")) this.add("GET", `${p}/:${id}`, ct, "show", singularize(r));
      if (acts.includes("update")) { this.add("PATCH", `${p}/:${id}`, ct, "update", null); this.add("PUT", `${p}/:${id}`, ct, "update", null); }
      if (acts.includes("destroy")) this.add("DELETE", `${p}/:${id}`, ct, "destroy", null);
      if (f) { const m = this.sub({ path: `${p}/:${singularize(r)}_id` }); m.as_ = this.as_ + singularize(r) + "_"; (m as any).memberPath = p; f.call(m); }
    }
  }
}
for (const v of ["get", "post", "put", "patch", "delete"]) (Mapper.prototype as any)[v] = function (this: Mapper, p: any, o: any = {}) { this.route(v.toUpperCase(), p, isPlain(o) ? o : { to: o }); };
export class RouteSet extends RObject {
  routes: Route[] = [];
  opts = new RHash();
  default_url_options() { return this.opts; }
  draw(f: Fn) { f.call(new Mapper(this)); }
  url_helpers() {
    const set = this;
    return { method_missing(n: symbol, ...a: any[]) {
      const m = /^(.*)_(url|path)$/.exec(n.description!);
      const r = m && set.routes.find((x) => x.name === m[1]);
      if (!r) throw exc(c.NoMethodError, `undefined method '${n.description}' for url_helpers`);
      let host = to_s(set.opts.get(c.sym.host));
      if (!/^\w+:\/\//.test(host)) host = "http://" + host;
      const q = isPlain(a.at(-1)) ? a.pop() : null;
      let i = 0;
      const path = r.path.replace(/:(\w+)/g, () => encodeURIComponent(to_s(isNil(a[i]) ? c.raise(c.ArgumentError, "missing required keys") : c.respond_to(a[i], "to_param") ? call(a[i++], "to_param") : a[i++])));
      return (m[2] === "url" ? host : "") + path + (q ? "?" + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(to_s(v))}`).join("&") : "");
    } };
  }
  recognize(verb: string, path: string): { route: Route; params: RHash } | null {
    for (const r of this.routes) if (r.verb === verb) { const m = r.re.exec(path); if (m) { const h = r.defaults.dup(); r.keys.forEach((k, i) => h.set(Symbol.for(k), decodeURIComponent(m[i + 1]))); if (m[r.keys.length + 1]) h.set(Symbol.for("format"), m[r.keys.length + 1]); return { route: r, params: h }; } }
    return null;
  }
}

// ---------------------------------------------------------------- application
/** The few Pathname methods boot code uses. */
export class Pathname extends RObject { p: string; constructor(p = "") { super(); this.p = p; } join(...a: any[]) { return new Pathname([this.p.replace(/[\\/]+$/, ""), ...a.map(to_s)].join("/")); } to_s() { return this.p; } to_str() { return this.p; } inspect() { return `#<Pathname:${this.p}>`; } eql(o: any) { return o instanceof Pathname && o.p === this.p; } }
export class Logger extends RObject { lines: string[] = []; private w(l: string, m: any) { if (process.env.RAILSHIFT_LOG) console.error(`[${l}] ${to_s(typeof m === "function" ? m() : m)}`); return true; } debug(m: any) { return this.w("debug", m); } info(m: any) { return this.w("info", m); } warn(m: any) { return this.w("warn", m); } error(m: any) { return this.w("error", m); } fatal(m: any) { return this.w("fatal", m); } }
class Env extends RObject { to_s() { return process.env.RAILS_ENV ?? "development"; } eql(o: any) { return o === this.to_s(); } inspect() { return c.inspect(this.to_s()); } production_q() { return this.to_s() === "production"; } test_q() { return this.to_s() === "test"; } development_q() { return this.to_s() === "development"; } }
export class Application extends RObject {
  static config(): any { return app.config(); }
  static routes(): RouteSet { return app.routes(); }
  static inherited(_k: any) {}
  $config = new OpenConfig(); $routes = new RouteSet();
  config() { return this.$config; } routes() { return this.$routes; }
  configure(f: Fn) { f.call(this); }
}
OpenConfig.prototype.method_missing = ((orig) => function (this: any, n: symbol, ...a: any[]) { return n === c.sym.routes ? app.routes() : orig.call(this, n, ...a); })(OpenConfig.prototype.method_missing);
const app = new Application();
const logger = new Logger(), env = new Env();
export const Rails = { application: () => app, configuration: (): any => app.config(), logger: () => logger, env: () => env, cache: (): any => null, root: () => new Pathname(process.cwd()), Application };

// ---------------------------------------------------------------- controllers
export class Request extends RObject {
  verb: string; path_: string; headers_: Record<string, string>; body_: string; query: string;
  constructor(verb = "GET", url = "/", headers: Record<string, string> = {}, body = "") { super(); this.verb = verb; const i = url.indexOf("?"); this.path_ = i < 0 ? url : url.slice(0, i); this.query = i < 0 ? "" : url.slice(i + 1); this.headers_ = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])); this.body_ = body; }
  path() { return this.path_; } method() { return this.verb; } raw_post() { return this.body_; } query_string() { return this.query; }
  headers() { const h = this.headers_; return { at: (k: string) => h[k.toLowerCase()] ?? null, fetch: (k: string, d: any = null) => h[k.toLowerCase()] ?? d }; }
}
/** Rack's nested query parsing: a[b][]=c */
export function parseQuery(q: string): IndifferentHash {
  const root = new IndifferentHash(), dec = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
  for (const pair of q.split("&").filter(Boolean)) {
    const i = pair.indexOf("="), key = dec(i < 0 ? pair : pair.slice(0, i)), v = i < 0 ? null : dec(pair.slice(i + 1));
    const path = [key.replace(/\[.*$/, ""), ...[...key.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1])];
    let cur: any = root;
    path.forEach((seg, n) => {
      const last = n === path.length - 1, next = path[n + 1];
      if (Array.isArray(cur)) { if (last) cur.push(v); else { const h = new IndifferentHash(); cur.push(h); cur = h; } return; }
      if (last) cur.set(seg, v);
      else { if (!cur.key_q(seg)) cur.set(seg, next === "" ? [] : new IndifferentHash()); cur = cur.get(seg); }
    });
  }
  return root;
}
export class Response extends RObject { status_ = 200; headers_: Record<string, string> = {}; body_ = ""; status() { return this.status_; } body() { return this.body_; } content_type() { return this.headers_["content-type"] ?? null; } headers() { return this.headers_; } }

const JSONAPI_TYPE = "application/vnd.api+json; charset=utf-8";
export class ControllerBase extends RObject {
  static inherited(this: any, k: any) { k.$before = [...(this.$before ?? [])]; k.$after = [...(this.$after ?? [])]; k.$exc = [...(this.$exc ?? [])]; k.$rescue = [...(this.$rescue ?? [])]; }
  static before_action(this: any, ...a: any[]) { const o = isPlain(a.at(-1)) ? a.pop() : {}; for (const k of Object.keys(o)) if (k !== "only" && k !== "except") throw exc(c.NotImplementedError, `before_action ${k}:`); for (const f of a) this.$before.push([f, o]); }
  static skip_before_action(this: any, ...a: any[]) { const o = isPlain(a.at(-1)) ? a.pop() : {}; const names = a.map(nameOf); this.$before = this.$before.map(([f, x]: any) => (typeof f === "symbol" && names.includes(nameOf(f)) ? [f, o.only ? { ...x, except: [...[x.except ?? []].flat(), ...[o.only].flat()] } : { only: [] }] : [f, x])); }
  static register_exception(this: any, k: any, o: any = {}) { this.$exc.push([k, o]); }
  static rescue_from(this: any, ...a: any[]) { const f = typeof a.at(-1) === "function" ? a.pop() : null, o = isPlain(a.at(-1)) ? a.pop() : {}; for (const k of a) this.$rescue.push([k, f ?? o.with]); }
  static controller_name(this: any) { return underscore(className(this).replace(/^.*::/, "").replace(/Controller$/, "")); }
  $params!: IndifferentHash; $request!: Request; $response = new Response(); performed = false; action = "";
  params() { return this.$params; } request() { return this.$request; } response() { return this.$response; } headers() { return this.$response.headers_; } action_name() { return this.action; } performed_q() { return this.performed; }
  private out(status: number, body: string, type: string) { if (this.performed) throw exc(DoubleRenderError, "Render and/or redirect were called multiple times in this action."); this.performed = true; this.$response.status_ = status; this.$response.body_ = body; this.$response.headers_["content-type"] = type; return body; }
  render(o: any = {}) {
    const st = o.status === undefined ? 200 : statusCode(o.status);
    if ("json" in o) return this.out(st, typeof o.json === "string" ? o.json : o.json instanceof ResourceProxy ? o.json.to_jsonapi() : c.to_json(o.json), "application/json; charset=utf-8");
    if ("jsonapi" in o) return this.out(st, o.jsonapi instanceof ResourceProxy ? o.jsonapi.to_jsonapi() : c.to_json(o.jsonapi), JSONAPI_TYPE);
    if ("jsonapi_errors" in o) { const e = o.jsonapi_errors.errors(); return this.out(o.status === undefined ? 422 : st, c.to_json(hash([c.sym.errors, e.list.map(([a, m, code]: any[]) => hash([c.sym.code, "unprocessable_entity"], [c.sym.status, "422"], [c.sym.title, "Validation Error"], [c.sym.detail, a === "base" ? m : `${c.Str.humanize(a)} ${m}`], [c.sym.source, hash([c.sym.pointer, `/data/attributes/${a}`])], [c.sym.meta, hash([c.sym.attribute, a], [c.sym.message, m], [c.sym.code, code])]))])), JSONAPI_TYPE); }
    if ("plain" in o) return this.out(st, to_s(o.plain), "text/plain; charset=utf-8");
    throw exc(c.NotImplementedError, `render ${Object.keys(o).join(", ")}`);
  }
  head(s: any) { this.out(statusCode(s), "", ""); }
  respond_with(x: any, o: any = {}) { return this.render({ jsonapi: x, ...o }); }
  redirect_to(u: string, o: any = {}) { this.out(statusCode(o.status ?? 302), "", "text/html"); this.$response.headers_.location = u; }
  process_action(action: string) {
    const K = this.constructor as any, applies = (o: any) => (!o.only || [o.only].flat().map(nameOf).includes(action)) && !(o.except && [o.except].flat().map(nameOf).includes(action));
    for (const [f, o] of K.$before) { if (!applies(o)) continue; typeof f === "function" ? f.call(this, this) : call(this, nameOf(f)); if (this.performed) return; }
    call(this, action);
    if (!this.performed) this.head(204);
  }
}
class DoubleRenderError extends c.StandardError {}
export class ParameterMissing extends c.StandardError {}
/** Requests dispatched through here share Rails' error envelope (graphiti-rails + RescueRegistry). */
function errorResponse(e: any, K: any, res: Response) {
  const reg = [...(K?.$exc ?? [])].reverse().find(([k]: any) => c.is_a(e, k));
  let status = 500;
  if (e instanceof GErrors.InvalidRequest) { // graphiti-rails InvalidRequestHandler
    res.status_ = (e.constructor as any).status; res.headers_ = { "content-type": JSONAPI_TYPE };
    res.body_ = c.to_json(hash([c.sym.errors, (e as any).$message.map(([a, code, m]: string[]) => hash([c.sym.code, "bad_request"], [c.sym.status, "400"], [c.sym.title, "Request Error"], [c.sym.detail, `${a} ${m}`], [c.sym.source, hash([c.sym.pointer, a.replace(/\./g, "/")])], [c.sym.meta, hash([c.sym.attribute, a], [c.sym.message, m], [c.sym.code, code])]))]));
    return;
  }
  if (reg) status = reg[1].status ?? 500;
  else if (e instanceof ActiveRecord.RecordNotFound || e instanceof GErrors.RecordNotFound) status = 404;
  else if (e instanceof ActiveRecord.RecordInvalid) status = 422;
  else if (e instanceof c.JSONParserError) status = 400;
  else if ((e.constructor as any).status) status = (e.constructor as any).status;
  const key = Object.keys(STATUS).find((k) => STATUS[k] === status) ?? "error";
  const detail = status === 500 ? "We've notified our engineers and hope to address this issue shortly." : e.message();
  res.status_ = status;
  res.headers_ = { "content-type": JSONAPI_TYPE };
  res.body_ = c.to_json(hash([c.sym.errors, [hash([c.sym.code, key], [c.sym.status, String(status)], [c.sym.title, c.Str.titleize(key)], [c.sym.detail, detail], [c.sym.meta, new RHash()])]]));
}
export let lastException: any = null;
export function dispatch(verb: string, url: string, headers: Record<string, string> = {}, body = ""): Response {
  const req = new Request(verb, url, headers, body);
  lastException = null;
  const found = app.routes().recognize(verb, req.path());
  let K: any = null, res = new Response();
  try {
    if (!found) throw Object.assign(exc(RoutingError, `No route matches [${verb}] "${req.path()}"`), {});
    if (found.route.redirect) { res.status_ = found.route.redirect.status; res.headers_.location = found.route.redirect.to; return res; }
    K = constantize(found.route.controller.split("/").map((x) => camelize(x)).join("::") + "Controller");
    const p = parseQuery(req.query);
    const ct = req.headers_["content-type"] ?? "";
    if (body && /json/.test(ct)) { const b = c.parseJson(body); if (b instanceof RHash) p.merge_bang(b); }
    else if (body && /urlencoded/.test(ct)) p.merge_bang(parseQuery(body));
    p.merge_bang(found.params);
    p.set("controller", found.route.controller); p.set("action", found.route.action);
    const ctl = K.allocate();
    ctl.$params = p; ctl.$request = req; ctl.action = found.route.action;
    res = ctl.$response;
    const handled = (e: any) => { const h = [...K.$rescue].reverse().find(([k]: any) => c.is_a(e, k)); if (!h) return false; typeof h[1] === "function" ? h[1].call(ctl, e) : call(ctl, nameOf(h[1]), c.find_method(ctl, mangle(nameOf(h[1])))!.fn.length ? [e] : []); return true; };
    with_context(ctl, Symbol.for(found.route.action), () => { try { ctl.process_action(found.route.action); } catch (e0) { const e = c.caught(e0); if (!handled(e)) throw e; } });
  } catch (e0) {
    const e = c.caught(e0);
    if (!(e instanceof c.StandardError)) throw e;
    lastException = e;
    logger.error(e.full_message());
    res = new Response();
    errorResponse(e, K, res);
  }
  return res;
}
export class RoutingError extends c.StandardError { static status = 404; }
export const ActionController = { API: ControllerBase, Base: ControllerBase, ParameterMissing, Parameters: IndifferentHash, RoutingError };
register("ActionController::API", ControllerBase); register("ActionController::Base", ControllerBase);

/** Serve the application over HTTP. Requests are handled one at a time per process, like one Puma thread. */
export async function serve(port = 3000) {
  const { createServer } = await import("node:http");
  const server = createServer((rq, rs) => {
    const chunks: Buffer[] = [];
    rq.on("data", (d) => chunks.push(d));
    rq.on("end", () => { let r: Response; try { r = dispatch(rq.method!, rq.url!, rq.headers as any, Buffer.concat(chunks).toString()); } catch (e) { console.error(e); r = new Response(); r.status_ = 500; } rs.writeHead(r.status_, r.headers_); rs.end(rq.method === "HEAD" ? "" : r.body_); });
  });
  await new Promise<void>((ok) => server.listen(port, ok));
  return server;
}

// ---------------------------------------------------------------- jwt
export class DecodeError extends c.StandardError {}
class VerificationError extends DecodeError {}
import { createHmac, timingSafeEqual } from "node:crypto";
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
export const JWT = {
  DecodeError, VerificationError,
  encode(p: any, key: string, alg = "HS256") { const h = b64(c.to_json(hash(["alg", alg]))) + "." + b64(c.to_json(p)); if (alg !== "HS256") throw exc(c.NotImplementedError, `JWT ${alg}`); return h + "." + createHmac("sha256", key).update(h).digest("base64url"); },
  decode(t: any, key: any, verify: any = true, _o: any = {}) {
    if (typeof t !== "string") throw exc(DecodeError, "Nil JSON web token");
    const p = t.split(".");
    if (p.length !== 3) throw exc(DecodeError, "Not enough or too many segments");
    let r: any[];
    try { r = [c.parseJson(Buffer.from(p[1], "base64url").toString()), c.parseJson(Buffer.from(p[0], "base64url").toString())]; } catch { throw exc(DecodeError, "Invalid segment encoding"); }
    if (truthy(verify)) { const want = createHmac("sha256", key).update(p[0] + "." + p[1]).digest(), got = Buffer.from(p[2], "base64url"); if (r[1].get("alg") !== "HS256" || want.length !== got.length || !timingSafeEqual(want, got)) throw exc(VerificationError, "Signature verification failed"); }
    return r;
  },
};
register("JWT::DecodeError", DecodeError);
class BadRequest extends c.StandardError { static status = 400; }
export const JSONAPI = { Exceptions: { BadRequest } };
