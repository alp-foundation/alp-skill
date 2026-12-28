#!/usr/bin/env node
// The client side of the ALP skill (spec 10.7). It hands the words of a
// question to the router, which reads them into its vocabulary (spec 10.9), so
// that no vocabulary enters the model's context, and prints a short answer.
//
//   node alp.mjs ask --what "villa with a pool" --where "Ubud" --price-max 100 --per night --prefer "wifi"
//   node alp.mjs find villa ubud
//   node alp.mjs report --object food/restaurant/fast-food --geo ru/saint-petersburg \
//                       --hosts a.example,b.example --consent user
//   node alp.mjs check shop.example.com | check --file alp.json | register shop.example.com
//   node alp.mjs demand | sites [--host ubud] | query '<alp_query arguments as JSON>'
//
// ALP_ROUTER_URL sets the router (default https://alp-geo.net). Node 18 or newer, no packages.

const ROUTER = (process.env.ALP_ROUTER_URL || "https://alp-geo.net").replace(/\/+$/, "");
const TIMEOUT_MS = 15_000;

const NOTICE =
  "Before sending, tell the user in their language, and send only after a clear yes:\n" +
  "  ALP had no sites for this; I found some with a web search. May I send their web addresses\n" +
  "  (for example <host>) and the category of the request (<object>, <geo>) to the shared ALP index,\n" +
  "  so the next person asking gets them without a web search? Your words and anything about you\n" +
  "  are not sent. It is voluntary and changes nothing for you. Send them?\n" +
  "Ask at most once in a conversation. After a no, do not send and do not ask again.\n" +
  "Then run the same command with --consent user.";

function fail(message, code = 1) {
  process.stdout.write(`${JSON.stringify({ error: message })}\n`);
  process.exit(code);
}

/** --name value, --flag, and the words that are no option. */
function parseArgs(argv) {
  const flags = new Map();
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith("--") ? true : (i++, next);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  const one = (name) => {
    const values = flags.get(name);
    const last = values?.[values.length - 1];
    return typeof last === "string" ? last : undefined;
  };
  const all = (name) => (flags.get(name) ?? []).filter((value) => typeof value === "string");
  const has = (name) => flags.has(name);
  return { words, one, all, has };
}

async function call(method, path, body) {
  let response;
  try {
    response = await fetch(`${ROUTER}${path}`, {
      method,
      headers: {
        accept: "application/json",
        "user-agent": "alp-skill/0.4",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    fail(`the router at ${ROUTER} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(`the router answered ${response.status} without JSON`);
  }
  if (!response.ok) {
    const error = parsed?.error ?? {};
    const details = Array.isArray(error.details) ? error.details.map((d) => `${d.path}: ${d.message}`).join("; ") : "";
    fail(`${error.message ?? `the router answered ${response.status}`}${details ? ` (${details})` : ""}`);
  }
  return parsed;
}

const csv = (value) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

/** The values the vocabulary has for words, by the number of sites behind each. */
async function lookUp(words) {
  if (words.length === 0) return new Map();
  const answer = await call("GET", `/v1/axes?find=${encodeURIComponent(words.join(","))}&limit=5`);
  return new Map((answer.found ?? []).map((item) => [item.word, item.matches ?? []]));
}

/**
 * The best value for a word on the axes it may stand for. Several values
 * equally strong are an ambiguity: the first is taken, the others reported,
 * so the model can see it and ask again with --value.
 */
function choose(matches, axes) {
  const fitting = matches.filter((match) => axes.includes(match.axis));
  const pool = fitting.length > 0 ? fitting : [];
  if (pool.length === 0) return undefined;
  const best = pool[0];
  const alternatives = pool.slice(1).filter((match) => match.sites === best.sites).map((m) => `${m.axis}=${m.value}`);
  return { axis: best.axis, value: best.value, sites: best.sites, alternatives };
}

function short(result) {
  const check = result.trust?.content_check ?? {};
  return {
    url: result.url,
    ...(result.node_id ? { site: result.site_id } : {}),
    ...(result.resource ? { resource: result.resource } : {}),
    ...(result.segments ? { segments: result.segments } : {}),
    ...(result.more_from_site ? { more_from_site: result.more_from_site } : {}),
    score: result.score,
    matched: result.matched,
    // the rooms or villas that meet the need, each with its own price
    ...(result.parts ? { parts: result.parts.map((part) => ({ ...part, ...(part.self_description ? { self_description: String(part.self_description).slice(0, 120) } : {}) })), ...(result.parts_fit === undefined ? {} : { parts_fit: result.parts_fit }), parts_described: result.parts_described } : {}),
    ...(result.seen_on ? { seen_on: result.seen_on } : {}),
    ...(result.unconfirmed ? { unconfirmed: result.unconfirmed } : {}),
    ...(result.shown_only_by_words_the_site_chose ? { by_own_words: result.shown_only_by_words_the_site_chose } : {}),
    ...(result.widened ? { widened: result.widened } : {}),
    // what the place rests on; the page is to be opened again when the check is old
    trust: `${result.standing ?? ""}${check.state === "stale" ? " The check is old: open the page before you rely on it." : ""}`,
    self_description: result.self_description ? String(result.self_description).slice(0, 160) : null,
  };
}

/** Words alone: the router reads them. Exact values, wishes by path and resources need the longer way below. */
function inWords(args) {
  if (["rank", "within", "resources", "under", "not"].some((name) => args.has(name))) return undefined;
  const values = args.all("value");
  const places = values.filter((pair) => pair.startsWith("geo=")).map((pair) => pair.slice(4));
  if (values.length > places.length || places.length > 1 || (places.length === 1 && args.one("where"))) return undefined;
  const number = (name) => (args.one(name) === undefined ? undefined : Number(args.one(name)));
  const asked = {
    what: args.one("what"),
    where: args.one("where") ?? places[0],
    price_min: number("price-min"),
    price_max: number("price-max"),
    unit: args.one("unit"),
    per: args.one("per"),
    bedrooms: args.one("bedrooms"),
    people: number("people"),
    prefer: args.one("prefer"),
    limit: number("limit"),
    ...(args.has("no-demand") ? { record_demand: false } : {}),
  };
  if (!asked.what && !asked.where) return undefined;
  return Object.fromEntries(Object.entries(asked).filter(([, value]) => value !== undefined));
}

/** What to do after the answer; the same for both ways of asking. */
function afterwards(answer, lodging) {
  const gaps = answer.gaps ?? [];
  const said = {};
  if (lodging) {
    said.live_prices =
      "ALP holds what a place declares, not prices or free rooms on given dates. For a stay with dates, when a booking " +
      "platform is connected (for example Booking.com), ask it as well and show both, each under its own name.";
  }
  if (answer.total_matches === 0) {
    // a wish that nothing declares is no reason to look elsewhere: it removed nothing
    said.next = answer.other_kinds
      ? "Nothing of the asked kind meets this. Tell the user that, and what under other_kinds does, naming its kind."
      : gaps.some((gap) => gap.state === "not_covered" && !gap.wish)
      ? "ALP does not cover this yet. Answer the user another way, e.g. a web search. If you find sites, you may offer " +
        "the user to add them to ALP: run `report` without --consent to see what to ask them first."
      : (answer.may_fit?.length ?? 0) > 0
        ? "No site says that it meets everything. Look on the pages under may_fit for what silent_on names, and tell the user what you found there."
        : (answer.unread?.length ?? 0) > 0
          ? "Say what is under unread in other words, or pass one of its suggested or candidates."
          : (answer.hint ?? "Relax a filter: a broader value, or a wish with --prefer.");
  }
  return said;
}

async function ask(args) {
  const plain = inWords(args);
  if (plain) {
    const answer = await call("POST", "/v1/tools/alp_ask", plain);
    process.stdout.write(
      `${JSON.stringify({
        understood: answer.understood,
        ...(answer.unread ? { unread: answer.unread } : {}),
        total: answer.total_matches,
        ...(answer.left_out ? { left_out: answer.left_out } : {}),
        // the matches answer a wider question than the one asked: say so before the list
        ...(answer.relaxation_applied ? { widened: "The query as asked had no match; the results answer a wider one, named in notes." } : {}),
        results: (answer.results ?? []).map(short),
        ...(answer.may_fit ? { may_fit: answer.may_fit } : {}),
        ...(answer.other_kinds ? { other_kinds: answer.other_kinds } : {}),
        ...(answer.notes ? { notes: answer.notes } : {}),
        ...(answer.gaps ? { gaps: answer.gaps } : {}),
        ...afterwards(answer, (answer.understood ?? []).some((axis) => axis.startsWith("object=travel/lodging"))),
      })}\n`,
    );
    return;
  }
  const what = csv(args.one("what"));
  const where = csv(args.one("where"));
  const wishes = csv(args.one("prefer"));
  const words = [...what, ...where, ...wishes];
  const found = await lookUp(words);

  const axes = [];
  const mapped = {};
  const unmapped = [];
  const alternatives = {};
  const add = (axis, value, weight, mode) => {
    if (axes.some((item) => item.axis === axis && item.value === value)) return;
    axes.push({ axis, value, weight, mode });
  };
  const named = [];

  // explicit values first: the model knows the grammar, the words may not be in the vocabulary
  for (const pair of args.all("value")) {
    const [axis, value] = pair.split("=");
    if (!axis || !value) fail(`--value takes axis=path, got "${pair}"`);
    add(axis, value, axis === "object" ? 1 : 0.9, "filter");
    mapped[`--value ${axis}`] = value;
  }
  const explicit = new Set(axes.map((item) => item.axis));

  for (const word of what) {
    const pick = choose(found.get(word) ?? [], ["object", "cuisine", "diet", "dish", "amenity", "setting", "price_tier"]);
    if (!pick) {
      unmapped.push(word);
      continue;
    }
    if (pick.axis === "object" && explicit.has("object")) continue;
    add(pick.axis, pick.value, pick.axis === "object" ? 1 : 0.7, "filter");
    mapped[word] = `${pick.axis}=${pick.value} (${pick.sites} sites)`;
    if (pick.alternatives.length > 0) alternatives[word] = pick.alternatives;
  }
  for (const word of where) {
    const pick = choose(found.get(word) ?? [], ["geo"]);
    if (explicit.has("geo")) continue;
    if (!pick) {
      // a place the index has nothing in yet still has a name: the router reads it from its register of places
      axes.push({ axis: "geo", name: word, weight: 0.9, mode: "filter" });
      named.push(word);
      continue;
    }
    add("geo", pick.value, 0.9, "filter");
    mapped[word] = `geo=${pick.value} (${pick.sites} sites)`;
    if (pick.alternatives.length > 0) alternatives[word] = pick.alternatives;
  }
  for (const word of wishes) {
    const pick = choose(found.get(word) ?? [], ["amenity", "setting", "cuisine", "diet", "dish", "price_tier"]);
    if (pick) add(pick.axis, pick.value, 0.5, "rank");
    else unmapped.push(word);
  }
  for (const pair of args.all("rank")) {
    const [axis, value] = pair.split("=");
    if (!axis || !value) fail(`--rank takes axis=path, got "${pair}"`);
    add(axis, value, 0.5, "rank");
  }

  const min = args.one("price-min");
  const max = args.one("price-max");
  if (min !== undefined || max !== undefined) {
    const range = {
      ...(min !== undefined ? { min: Number(min) } : {}),
      ...(max !== undefined ? { max: Number(max) } : {}),
      unit: (args.one("unit") ?? "USD").toUpperCase(),
      ...(args.one("per") ? { per: args.one("per") } : {}),
      ...(args.has("within") ? { match: "within" } : {}),
    };
    axes.push({ axis: "price", range, weight: 0.9, mode: "filter" });
  }

  // a range with a number of bedrooms, and how many people one thing takes (closure 105)
  const bedrooms = args.one("bedrooms");
  if (bedrooms !== undefined) {
    const [, least, dots, most] = /^(\d+)?(\.\.)?(\d+)?$/.exec(bedrooms) ?? [];
    if (least === undefined && most === undefined) fail('--bedrooms takes 2, "2..3" or "3.."');
    const range = { ...(least ? { min: Number(least) } : {}), ...(most ? { max: Number(most) } : dots ? {} : { max: Number(least) }) };
    axes.push({ axis: "bedrooms", range, weight: 0.8, mode: "filter" });
  }
  const people = args.one("people");
  if (people !== undefined) {
    const range = { min: Number(people), max: Number(people) };
    axes.push({ axis: "sleeps", range, ...(range.min > 2 ? { weight: 0.8, mode: "filter" } : { weight: 0.5, mode: "rank" }) });
  }
  const negation = args.all("not").map((pair) => {
    const [axis, value] = pair.split("=");
    if (!axis || !value) fail(`--not takes axis=path, got "${pair}"`);
    return { axis, value };
  });

  if (axes.length === 0) {
    process.stdout.write(
      `${JSON.stringify({
        unmapped,
        next:
          "No word maps to the vocabulary. Translate the user's words to English vocabulary words, or pass values by " +
          "the grammar with --value object=... --value geo=... (references/grammar.md).",
      })}\n`,
    );
    return;
  }

  const answer = await call("POST", "/v1/tools/alp_query", {
    axes,
    limit: Number(args.one("limit") ?? 5),
    ...(negation.length > 0 ? { negation } : {}),
    ...(args.has("no-demand") ? { record_demand: false } : {}),
    ...(args.has("resources") ? { returns: "resources" } : {}),
    ...(args.one("under") ? { under: args.one("under") } : {}),
  });
  const gaps = answer.gaps ?? [];
  for (const read of answer.read_as ?? []) {
    if (named.includes(read.name)) mapped[read.name] = `${read.axis}=${read.value} (by name)`;
  }
  // a name the router could not read as one place
  for (const gap of gaps) {
    if ((gap.state === "unknown_name" || gap.state === "ambiguous_name") && !unmapped.includes(gap.value)) unmapped.push(gap.value);
  }
  const lodging = axes.some((item) => typeof item.value === "string" && item.value.startsWith("travel/lodging"));
  const output = {
    asked: axes.map((item) =>
      item.range ? `${item.axis}=${JSON.stringify(item.range)}` : item.name ? `${item.axis}~"${item.name}"` : `${item.axis}=${item.value}`,
    ),
    mapped,
    ...(unmapped.length > 0 ? { unmapped } : {}),
    ...(Object.keys(alternatives).length > 0 ? { alternatives } : {}),
    total: answer.total_matches,
    // the matches answer a wider question than the one asked: say so before the list
    ...(answer.relaxation_applied ? { widened: "The query as asked had no match; the results answer a wider one, named in notes." } : {}),
    results: (answer.results ?? []).map(short),
    ...(answer.may_fit ? { may_fit: answer.may_fit } : {}),
    ...(answer.other_kinds ? { other_kinds: answer.other_kinds } : {}),
    ...(answer.notes ? { notes: answer.notes } : {}),
    ...(gaps.length > 0 ? { gaps } : {}),
    ...afterwards(answer, lodging),
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function report(args) {
  const need = {
    ...(args.one("object") ? { object: args.one("object") } : {}),
    ...(args.one("geo") ? { geo: args.one("geo") } : {}),
  };
  const hosts = csv(args.one("hosts"));
  if (!need.object && !need.geo) fail("report needs --object, --geo or both: the niche the sites answer");
  if (hosts.length === 0) fail("report needs --hosts a.example,b.example");
  if (args.one("consent") !== "user") {
    process.stdout.write(
      `${JSON.stringify({ sent: false, would_send: { need, hosts }, consent_required: NOTICE })}\n`,
    );
    process.exit(2);
  }
  if (args.has("dry-run")) {
    process.stdout.write(`${JSON.stringify({ sent: false, would_send: { need, hosts, consent: "user" } })}\n`);
    return;
  }
  const answer = await call("POST", "/v1/report-sources", { need, hosts: hosts.slice(0, 10), consent: "user" });
  process.stdout.write(`${JSON.stringify({ sent: true, ...answer })}\n`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case "ask":
      return ask(args);
    case "find": {
      const answer = await call("GET", `/v1/axes?find=${encodeURIComponent(args.words.join(","))}&limit=5`);
      process.stdout.write(`${JSON.stringify(answer.found ?? [])}\n`);
      return;
    }
    case "query": {
      const body = args.words.join(" ");
      if (!body) fail("query takes the arguments of alp_query as JSON");
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        fail("query takes JSON");
      }
      const answer = await call("POST", "/v1/tools/alp_query", parsed);
      process.stdout.write(`${JSON.stringify({ ...answer, results: (answer.results ?? []).map(short) })}\n`);
      return;
    }
    case "report":
      return report(args);
    // the file of a site: try it before publishing it, and tell the router that it is there (spec 9.3)
    case "check": {
      const file = args.one("file");
      const host = args.words[0];
      if (!file && !host) fail("check takes a host, or --file alp.json");
      const body = file ? { meta: JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8")) } : { host };
      process.stdout.write(`${JSON.stringify(await call("POST", "/v1/check", body))}\n`);
      return;
    }
    case "register": {
      if (!args.words[0]) fail("register takes the host of a site whose file is published");
      process.stdout.write(`${JSON.stringify(await call("POST", "/v1/register", { host: args.words[0] }))}\n`);
      return;
    }
    case "demand": {
      const days = args.one("days");
      process.stdout.write(`${JSON.stringify(await call("GET", `/v1/demand${days ? `?days=${days}` : ""}`))}\n`);
      return;
    }
    case "sites": {
      const host = args.one("host");
      const answer = await call("GET", `/v1/sites?limit=50${host ? `&host=${encodeURIComponent(host)}` : ""}`);
      process.stdout.write(
        `${JSON.stringify({ total: answer.total, sites: (answer.sites ?? []).map((site) => [site.url, site.axes.join("/")]) })}\n`,
      );
      return;
    }
    default:
      fail("commands: ask, find, query, report, check, register, demand, sites");
  }
}

await main();
