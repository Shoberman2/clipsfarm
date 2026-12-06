// Rebuilds assets/words/names-en.txt from two US government files (see README.md in this folder).
// usage: node assets/words/build-names.mjs <census-names-dir> <ssa-names-dir>
//   census-names-dir: the unzipped https://www2.census.gov/topics/genealogy/2010surnames/names.zip (Names_2010Census.csv)
//   ssa-names-dir:    the unzipped https://www.ssa.gov/oact/babynames/names.zip (yobYYYY.txt files)
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const [censusDir, ssaDir] = process.argv.slice(2);
if (!censusDir || !ssaDir) throw new Error("usage: node build-names.mjs <census-names-dir> <ssa-names-dir>");
const SURNAMES = 5000;
const GIVEN = 3000;
const FIRST_YEAR = 1970; // "recent decades": 1970 to the newest file

// Same rule as normalise() in src/captions.ts: lowercase letters and digits only.
const normalise = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");

// Census: name,rank,count,... sorted by rank. Rows with a suppressed count still have a rank.
const surnames = readFileSync(path.join(censusDir, "Names_2010Census.csv"), "utf8")
  .split(/\r?\n/)
  .slice(1)
  .map((line) => line.split(","))
  .filter((c) => c[0] && c[0] !== "ALL OTHER NAMES")
  .map((c) => ({ name: c[0], rank: Number(c[1]) }))
  .sort((a, b) => a.rank - b.rank)
  .slice(0, SURNAMES)
  .map((x) => x.name);

// SSA: name,sex,count per year file; total over the recent years, both sexes together.
const totals = new Map();
for (const f of readdirSync(ssaDir)) {
  const m = /^yob(\d{4})\.txt$/.exec(f);
  if (!m || Number(m[1]) < FIRST_YEAR) continue;
  for (const line of readFileSync(path.join(ssaDir, f), "utf8").split(/\r?\n/)) {
    const [name, , count] = line.split(",");
    if (name) totals.set(name, (totals.get(name) ?? 0) + Number(count));
  }
}
const given = [...totals].sort((a, b) => b[1] - a[1]).slice(0, GIVEN).map(([n]) => n);

const out = [...new Set([...surnames, ...given].map(normalise).filter((n) => n.length >= 3))].sort();
const file = fileURLToPath(new URL("./names-en.txt", import.meta.url));
writeFileSync(file, out.join("\n") + "\n");
console.error(`${out.length} names, ${out.join("\n").length} bytes -> ${file}`);
