/**
 * Watches the Biome hold in .github/renovate.json. Exits non-zero when the hold can be lifted.
 *
 * Run with `node scripts/check-biome-hold.mjs [version]`; the biome-hold workflow runs it
 * weekly. With no argument it tests the latest @biomejs/biome on npm.
 *
 * WHY THE HOLD EXISTS
 *
 * Biome 2.6 added Markdown formatting, and through 2.6.11 it rewrites YAML frontmatter as
 * if it were Markdown: nested keys lose their indentation, list items move under the wrong
 * parent, and blank lines are inserted. Every page under src/content/ starts with
 * frontmatter, so the upgrade would break the site. Renovate holds @biomejs/biome below 2.6.
 *
 * WHY THIS CHECK EXISTS
 *
 * A hold must never silently block the upgrade it postpones. This script formats a fixture
 * (a copy of src/content/docs/404.md, which nests maps and lists in its frontmatter) with
 * the given Biome and parses the frontmatter before and after. While the data differs, the
 * hold is still needed and the script exits 0. Once a release keeps the data intact, the
 * script exits 1 and says so: delete the hold rule and let Renovate open the upgrade.
 *
 * It compares parsed YAML, not text, so a release that legitimately restyles YAML (quotes,
 * spacing) counts as fixed. Frontmatter that no longer parses counts as broken.
 *
 * Biome and the YAML parser are installed into a throwaway directory, not the project, so
 * the check needs neither the lockfile nor the @shuttering registry token.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Exact pin: the parser is the judge here, so it must not move under the check.
const YAML_VERSION = "2.9.1";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "scripts", "fixtures", "biome-frontmatter.md");

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

const version = process.argv[2] ?? run("npm", ["view", "@biomejs/biome", "version"]).trim();

const work = mkdtempSync(join(tmpdir(), "biome-hold-"));
try {
  run("npm", [
    "install",
    "--prefix",
    work,
    "--no-audit",
    "--no-fund",
    "--no-save",
    `@biomejs/biome@${version}`,
    `yaml@${YAML_VERSION}`,
  ]);
  const { parse } = createRequire(join(work, "package.json"))("yaml");

  // The project's formatter settings, minus what ties them to this checkout: the schema URL
  // names the pinned version, and the scratch directory is not a git work tree.
  const config = JSON.parse(readFileSync(join(root, "biome.json"), "utf8"));
  delete config.$schema;
  config.vcs = { enabled: false };
  writeFileSync(join(work, "biome.json"), JSON.stringify(config));

  const target = join(work, "page.md");
  copyFileSync(fixture, target);
  const biome = join(work, "node_modules", ".bin", "biome");
  try {
    run(biome, ["format", "--write", "page.md"], { cwd: work });
  } catch (err) {
    // A version without Markdown support skips the file and exits non-zero. That cannot
    // be the release that lifts the hold, so it is a pass, but say what happened.
    console.log(`::notice::Biome ${version} did not format the fixture:\n${err.stderr ?? err}`);
    console.log(`biome-hold: hold still needed (Biome ${version} cannot format Markdown).`);
    process.exit(0);
  }

  const frontmatter = (text) => {
    const m = text.match(/^\s*---\r?\n([\s\S]*?)\r?\n\s*---\s*(?:\r?\n|$)/);
    if (!m) return { error: "no frontmatter block" };
    try {
      return { data: parse(m[1]) };
    } catch (err) {
      return { error: String(err.message ?? err) };
    }
  };

  const before = frontmatter(readFileSync(fixture, "utf8"));
  if (before.error) throw new Error(`fixture frontmatter does not parse: ${before.error}`);
  const formatted = readFileSync(target, "utf8");
  const after = frontmatter(formatted);
  const kept = !after.error && JSON.stringify(after.data) === JSON.stringify(before.data);

  if (kept) {
    console.log(
      `::error::Biome ${version} keeps nested YAML frontmatter intact. Lift the hold: delete ` +
        "the allowedVersions <2.6 rule for @biomejs/biome in .github/renovate.json, then " +
        "take the upgrade and run `pnpm format`.",
    );
    process.exit(1);
  }

  console.log(`biome-hold: hold still needed. Biome ${version} changes the fixture frontmatter.`);
  if (after.error) console.log(`frontmatter after formatting does not parse: ${after.error}`);
  else console.log(`parsed after formatting:\n${JSON.stringify(after.data, null, 2)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
