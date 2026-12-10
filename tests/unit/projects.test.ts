import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostedProjects, listedProjects, parseProjects, projectCsp, projectHeaders, projectRewrites, RESERVED_SLUGS, type HostedProject } from "@/config/projects";

const ORIGIN = "https://www.hkmu.me";
const manifest = (projects: unknown[]) => ({ origin: ORIGIN, projects });
const staticProject = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, type: "static", title: slug, ...extra });
const parsed = (projects: unknown[]) => parseProjects(manifest(projects)).projects;

describe("the projects manifest", () => {
  it("parses, and every static project has its files in public/", () => {
    expect(hostedProjects.length).toBeGreaterThan(0);
    for (const project of hostedProjects) {
      if (project.type !== "static") continue;
      expect(existsSync(join("public", project.slug, "index.html")), `public/${project.slug}/index.html`).toBe(true);
    }
  });

  it("serves articulate at /articulate with a link preview that points there", () => {
    const articulate = hostedProjects.find((project) => project.slug === "articulate");
    expect(articulate?.type).toBe("static");
    const html = readFileSync("public/articulate/index.html", "utf8");
    expect(html).toContain('<link rel="canonical" href="https://www.hkmu.me/articulate">');
    expect(html).toContain('<meta property="og:image" content="https://www.hkmu.me/articulate/og.png">');
    expect(existsSync("public/articulate/og.png")).toBe(true);
  });

  it("fills in defaults", () => {
    const [project] = parsed([staticProject("demo")]);
    expect(project).toEqual({ slug: "demo", type: "static", title: "demo", description: "", listed: true, spa: false });
  });

  it("refuses slugs that are not one plain path segment", () => {
    for (const slug of ["", "Demo", "-demo", "demo-", "de mo", "de/mo", "demo.html", "a".repeat(65)]) {
      expect(() => parsed([staticProject(slug)]), JSON.stringify(slug)).toThrow(/slug/);
    }
  });

  it("refuses the paths the dashboard answers itself", () => {
    for (const slug of ["api", "status", "fonts"]) expect(() => parsed([staticProject(slug)]), slug).toThrow(/used by the dashboard/);
  });

  it("refuses the same slug twice", () => {
    expect(() => parsed([staticProject("demo"), staticProject("demo")])).toThrow(/listed twice/);
  });

  it("only proxies to a bare https origin", () => {
    const proxy = (origin: string) => parsed([{ slug: "demo", type: "proxy", title: "demo", origin }]);
    expect(proxy("https://demo.vercel.app")[0]).toMatchObject({ origin: "https://demo.vercel.app" });
    for (const origin of ["http://demo.vercel.app", "https://demo.vercel.app/app", "https://demo.vercel.app?x=1", "https://user:pass@demo.vercel.app", "demo.vercel.app"]) {
      expect(() => proxy(origin), origin).toThrow(/https origin/);
    }
  });

  it("refuses extra CSP entries that could smuggle in another directive", () => {
    const withCsp = (csp: unknown) => parsed([staticProject("demo", { csp })]);
    expect(() => withCsp({ "connect-src": ["https://api.example.com"] })).not.toThrow();
    expect(() => withCsp({ "connect-src": ["https://a.example; script-src *"] })).toThrow();
    expect(() => withCsp({ "connect-src": ["https://a.example https://b.example"] })).toThrow();
    expect(() => withCsp({ sandbox: ["allow-scripts"] })).toThrow(/csp\.sandbox/);
  });
});

describe("routes", () => {
  it("send /<slug> to a static project's index.html, and every path under it too for a single-page app", () => {
    expect(projectRewrites(parsed([staticProject("demo")]))).toEqual([{ source: "/demo", destination: "/demo/index.html" }]);
    expect(projectRewrites(parsed([staticProject("demo", { spa: true })]))).toEqual([
      { source: "/demo", destination: "/demo/index.html" },
      { source: "/demo/:path*", destination: "/demo/index.html" },
    ]);
  });

  it("forward /<slug> and everything below it to a proxied project's own deployment", () => {
    expect(projectRewrites(parsed([{ slug: "demo", type: "proxy", title: "demo", origin: "https://demo.vercel.app/" }]))).toEqual([
      { source: "/demo", destination: "https://demo.vercel.app/demo" },
      { source: "/demo/:path*", destination: "https://demo.vercel.app/demo/:path*" },
    ]);
  });

  it("keep unlisted projects reachable but out of the panel", () => {
    const projects = parsed([staticProject("shown"), staticProject("hidden", { listed: false })]);
    expect(listedProjects(projects).map((project) => project.slug)).toEqual(["shown"]);
    expect(projectRewrites(projects).map((rewrite) => rewrite.source)).toEqual(["/shown", "/hidden"]);
  });
});

describe("each project's Content-Security-Policy", () => {
  const [demo] = parsed([staticProject("demo")]) as [HostedProject];

  it("allows what a built app inlines (data: fonts and images, blob: workers) and nothing from other sites", () => {
    const csp = projectCsp(demo);
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/https:|\*/);
  });

  it("adds a project's own sources without repeating any", () => {
    const [project] = parsed([staticProject("demo", { csp: { "connect-src": ["'self'", "https://api.example.com"], "frame-src": ["https://www.youtube-nocookie.com"] } })]) as [HostedProject];
    const csp = projectCsp(project);
    expect(csp).toContain("connect-src 'self' https://api.example.com;");
    expect(csp).toContain("frame-src https://www.youtube-nocookie.com");
  });

  it("covers /<slug> and everything below it", () => {
    expect(projectHeaders([demo]).map((rule) => rule.source)).toEqual(["/demo", "/demo/:path*"]);
  });
});

describe("npm run project", () => {
  const script = join(process.cwd(), "scripts/project.mjs");
  let scratch = "";

  /** A throwaway copy of the bits of the repo the script touches. */
  function setUp() {
    scratch = mkdtempSync(join(tmpdir(), "projects-"));
    mkdirSync(join(scratch, "src/config"), { recursive: true });
    mkdirSync(join(scratch, "public"));
    writeFileSync(join(scratch, "src/config/hosted-projects.json"), JSON.stringify(manifest([])));
    const build = join(scratch, "build");
    mkdirSync(build);
    writeFileSync(join(build, "index.html"), "<!doctype html><html><head><title>demo</title></head><body></body></html>");
    writeFileSync(join(build, "app.js"), "console.log(1)");
    // A 1200 x 630 PNG header is enough for the script to read the size.
    const png = Buffer.alloc(33);
    png.write("\x89PNG\r\n\x1a\n", 0, "latin1");
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(1200, 16);
    png.writeUInt32BE(630, 20);
    writeFileSync(join(scratch, "card.png"), png);
    return build;
  }
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { env: { ...process.env, PROJECTS_ROOT: scratch }, encoding: "utf8", stdio: "pipe" });
  const written = () => parseProjects(JSON.parse(readFileSync(join(scratch, "src/config/hosted-projects.json"), "utf8")));

  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("copies a build in, adds its link preview, and writes an entry the site accepts", () => {
    const build = setUp();
    run("add", "demo", build, "--title", "Demo", "--description", 'a "quoted" <demo>', "--image", join(scratch, "card.png"));
    expect(existsSync(join(scratch, "public/demo/app.js"))).toBe(true);
    const html = readFileSync(join(scratch, "public/demo/index.html"), "utf8");
    expect(html).toContain('<link rel="canonical" href="https://www.hkmu.me/demo">');
    expect(html).toContain('<meta property="og:image" content="https://www.hkmu.me/demo/og.png">');
    expect(html).toContain('<meta property="og:image:width" content="1200">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('content="a &quot;quoted&quot; &lt;demo>"');
    expect(written().projects).toEqual([{ slug: "demo", type: "static", title: "Demo", description: 'a "quoted" <demo>', listed: true, spa: false }]);
  });

  it("updates in place without doubling the preview tags or losing settings", () => {
    const build = setUp();
    run("add", "demo", build, "--spa", "--unlisted");
    run("add", "demo", build, "--title", "Demo 2");
    const html = readFileSync(join(scratch, "public/demo/index.html"), "utf8");
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(written().projects).toEqual([{ slug: "demo", type: "static", title: "Demo 2", description: "", listed: false, spa: true }]);
  });

  it("switches a project to a proxy and clears the copy that would hide it", () => {
    const build = setUp();
    run("add", "demo", build);
    run("proxy", "demo", "https://demo.vercel.app");
    expect(existsSync(join(scratch, "public/demo"))).toBe(false);
    expect(written().projects).toEqual([{ slug: "demo", type: "proxy", origin: "https://demo.vercel.app", title: "demo", description: "", listed: true }]);
    run("remove", "demo");
    expect(written().projects).toEqual([]);
  });

  it("refuses what the site would refuse", () => {
    const build = setUp();
    expect(() => run("add", "api", build)).toThrow(/used by the dashboard/);
    expect(() => run("add", "Demo", build)).toThrow(/lowercase/);
    expect(() => run("proxy", "demo", "http://demo.vercel.app")).toThrow(/https/);
    expect(written().projects).toEqual([]);
  });

  it("keeps its list of reserved slugs the same as the site's", () => {
    const source = readFileSync(script, "utf8");
    const list = /const RESERVED = (\[[^\]]*\]);/.exec(source)?.[1];
    expect(JSON.parse(list ?? "null")).toEqual([...RESERVED_SLUGS]);
  });
});
