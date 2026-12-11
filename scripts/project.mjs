#!/usr/bin/env node
/**
 * Put a project at /<slug> on this site (see src/config/projects.ts for how it is served).
 *
 *   npm run project -- add <slug> <build> [--title "..."] [--description "..."] [--image og.png] [--spa] [--unlisted]
 *       <build> is a built index.html, or a folder that holds one (e.g. ../articulate/dist).
 *       Copies it to public/<slug>/, adds link-preview tags it lacks (title, description, canonical
 *       address, and the --image, copied in as og.png), and records the project in src/config/hosted-projects.json.
 *       Run it again with a new build to update; the folder is replaced, the entry kept.
 *
 *   npm run project -- proxy <slug> <https://origin> [--title "..."] [--description "..."]
 *       For an app deployed on its own and built to live under /<slug>.
 *
 *   npm run project -- remove <slug>
 *   npm run project -- list
 *
 * Commit public/<slug>/ and src/config/hosted-projects.json, then deploy as usual.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// PROJECTS_ROOT lets the unit tests run this against a scratch copy instead of the repo.
const root = process.env.PROJECTS_ROOT ? resolve(process.env.PROJECTS_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "src/config/hosted-projects.json");
const publicDir = join(root, "public");

// Kept in step with RESERVED_SLUGS in src/config/projects.ts (the build validates again).
const RESERVED = ["api", "status", "fonts", "_next", "manifest", "manifest.webmanifest", "robots.txt", "sitemap.xml", "favicon.ico", "icon.svg", "apple-icon.png", "opengraph-image", "opengraph-image.png", "twitter-image", "twitter-image.png"];
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function fail(message) {
  console.error(`project: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) positional.push(arg);
    else if (arg === "--spa" || arg === "--unlisted") flags[arg.slice(2)] = true;
    else if (i + 1 < argv.length) flags[arg.slice(2)] = argv[++i];
    else fail(`${arg} needs a value`);
  }
  return { positional, flags };
}

const readManifest = () => JSON.parse(readFileSync(manifestPath, "utf8"));
const writeManifest = (manifest) => writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

function checkSlug(slug) {
  if (!slug) fail("give a slug, e.g. articulate");
  if (!SLUG.test(slug)) fail(`"${slug}" must be lowercase letters, digits and inner hyphens`);
  if (RESERVED.includes(slug)) fail(`"${slug}" is used by the dashboard itself`);
}

/** Adds the entry, or replaces the one with its slug in the same place (the panel lists them in order). */
function put(manifest, entry) {
  const at = manifest.projects.findIndex((p) => p.slug === entry.slug);
  if (at === -1) manifest.projects.push(entry);
  else manifest.projects[at] = entry;
}

const escapeAttr = (value) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Width and height of a PNG, read from its IHDR chunk. */
function pngSize(file) {
  const b = readFileSync(file);
  if (b.length < 24 || b.toString("latin1", 1, 4) !== "PNG") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** Adds the link-preview tags an index.html lacks; never replaces ones it has. */
function addPreviewTags(file, { url, title, description, image }) {
  let html = readFileSync(file, "utf8");
  const has = (pattern) => pattern.test(html);
  const tags = [];
  if (!has(/<link[^>]+rel=["']canonical["']/i)) tags.push(`<link rel="canonical" href="${escapeAttr(url)}">`);
  const meta = (attr, key, value) => {
    if (value && !has(new RegExp(`<meta[^>]+${attr}=["']${key}["']`, "i"))) tags.push(`<meta ${attr}="${key}" content="${escapeAttr(value)}">`);
  };
  meta("property", "og:type", "website");
  meta("property", "og:url", url);
  meta("property", "og:title", title);
  meta("property", "og:description", description);
  if (image) {
    meta("property", "og:image", image.url);
    if (image.width) meta("property", "og:image:width", String(image.width));
    if (image.height) meta("property", "og:image:height", String(image.height));
  }
  meta("name", "twitter:card", image ? "summary_large_image" : "summary");
  meta("name", "twitter:title", title);
  meta("name", "twitter:description", description);
  if (image) meta("name", "twitter:image", image.url);
  if (!tags.length) return 0;
  if (!/<\/head>/i.test(html)) fail(`${file} has no </head> to put preview tags in`);
  html = html.replace(/<\/head>/i, `${tags.join("\n")}\n</head>`);
  writeFileSync(file, html);
  return tags.length;
}

function add(slug, build, flags) {
  checkSlug(slug);
  if (!build) fail("give the build to copy: an index.html or the folder that holds one");
  const source = resolve(build);
  if (!existsSync(source)) fail(`${source} does not exist`);
  const isDir = statSync(source).isDirectory();
  const entryFile = isDir ? join(source, "index.html") : source;
  if (!existsSync(entryFile)) fail(`no index.html in ${source}`);
  if (!isDir && basename(source) !== "index.html") console.warn(`project: serving ${basename(source)} as /${slug}/index.html`);

  const manifest = readManifest();
  const existing = manifest.projects.find((p) => p.slug === slug);
  const title = flags.title ?? existing?.title ?? slug;
  const description = flags.description ?? existing?.description ?? "";

  const target = join(publicDir, slug);
  if (`${source}/`.startsWith(`${target}/`)) fail(`copy from the app's own build folder, not from ${target}`);
  rmSync(target, { recursive: true, force: true });
  if (isDir) cpSync(source, target, { recursive: true });
  else {
    mkdirSync(target, { recursive: true });
    copyFileSync(entryFile, join(target, "index.html"));
  }

  const origin = manifest.origin.replace(/\/+$/, "");
  const url = `${origin}/${slug}`;
  let image = null;
  const imageSource = flags.image ? resolve(flags.image) : existsSync(join(target, "og.png")) ? join(target, "og.png") : null;
  if (imageSource) {
    if (!existsSync(imageSource)) fail(`${imageSource} does not exist`);
    const dest = join(target, "og.png");
    if (resolve(imageSource) !== dest) copyFileSync(imageSource, dest);
    image = { url: `${url}/og.png`, ...(pngSize(dest) ?? {}) };
  }
  const added = addPreviewTags(join(target, "index.html"), { url, title, description, image });

  // Updating keeps what was set before (spa, unlisted, extra CSP sources); flags only add to it.
  const entry = { slug, type: "static", title, description };
  if (flags.spa || (existing?.type === "static" && existing.spa)) entry.spa = true;
  if (flags.unlisted || existing?.listed === false) entry.listed = false;
  if (existing?.csp) entry.csp = existing.csp;
  put(manifest, entry);
  writeManifest(manifest);
  console.log(`project: /${slug} ← ${source}${added ? ` (${added} preview tags added)` : ""}`);
}

function proxy(slug, origin, flags) {
  checkSlug(slug);
  let url;
  try {
    url = new URL(origin ?? "");
  } catch {
    fail("give the app's https origin, e.g. https://my-app.vercel.app");
  }
  if (url.protocol !== "https:" || url.pathname !== "/") fail("the origin must be https:// with no path");
  const manifest = readManifest();
  const existing = manifest.projects.find((p) => p.slug === slug);
  // A proxied project replaces the whole entry (a static one's `spa` would not apply), keeping only `listed`.
  const entry = { slug, type: "proxy", origin: url.origin, title: flags.title ?? existing?.title ?? slug, description: flags.description ?? existing?.description ?? "" };
  if (flags.unlisted || existing?.listed === false) entry.listed = false;
  if (existing?.csp) entry.csp = existing.csp;
  put(manifest, entry);
  writeManifest(manifest);
  // Files in public/ are served before any rewrite, so a static copy left behind would hide the proxied app.
  if (existsSync(join(publicDir, slug))) {
    rmSync(join(publicDir, slug), { recursive: true, force: true });
    console.log(`project: removed public/${slug}/, which would have been served instead of the proxied app`);
  }
  console.log(`project: /${slug} → ${url.origin}/${slug} (build that app with its base path set to /${slug})`);
}

function remove(slug) {
  checkSlug(slug);
  const manifest = readManifest();
  const before = manifest.projects.length;
  manifest.projects = manifest.projects.filter((p) => p.slug !== slug);
  if (manifest.projects.length === before) fail(`no project "${slug}"`);
  writeManifest(manifest);
  rmSync(join(publicDir, slug), { recursive: true, force: true });
  console.log(`project: removed /${slug}`);
}

function list() {
  const { projects } = readManifest();
  if (!projects.length) return console.log("project: none yet");
  for (const p of projects) console.log(`/${p.slug.padEnd(20)} ${p.type.padEnd(7)} ${p.type === "proxy" ? p.origin : `public/${p.slug}/`}${p.listed === false ? "  (unlisted)" : ""}`);
}

const [command, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest);
if (command === "add") add(positional[0], positional[1], flags);
else if (command === "proxy") proxy(positional[0], positional[1], flags);
else if (command === "remove") remove(positional[0]);
else if (command === "list") list();
else fail("use add, proxy, remove or list (see the comment at the top of scripts/project.mjs)");
