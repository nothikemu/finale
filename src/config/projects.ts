/**
 * Projects served from this site at /<slug>, e.g. hkmu.me/articulate. Edit hosted-projects.json (or use
 * `npm run project`, which also copies the files); this module validates it and turns it into the
 * routes and headers that next.config.ts installs and the links the projects panel shows.
 *
 * Two kinds:
 *
 *   static  A built app copied into public/<slug>/ (an index.html and whatever it loads).
 *           /<slug> serves public/<slug>/index.html. With `spa: true`, any other path under /<slug>
 *           that is not a file also gets index.html, for apps with their own client-side routes.
 *
 *   proxy   An app deployed on its own (another Vercel project, say) and built to live under
 *           /<slug> (Vite `base: "/<slug>/"`, Next.js `basePath: "/<slug>"`). Requests for /<slug>
 *           and everything below it are forwarded to `origin`.
 *
 * Every project gets its own Content-Security-Policy in place of the dashboard's: the dashboard's
 * allows fonts from this site only, while a typical built app inlines fonts and images as data: URLs.
 * `csp` adds sources per directive when a project needs more (an API it calls, say).
 *
 * Relative imports only: next.config.ts loads this file before path aliases exist.
 */
import { z } from "zod";
// Not projects.json: next.config.ts loads this file through Node's require, which tries .json before .ts,
// so a projects.json beside it would be loaded in its place.
import manifest from "./hosted-projects.json";

/** Paths the dashboard itself answers; a project may not take them. */
export const RESERVED_SLUGS: readonly string[] = [
  "api",
  "status",
  "fonts",
  "_next",
  "manifest",
  "manifest.webmanifest",
  "robots.txt",
  "sitemap.xml",
  "favicon.ico",
  "icon.svg",
  "apple-icon.png",
  "opengraph-image",
  "opengraph-image.png",
  "twitter-image",
  "twitter-image.png",
];

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const DIRECTIVE = /^[a-z-]+-src$|^(?:base-uri|form-action|frame-ancestors)$/;
// A CSP source must be one token: no spaces, semicolons, commas or quotes beyond the keyword form.
const SOURCE = /^(?:'[a-z0-9-]+'|[a-z][a-z0-9+.-]*:(?:\/\/[^\s;,']+)?|[^\s;,']+)$/i;

const httpsOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}, "must be an https origin with no path, e.g. https://example.vercel.app");

const common = {
  slug: z
    .string()
    .regex(SLUG, "lowercase letters, digits and inner hyphens only")
    .refine((slug) => !RESERVED_SLUGS.includes(slug), "is used by the dashboard itself"),
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).default(""),
  /** false keeps it reachable at /<slug> but out of the projects panel. */
  listed: z.boolean().default(true),
  csp: z.record(z.string().regex(DIRECTIVE, "is not a fetch directive"), z.array(z.string().regex(SOURCE, "is not a single CSP source"))).optional(),
};

const projectSchema = z.discriminatedUnion("type", [
  z.object({ ...common, type: z.literal("static"), spa: z.boolean().default(false) }),
  z.object({ ...common, type: z.literal("proxy"), origin: httpsOrigin }),
]);

const manifestSchema = z
  .object({
    /** The public address the static projects' link previews point at. */
    origin: httpsOrigin,
    projects: z.array(projectSchema),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.projects.forEach((project, index) => {
      if (seen.has(project.slug)) ctx.addIssue({ code: "custom", path: ["projects", index, "slug"], message: `"${project.slug}" is listed twice` });
      seen.add(project.slug);
    });
  });

export type HostedProject = z.infer<typeof projectSchema>;
export type ProjectsManifest = z.infer<typeof manifestSchema>;

/** Validates a manifest; a bad one stops the build with the field that is wrong. */
export function parseProjects(raw: unknown): ProjectsManifest {
  const result = manifestSchema.safeParse(raw);
  if (!result.success) throw new Error(`src/config/hosted-projects.json is invalid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export const projectsManifest: ProjectsManifest = parseProjects(manifest);
export const hostedProjects: readonly HostedProject[] = projectsManifest.projects;

/** The projects panel's links, in manifest order. */
export function listedProjects(projects: readonly HostedProject[] = hostedProjects): HostedProject[] {
  return projects.filter((project) => project.listed);
}

export interface Rewrite {
  source: string;
  destination: string;
}

/**
 * Routes for next.config.ts. They run after the filesystem, so a project's own files (scripts,
 * images, fonts under public/<slug>/) are served as they are and only the entry points are rewritten.
 */
export function projectRewrites(projects: readonly HostedProject[] = hostedProjects): Rewrite[] {
  return projects.flatMap((project): Rewrite[] => {
    const base = `/${project.slug}`;
    if (project.type === "proxy") {
      const target = `${project.origin.replace(/\/+$/, "")}${base}`;
      return [
        { source: base, destination: target },
        { source: `${base}/:path*`, destination: `${target}/:path*` },
      ];
    }
    const index = `${base}/index.html`;
    return project.spa ? [{ source: base, destination: index }, { source: `${base}/:path*`, destination: index }] : [{ source: base, destination: index }];
  });
}

/** What a built app usually needs: its own scripts and styles inline, data:/blob: fonts, images, media and workers. */
const PROJECT_CSP: Readonly<Record<string, readonly string[]>> = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "'unsafe-inline'"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'", "data:"],
  "media-src": ["'self'", "blob:"],
  "worker-src": ["'self'", "blob:"],
  "connect-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'none'"],
  "frame-ancestors": ["'none'"],
};

export function projectCsp(project: HostedProject): string {
  const merged = new Map<string, string[]>(Object.entries(PROJECT_CSP).map(([directive, sources]) => [directive, [...sources]]));
  for (const [directive, extra] of Object.entries(project.csp ?? {})) {
    const sources = merged.get(directive) ?? [];
    for (const source of extra) if (!sources.includes(source)) sources.push(source);
    merged.set(directive, sources);
  }
  return [...merged].map(([directive, sources]) => `${directive} ${sources.join(" ")}`).join("; ");
}

export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

/**
 * Per-project Content-Security-Policy. next.config.ts lists these after the dashboard's own headers:
 * when two rules set the same header on a path, Next.js keeps the later one.
 */
export function projectHeaders(projects: readonly HostedProject[] = hostedProjects): HeaderRule[] {
  return projects.flatMap((project) => {
    const headers = [{ key: "Content-Security-Policy", value: projectCsp(project) }];
    return [
      { source: `/${project.slug}`, headers },
      { source: `/${project.slug}/:path*`, headers },
    ];
  });
}
